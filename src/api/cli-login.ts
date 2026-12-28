// Вход CLI через подтверждение в кабинете: CLI открывает вход и опрашивает,
// владелец жмёт Allow или Deny на /account/cli. Ключ выпускается при первом опросе после Allow; переходы —
// условные UPDATE, поэтому два одновременных опроса не выпустят два ключа.
import { and, count, eq, gt, isNull, lt, or } from "drizzle-orm"
import { Result } from "effect"
import { accessKeys, cliLogins, keys, type CliLoginRow, type Db } from "../db"
import { HttpError, randomToken, sha256Hex } from "../http"
import { checkKeyRequest, storedScopesOf } from "../access"
import { issueAccessKey, MAX_LIVE_KEYS } from "./access-keys"
import type { ModelPort } from "../credits"
import { CreditsUnavailable } from "../../shared/credits"
import { deniedError } from "./context"
import type { Scope } from "../../shared/scopes"

export const LOGIN_TTL_MS = 10 * 60 * 1000
/** Интервал опроса, который сервис называет CLI, секунд. */
export const LOGIN_INTERVAL_S = 2
/** `slow_down` — опрос раньше этого после прошлого принятого: допуск на джиттер при интервале 2 s. */
export const LOGIN_MIN_POLL_MS = 1000
/** Не больше входов в `pending` с одного IP. */
export const LOGINS_PER_IP = 10
/** Закрытые и истёкшие входы держатся сутки, потом удаляются. */
const KEEP_MS = 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export const DEFAULT_LOGIN_SCOPES: ReadonlyArray<Scope> = ["runs:read", "runs:write", "settings:write"]
export const DEFAULT_LOGIN_TTL_DAYS = 90

/** Код для человека: 8 букв без гласных и похожих (как в RFC 8628), вид `WDJB-MJHT`. */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ"
function newUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  const letters = [...bytes].map((byte) => USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length]).join("")
  return `${letters.slice(0, 4)}-${letters.slice(4)}`
}

const fail = (code: string, message: string): HttpError => new HttpError(400, code, message)

/** Проверка тела `POST /cli/login`: умолчания, `keys:manage` нельзя, срок — целые дни 1–365. */
export function loginRequestOf(body: { label?: unknown; scopes?: unknown; ttl_days?: unknown }, now: number) {
  const ttl = body.ttl_days ?? DEFAULT_LOGIN_TTL_DAYS
  const checked = checkKeyRequest(
    { label: body.label ?? "cli", scopes: body.scopes ?? DEFAULT_LOGIN_SCOPES, expiresAt: null },
    now,
  )
  if (Result.isFailure(checked)) throw deniedError(checked.failure)
  if (checked.success.scopes.includes("keys:manage")) {
    throw fail("invalid_key_request", "A CLI login does not grant keys:manage: issue such a key in the cabinet.")
  }
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 1 || ttl > 365) {
    throw fail("invalid_expiry", "ttl_days must be a whole number of days from 1 to 365.")
  }
  return { label: checked.success.label, scopes: checked.success.scopes, ttlDays: ttl }
}

/** Открыть вход: 201 с кодами; больше 10 входов в `pending` с IP — 429 too_many_logins. */
export async function openLogin(
  db: Db,
  request: ReturnType<typeof loginRequestOf>,
  ip: string,
  origin: string,
  now: number,
) {
  const [{ open } = { open: 0 }] = await db
    .select({ open: count() })
    .from(cliLogins)
    .where(and(eq(cliLogins.ip, ip), eq(cliLogins.status, "pending"), gt(cliLogins.expiresAt, now)))
  if (open >= LOGINS_PER_IP) {
    throw new HttpError(
      429,
      "too_many_logins",
      `At most ${LOGINS_PER_IP} open logins per address: finish or wait out one first.`,
    )
  }
  const deviceCode = randomToken(32)
  const userCode = newUserCode()
  await db.insert(cliLogins).values({
    id: await sha256Hex(deviceCode),
    userCode,
    status: "pending",
    label: request.label,
    scopes: JSON.stringify(request.scopes),
    ttlDays: request.ttlDays,
    ip,
    createdAt: now,
    expiresAt: now + LOGIN_TTL_MS,
  })
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri_complete: `${origin}/account/cli?code=${userCode}`,
    interval: LOGIN_INTERVAL_S,
    expires_in: LOGIN_TTL_MS / 1000,
  }
}

const expired = () => fail("expired_token", "This login is over: run capacitylab-load login again.")

