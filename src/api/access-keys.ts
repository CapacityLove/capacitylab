// Ключи доступа счёта: выпуск, перевыпуск, отзыв и остановка того, что ключ запустил. Общее для API
// ключей (группа keys), оператора и кабинета. Решения «можно ли» — чистые функции src/access.ts.
import { and, eq, inArray, isNotNull, isNull, lte, or, type SQL } from "drizzle-orm"
import {
  ACTIVE_RUN_STATUSES,
  chargedRun,
  accessKeys,
  keyLimits,
  runs,
  scheduledRuns,
  type AccessKeyRow,
  type Db,
} from "../db"
import type { Launcher } from "../fly"
import type { ModelPort } from "../credits"
import { cancelInModel } from "../schedules"
import { HttpError } from "../http"
import { type KeyLimits, presentLimits, storedLimitsOf } from "../key-limits"
import { stopRun } from "../runs"
import { isExpired, storedScopesOf, type KeyRequest } from "../access"
import { AccessKeyId } from "../../shared/access"
import { KeyId } from "../../shared/credits"
import { type By, newRequestId, newSecret, sendAccess } from "./account-model"
import { newAccessKeyId } from "./keys"

/** Живых (не отозванных и не истёкших) ключей у счёта не больше. */
export const MAX_LIVE_KEYS = 20

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

/** Строка ключа вместе с его пределами. */
export type LimitedKeyRow = AccessKeyRow & { readonly limits: KeyLimits | null }

/** Ключи с пределами по условию, в порядке выпуска. */
export const limitedKeys = async (db: Db, where: SQL | undefined): Promise<LimitedKeyRow[]> =>
  (
    await db
      .select({ key: accessKeys, limits: keyLimits })
      .from(accessKeys)
      .leftJoin(keyLimits, eq(keyLimits.accessKeyId, accessKeys.id))
      .where(where)
      .orderBy(accessKeys.createdAt)
  ).map(({ key, limits }) => ({ ...key, limits: storedLimitsOf(limits) }))

/** Ключ без секрета и хэша: так его видят `GET /keys`, оператор и кабинет. */
export const presentKey = (row: LimitedKeyRow) => ({
  id: row.id,
  label: row.label,
  hint: row.keyHint,
  main: row.isMain,
  scopes: [...storedScopesOf(row.scopes)],
  expires_at: iso(row.expiresAt),
  revoked_at: iso(row.revokedAt),
  last_used_at: iso(row.lastUsedAt),
  created_at: iso(row.createdAt)!,
  limits: presentLimits(row.limits),
})

export const accessKeysOf = (db: Db, keyId: string) => limitedKeys(db, eq(accessKeys.keyId, keyId))

/** Ключ этого счёта; чужой или несуществующий — 404 key_not_found. */
export async function ownAccessKey(db: Db, keyId: string, id: string): Promise<LimitedKeyRow> {
  const [row] = await limitedKeys(db, and(eq(accessKeys.id, id), eq(accessKeys.keyId, keyId)))
  if (row === undefined) throw new HttpError(404, "key_not_found", "This account has no such key.")
  return row
}

const tooMany = () =>
  new HttpError(409, "too_many_keys", `An account has at most ${MAX_LIVE_KEYS} live keys: revoke one first.`)

/** Строка ключа после ответа модели: проекция её уже записала. */
const rowOf = async (db: Db, id: string): Promise<LimitedKeyRow> => (await limitedKeys(db, eq(accessKeys.id, id)))[0]!

/**
 * Записать пределы ключа (`SetKeyLimits`); null — снять все. У нового ключа — раньше самого ключа: без пределов он не
 * живёт ни мгновения. Поднимает их только человек в кабинете: ключом сюда не дойти.
 */
