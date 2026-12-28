// Операторская история прогонов: единый comparableReason, дефолт comparable && same_scenario,
// keyset-курсор (created_at, id) DESC. Подсчёт и фильтрация идут по лёгким строкам (spec, статус и
// денормализованные колонки), полный summary читается только для строк страницы.
import { and, desc, eq, ne } from "drizzle-orm"
import { chargedRun, runs, type Db, type RunRow } from "./db"
import { comparableReason, originsKeyOf } from "../shared/analysis/comparability"
import { comparableFactsOfRow } from "./comparison"
import { readSummary } from "./summary-store"
import { specOf, type PublicRunSpec } from "./runs"
import { verdictOf } from "../shared/analysis/views/verdict"
import { heldTargetRps } from "../shared/analysis/report"

export type HistoryQuery = {
  readonly limit: number
  readonly cursor?: string
  readonly includeOtherScenarios: boolean
  readonly includeIncomparable: boolean
}

export type HistoryRow = Record<string, unknown>

export type HistoryResult = {
  readonly runs: HistoryRow[]
  readonly total: number
  readonly comparable_total: number
  readonly next_cursor: string | null
}

const encodeCursor = (createdAt: number, id: string): string =>
  btoa(JSON.stringify({ created_at: createdAt, id }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")

export function decodeCursor(raw: string): { createdAt: number; id: string } | undefined {
  try {
    const normalized = raw.replaceAll("-", "+").replaceAll("_", "/")
    const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4))
    const parsed = JSON.parse(atob(normalized + pad)) as unknown
    if (typeof parsed !== "object" || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    if (
      typeof record["created_at"] !== "number" ||
      !Number.isFinite(record["created_at"]) ||
      typeof record["id"] !== "string"
    )
      return undefined
    return { createdAt: record["created_at"], id: record["id"] }
  } catch {
    return undefined
  }
}

const iso = (ms: number): string => new Date(ms).toISOString()

function regionList(spec: PublicRunSpec): string[] {
  return spec.regions === undefined
    ? spec.region === undefined
      ? []
      : [spec.region]
    : spec.regions.map((part) => part.region)
}

async function enrichedHistory(db: Db, run: RunRow) {
  const currentSpec = specOf(run)
  const currentFacts = comparableFactsOfRow(run, currentSpec)

  // Только лёгкие колонки: тело summary не читается для всех прогонов, только для страницы ниже.
  const lightweight = await db
    .select({
      id: runs.id,
      keyId: runs.keyId,
      createdAt: runs.createdAt,
      status: runs.status,
      spec: runs.spec,
      t0Ms: runs.t0Ms,
      overlapped: runs.overlapped,
      runFlaw: runs.runFlaw,
      sloStopped: runs.sloStopped,
      unsentShare: runs.unsentShare,
      summaryKey: runs.summaryKey,
    })
    .from(runs)
    .where(and(eq(runs.keyId, run.keyId), ne(runs.id, run.id), chargedRun))
    .orderBy(desc(runs.createdAt), desc(runs.id))

  return lightweight.map((row) => {
    const spec = specOf(row)
    return { row, spec, comparability: comparableReason(currentFacts, comparableFactsOfRow(row, spec)) }
  })
}

/** Только число сравнимых прогонов того же сценария (для досье) без чтения summary строк страницы. */
export async function comparableTotalOf(db: Db, run: RunRow): Promise<number> {
  const enriched = await enrichedHistory(db, run)
  return enriched.filter((item) => item.comparability.comparable && item.comparability.same_scenario).length
}

/** История прогона для операторского слоя (admin endpoint и CLI). */
export async function historyOf(db: Db, bucket: R2Bucket, run: RunRow, query: HistoryQuery): Promise<HistoryResult> {
  const cursor = query.cursor === undefined || query.cursor === "" ? undefined : decodeCursor(query.cursor)
  const enriched = await enrichedHistory(db, run)
  const comparableTotal = enriched.filter(
    (item) => item.comparability.comparable && item.comparability.same_scenario,
  ).length
  const matched = enriched.filter((item) => {
    const comp = item.comparability
    if (comp.comparable) return comp.same_scenario || query.includeOtherScenarios
    return query.includeIncomparable
  })
  const afterCursor =
    cursor === undefined
      ? matched
      : matched.filter(
          (item) =>
            item.row.createdAt < cursor.createdAt ||
            (item.row.createdAt === cursor.createdAt && item.row.id < cursor.id),
        )
  const page = afterCursor.slice(0, query.limit)
  const hasMore = afterCursor.length > page.length
  const last = page.at(-1)
  const nextCursor = hasMore && last !== undefined ? encodeCursor(last.row.createdAt, last.row.id) : null

  // Приватным строкам метрики не положены: их сводки не читаются. Лишние запросы сверх шести Worker ставит в очередь.
  const summaries = await Promise.all(
    page.map(({ row, spec }) =>
      spec.private_reports === true ? Promise.resolve(null) : readSummary(bucket, row, row.id),
    ),
  )

  const rows: HistoryRow[] = page.map(({ row, spec, comparability }, index) => {
    const summary = summaries[index]!
    const held = summary === null ? undefined : heldTargetRps(summary, spec.stop_conditions?.conditions)
    const metrics =
      summary === null
        ? null
        : {
            requests: summary.requests,
            samples: summary.requests,
            failed_rate: {
              value: summary.failed_rate,
              unit: "share",
              samples: summary.requests,
              denominator: summary.requests,
            },
            latency_ms: {
              scope: "run",
              unit: "milliseconds",
              samples: summary.requests,
              precision: summary.precision,
              p50_ms: summary.latency_ms.med,
              p95_ms: summary.latency_ms.p95,
              p99_ms: summary.latency_ms.p99,
            },
            business_operations: summary.business_operations ?? null,
            duration_s: summary.duration_s,
          }
    return {
      run_id: row.id,
      key_id: row.keyId,
      created_at: iso(row.createdAt),
      status: row.status,
      title: spec.title ?? null,
      tags: spec.tags ?? [],
      profile: spec.workflows ?? [],
      regions: regionList(spec),
      target_origins: originsKeyOf(spec),
      digest: spec.digest,
      verdict: summary === null ? null : verdictOf(summary, spec.stop_conditions?.conditions),
      ...(held === undefined ? {} : { held_rps: held }),
      comparable: comparability.comparable,
      same_scenario: comparability.same_scenario,
      same_schedule: comparability.same_schedule,
      reasons: comparability.reasons,
      metrics,
    }
  })

  return {
    runs: rows,
    total: matched.length,
    comparable_total: comparableTotal,
    next_cursor: nextCursor,
  }
}
