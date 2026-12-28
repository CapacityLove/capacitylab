// `GET /trends`: прогоны одного хоста, сценария и профиля по времени и место, где ряд сдвинулся.
import { and, desc, eq, isNotNull, isNull, notInArray, type SQL } from "drizzle-orm"
import { shiftOf, SHIFT_MIN_POINTS } from "../shared/analysis/shift"
import { type Trend, type TrendMetric, trendValue } from "../shared/analysis/trend"
import { comparableFactsOf, comparableReason } from "../shared/analysis/comparability"
import { comparableFactsOfRow, sameTargetSql } from "./comparison"
import { ACTIVE_RUN_STATUSES, baselines, chargedRun, runs, type Db, type RunRow } from "./db"
import { specOf } from "./runs"
import { summaryOfRun } from "./summary-store"

/** Одновременных чтений R2: Worker держит не больше шести соединений. */
const READS = 6

type Query = Readonly<{
  metric: TrendMetric
  step: string | undefined
  profile: string | undefined
  limit: number
  where: readonly (SQL | undefined)[]
}>

export async function trendOf(bucket: R2Bucket, db: Db, keyId: string, query: Query): Promise<Trend> {
  const { metric, step, limit } = query
  const finished = and(
    eq(runs.keyId, keyId),
    chargedRun,
    notInArray(runs.status, [...ACTIVE_RUN_STATUSES]),
    ...query.where,
  )
  // Ряд задаёт последний настоящий прогон: проба и неудача серией не управляют.
  const [latest] = await db
    .select()
    .from(runs)
    .where(and(finished, eq(runs.status, "done"), eq(runs.smoke, false)))
    // Прогон на своей машине ряд облачных не меняет: он задаёт ряд, когда облачных нет.
    .orderBy(isNotNull(runs.source), desc(runs.createdAt), desc(runs.id))
    .limit(1)
  if (latest === undefined) return { metric, points: [], noise: null, needed: SHIFT_MIN_POINTS }
  const spec = specOf(latest)
  const facts = comparableFactsOf(spec)
  const newest = await db
    .select()
    .from(runs)
    .where(
      and(
        finished,
        eq(runs.smoke, false),
        sameTargetSql(spec),
        query.profile === undefined
          ? latest.profile === null
            ? isNull(runs.profile)
            : eq(runs.profile, latest.profile)
          : undefined,
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(limit)
  const rows = newest.reverse()
  const operation = operationIdOf(spec.operations, step)
  const pinned = new Set(
    (await db.select({ runId: baselines.runId }).from(baselines).where(eq(baselines.keyId, keyId))).map(
      ({ runId }) => runId,
    ),
  )
  const values = await valuesOf(bucket, rows, metric, operation)
  const points = rows.map((row, index) => {
    const reason = reasonOf(facts, row, values[index]!)
    return {
      run_id: row.id,
      at: new Date(row.createdAt).toISOString(),
      value: values[index]!,
      comparable: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      tags: [...(specOf(row).tags ?? [])],
      baseline: pinned.has(row.id),
    }
  })
  const series = points.flatMap(({ comparable, value, run_id }) =>
    comparable && value !== null ? [{ value, run_id }] : [],
  )
  const found = shiftOf(series.map(({ value }) => value))
  return {
    metric,
    points,
    noise: found?.noise ?? null,
    needed: SHIFT_MIN_POINTS,
    ...(found?.shift === undefined
      ? {}
      : { shift: { run_id: series[found.shift.index]!.run_id, before: found.shift.before, after: found.shift.after } }),
  }
}

/** Шаг называют id операции или её именем из отчёта. */
const operationIdOf = (
  operations: ReturnType<typeof specOf>["operations"],
  step: string | undefined,
): string | undefined => operations?.find(({ id, name }) => id === step || name === step)?.id ?? step

/** p95 и доля ошибок всего прогона лежат в его строке; остальное — в сводках. */
async function valuesOf(
  bucket: R2Bucket,
  rows: readonly RunRow[],
  metric: TrendMetric,
  operation: string | undefined,
): Promise<(number | null)[]> {
  if (operation === undefined && metric === "p95") return rows.map((row) => row.p95Ms)
  if (operation === undefined && metric === "errors") return rows.map((row) => row.failedRate)
  const values: (number | null)[] = []
  for (let from = 0; from < rows.length; from += READS)
    values.push(
      ...(await Promise.all(
        rows.slice(from, from + READS).map(async (row) => {
          const summary = await summaryOfRun(bucket, row)
          return summary === null
            ? null
            : trendValue(summary, metric, operation, specOf(row).stop_conditions?.conditions)
        }),
      )),
    )
  return values
}

/** Почему точка не в ряду: первая причина правил сравнения или другой сценарий. */
function reasonOf(facts: ReturnType<typeof comparableFactsOf>, row: RunRow, value: number | null): string | undefined {
  const { reasons, same_scenario, same_schedule } = comparableReason(facts, comparableFactsOfRow(row, specOf(row)))
  // Закрытый отчёт прячет прогон от чужих сравнений, а не от хозяина.
  const [first] = reasons.filter((reason) => reason !== "private_reports")
  if (first !== undefined) return first
  if (!same_scenario) return "other_scenario"
  if (!same_schedule) return "other_schedule"
  return value === null ? "no_value" : undefined
}