export async function setKeyLimits(
  credits: ModelPort,
  key: { readonly keyId: string; readonly id: string },
  limits: KeyLimits | null,
  by: By,
  now: number,
): Promise<void> {
  await sendAccess(credits, {
    _tag: "SetKeyLimits",
    keyId: KeyId.make(key.keyId),
    accessKeyId: AccessKeyId.make(key.id),
    limits: {
      run: limits?.maxRunCredits ?? null,
      day: limits?.maxDayCredits ?? null,
      month: limits?.maxMonthCredits ?? null,
      maxRps: limits?.maxRps ?? null,
      hosts: limits === null || limits.allowedHosts === null ? null : JSON.stringify(limits.allowedHosts),
    },
    at: now,
    by,
    requestId: newRequestId(),
  })
}

/**
 * Выпустить ключ счёта (`IssueAccessKey`); сверх предела живых ключей — 409 too_many_keys. Предел держит модель:
 * два выпуска на последнее место сходятся на счёте. Упёрлись в предел — истёкшие ключи счёта уходят из счёта
 * (`LapseAccessKey`) и выпуск повторяется один раз. Отозванный счёт — 403 key_revoked.
 */
export async function issueAccessKey(
  credits: ModelPort,
  db: Db,
  keyId: string,
  request: KeyRequest & { readonly limits?: KeyLimits | null },
  by: By,
  now: number,
): Promise<{ row: LimitedKeyRow; secret: string }> {
  const { secret, keyHash, hint } = await newSecret()
  const id = newAccessKeyId()
  const requestId = newRequestId()
  const issue = () =>
    sendAccess(
      credits,
      {
        _tag: "IssueAccessKey",
        keyId: KeyId.make(keyId),
        accessKeyId: AccessKeyId.make(id),
        scopes: JSON.stringify(request.scopes),
        expiresAt: request.expiresAt,
        label: request.label,
        keyHash,
        hint,
        at: now,
        by,
        requestId,
      },
      ["TooManyKeys", "AccountRevoked"],
    )
  if (request.limits != null) await setKeyLimits(credits, { keyId, id }, request.limits, by, now)
  let issued = await issue()
  if (issued._tag === "Refused" && issued.reason === "TooManyKeys") {
    const expired = await db
      .select({ id: accessKeys.id })
      .from(accessKeys)
      .where(and(eq(accessKeys.keyId, keyId), isNull(accessKeys.revokedAt), lte(accessKeys.expiresAt, now)))
    if (expired.length === 0) throw tooMany()
    for (const row of expired) {
      await sendAccess(credits, {
        _tag: "LapseAccessKey",
        keyId: KeyId.make(keyId),
        accessKeyId: AccessKeyId.make(row.id),
        at: now,
        by,
        requestId,
      })
    }
    issued = await issue()
  }
  if (issued._tag === "Refused") {
    if (issued.reason === "TooManyKeys") throw tooMany()
    throw new HttpError(403, "key_revoked", "The account is revoked: it cannot issue keys.")
  }
  return { row: await rowOf(db, id), secret }
}

/** Чью работу остановить: всего счёта или одного его ключа. */
type WorkOwner = { readonly keyId: string; readonly accessKey?: Pick<AccessKeyRow, "id" | "isMain"> }

/**
 * Остановить работу счёта или ключа: идущие прогоны — сразу (`stopped`, без ожидания сводки), отложенные
 * запуски — `cancelled`, следующие шаги программ — сняты. Секрет мог утечь: поставленное им не стартует.
 */
