// Сравнение прогона «было → стало»: база (явная, закреплённая или последний сравнимый прогон)
// и разброс p95 по прошлым прогонам; закрепление баз ключа.
import { noiseItemsOf } from "../shared/analysis/regression"
import { and, desc, eq, isNotNull, isNull, lt, lte, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { baselines, runs, type Db, type RunRow } from "./db"
import { HttpError } from "./http"
import { PARTIAL_TAG } from "../shared/run-limits"
import type { RunFlaw } from "../shared/analysis/run-flaw"
import {
  comparableFactsFromSummary,
  comparableFactsOf,
  comparableReason,
  noiseComparable,
  regionKeyOf,
  type Comparability,
} from "../shared/analysis/comparability"
import { measuredView } from "../shared/analysis/measured"
import { differsOf } from "../shared/analysis/previous"
import { p95Maps, snapshotOfBase } from "../shared/analysis/snapshot"
import type { Summary } from "./schema"
import { loadAxisOf } from "./server-metrics"
import { serverMetricChanges } from "../shared/analysis/views/server-metrics"
import type { ServerMetrics } from "../shared/analysis/server-metrics"
import { scenarioKeyOf, summaryOfRun } from "./summary-store"
import {
  SCENARIO_LOST,
  SCENARIO_SAME,
  scenarioDiffOf,
  scenarioOutlineOf,
  type ScenarioDiff,
} from "../shared/analysis/scenario"
import { type PublicRunSpec, specOf, regionOf } from "./runs"
import { runComparisonOf } from "../shared/analysis/views/diff"

/** Сводка со сравнением: база (previousRun) и разброс (noiseOf), если прогон вообще сравним. */
export async function withComparison(
  db: Db,
  bucket: R2Bucket,
  run: RunRow,
  summary: Summary,
  comparable: boolean,
): Promise<Summary> {
  if (!comparable) return summary
  try {
    const previous = await previousRun(db, bucket, run)
    const noise = await noiseOf(db, bucket, run)
    return { ...summary, ...(previous === undefined ? {} : { previous }), ...(noise === undefined ? {} : { noise }) }
  } catch (error) {
    // R2 не отдал прошлые сводки: свой результат важнее сравнения, а сравнить можно потом по запросу.
    if (!(error instanceof HttpError && error.code === "storage_unavailable")) throw error
    console.log(JSON.stringify({ event: "comparison_skipped", run_id: run.id }))
    return summary
  }
}

/** Факты сравнимости прошлого прогона из D1: признаки сводки лежат в колонках, саму сводку читать не нужно. */
export const comparableFactsOfRow = (
  row: Pick<RunRow, "status" | "summaryKey" | "runFlaw" | "sloStopped" | "unsentShare">,
  spec: PublicRunSpec,
) =>
  comparableFactsOf(spec, {
    status: row.status,
    hasSummary: row.summaryKey !== null,
    runFlaw: row.runFlaw,
    sloStopped: row.sloStopped,
    unsentShare: row.unsentShare,
  })

/** Метка прогона части сценария (`run --workflow`); undefined — прогон полный. */
const partialTagOf = (spec: PublicRunSpec): string | undefined => spec.tags?.find((tag) => tag.startsWith(PARTIAL_TAG))

const originsOf = (spec: PublicRunSpec) => [...(spec.target_origins ?? [spec.target_origin])].sort().join(" ")

/**
 * Не-smoke прогоны на тот же первый адрес — в самом запросе, до лимита строк: иначе smoke и прогоны
 * ключа на другие цели вытесняли бы сравнимые из выборки. Точное сравнение адресов и региона — в коде.
 */
export const sameTargetSql = (spec: Pick<PublicRunSpec, "target_origin">) =>
  and(eq(runs.smoke, false), eq(runs.targetOrigin, spec.target_origin))!

/** Прогон, пересекавшийся с другим на тот же хост, сравнивается только с базой, которую клиент назвал сам. */
const overlappedWithoutBaseline = (spec: PublicRunSpec): boolean =>
  spec.overlapped === true && spec.baseline_run_id === undefined

/**
 * С чем сравнить прогон («было → стало»): явно указанный базовый прогон, иначе последний
 * завершённый прогон того же ключа на тот же адрес, по возможности с тем же сценарием LOAD/.
 * Smoke не сравнивается и сам базой не служит.
 */
export async function previousRun(db: Db, bucket: R2Bucket, run: RunRow): Promise<Summary["previous"] | undefined> {
  const spec = specOf(run)
  if (spec.smoke || overlappedWithoutBaseline(spec)) return undefined
  const explicit = spec.baseline_run_id !== undefined
  // Без --baseline: закреплённая база ключа на этот адрес, иначе последний завершённый прогон.
  // Базу закрепляют полным прогоном: части сценария она не годится.
  const [pinnedRow] =
    explicit || partialTagOf(spec) !== undefined
      ? []
      : await db
          .select({ runId: baselines.runId })
          .from(baselines)
          .where(and(eq(baselines.keyId, run.keyId), eq(baselines.target, originsOf(spec))))
          .limit(1)
  const chosenId = explicit ? spec.baseline_run_id! : pinnedRow?.runId !== run.id ? pinnedRow?.runId : undefined
  const query = (id: string | undefined) =>
    db
      .select()
      .from(runs)
      .where(
        id !== undefined
          ? and(eq(runs.id, id), eq(runs.keyId, run.keyId), eq(runs.status, "done"))
          : and(
              eq(runs.keyId, run.keyId),
              eq(runs.status, "done"),
              lt(runs.createdAt, run.createdAt),
              isNotNull(runs.summaryKey),
              // Присланную сводку сервис не измерял: базой она бывает, только если её назвали или закрепили.
              isNull(runs.source),
              sameTargetSql(spec),
            ),
      )
      .orderBy(desc(runs.createdAt))
      .limit(20)
  let rows = await query(chosenId)
  const pinned = !explicit && chosenId !== undefined && rows.length > 0
  // Закреплённой базы уже нет среди завершённых: сравниваем с последним прогоном, как без неё.
  if (!explicit && chosenId !== undefined && rows.length === 0) rows = await query(undefined)
  const current = comparableFactsOf(spec)
  const candidates = rows
    .filter((row) => row.id !== run.id && row.summaryKey !== null)
    .map((row) => {
      const other = specOf(row)
      return { row, spec: other, comparability: comparableReason(current, comparableFactsOfRow(row, other)) }
    })
    .filter(
      (candidate) =>
        explicit ||
        pinned ||
        // Часть сценария (`--workflow`) сравнивается только с прогоном того же набора, полный — только с полным.
        (partialTagOf(candidate.spec) === partialTagOf(spec) &&
          // Без базы: один предикат сравнимости (адрес, регион, smoke, overlapped, runFlaw, slo_stop,
          // доставленная частота). Явную или закреплённую базу клиент выбрал сам, её сравниваем и из
          // другого региона, с пометкой.
          candidate.comparability.comparable),
    )
  // Сначала тот же LOAD/ и то же расписание, потом тот же LOAD/, потом любой: так сравнение честнее.
  const pick =
    candidates.find((candidate) => candidate.comparability.same_scenario && candidate.comparability.same_schedule) ??
    candidates.find((candidate) => candidate.comparability.same_scenario) ??
    candidates[0]
  if (pick === undefined) return undefined
  const summary = await summaryOfRun(bucket, pick.row)
  if (summary === null) return undefined
  return snapshotOf({ row: run, spec }, { ...pick, summary }, { explicit, pinned })
}

type Side = { readonly row: Pick<RunRow, "id" | "createdAt">; readonly spec: PublicRunSpec }

/**
 * Снимок базы для сравнения («было → стало» и выводы между прогонами): признаки сравнимости, числа базы
 * и чем она отличалась по спеке. Один сборщик для приёмки результата и для пары по запросу.
 */
export function snapshotOf(
  current: Side,
  base: Side & { readonly summary: Summary; readonly comparability: Comparability },
  how: { readonly explicit: boolean; readonly pinned: boolean },
): NonNullable<Summary["previous"]> {
  const differs = differsOf(
    { ...(base.spec.tags === undefined ? {} : { tags: base.spec.tags }), createdAt: base.row.createdAt },
    { ...(current.spec.tags === undefined ? {} : { tags: current.spec.tags }), createdAt: current.row.createdAt },
  )
  return snapshotOfBase(
    {
      run_id: base.row.id,
      created_at: new Date(base.row.createdAt).toISOString(),
      ...how,
      ...base.comparability,
      ...(regionKeyOf(base.spec) === regionKeyOf(current.spec) ? {} : { other_region: regionOf(base.spec) }),
      ...(differs === undefined ? {} : { differs }),
      ...(base.summary.pause_factor === undefined ? {} : { pause_factor: base.summary.pause_factor }),
    },
    base.summary,
    current.spec.stop_conditions?.conditions,
  )
}

/**
 * Снимок произвольной базы для пары (`GET /compare/:base/:id`, `/account/compare`): база названа
 * явно, поэтому предикат её не отбрасывает, а его причины попадают в снимок и запрещают выводы.
 */
export function pairSnapshot(run: RunRow, base: RunRow, baseSummary: Summary): NonNullable<Summary["previous"]> {
  const spec = specOf(run)
  const other = specOf(base)
  const found = comparableReason(comparableFactsOf(spec), comparableFactsFromSummary(other, baseSummary, base.status))
  // У пары по запросу фильтр не выбирал и сам прогон: его smoke или пересечение с другим прогоном на цель тоже
  // запрещают выводы (кабинет об этом и предупреждает). При приёмке результата так не делаем: там overlapped-прогон
  // сравнивается с базой, которую клиент назвал сам.
  const own = [
    ...(spec.smoke ? (["smoke"] as const) : []),
    ...(spec.overlapped === true ? (["overlapped"] as const) : []),
  ]
  const comparability = { ...found, reasons: [...new Set([...found.reasons, ...own])] }
  return snapshotOf(
    { row: run, spec },
    { row: base, spec: other, summary: baseSummary, comparability },
    { explicit: true, pinned: false },
  )
}

const NOISE_WINDOW = 5
const NOISE_MIN_RUNS = 3

/** (max − min) / медиана; 0 при нулевой медиане. */
function spreadOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]!
  return median > 0 ? Math.round(((sorted[sorted.length - 1]! - sorted[0]!) / median) * 1000) / 1000 : 0
}

