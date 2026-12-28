// `op customers:check` — строки `keys` и `access_keys` против модели — и `op customers:restate`, путь исправления.
// Модель — источник правды, D1 — её отражение.
import { asc, eq, gt, inArray } from "drizzle-orm"
import {
  AccessKeyId,
  type AccessKeyRow as ModelKeyRow,
  type AccountRow as ModelAccountRow,
  type AccessPort,
} from "../shared/access"
import { KeyId } from "../shared/credits"
import { accessKeys, authUsers, dbOf, keys, type AccessKeyRow, type Db, type KeyRow } from "./db"
import { ACCOUNTS_PER_PAGE } from "./credits-check"
import { HttpError } from "./http"
import { isExpired } from "./access"

const STAGES = ["accounts", "keys"] as const
type Stage = (typeof STAGES)[number]

/** Курсор страницы: этап и последний id; null — с начала. */
const cursorOf = (after: string | undefined): { stage: Stage; id: string | null } => {
  if (after === undefined) return { stage: STAGES[0], id: null }
  const [stage, ...rest] = after.split(":")
  if (!STAGES.includes(stage as Stage) || rest.length === 0)
    throw new HttpError(400, "invalid_request", `after is <${STAGES.join("|")}>:<id> from the previous page's next.`)
  return { stage: stage as Stage, id: rest.join(":") }
}

/** Следующая страница: тот же этап с последнего id, а за полной последней страницей этапа — следующий этап. */
const nextOf = (stage: Stage, ids: ReadonlyArray<string>): string | null => {
  if (ids.length === ACCOUNTS_PER_PAGE) return `${stage}:${ids[ids.length - 1]}`
  const following = STAGES[STAGES.indexOf(stage) + 1]
  return following === undefined ? null : `${following}:`
}

const accountRowOf = (account: KeyRow): ModelAccountRow => ({
  label: account.label,
  email: account.email,
  clerkUserId: account.clerkUserId,
  allowedHosts: account.allowedHosts,
  maxRps: account.maxRps,
  maxDurationS: account.maxDurationS,
  maxConcurrentRuns: account.maxConcurrentRuns,
  maxRequestBytes: account.maxRequestBytes,
  maxWorkflows: account.maxWorkflows,
  maxSecrets: account.maxSecrets,
  staticEgress: account.staticEgress,
  privateReports: account.privateReports,
  createdAt: account.createdAt,
  revokedAt: account.revokedAt,
  keyHint: account.keyHint,
})

const keyRowOf = (row: AccessKeyRow): ModelKeyRow => ({
  accountId: KeyId.make(row.keyId),
  keyHash: row.keyHash,
  keyHint: row.keyHint,
  label: row.label,
  scopes: row.scopes,
  isMain: row.isMain,
  expiresAt: row.expiresAt,
  revokedAt: row.revokedAt,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
})

const after = (column: typeof keys.id | typeof accessKeys.id, id: string | null) =>
  id === null || id === "" ? undefined : gt(column, id)

const accountsPage = (db: Db, id: string | null) =>
  db.select().from(keys).where(after(keys.id, id)).orderBy(asc(keys.id)).limit(ACCOUNTS_PER_PAGE)

const keysPage = (db: Db, id: string | null) =>
  db.select().from(accessKeys).where(after(accessKeys.id, id)).orderBy(asc(accessKeys.id)).limit(ACCOUNTS_PER_PAGE)

/** Ключи счетов одной страницы (не больше ACCOUNTS_PER_PAGE счетов). */
const ownKeys = (db: Db, accountIds: ReadonlyArray<string>) =>
  accountIds.length === 0
    ? Promise.resolve([])
    : db
        .select()
        .from(accessKeys)
        .where(inArray(accessKeys.keyId, [...accountIds]))

/** Счета страницы, чьего пользователя нет в `auth_users`. */
async function withoutUser(db: Db, page: ReadonlyArray<KeyRow>): Promise<Array<string>> {
  const linked = page.flatMap((account) => (account.clerkUserId === null ? [] : [account.clerkUserId]))
  if (linked.length === 0) return []
  const known = new Set(
    (await db.select({ id: authUsers.id }).from(authUsers).where(inArray(authUsers.id, linked))).map((user) => user.id),
  )
  return page
    .filter((account) => account.clerkUserId !== null && !known.has(account.clerkUserId))
    .map((account) => account.id)
}

/** Строка, на которой модель не ответила: её называют оператору, остальные идут дальше. */
type Failure = { readonly id: string; readonly error: string }

/**
 * Сверка, страница после `after`: каждая строка `keys` и `access_keys` против модели; в выводе только расхождения.
 * Пользователя сверяет строка счёта. `users_missing` — счета, чьего пользователя нет в `auth_users`: войти в такой счёт
 * нельзя, человек получил бы второй, пустой.
 */
export async function checkCustomers(d1: D1Database, access: AccessPort, now: number, cursor?: string) {
  const db = dbOf(d1)
  const { stage, id } = cursorOf(cursor)
  const differences: Record<string, ReadonlyArray<string>> = {}
  const unanswered: Array<Failure> = []
  const check = async (rowId: string, call: () => Promise<ReadonlyArray<string>>) => {
    try {
      const found = await call()
      if (found.length > 0) differences[rowId] = found
    } catch (error) {
      unanswered.push({ id: rowId, error: String(error) })
    }
  }
  let ids: Array<string>
  let usersMissing: Array<string> = []
  if (stage === "accounts") {
    const page = await accountsPage(db, id)
    const rows = await ownKeys(
      db,
      page.map((account) => account.id),
    )
    for (const account of page) {
      const own = rows.filter((row) => row.keyId === account.id && row.revokedAt === null)
      await check(account.id, () =>
        access.accountCheck({
          keyId: KeyId.make(account.id),
          row: accountRowOf(account),
          unrevoked: own.length,
          unexpired: own.filter((row) => !isExpired(row.expiresAt, now)).length,
        }),
      )
    }
    ids = page.map((account) => account.id)
    usersMissing = await withoutUser(db, page)
  } else {
    const page = await keysPage(db, id)
    for (const row of page)
      await check(row.id, () => access.keyCheck({ accessKeyId: AccessKeyId.make(row.id), row: keyRowOf(row), at: now }))
    ids = page.map((row) => row.id)
  }
  return { stage, differences, unanswered, users_missing: usersMissing, next: nextOf(stage, ids) }
}

/** Путь исправления: строка счёта и строки его ключей пишутся заново из модели (`RestateAccount`). */
export async function restateCustomer(d1: D1Database, access: AccessPort, keyId: string, now: number) {
  const db = dbOf(d1)
  const [account] = await db.select({ id: keys.id }).from(keys).where(eq(keys.id, keyId)).limit(1)
  if (account === undefined) throw new HttpError(404, "key_not_found", "Key not found.")
  const rows = await db.select({ id: accessKeys.id }).from(accessKeys).where(eq(accessKeys.keyId, keyId))
  const result = await access.send({
    _tag: "RestateAccount",
    keyId: KeyId.make(keyId),
    accessKeyIds: rows.map((row) => AccessKeyId.make(row.id)),
    at: now,
    by: "operator",
  })
  if (result._tag === "Refused") throw new HttpError(409, "not_carried", `The model refused: ${result.reason}.`)
  return { key_id: keyId, keys: rows.length }
}
