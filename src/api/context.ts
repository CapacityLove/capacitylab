// Общее для обработчиков JSON API и страниц: зависимости запроса (Deps), обёртка run и проверки
// ключа, токена прогона и владения прогоном.
import { Effect, Result } from "effect"
import { CurrentKey, Deps, type RequestDeps } from "../../shared/auth"
import { RunToken } from "../../shared/api"
import { authorize, storedScopesOf, type Denied } from "../access"
import { hasScope, type RequiredScope, type Scope } from "../../shared/scopes"
import { grantOf } from "../schedules"
import type { Origins } from "../origins"
import { and, eq, isNull, lt, or } from "drizzle-orm"
import { accessKeys, keyEngines, keyLimits, keys, type Db } from "../db"
import { storedEngineOf } from "../engine-choice"
import { storedLimitsOf } from "../key-limits"
import type { Launcher } from "../fly"
import type { ModelPort } from "../credits"
import { asHttpError, HttpError, sha256Hex } from "../http"
import type { Prover } from "../proof"
import type { KeyGrant } from "../rules"
import { countRejected } from "../rate-limit"
import { findRun, type RunRow } from "../runs"
import { personOf, type Person } from "../sign-in/person"

/** Ключ доступа, которым пришёл запрос; null — сессия владельца в кабинете (все права). */
export type AccessKeyInfo = {
  readonly id: string
  readonly label: string
  readonly scopes: ReadonlyArray<Scope>
  readonly expiresAt: number | null
  readonly isMain: boolean
}

/** Счёт запроса (исторически «ключ») и ключ доступа, которым запрос пришёл. */
export type Key = KeyGrant & { id: string; label: string; access: AccessKeyInfo | null }

async function accessKeyByHash(db: Db, keyHash: string) {
  const [row] = await db
    .select({ access: accessKeys, account: keys, limits: keyLimits, engine: keyEngines })
    .from(accessKeys)
    .innerJoin(keys, eq(keys.id, accessKeys.keyId))
    .leftJoin(keyLimits, eq(keyLimits.accessKeyId, accessKeys.id))
    .leftJoin(keyEngines, eq(keyEngines.accessKeyId, accessKeys.id))
    .where(eq(accessKeys.keyHash, keyHash))
    .limit(1)
  return row
}

/** Ключ доступа по секрету вместе с его счётом; undefined — такого секрета нет. */
export async function findAccessKey(db: Db, secret: string) {
  const row = await accessKeyByHash(db, await sha256Hex(secret))
  if (row === undefined) return undefined
  const { access, account, limits, engine } = row
  // Поля AccessKeyState — на верхнем уровне: authorize решает по самой находке.
  const state = {
    scopes: storedScopesOf(access.scopes),
    expiresAt: access.expiresAt,
    revokedAt: access.revokedAt,
    accountRevokedAt: account.revokedAt,
  }
  return { ...state, access, account, limits: storedLimitsOf(limits), engine: storedEngineOf(engine), state }
}

export const deniedError = (denied: Denied): HttpError =>
  new HttpError(denied.status, denied.code, denied.message, denied.details)

/** Ключ по секрету `cl_…`: годный ключ доступа неотозванного счёта, у которого есть право `required`. */
/** `last_used_at` ключа пишется не чаще раза в час: проверка ключа не добавляет запись на каждый запрос. */
export const LAST_USED_EVERY_MS = 60 * 60 * 1000

/** Отметить, что ключ работал: первая запись и затем не чаще раза в час, без ожидания ответа, если есть `defer`. */
async function touchAccessKey(db: Db, accessKeyId: string, now: number, defer: RequestDeps["defer"]): Promise<void> {
  const touch = (async () => {
    await db
      .update(accessKeys)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(accessKeys.id, accessKeyId),
          or(isNull(accessKeys.lastUsedAt), lt(accessKeys.lastUsedAt, now - LAST_USED_EVERY_MS)),
        ),
      )
  })()
  if (defer === undefined) return touch
  defer(
    touch.catch((error: unknown) =>
      console.log(JSON.stringify({ event: "last_used_failed", access_key_id: accessKeyId, cause: String(error) })),
    ),
  )
}

async function keyOfSecret(
  db: Db,
  secret: string | null,
  now: number,
  required: RequiredScope | undefined,
  defer: RequestDeps["defer"],
): Promise<Key> {
  const found = secret === null ? undefined : await findAccessKey(db, secret)
  const decided = authorize(found, now, required)
  if (Result.isFailure(decided)) throw deniedError(decided.failure)
  const { access, account, limits, engine, state } = decided.success
  // last_used_at ключа — и шаг «Подключение» пути кабинета (см. firstUsedOf в cabinet.ts).
  await touchAccessKey(db, access.id, now, defer)
  return {
    ...grantOf(account),
    keyLimits: limits,
    engine,
    access: {
      id: access.id,
      label: access.label,
      scopes: state.scopes,
      expiresAt: access.expiresAt,
      isMain: access.isMain,
    },
  }
}

/** Ключ по токену из `Authorization` (Effect уже снял схему `Bearer`): только секрет `cl_…` с правом `required`. */
export const keyOfToken = (
  deps: { readonly db: Db; readonly now: number; readonly defer?: RequestDeps["defer"] },
  token: string | null,
  required: RequiredScope | undefined,
): Promise<Key> => keyOfSecret(deps.db, token === null ? null : token.trim() || null, deps.now, required, deps.defer)