const pinned = alias(runs, "pinned")

/**
 * Разброс p95 по последним (до пяти) сравнимым прогонам: тот же ключ, адрес, LOAD/ и расписание,
 * без обрыва генератора, остановки по SLO и с доставленной частотой (начато ≥ 95 % итераций), а у закреплённой базы — не новее её. У каждого шага и сценария свой; считается, только
 * если он был хотя бы в трёх таких прогонах. Данные — уже сохранённые сводки прошлых прогонов.
 */
export async function noiseOf(db: Db, bucket: R2Bucket, run: RunRow): Promise<Summary["noise"] | undefined> {
  const spec = specOf(run)
  if (spec.smoke || overlappedWithoutBaseline(spec)) return undefined
  // У закреплённой базы разброс считается по прогонам не новее её: иначе каждый проваленный
  // релизный прогон расширял бы допуск гейта, и повтор того же релиза проходил бы сам собой.
  const pinnedAt = db
    .select({ createdAt: pinned.createdAt })
    .from(baselines)
    .innerJoin(pinned, eq(pinned.id, baselines.runId))
    .where(and(eq(baselines.keyId, run.keyId), eq(baselines.target, originsOf(spec))))
  const notAfterPinned = lte(runs.createdAt, sql`coalesce(${pinnedAt}, ${run.createdAt})`)
  const rows = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.keyId, run.keyId),
        eq(runs.status, "done"),
        lt(runs.createdAt, run.createdAt),
        isNotNull(runs.summaryKey),
        isNull(runs.source),
        sameTargetSql(spec),
        notAfterPinned,
      ),
    )
    .orderBy(desc(runs.createdAt))
    .limit(30)
  const current = comparableFactsOf(spec)
  const comparable = rows
    .filter(
      (row) => row.id !== run.id && noiseComparable(comparableReason(current, comparableFactsOfRow(row, specOf(row)))),
    )
    .slice(0, NOISE_WINDOW)
  if (comparable.length < NOISE_MIN_RUNS) return undefined
  const history = (await Promise.all(comparable.map((row) => summaryOfRun(bucket, row)))).filter(
    (summary) => summary !== null,
  )
  if (history.length < NOISE_MIN_RUNS) return undefined
  const byItem = (pick: (summary: Summary) => Record<string, number>) => {
    const values = new Map<string, number[]>()
    for (const summary of history)
      for (const [id, value] of Object.entries(pick(summary))) values.set(id, [...(values.get(id) ?? []), value])
    return Object.fromEntries(
      [...values].filter(([, list]) => list.length >= NOISE_MIN_RUNS).map(([id, list]) => [id, spreadOf(list)]),
    )
  }
  // Поток и голос: разброс считается, только если показатель был во всех прогонах истории.
  const spreadIfAll = (
    key: "first_text" | "tpot" | "reply" | "turn",
    pick: (summary: Summary) => number | undefined,
  ) => {
    const values = history.map(pick)
    return values.every((value): value is number => value !== undefined) ? { [key]: spreadOf(values) } : {}
  }
  return {
    runs: history.length,
    p95: spreadOf(history.map((summary) => measuredView(summary).latency_ms.p95)),
    operations: byItem((summary) => p95Maps(summary).operations_p95 ?? {}),
    workflows: byItem((summary) => p95Maps(summary).workflows_p95 ?? {}),
    items: byItem(noiseItemsOf),
    ...spreadIfAll("first_text", (summary) => (summary.stream?.first_text_ms ?? summary.stream?.first_event_ms)?.p95),
    ...spreadIfAll("tpot", (summary) => summary.stream?.tpot_ms?.p95),
    ...spreadIfAll("reply", (summary) =>
      summary.websocket === undefined || summary.websocket.messages === 0 ? undefined : summary.websocket.reply_ms.p95,
    ),
    ...spreadIfAll("turn", (summary) =>
      summary.voice === undefined || summary.voice.turns === 0 ? undefined : summary.voice.turn_ms.p95,
    ),
  }
}