/** Опрос `POST /cli/login/token`: ошибки RFC 8628 в конверте сервиса или 200 с ключом один раз. */
export async function pollLogin(db: Db, credits: ModelPort, deviceCode: string, now: number) {
  const id = await sha256Hex(deviceCode)
  const [row] = await db.select().from(cliLogins).where(eq(cliLogins.id, id)).limit(1)
  if (row === undefined || row.status === "issued" || row.expiresAt <= now) throw expired()
  if (row.status === "denied") throw fail("access_denied", "The login was denied in the cabinet.")
  if (row.status === "pending") {
    // Принятый опрос сдвигает время; отклонённый (slow_down) — нет.
    const [polled] = await db
      .update(cliLogins)
      .set({ lastPollAt: now })
      .where(
        and(
          eq(cliLogins.id, id),
          eq(cliLogins.status, "pending"),
          or(isNull(cliLogins.lastPollAt), lt(cliLogins.lastPollAt, now - LOGIN_MIN_POLL_MS + 1)),
        ),
      )
      .returning({ id: cliLogins.id })
    if (polled === undefined) throw fail("slow_down", `Poll at most every ${LOGIN_INTERVAL_S} seconds.`)
    throw fail("authorization_pending", "Waiting for Allow in the cabinet.")
  }
  // approved: выдаёт только тот опрос, чей переход в issued прошёл.
  const [won] = await db
    .update(cliLogins)
    .set({ status: "issued", lastPollAt: now })
    .where(and(eq(cliLogins.id, id), eq(cliLogins.status, "approved"), gt(cliLogins.expiresAt, now)))
    .returning()
  if (won === undefined || won.accountId === null) throw expired()
  const [account] = await db.select({ revokedAt: keys.revokedAt }).from(keys).where(eq(keys.id, won.accountId)).limit(1)
  if (account === undefined || account.revokedAt !== null)
    throw fail("access_denied", "The account that allowed this login is revoked.")
  // Модель не ответила — вход снова `approved`: следующий опрос выпустит ключ, а не получит expired_token.
  const { row: key, secret } = await issueAccessKey(
    credits,
    db,
    won.accountId,
    { label: won.label, scopes: storedScopesOf(won.scopes), expiresAt: now + won.ttlDays * DAY_MS },
    "cli-login",
    now,
  ).catch(async (error: unknown) => {
    if (error instanceof CreditsUnavailable)
      await db
        .update(cliLogins)
        .set({ status: "approved" })
        .where(and(eq(cliLogins.id, id), eq(cliLogins.status, "issued")))
    throw error
  })
  return {
    key: secret,
    id: key.id,
    label: key.label,
    scopes: [...storedScopesOf(key.scopes)],
    expires_at: new Date(key.expiresAt!).toISOString(),
  }
}

/** Незакрытый непросроченный вход по коду со страницы; иначе undefined («код не найден»). */
export async function pendingLogin(db: Db, userCode: string, now: number): Promise<CliLoginRow | undefined> {
  if (!/^[A-Z]{4}-[A-Z]{4}$/.test(userCode)) return undefined
  const [row] = await db
    .select()
    .from(cliLogins)
    .where(and(eq(cliLogins.userCode, userCode), eq(cliLogins.status, "pending"), gt(cliLogins.expiresAt, now)))
    .limit(1)
  return row
}

/** Allow или Deny: только из `pending` и до срока. false — вход уже не ждёт. */
export async function decideLogin(
  db: Db,
  userCode: string,
  decision: { allow: true; accountId: string } | { allow: false },
  now: number,
): Promise<boolean> {
  const [changed] = await db
    .update(cliLogins)
    .set(decision.allow ? { status: "approved", accountId: decision.accountId } : { status: "denied" })
    .where(and(eq(cliLogins.userCode, userCode), eq(cliLogins.status, "pending"), gt(cliLogins.expiresAt, now)))
    .returning({ id: cliLogins.id })
  return changed !== undefined
}

/** Живых ключей у счёта: страница не предлагает Allow, если вход всё равно получит 409. */
export async function accountIsFull(db: Db, keyId: string, now: number): Promise<boolean> {
  const [{ live } = { live: 0 }] = await db
    .select({ live: count() })
    .from(accessKeys)
    .where(
      and(
        eq(accessKeys.keyId, keyId),
        isNull(accessKeys.revokedAt),
        or(isNull(accessKeys.expiresAt), gt(accessKeys.expiresAt, now)),
      ),
    )
  return live >= MAX_LIVE_KEYS
}

/** Уборка: входы, закончившиеся больше суток назад. */
export async function sweepLogins(db: Db, now: number): Promise<number> {
  const removed = await db
    .delete(cliLogins)
    .where(lt(cliLogins.expiresAt, now - KEEP_MS))
    .returning({ id: cliLogins.id })
  return removed.length
}