/** Есть ли у ключа запроса право; сессия владельца (access = null) может всё. */
export const keyCan = (key: Key, scope: Scope): boolean => key.access === null || hasScope(key.access.scopes, scope)

/** Счёт вошедшего человека и он сам: почта — из сессии, а не снимок в `keys.email`. */
export type CabinetKey = Key & { readonly person: Person }

/** Вошедший человек или 401 invalid_session. */
export async function requirePerson(request: Request, env: Env): Promise<Person> {
  const person = await personOf(request, env)
  if (person === undefined) throw new HttpError(401, "invalid_session", "Sign in again.")
  return person
}

/** Счёт страниц `/account*` и `/reports/*`: нет входа — 401, счёт отозван — 403 key_revoked, счёта нет — 403 no_key_linked. */
export async function requireCabinetKey(request: Request, db: Db, env: Env): Promise<CabinetKey> {
  const person = await requirePerson(request, env)
  const [row] = await db.select().from(keys).where(eq(keys.clerkUserId, person.userId)).limit(1)
  if (row === undefined) throw new HttpError(403, "no_key_linked", "No account yet: open /account once to create it.")
  if (row.revokedAt !== null) throw new HttpError(403, "key_revoked", "The key linked to this account is revoked.")
  return { ...grantOf(row), access: null, person }
}

/** `POST` кабинета только со своей страницы: cookie шлёт и чужой сайт, `Origin` — нет. */
export function requireSameOrigin(request: Request, origin: string): void {
  if (request.headers.get("origin") !== origin) {
    throw new HttpError(403, "cross_origin", "This action is accepted only from the cabinet page.")
  }
}

export async function ownRun(db: Db, key: Key, runId: string): Promise<RunRow> {
  const run = await findRun(db, runId)
  // Резерв (ещё не списан) — ещё не прогон: его не видно и не остановить по id.
  if (run === null || run.keyId !== key.id || run.chargedAt === null)
    throw new HttpError(404, "run_not_found", "This key has no such run.")
  return run
}

export async function anyRun(db: Db, runId: string): Promise<RunRow> {
  const run = await findRun(db, runId)
  if (run === null || run.chargedAt === null) throw new HttpError(404, "run_not_found", "Run not found.")
  return run
}

/** Короче токен инвайта не бывает (randomToken(24) — 32 символа): такой не ищем в базе. */
export const MIN_INVITE_TOKEN_LENGTH = 16

// Поля сервисов из shared/auth.ts: CLI их не видит.
declare module "../../shared/auth" {
  /** Всё, что обработчику нужно от этого запроса: Worker собирает это заново на каждый запрос. */
  interface RequestDeps {
    /** Исходный запрос: тело читает сам обработчик (readJson), со своими пределами и отказами. */
    readonly request: Request
    readonly env: Env
    readonly db: Db
    readonly origins: Origins
    readonly launcher: Launcher
    /** Модель счёта (credits/): начисления, списания, возвраты, счета и их ключи (`access`). */
    readonly credits: ModelPort
    /** Сеть извещений (src/webhooks.ts): адрес получателя задаёт клиент. */
    readonly fetcher: typeof fetch
    readonly now: number
    readonly prove: Prover
    /** `ctx.waitUntil`: работа, которая должна дойти до конца, даже если клиент оборвал соединение. */
    readonly defer: ((work: Promise<unknown>) => void) | undefined
  }
  /** Ключ запроса, проверенный middleware Authorization (src/api/authorization.ts). */
  interface CurrentKeyValue {
    readonly key: Key
  }
}

export { CurrentKey, Deps }

/**
 * Обработчик — обычный async-код: брошенный HttpError становится ответом, прочее — 500 internal_error.
 *
 * Отказ идёт defect'ом (`Effect.promise` + reject), а не каналом ошибок, и это осознанно: HttpError сам
 * Respondable и помечен `ErrorReporter.ignore`, поэтому становится ответом и не пишется в лог как сбой.
 * Цена — канал ошибок сервера `never`: компилятор не сверяет отказы обработчиков с `failures` в
 * shared/api.ts, их коды проверяют тесты ответов (test/rules.test.ts). Типизированный канал потребовал бы
 * перевести async-обработчики в Effect, а правило GRUG держит их обычным кодом.
 */
export const run = <A>(work: (deps: Deps["Service"]) => Promise<A>) =>
  Effect.flatMap(Effect.service(Deps), (deps) =>
    Effect.promise(() =>
      work(deps).catch(async (error: unknown) => {
        throw await countRejected(deps.request, deps.env, asHttpError(error))
      }),
    ),
  )

/** Как run, но и с ключом запроса, который проверил middleware Authorization. */
export const runWithKey = <A>(work: (deps: Deps["Service"], key: Key) => Promise<A>) =>
  Effect.flatMap(Effect.service(CurrentKey), ({ key }) => run((deps) => work(deps, key)))

/** Как run, но и с токеном машины, который потребовал middleware RunAuthorization. */
export const runWithToken = <A>(work: (deps: Deps["Service"], token: string) => Promise<A>) =>
  Effect.flatMap(Effect.service(RunToken), (token) => run((deps) => work(deps, token)))