/**
 * Закрепить завершённый прогон как базу сравнения ключа на его адрес: следующие прогоны без
 * --baseline сравниваются с ним. Smoke, обрыв генератора и незавершённые прогоны не годятся.
 */
export async function pinBaseline(
  db: Db,
  run: RunRow,
  now: number,
): Promise<{ target: string; run_id: string; pinned_at: string }> {
  const spec = specOf(run)
  const flawReasons: Record<RunFlaw, string> = {
    generator_abort: "the generator cut the run short, its results are incomplete",
    setup_failed: "setup failed, no load ran",
    user_setup_failed: "every user gave up in its setup, the run stopped",
    target_stop: "the run stopped itself: the target did not answer or showed a wrong certificate",
    generator_stop: "the generator stopped the run itself, short of its own resources or of its proxy",
    lost_region: "a region sent no result, the load was incomplete",
    no_requests: "the run sent no requests",
  }
  const reason =
    run.status !== "done" || run.summaryKey === null
      ? "the run has not finished successfully"
      : spec.smoke
        ? "a smoke run cannot be a baseline"
        : partialTagOf(spec) !== undefined
          ? "it ran only a part of the scenario (--workflow)"
          : run.runFlaw === null
            ? undefined
            : flawReasons[run.runFlaw as RunFlaw]
  if (reason !== undefined) {
    throw new HttpError(409, "baseline_not_eligible", `This run cannot be pinned as a baseline: ${reason}.`, {
      run_id: run.id,
    })
  }
  const target = originsOf(spec)
  await db
    .insert(baselines)
    .values({ keyId: run.keyId, target, runId: run.id, pinnedAt: now })
    .onConflictDoUpdate({ target: [baselines.keyId, baselines.target], set: { runId: run.id, pinnedAt: now } })
  return { target, run_id: run.id, pinned_at: new Date(now).toISOString() }
}

