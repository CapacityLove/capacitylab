import { and, eq, getTableColumns, is, isNotNull, isNull, or, SQL, sql } from "drizzle-orm"
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core"
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1"
import * as schema from "./schema"
import type { RunRow } from "./schema"

export type Db = DrizzleD1Database<typeof schema>

export const dbOf = (d1: D1Database): Db => drizzle(d1, { schema })

export * from "./schema"

/** Статусы идущего прогона: он занимает слот и rps ключа, хост и регион агента. */
export const ACTIVE_RUN_STATUSES = ["starting", "running"] as const
/** Прогон, а не резерв: модель счёта списала его цену. Удалённый клиентом тоже не в счёт. Списки и отчёты показывают только такие. */
export const chargedRun = and(isNotNull(schema.runs.chargedAt), isNull(schema.runs.deletedAt))
/**
 * `ref` строки возврата прогона, который пишет модель: `refund:<run_id>`. Строку ищут по нему, а не по ключу и не по
 * `run_id`: прогон могли перенести на другой ключ, а у старых возвратов бывают другие `ref` с тем же `run_id`.
 */
export const refundRefOf = (runId: SQLiteColumn): SQL<string> => sql<string>`'refund:' || ${runId}`
/**
 * Строка журнала — возврат прогона `runId`: `refund:<run_id>` модели или возврат прежнего кода с тем же `run_id` и
 * другим `ref` (`slo-stop:`, `unused:` — до перехода на `refund:`). Только для «есть ли возврат»: сумму сравнивают по `ref`.
 */
export const refundRowOf = (
  row: { kind: SQLiteColumn; ref: SQLiteColumn; runId: SQLiteColumn },
  runId: SQLiteColumn | string,
): SQL =>
  and(
    eq(row.kind, "refund"),
    typeof runId === "string"
      ? or(eq(row.ref, `refund:${runId}`), eq(row.runId, runId))
      : or(eq(row.ref, refundRefOf(runId)), eq(row.runId, runId)),
  )!
export const isActiveRun = (status: RunRow["status"]): boolean => status === "starting" || status === "running"

/**
 * Поля `insert(table).select(...)` — условной вставки (INSERT … SELECT … WHERE) построителем: drizzle требует все
 * колонки таблицы в её порядке. Значения строки идут параметрами через кодировщик колонки (или готовым SQL),
 * остальным колонкам — их default или NULL.
 */
export function rowFields<T extends SQLiteTable>(
  table: T,
  row: { readonly [K in keyof T["$inferInsert"]]?: T["$inferInsert"][K] | SQL },
): { [K in keyof T["_"]["columns"]]: SQL.Aliased } {
  const fields: Record<string, SQL.Aliased> = {}
  for (const [key, column] of Object.entries(getTableColumns(table))) {
    const value: unknown =
      key in row ? (row as Record<string, unknown>)[key] : column.hasDefault ? column.default : null
    const expression = is(value, SQL)
      ? value
      : value === null || value === undefined
        ? sql`null`
        : sql`${sql.param(value, column)}`
    fields[key] = expression.as(column.name)
  }
  return fields as { [K in keyof T["_"]["columns"]]: SQL.Aliased }
}