export async function stopWork(
  env: Env,
  launcher: Launcher,
  credits: ModelPort,
  db: Db,
  { keyId, accessKey }: WorkOwner,
  now: number,
) {
  // Прогоны и запуски до scoped-keys (и запущенные сессией владельца) ключа не помнят: они числятся за main.
  const owned = <
    C extends typeof runs.accessKeyId | typeof scheduledRuns.accessKeyId,
    A extends typeof runs.keyId | typeof scheduledRuns.keyId,
  >(
    column: C,
    account: A,
  ) =>
    accessKey === undefined
      ? eq(account, keyId)
      : accessKey.isMain
        ? and(eq(account, keyId), or(eq(column, accessKey.id), isNull(column)))
        : eq(column, accessKey.id)
  // Расписания — раньше прогонов: отменённое не создаст новый прогон, пока останавливаются идущие. Модель не
  // ответила — прогоны всё равно останавливаются, а ответ — 503: повтор доводит дело. Промолчать нельзя: после
  // перевыпуска ключ действует, и поставленное утёкшим секретом стартовало бы.
  const scheduled = await db
    .select()
    .from(scheduledRuns)
    .where(
      and(
        owned(scheduledRuns.accessKeyId, scheduledRuns.keyId),
        or(
          // `launching` тоже: его прогон остановится сразу после запуска (cancelInModel).
          inArray(scheduledRuns.status, ["scheduled", "launching"]),
          and(eq(scheduledRuns.status, "started"), isNotNull(scheduledRuns.program), isNull(scheduledRuns.nextId)),
        ),
      ),
    )
  let cancelFailure: unknown
  for (const row of scheduled) {
    try {
      await cancelInModel(db, credits, row, "key", now)
    } catch (error) {
      cancelFailure ??= error
    }
  }
  const active = await db
    .select()
    .from(runs)
    .where(and(owned(runs.accessKeyId, runs.keyId), inArray(runs.status, ACTIVE_RUN_STATUSES), chargedRun))
  const stopped: string[] = []
  const failed: string[] = []
  for (const run of active) {
    try {
      stopped.push((await stopRun(env, launcher, credits, run, now)).id)
    } catch (error) {
      // Неостановленный добьёт сверка (reconcile) или MAX_SECONDS в генераторе: отзыв уже записан.
      console.log(JSON.stringify({ event: "key_run_stop_failed", run_id: run.id, cause: String(error) }))
      failed.push(run.id)
    }
  }
  if (cancelFailure !== undefined) throw cancelFailure
  return { stopped_runs: stopped, ...(failed.length === 0 ? {} : { stop_failed: failed }) }
}

/** Отозвать ключ (`RevokeAccessKey`) и остановить его работу. Повторный отзыв доделывает недоделанное. */
export async function revokeAccessKey(
  env: Env,
  launcher: Launcher,
  credits: ModelPort,
  db: Db,
  row: LimitedKeyRow,
  by: By,
  now: number,
) {
  if (row.revokedAt !== null)
    return { row, ...(await stopWork(env, launcher, credits, db, { keyId: row.keyId, accessKey: row }, now)) }
  await sendAccess(credits, {
    _tag: "RevokeAccessKey",
    keyId: KeyId.make(row.keyId),
    accessKeyId: AccessKeyId.make(row.id),
    at: now,
    by,
    requestId: newRequestId(),
  })
  return {
    row: await rowOf(db, row.id),
    ...(await stopWork(env, launcher, credits, db, { keyId: row.keyId, accessKey: row }, now)),
  }
}

/**
 * Новый секрет тому же ключу (права и срок те же; у main — и маска счёта) и остановка его работы
 * (`RotateAccessKey`). Отозванный ключ или счёт — 409 key_revoked, истёкший — 409 key_expired.
 */
export async function rotateAccessKey(
  env: Env,
  launcher: Launcher,
  credits: ModelPort,
  db: Db,
  row: AccessKeyRow,
  by: By,
  now: number,
) {
  if (row.revokedAt !== null) throw keyRevoked()
  if (isExpired(row.expiresAt, now)) throw keyExpired()
  const { secret, keyHash, hint } = await newSecret()
  const rotated = await sendAccess(
    credits,
    {
      _tag: "RotateAccessKey",
      keyId: KeyId.make(row.keyId),
      accessKeyId: AccessKeyId.make(row.id),
      keyHash,
      hint,
      at: now,
      by,
      requestId: newRequestId(),
    },
    ["KeyRevoked", "KeyExpired", "AccountRevoked"],
  )
  if (rotated._tag === "Refused") throw rotated.reason === "KeyExpired" ? keyExpired() : keyRevoked()
  return {
    row: await rowOf(db, row.id),
    secret,
    ...(await stopWork(env, launcher, credits, db, { keyId: row.keyId, accessKey: row }, now)),
  }
}

const keyRevoked = () => new HttpError(409, "key_revoked", "The key is revoked and cannot be reissued.")
const keyExpired = () =>
  new HttpError(409, "key_expired", "The key has expired and cannot be reissued: issue a new one.")