/** Закреплённые базы ключа: адрес → прогон. */
export async function baselinesOf(
  db: Db,
  keyId: string,
): Promise<Array<{ target: string; run_id: string; pinned_at: string }>> {
  const rows = await db.select().from(baselines).where(eq(baselines.keyId, keyId))
  return rows.map((row) => ({ target: row.target, run_id: row.runId, pinned_at: new Date(row.pinnedAt).toISOString() }))
}

/** Что в сценарии другое; без очерка одного из прогонов — только то, что он другой. */
export async function scenarioDiffOfRuns(bucket: R2Bucket, base: RunRow, run: RunRow): Promise<ScenarioDiff> {
  if (specOf(base).digest === specOf(run).digest) return SCENARIO_SAME
  const outline = async (row: RunRow) =>
    scenarioOutlineOf(await bucket.get(scenarioKeyOf(row)).then((object) => object?.json()))
  const [before, after] = await Promise.all([outline(base), outline(run)]).catch(() => [undefined, undefined])
  return before === undefined || after === undefined ? SCENARIO_LOST : scenarioDiffOf(before, after)
}

const unfinished = (run: RunRow) => run.status === "starting" || run.status === "running"

/**
 * Выводы между двумя закрытыми прогонами ключа для API (`GET /compare/:base/:id`): снимок базы строится тем же
 * сборщиком, что и при приёмке результата. Принадлежность ключу уже проверена.
 */
