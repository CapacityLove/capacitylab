// Публичные ссылки на один прогон без аккаунта: одна активная ссылка на прогон.
import { and, eq, inArray, isNull } from "drizzle-orm"
import { keys, runShares, runs, type Db, type RunRow } from "./db"
import { HttpError, randomToken } from "./http"
import { annotated, type AnnotatedRun } from "./run-notes"
import { specOf } from "./runs"
import { serverMetricsOf } from "./server-metrics"

const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/
const QUERY_CHUNK = 100

/** Чистая проверка формата токена ссылки до запроса в D1: отсекает мусорные пути сразу. */
export const isValidShareToken = (token: string): boolean => SHARE_TOKEN_RE.test(token)

export type RunShareInfo = {
  readonly runId: string
  readonly token: string
  readonly createdAt: number
}

export const shareUrls = (origin: string, token: string) => ({
  url: `${origin}/s/${token}`,
  report_url: `${origin}/s/${token}/report`,
})

/**
 * Включить или заменить публичную ссылку на прогон.
 * Без `rotate` — идемпотентно (при гонке двух запросов оба вернут одну и ту же ссылку).
 * `notes` включает или прячет имя, заметку и отметки прогона; без поля остаётся как было.
 * С `rotate: true` — атомарно заменяет токен, прежний сразу перестаёт работать.
 */
export async function enableShare(
  db: Db,
  run: RunRow,
  now: number,
  options?: { readonly rotate?: boolean; readonly notes?: boolean },
): Promise<RunShareInfo> {
  if (specOf(run).private_reports === true) {
    throw new HttpError(409, "share_not_allowed", "This run keeps reports private and cannot be shared.")
  }
  const token = randomToken(32)
  if (options?.rotate === true) {
    const [row] = await db
      .insert(runShares)
      .values({ runId: run.id, token, createdAt: now, notes: options.notes === true })
      .onConflictDoUpdate({
        target: runShares.runId,
        set: { token, createdAt: now, ...(options.notes === undefined ? {} : { notes: options.notes }) },
      })
      .returning({ runId: runShares.runId, token: runShares.token, createdAt: runShares.createdAt })
    if (row === undefined) throw new HttpError(500, "internal_error", "Could not create share link.")
    return row
  }
  if (options?.notes !== undefined)
    await db.update(runShares).set({ notes: options.notes }).where(eq(runShares.runId, run.id))
  const [, rows] = await db.batch([
    db
      .insert(runShares)
      .values({ runId: run.id, token, createdAt: now, notes: options?.notes === true })
      .onConflictDoNothing({ target: runShares.runId }),
    db
      .select({ runId: runShares.runId, token: runShares.token, createdAt: runShares.createdAt })
      .from(runShares)
      .where(eq(runShares.runId, run.id))
      .limit(1),
  ])
  const row = rows[0]
  if (row === undefined) throw new HttpError(500, "internal_error", "Could not read share link.")
  return row
}

/** Отозвать ссылку на прогон (идемпотентно). */
export async function revokeShare(db: Db, runId: string): Promise<void> {
  await db.delete(runShares).where(eq(runShares.runId, runId))
}

/** Текущая активная ссылка прогона (для панели в кабинете) или null. */
export async function shareOfRun(
  db: Db,
  runId: string,
): Promise<{ readonly token: string; readonly createdAt: number } | null> {
  const [row] = await db
    .select({ token: runShares.token, createdAt: runShares.createdAt })
    .from(runShares)
    .where(eq(runShares.runId, runId))
    .limit(1)
  return row ?? null
}

/** Идентификаторы расшаренных прогонов из списка — без чтения самих токенов. */
export async function sharedRunIds(db: Db, runIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>()
  for (let i = 0; i < runIds.length; i += QUERY_CHUNK) {
    const chunk = runIds.slice(i, i + QUERY_CHUNK)
    const rows = await db.select({ runId: runShares.runId }).from(runShares).where(inArray(runShares.runId, chunk))
    for (const row of rows) out.add(row.runId)
  }
  return out
}

/**
 * Найти прогон по публичному токену ссылки.
 * Имени, заметки и отметок в нём нет, если владелец не включил их у ссылки.
 * Отозванный счёт (`keys.revoked_at IS NOT NULL`) и `private_reports` всегда дают null (единый 404).
 */
export async function findSharedRun(db: Db, token: string): Promise<AnnotatedRun | null> {
  if (!isValidShareToken(token)) return null
  const [row] = await db
    .select({ run: runs, notes: runShares.notes })
    .from(runShares)
    .innerJoin(runs, eq(runShares.runId, runs.id))
    .innerJoin(keys, eq(runs.keyId, keys.id))
    .where(and(eq(runShares.token, token), isNull(keys.revokedAt), isNull(runs.deletedAt)))
    .limit(1)
  if (row === undefined) return null
  if (specOf(row.run).private_reports === true) return null
  return row.notes
    ? annotated(db, row.run)
    : { ...row.run, name: null, note: null, serverMetrics: await serverMetricsOf(db, row.run.id) }
}