export async function comparisonOf(
  bucket: R2Bucket,
  base: RunRow,
  run: RunRow,
  [baseMetrics, metrics]: ReadonlyArray<ServerMetrics | undefined> = [],
) {
  for (const row of [base, run]) {
    if (unfinished(row))
      throw new HttpError(409, "run_not_finished", `Run ${row.id} is still going: compare it once it has finished.`, {
        run_id: row.id,
      })
  }
  const [summary, baseSummary, scenario_diff] = await Promise.all([
    summaryOfRun(bucket, run),
    summaryOfRun(bucket, base),
    scenarioDiffOfRuns(bucket, base, run),
  ])
  if (summary === null || baseSummary === null) {
    throw new HttpError(409, "summary_not_available", "One of the runs has no result to compare.", {
      run_id: summary === null ? run.id : base.id,
    })
  }
  const previous = pairSnapshot(run, base, baseSummary)
  const comparison = runComparisonOf({ ...summary, previous }, { conditions: specOf(run).stop_conditions?.conditions })!
  return {
    run_id: run.id,
    base_run_id: base.id,
    previous,
    factors: comparison.factors,
    findings: comparison.findings,
    unchanged: comparison.unchanged,
    ...metricChangesOf({ run: base, summary: baseSummary, metrics: baseMetrics }, { run, summary, metrics }),
    scenario_diff,
  }
}

type Measured = { readonly run: RunRow; readonly summary: Summary; readonly metrics: ServerMetrics | undefined }

/** Медианы показателей серверов на ступенях с одной частотой. */
export function metricChangesOf(
  base: Measured,
  run: Measured,
): { readonly server_metrics?: ReturnType<typeof serverMetricChanges> } {
  const [before, after] = [loadAxisOf(base.run, base.summary), loadAxisOf(run.run, run.summary)]
  if (base.metrics === undefined || run.metrics === undefined || before === undefined || after === undefined) return {}
  const changes = serverMetricChanges({ metrics: base.metrics, ...before }, { metrics: run.metrics, ...after })
  return changes.length === 0 ? {} : { server_metrics: changes }
}
