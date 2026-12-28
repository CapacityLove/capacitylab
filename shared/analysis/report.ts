// Static HTML report, in English: used by the Worker (R2) and the CLI (--report).
// Plain TypeScript with no dependency on Drizzle, Node or Cloudflare Workers.
import { type ApdexTarget, apdexLines } from "./apdex.js"
import { controlText } from "./control-text"
import { failedSetup, setupNotes, setupPlace } from "./setups"
import { type Selected, shownPart } from "./selection"
import { limitBreach } from "./limits.js"
import { checkLimitName, checkLimits, metricLimits, percentileName } from "../load-plan.js"
import { type ClientInfo, passportRows } from "./client-info.js"
import { escapeHtml, markTime, notesHtml, type RunMark } from "./note.js"
import { unsentIterations } from "./run-flaw.js"
import { generatorStopText, overloadText, retransmitText } from "./self-check.js"
import { STAGE_OUTCOME_EN, searchAnswer, searchDecisionLines, searchRangeText } from "./search-answer.js"
import {
  budgetText,
  stoppedText,
  detectSoakDrift,
  findLimitingStep,
  MAX_HEALTHY_FAILED_RATE,
  stageDeliveredEnough,
  stageDeliveredRate,
  stageElapsed,
  stageHealthy,
  stageLevel,
  stagePlannedIterations,
  stageRan,
} from "./stages.js"
import {
  analyzeStaircase,
  type HeldInput,
  heldTargetRps,
  heldIsLowerBound,
  lastHeldStage,
  topStageUnjudged,
} from "./staircase.js"
import { analyzeStreams, diagnoseStreams, streamFindings, MIN_STREAMS_PER_STAGE } from "./streams.js"
import {
  cacheName,
  loadReason,
  outputLimitText,
  reasonHint,
  addressesText,
  dnsText,
  overridesText,
  generatorErrorsText,
  auxiliaryText,
  browserCacheText,
  preflightText,
  pageResourcesText,
  compressionText,
  connectionText,
  httpVersionsText,
  graphqlText,
  mcpText,
  grpcText,
  resentText,
  unevenAddresses,
  unevenAddressesText,
  otlpLines,
  TRANSPORT_HINTS_EN,
  errorTextLines,
  transportText,
} from "./texts.js"
import {
  adaptiveHoldNote,
  breachedOf,
  DEFAULT_ERRORS_LABEL,
  defaultErrorsOf,
  stageVerdicts,
  type SharedStageSummary,
  type SharedStepCacheHits,
  type SharedStepFailures,
  type SharedStopConditions,
  type SharedSummary,
} from "./verdict.js"
import { renderExamples, runLogsLink } from "./examples.js"
import { renderWaterfall } from "./waterfall.js"
import { renderTape, type RunJournal } from "./run-journal.js"
import { measurementNotes, renderNotes } from "./notes.js"
import { warnedConditions } from "./verdict-file.js"
import type { ServerMetrics } from "./server-metrics.js"
import { renderServerMetrics } from "./views/server-metrics.js"
import { LOAD_CHARTS_CSS, renderDistributions, renderLatencyVsLoad } from "./views/load-charts.js"
import {
  analyzeWebsockets,
  websocketFindings,
  slotsPerIteration,
  namedSessionsTexts,
  websocketCounters,
  MIN_SESSIONS_PER_STAGE,
} from "./websockets.js"
import { type TimesView, timesTable } from "./views/percentile-table.js"
import { renderChecks, renderFailureExamples, renderOutputMisses } from "./checks.js"
import { DIFF_BLOCK_CSS, summaryDiffHtml } from "./views/diff-block.js"
import { jsonReader, looseObjectReader } from "../json-readers.js"
import {
  addHistograms,
  downscale,
  histogramCountAtMost,
  histogramQuantile,
  histogramTotal,
  subtractHistograms,
  type Histogram,
} from "./histogram.js"
import { compareDistributions } from "./analytics.js"
import { foldShapes } from "./shapes.js"
import { measuredStages, measuredView } from "./measured.js"
import {
  RATE_CAPPED_TEXT,
  lostRegionText,
  machineLine,
  closeCodesText,
  connectionLines,
  measuredLine,
  metricText,
  outcomeLines,
  endLines,
  userSetupLines,
  visitorLines,
  dataLines,
  naughtyLines,
  skewLines,
  captureLines,
  detailLines,
  sampleFileLines,
  gatherLines,
  helperLines,
  requestRateLine,
  deliveryLines,
  directCallLines,
  storeLines,
  proxyLines,
  targetAddressLines,
  throttleLines,
  limitLines,
  simulatedLines,
  rateCapped,
  reducedLine,
  trafficLine,
  unmeasuredLine,
  warningLines,
} from "./run-notes.js"
import { tokenUsageText } from "./token-usage.js"
import { selectInsights, triggeredInsightsOf } from "./views/insights.js"
import { insightLineEn } from "./views/insight-text.js"
import {
  StoredSummary,
  type Certificate,
  type MetricCell,
  type SearchSummary,
  type TimelinePoint,
  type TlsHandshakes,
  type TokenUsage,
} from "./summary.js"
import { DEFAULT_REGION } from "../run-limits.js"

export { heldIsLowerBound, heldTargetRps, loadReason, stageElapsed, stageHealthy }

export type ReportWorkflowInfo = {
  readonly id: string
  readonly name: string
  readonly steps: number
  readonly background?: true
}

export type ReportPublicSpec = {
  readonly target_origin: string
  readonly target_origins?: ReadonlyArray<string>
  readonly digest: string
  readonly workflows: ReadonlyArray<ReportWorkflowInfo>
  readonly rps: number
  readonly duration_s: number
  readonly planned_iterations: number
  readonly smoke: boolean
  readonly region?: string
  readonly regions?: ReadonlyArray<{ readonly region: string; readonly weight: number }>
  /** Медиа разнесено на столько машин одного региона (media-machines). */
  readonly machines?: number
  readonly stop_conditions?: SharedStopConditions
  readonly apdex?: ApdexTarget
  readonly tags?: ReadonlyArray<string>
  readonly closed?: { readonly users: number; readonly max_rate?: number }
  readonly overlapped?: true
  readonly client?: ClientInfo
  readonly local?: true
  /** Сводку прислал клиент со своей машины: сервис её не измерял. */
  readonly source?: "own_machine"
  readonly machine?: { readonly cpus?: number | undefined; readonly memory_mb?: number | undefined }
  readonly engine?: { readonly name: string; readonly version: string }
}

export type ReportRunInput = {
  readonly id: string
  readonly status: "starting" | "running" | "done" | "failed" | "stopped"
  readonly error: string | null
  readonly price: number
  readonly refunded: number
  readonly createdAt: number
  /** Начало нагрузки, мс: без него времени суток в отчёте нет. */
  readonly startedAt?: number
  readonly spec: string
  readonly summary: string | null
  /** Имя, заметка и отметки: их пишет клиент (shared/analysis/note.ts). */
  readonly name?: string | null
  readonly note?: string | null
  readonly marks?: ReadonlyArray<RunMark>
  /** Лента событий: хранится отдельно от сводки. */
  readonly journal?: RunJournal | undefined
  readonly serverMetrics?: ServerMetrics | undefined
  /** Общий старт машин, мс: от него ось показателей серверов; нет — `started_at` сводки. */
  readonly loadStartedAt?: number | null
}

const ms = (value: number) => `${value.toFixed(value < 10 ? 2 : 0)} ms`

/** Стоимость из micro-USD: $ + 6 знаков после запятой, хвостовые нули обрезаны, минимум 2 знака. */
export function formatCostMicros(micros: number): string {
  const [whole = "0", fracRaw = "000000"] = (micros / 1_000_000).toFixed(6).split(".")
  const trimmed = fracRaw.replace(/0+$/u, "")
  return `$${whole}.${trimmed.padEnd(2, "0")}`
}

type StreamExtra = {
  readonly requests?: number
  readonly itl_ms?: { readonly med: number; readonly p95: number; readonly p99: number }
  readonly tpot_ms?: { readonly med: number; readonly p95: number; readonly p99: number }
  readonly no_tpot?: number
  readonly finish?: Readonly<Record<string, number>>
  readonly cost_micros?: number
  readonly priced_streams?: number
  readonly no_cost?: number
  readonly usage?: TokenUsage
}

/** Дополнительные поля stream (llm-inference-metrics) одной строкой для muted-строк отчёта. */
function streamExtraText(stream: StreamExtra): string {
  const parts: string[] = []
  if (stream.itl_ms !== undefined) {
    parts.push(`ITL p50 ${ms(stream.itl_ms.med)}, p95 ${ms(stream.itl_ms.p95)}, p99 ${ms(stream.itl_ms.p99)}`)
  }
  if (stream.tpot_ms !== undefined) {
    const noTpot = (stream.no_tpot ?? 0) > 0 ? ` (${stream.no_tpot} without TPOT)` : ""
    parts.push(
      `TPOT p50 ${ms(stream.tpot_ms.med)}/token, p95 ${ms(stream.tpot_ms.p95)}/token, p99 ${ms(stream.tpot_ms.p99)}/token${noTpot}`,
    )
  } else if ((stream.no_tpot ?? 0) > 0) {
    parts.push(`${stream.no_tpot} without TPOT`)
  }
  const finish = Object.entries(stream.finish ?? {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  if (finish.length > 0) parts.push(`finish ${finish.map(([key, count]) => `${key} ×${count}`).join(", ")}`)
  if (stream.cost_micros !== undefined) {
    const priced = stream.priced_streams ?? 0
    const noCost = (stream.no_cost ?? 0) > 0 ? `, ${stream.no_cost} without usage` : ""
    parts.push(
      `estimated cost ${formatCostMicros(stream.cost_micros)} (from provider usage and LOAD/ prices; ${priced} priced${noCost})`,
    )
  }
  if (stream.usage !== undefined) parts.push(...tokenUsageText(stream.usage, stream.requests ?? 0))
  return parts.join("; ")
}

/**
 * Отдельный HTML-отчёт (`--report`): файл живёт у клиента на диске, поэтому дизайн-система кабинета
 * (public/ui.css) встраивается текстом — его передаёт CLI (`designCss`). Свои стили — только блока сравнения.
 */
const page = (title: string, body: string, designCss: string, head = "", script = "") => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">${head}<title>${escapeHtml(title)} · CapacityLab</title>
<style>
${designCss}
${DIFF_BLOCK_CSS}
</style></head><body><main>${body}</main>${
  script === ""
    ? ""
    : `<script>
${script}</script>`
}</body></html>`

const rate = (value: number) => (value >= 10 ? value.toFixed(0) : String(Number(value.toFixed(2))))

type Conditions = SharedStopConditions["conditions"] | undefined

type VerdictSummary = HeldInput<SharedStageSummary> &
  Partial<Pick<SharedSummary, "failures" | "operations" | "search" | "slo_stop">>

/**
 * The staircase verdict: the last stage the target held before the first one it did not (`analyzeStaircase`: errors,
 * the delivered rate and the run's SLO), or the stage where the run stopped on its SLO.
 */
export function capacityVerdict(summary: VerdictSummary, conditions: Conditions): string {
  const stages = summary.stages ?? []
  // A search's stages do not climb in order: its own answer is the verdict.
  if (summary.search !== undefined)
    return escapeHtml(
      `Capacity search: ${searchAnswer(summary.search, { stages, ...(conditions ? { conditions } : {}) })}`,
    )
  const { heldStages, held, breaker, transientDips, knee } = analyzeStaircase(summary, conditions)
  const at = (stage: SharedStageSummary) => `${escapeHtml(stage.id)} (up to ${stageLevel(stage, false)})`
  const met = (stage: SharedStageSummary) =>
    `up to ${stageLevel(stage, false)} (stage ${escapeHtml(stage.id)}, p95 ${ms(stage.latency_ms.p95)})`

  const stop = summary.slo_stop
  if (stop !== undefined) {
    const breached = stop.breached.map(escapeHtml).join("; ")
    const stopped = stages.find((stage) => stage.id === stop.stage_id)
    if (stopped === undefined) return `The run stopped on its SLO: ${breached}.`
    if (stopped === measuredStages(stages)[0])
      return `The first stage (${escapeHtml(stopped.id)}, up to ${stageLevel(stopped, false)}) broke the SLO: ${breached}. Start lower.`
    // Not just the previous stage: the ramp to the rate where the run stopped does not count as the limit.
    return held === undefined
      ? `No stage before the stop held. At stage ${at(stopped)} the run stopped on its SLO: ${breached}. Start lower.`
      : `The target met the SLO ${met(held)}. At stage ${at(stopped)} the run stopped on its SLO: ${breached}.`
  }

  const elapsed = stageElapsed(stages, summary.duration_s)
  const ran = stages.filter((stage, index) => stageRan(elapsed[index]!) && stage.measure !== false)
  if (ran.length === 0) return "No stage ran long enough to judge."
  const notes: string[] = []
  if (transientDips.length > 0) {
    notes.push(`a one-off spike at ${transientDips.map((s) => escapeHtml(s.id)).join(", ")} (the next stage held)`)
  }
  if (knee !== undefined) {
    notes.push(
      `latency knee at ${escapeHtml(knee.at.id)} (${stageLevel(knee.at, false)}): p95 grew ${knee.ratio.toFixed(1)}× (${ms(knee.base)} → ${ms(knee.at.latency_ms.p95)})`,
    )
  }
  if (breaker === undefined) {
    const last = held ?? ran.at(-1)!
    const notRun = measuredStages(stages).length - ran.length
    const met = stageVerdicts(summary, conditions).rows.filter((row) => heldStages.includes(row.stage))
    const within =
      met.length > 0 && met.every((row) => row.outcome === "pass" && row.conditions.length > 0)
        ? "within the SLO, "
        : ""
    if (topStageUnjudged(summary, conditions)) {
      const base = `No stage broke, but the run has too little data to say that ${at(last)} meets the SLO: run it longer at this rate.`
      return notes.length > 0 ? `${base} Note: ${notes.join("; ")}.` : base
    }
    const base =
      notRun > 0
        ? `Every stage that ran held, up to ${stageLevel(last, false)}, but the run ended early: ${notRun} stage${notRun === 1 ? "" : "s"} did not run.`
        : `Every stage held: ${within}under 1% errors and the planned rate delivered up to ${stageLevel(last, false)}. No limit was reached. If this is the load you need (the expected peak plus headroom), the target meets it: confirm with a long run at this rate. To find the headroom above it, run again with a higher last stage.`
    return notes.length > 0 ? `${base} Note: ${notes.join("; ")}.` : base
  }
  const bad = breaker.stage
  // Доля ошибок уже названа ниже: порог по умолчанию её не повторяет, он — в таблице ступеней.
  const breached =
    breaker.verdict === undefined
      ? []
      : breachedOf({ conditions: breaker.verdict.conditions.filter((c) => c.label !== DEFAULT_ERRORS_LABEL) })
  const why = [
    bad.failed_rate >= MAX_HEALTHY_FAILED_RATE ? `${(bad.failed_rate * 100).toFixed(1)}% errors` : "",
    !stageDeliveredEnough(bad, breaker.elapsed)
      ? `${Math.round((bad.business_operations / Math.max(1e-9, stagePlannedIterations(bad, breaker.elapsed))) * 100)}% of planned iterations started`
      : "",
    breached.length === 0 ? "" : `the SLO failed: ${breached.map(escapeHtml).join("; ")}`,
  ]
    .filter(Boolean)
    .join(", ")
  const limitStep = findLimitingStep(summary)
  const limiterNote =
    limitStep !== undefined
      ? ` Limiting step: <code>${escapeHtml(limitStep.method)} ${escapeHtml(limitStep.path)}</code> (${escapeHtml(limitStep.operation)}, ${escapeHtml(limitStep.detail)}).`
      : ""
  if (held === undefined && bad !== ran[0])
    return `No rate held: stage ${at(bad)} had ${why}, which disproves the stages before it. Start lower.${limiterNote}`
  if (held === undefined)
    return `The first stage (${escapeHtml(bad.id)}, up to ${stageLevel(bad, false)}) did not hold: ${why}. Start lower.${limiterNote}`
  const extra = notes.length > 0 ? ` (${notes.join("; ")}).` : ""
  const verb = breaker.by === "slo" ? "met the SLO" : "held"
  return `The target ${verb} ${met(held)}. At stage ${at(bad)}: ${why}.${extra}${limiterNote}`
}

/** A before → after change, marked better, worse or about the same (< 5%). */
function delta(before: number, after: number, lowerIsBetter: boolean): string {
  if (before <= 0) return "—"
  const percent = ((after - before) / before) * 100
  if (Math.abs(percent) < 5) return `≈ (${percent >= 0 ? "+" : "−"}${Math.abs(percent).toFixed(0)}%)`
  const better = lowerIsBetter ? percent < 0 : percent > 0
  return `<span class="${better ? "better" : "worse"}">${percent > 0 ? "+" : "−"}${Math.abs(percent).toFixed(0)}%</span>`
}

/** The before → after section: which run it compares with, whether that is fair, and what changed. */
export function renderComparison(whole: SharedSummary, conditions: Conditions): string {
  const summary = measuredView(whole)
  const previous = summary.previous
  if (previous === undefined) return ""
  const heldNow = heldTargetRps(summary, conditions)
  const row = (name: string, before: string, after: string, change: string) =>
    `<tr><td>${name}</td><td>${before}</td><td>${after}</td><td>${change}</td></tr>`
  // A search that failed no stage only says "at least": no percentage against it.
  const limitRow = (before: number, beforeBound: boolean, after: number, afterBound: boolean) =>
    row(
      "Limit: last stage held",
      `${beforeBound ? "≥ " : ""}${rate(before)} it/s`,
      `${afterBound ? "≥ " : ""}${rate(after)} it/s`,
      beforeBound || afterBound ? '<span class="muted">lower bound, not compared</span>' : delta(before, after, false),
    )
  const latencyRow = (name: string, before: number, after: number) =>
    row(name, escapeHtml(ms(before)), escapeHtml(ms(after)), delta(before, after, true))
  const errorPoints = (summary.failed_rate - previous.failed_rate) * 100
  const errorChange =
    Math.abs(errorPoints) < 0.1
      ? "≈"
      : `<span class="${errorPoints < 0 ? "better" : "worse"}">${errorPoints > 0 ? "+" : "−"}${Math.abs(errorPoints).toFixed(2)} pp</span>`
  const warnings = [
    previous.same_scenario ? "" : "LOAD/ has changed since",
    previous.same_schedule ? "" : "different schedule: compare the limit, not latency",
    previous.other_region === undefined
      ? ""
      : `the baseline ran from another generator region (${previous.other_region}): latency from there differs`,
  ].filter(Boolean)
  return `<h2>Compared with an earlier run</h2>
<p class="muted">Before: run <a href="/reports/${escapeHtml(previous.run_id)}">${escapeHtml(previous.run_id.slice(0, 8))}</a> of ${escapeHtml(previous.created_at.slice(0, 16).replace("T", " "))} UTC (${previous.explicit ? "given as the baseline" : previous.pinned ? "this key's pinned baseline for this address" : "this key's last finished run on the same address"}).</p>
${warnings.length > 0 ? `<p class="warn">Approximate comparison: ${escapeHtml(warnings.join("; "))}.</p>` : ""}
<table class="compare"><tr><th>Metric</th><th>Before</th><th>Now</th><th>Change</th></tr>
${previous.held_rps !== undefined && heldNow !== undefined ? limitRow(previous.held_rps, previous.held_lower_bound === true, heldNow, heldIsLowerBound(summary)) : ""}
${latencyRow("Response time, median", previous.latency_ms.med, summary.latency_ms.med)}
${latencyRow("Response time, p95", previous.latency_ms.p95, summary.latency_ms.p95)}
${latencyRow("Response time, p99", previous.latency_ms.p99, summary.latency_ms.p99)}
${row("Failed", `${(previous.failed_rate * 100).toFixed(2)}%`, `${(summary.failed_rate * 100).toFixed(2)}%`, errorChange)}
${row("Actual rate", `${previous.rps_actual.toFixed(1)} requests/s`, `${summary.rps_actual.toFixed(1)} requests/s`, delta(previous.rps_actual, summary.rps_actual, false))}
${distributionRow(summary, previous)}
</table>${distributionNote(summary, previous)}
${summaryDiffHtml(summary, conditions)}`
}

/** Classification of a distribution shift only on single-stage constant-rate runs with compatible baseline. */
function comparisonShape(summary: SharedSummary, previous: NonNullable<SharedSummary["previous"]>) {
  if (measuredStages(summary.stages).length > 1 || summary.search !== undefined) return undefined
  if (previous.other_region !== undefined || previous.same_schedule !== true) return undefined
  if (previous.latency_hist === undefined || summary.latency_hist === undefined) return undefined
  return compareDistributions(previous.latency_hist, summary.latency_hist)
}

function distributionRow(summary: SharedSummary, previous: NonNullable<SharedSummary["previous"]>): string {
  const cmp = comparisonShape(summary, previous)
  if (cmp === undefined) return ""
  const text = `${cmp.shape} (KS ${cmp.ks.toFixed(2)})`
  return `<tr><td>Distribution shift</td><td colspan="3">${escapeHtml(text)}</td></tr>`
}

function distributionNote(summary: SharedSummary, previous: NonNullable<SharedSummary["previous"]>): string {
  const cmp = comparisonShape(summary, previous)
  if (cmp === undefined) return ""
  const tailDelta = Math.abs(cmp.delta_p99_ms) >= Math.abs(cmp.delta_p95_ms) ? cmp.delta_p99_ms : cmp.delta_p95_ms
  const note =
    cmp.shape === "tail_only"
      ? tailDelta < 0
        ? "the median did not change, only the tail improved"
        : "the median did not change, only the tail degraded"
      : cmp.shape === "uniform_shift"
        ? "the whole latency curve shifted"
        : cmp.shape === "mixed"
          ? "the shift mixes median and tail changes"
          : "the distributions are close"
  return `<p class="muted">Distribution shift: <strong>${escapeHtml(cmp.shape)}</strong> — ${escapeHtml(note)} (KS ${cmp.ks.toFixed(2)}).</p>`
}

/** Stop conditions in words: "cart: p95 ≥ 800 ms or errors ≥ 5%; …". */
export function describeStopConditions(stop: SharedStopConditions): string {
  const conditions = stop.conditions.map((condition) => {
    const parts = [
      ...condition.bounds.map((bound) => `${percentileName(bound).replaceAll("_", " ")} ≥ ${bound.maxMs} ms`),
      ...(condition.errorRatio === undefined ? [] : [`errors ≥ ${+(condition.errorRatio * 100).toFixed(2)}%`]),
      ...metricLimits(condition).map(limitBreach),
      ...checkLimits(condition).map((limit) => `${checkLimitName(limit)} ≥ ${+(limit.value * 100).toFixed(2)}%`),
    ]
    const scope =
      condition.timeShare !== undefined
        ? ` in more than ${+(100 - condition.timeShare.share * 100).toFixed(2)}% of the time`
        : condition.each === undefined
          ? ""
          : ` on each ${condition.each}`
    return `${condition.label}${condition.severity === "warn" ? " (warning only)" : ""}: ${parts.join(" or ")}${scope}`
  })
  const late = stop.delaySeconds ? `, not before ${stop.delaySeconds} s of load` : ""
  return `${conditions.join("; ")} (judged after ${stop.windowSeconds} s of each stage${late})`
}

/** lastPass, firstFail and the stages that do not move the limit (inconclusive, too few, not delivered). */
function sloVerdictLine(verdicts: ReturnType<typeof stageVerdicts>): string {
  const named = (outcome: string) =>
    verdicts.rows
      .filter((row) => row.outcome === outcome)
      .map((row) => escapeHtml(row.stage.id))
      .join(", ")
  const parts = [
    verdicts.lastPass
      ? `last stage that passed: ${escapeHtml(verdicts.lastPass.stage.id)} (${stageLevel(verdicts.lastPass.stage, false)})`
      : "no stage passed",
    verdicts.firstFail
      ? `first that failed: ${escapeHtml(verdicts.firstFail.stage.id)} (${stageLevel(verdicts.firstFail.stage, false)})`
      : "",
    named("inconclusive") ? `inconclusive: ${named("inconclusive")} (the limit is near, a longer run decides)` : "",
    named("too_few") ? `too few answers: ${named("too_few")}` : "",
    named("unmeasured") ? `SLO not measured: ${named("unmeasured")} (the run has no data for it)` : "",
    named("not_delivered") ? `the generator did not deliver: ${named("not_delivered")} (not judged)` : "",
  ].filter((part) => part !== "")
  return `Against the SLO: ${parts.join("; ")}.`
}

export function renderStages(
  summary: VerdictSummary & Partial<Pick<SharedSummary, "timeline" | "precision" | "generator">>,
  stop?: SharedStopConditions,
  keeps: (id: string) => boolean = () => true,
): string {
  summary = foldShapes(summary)
  const stages = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  const verdicts = stageVerdicts(summary, stop?.conditions)
  const byStage = new Map(verdicts.rows.map((row) => [row.stage, row]))
  // The four outcomes need an SLO; without one only the generator's own check adds a column.
  const showVerdict = verdicts.rows.some(
    (row) => row.conditions.length > 0 || row.outcome === "not_delivered" || row.stage.adaptive_hold !== undefined,
  )
  const notesOf = (stage: SharedStageSummary) =>
    [
      stage.peak_rps === undefined ? "" : `average rate; peak ${rate(stage.peak_rps)} it/s`,
      stage.measure === false ? "warm-up, not in the totals" : "",
      stage.users_avg === undefined ? "" : `${rate(stage.users_avg)} users on average`,
      rateCapped(stage) ? RATE_CAPPED_TEXT : "",
      retransmitText(stage),
    ]
      .filter(Boolean)
      .map((note) => `<br><span class="muted">${escapeHtml(note)}</span>`)
      .join("")
  const verdictCell = (stage: SharedStageSummary) => {
    if (!showVerdict) return ""
    const row = byStage.get(stage)
    const slot = (stage.unsent_slot ?? 0) > 0 ? ` · in-flight limit: ${stage.unsent_slot} not started` : ""
    const hold = adaptiveHoldNote(stage)
    const text =
      row === undefined
        ? ""
        : STAGE_OUTCOME_EN[row.outcome] +
          (row.unstable ? " (unstable)" : "") +
          (defaultErrorsOf(row.conditions) === undefined ? "" : ` — ${defaultErrorsOf(row.conditions)}`) +
          (row.outcome === "not_delivered" && overloadText(stage) !== "" ? ` — ${overloadText(stage)}` : "") +
          slot +
          (hold === "" ? "" : ` · ${hold}`)
    return `<td>${escapeHtml(text)}</td>`
  }
  const rows = stages
    .map((stage, index) => {
      if (!keeps(stage.id)) return ""
      const planned =
        stage.users_end !== undefined
          ? stageLevel(stage)
          : stage.start_rps === stage.target_rps
            ? rate(stage.target_rps)
            : `${rate(stage.start_rps)}→${rate(stage.target_rps)}`
      const seconds = elapsed[index]!
      if (!stageRan(seconds)) {
        return `<tr class="muted"><td>${escapeHtml(stage.id)}</td><td>${planned}</td><td colspan="${showVerdict ? 7 : 6}">did not run</td></tr>`
      }
      return `<tr${stageHealthy(stage, seconds) ? "" : ' class="bad"'}><td>${escapeHtml(stage.id)}${notesOf(stage)}</td><td>${planned}</td><td>${rate(stageDeliveredRate(stage, seconds))}</td><td>${stage.requests}</td><td>${escapeHtml(ms(stage.latency_ms.med))}</td><td>${escapeHtml(ms(stage.latency_ms.p95))}</td><td>${escapeHtml(ms(stage.latency_ms.p99))}</td><td>${(stage.failed_rate * 100).toFixed(2)}%</td>${verdictCell(stage)}</tr>`
    })
    .join("\n")
  return `<h2>Stages</h2>
<p class="verdict">${capacityVerdict(summary, stop?.conditions)}</p>
${showVerdict && summary.search === undefined ? `<p class="verdict">${sloVerdictLine(verdicts)}</p>\n` : ""}<table class="stages"><tr><th>Stage</th><th>Planned, it/s</th><th>Started, it/s</th><th>Requests</th><th>p50</th><th>p95</th><th>p99</th><th>Errors</th>${showVerdict ? "<th>Against the SLO</th>" : ""}</tr>
${rows}
</table>
${showVerdict ? `<p class="muted">Against the SLO: a stage passes when the 95% Wilson interval of the share of answers within the bound lies at or above the percentile (fails when it lies below, inconclusive when it straddles it); too few answers means fewer than a pass needs (73 for a p95, 381 for a p99 or a 1% error limit). Iterations that never got an in-flight slot count as answers outside the bound. A stage where the generator itself fell behind (more than 5% of seconds with scheduler or dispatch delay over 5 ms, or more than 1% of planned iterations not started with a free slot) is not judged.${verdicts.rows.some((row) => row.coarse) ? " Coarse histograms (a run measured by the previous generator, buckets of 21%): the count within a bound is approximate." : ""}</p>\n` : ""}<p class="muted">A stage held when it had under 1% errors, started at least 95% of its planned iterations (two iterations of slack for the stage boundary) and did not fail the SLO of the run, if it has one. A one-off dip followed by a stage that held is noted separately. Judge response time against your SLO from the p95/p99 columns.</p>`
}

/** Полосы гистограммы ответа на ход в таблице ступеней поиска комнат, мс (последняя — всё дольше). */
export const REPLY_BANDS_MS = [100, 200, 500, 1000, 2000] as const

/** Ответы на ход ступени по полосам `REPLY_BANDS_MS`: число в каждой и хвост дольше последней. */
export function replyBands(hist: Parameters<typeof histogramTotal>[0] | undefined): number[] {
  if (hist === undefined) return []
  let below = 0
  const bands = REPLY_BANDS_MS.map((bound) => {
    const atMost = histogramCountAtMost(hist, bound)
    const n = Math.max(0, atMost - below)
    below = Math.max(below, atMost)
    return n
  })
  return [...bands, Math.max(0, histogramTotal(hist) - below)]
}

/**
 * Ступени поиска комнат (room-search): уровень в единицах сценария, исход, выборка суда — ответы на ход
 * (p50/p95/p99 и полосы гистограммы), без ответа, запросы и ошибки, сыгранные и развалившиеся комнаты.
 */
export function renderRoomStages(search: SearchSummary): string {
  const names = search.unit_names ?? { one: "room", many: "rooms" }
  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)
  const q = (h: Parameters<typeof histogramTotal>[0] | undefined, p: number) => {
    const v = h === undefined ? undefined : histogramQuantile(h, p)
    return v === undefined ? "—" : ms(v)
  }
  const bandHead = [
    ...REPLY_BANDS_MS.map((b) => `≤${b >= 1000 ? `${b / 1000} s` : `${b} ms`}`),
    `>${REPLY_BANDS_MS.at(-1)! / 1000} s`,
  ]
  const rows = search.decisions
    .map((d) => {
      const level = d.level ?? d.rps ?? 0
      const j = d.judged
      const outcome =
        d.outcome === "too_few"
          ? "too few replies"
          : d.outcome === "inconclusive"
            ? "inconclusive (a fail)"
            : d.outcome.replace("_", " ")
      if (j === undefined)
        return `<tr class="muted"><td>${escapeHtml(d.stage)}</td><td>${escapeHtml(level)}</td><td>${escapeHtml(outcome)}</td><td colspan="${9 + bandHead.length}">not judged</td></tr>`
      const replies = j.reply_hist === undefined ? 0 : histogramTotal(j.reply_hist)
      const bands = replyBands(j.reply_hist)
      const bandCells = bandHead
        .map((_, i) => `<td>${bands.length === 0 ? "—" : escapeHtml(bands[i] ?? 0)}</td>`)
        .join("")
      const bad = d.outcome !== "pass"
      return `<tr${bad ? ' class="bad"' : ""}><td>${escapeHtml(d.stage)}</td><td>${escapeHtml(level)}</td><td>${escapeHtml(outcome)}</td><td>${j.seated_s === undefined ? "—" : escapeHtml(`${Math.round(j.seated_s)} s`)}</td><td>${escapeHtml(replies)}</td><td>${escapeHtml(q(j.reply_hist, 0.5))}</td><td>${escapeHtml(q(j.reply_hist, 0.95))}</td><td>${escapeHtml(q(j.reply_hist, 0.99))}</td><td>${escapeHtml(j.unanswered)}</td><td>${escapeHtml(j.requests)}</td><td>${j.requests === 0 ? "—" : `${((j.failed / j.requests) * 100).toFixed(2)}%`}</td><td>${escapeHtml(j.rooms_played)}</td><td>${escapeHtml(j.rooms_failed)}</td>${bandCells}</tr>`
    })
    .join("\n")
  return `<h2>Stages</h2>
<table class="stages"><tr><th>Stage</th><th>${escapeHtml(cap(names.many))}</th><th>Result</th><th>Seated in</th><th>Replies</th><th>Reply p50</th><th>Reply p95</th><th>Reply p99</th><th>Unanswered</th><th>Requests</th><th>Errors</th><th>${escapeHtml(cap(names.many))} played</th><th>${escapeHtml(cap(names.many))} failed</th>${bandHead.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr>
${rows}
</table>
<p class="muted">Numbers of the judged part of each stage: from the moment all its ${escapeHtml(names.many)} were seated (replies after each one warmed up). Replies are to moves; an unanswered move counts as over the SLO. The last columns split the replies by time.</p>`
}

/** A capacity search: the answer and why each stage went where it did. */
export function renderSearch(
  search: SearchSummary | undefined,
  stages?: ReadonlyArray<SharedStageSummary>,
  conditions?: SharedStopConditions["conditions"],
): string {
  if (search === undefined) return ""
  return `<h2>Capacity search</h2>
<p class="verdict">${escapeHtml(`${searchRangeText(search)}: ${searchAnswer(search, { ...(stages ? { stages } : {}), ...(conditions ? { conditions } : {}) })}`)}</p>
<ul>${searchDecisionLines(search)
    .map((line) => `<li>${escapeHtml(line)}</li>`)
    .join("")}</ul>
${
  search.unit === "rooms"
    ? `<p class="muted">Each stage keeps its number of ${escapeHtml(search.unit_names?.many ?? "rooms")} in play: a finished one is replaced at once. A stage is judged once all of them are seated (within 3 minutes): replies to moves against the SLO (an unanswered move counts as over it), errors of requests and sessions, and the ${escapeHtml(search.unit_names?.many ?? "rooms")} that fall apart. It fails at once, passes after hold.min when stable, otherwise closes at hold.max. The search doubles while stages pass, then halves the gap; going down cancels the newest ones (not failures) and pauses 10 s.</p>`
    : `<p class="muted">Each stage ends once its verdict against the SLO is clear: a fail at once, a stable pass after hold.min, otherwise at hold.max (an early unstable shelf closes sooner). The search ramps by 2.5× far below the latency SLO, 1.4× near its knee and 2× otherwise within the stage budget, then halves the gap between the last pass and the first fail; an inconclusive stage counts as a fail, and after every fail it waits for active requests to drain (2 quiet seconds from 3 s up to PauseMax, recording a recovery timeout if the cap is hit).</p>`
}`
}

/**
 * Streaming steps (an LLM's tokens): time to the first event, events, reported output tokens and
 * their rate, for the run and per stage. Tokens are those the stream itself reported in
 * `usage.completion_tokens`; a server that does not report them shows none.
 */
export function renderStream(summary: SharedSummary): string {
  const stream = summary.stream
  if (stream === undefined || (stream.requests === 0 && (stream.no_first_event ?? 0) === 0)) return ""
  const round = (n: number | undefined) => (n === undefined ? "—" : n >= 10 ? Math.round(n).toString() : n.toFixed(1))
  const runTokens =
    stream.output_tokens === 0
      ? "not reported"
      : `${stream.output_tokens} (${round(stream.output_tokens / Math.max(summary.duration_s, 0.001))}/s)`
  const noFirstRun = (stream.no_first_event ?? 0) > 0 ? `; ${stream.no_first_event} without first event` : ""
  const firstTextRun =
    stream.first_text_ms === undefined
      ? ""
      : `; first text p50 ${ms(stream.first_text_ms.med)}, p95 ${ms(stream.first_text_ms.p95)}, p99 ${ms(stream.first_text_ms.p99)}${(stream.no_first_text ?? 0) > 0 ? ` (${stream.no_first_text} without text)` : ""}`
  const firstToolRun =
    stream.first_tool_ms === undefined
      ? ""
      : `; first tool call p50 ${ms(stream.first_tool_ms.med)}, p95 ${ms(stream.first_tool_ms.p95)}, p99 ${ms(stream.first_tool_ms.p99)}${(stream.no_first_tool ?? 0) > 0 ? ` (${stream.no_first_tool} without tool call)` : ""}`
  const toolsRun = `; tool calls ${stream.tool_calls ?? 0}${stream.input_tokens === undefined ? "" : `, input tokens ${stream.input_tokens}`}`
  const extraRun = streamExtraText(stream)
  const endingsOf = (endings: NonNullable<SharedSummary["stream"]>["endings"]) => {
    const parts = Object.entries(endings ?? {})
      .filter(([, count]) => (count ?? 0) > 0)
      .map(([kind, count]) => `${kind} ×${count}`)
    return parts.length === 0 ? "—" : parts.join(", ")
  }
  const streamOps = (summary.operations ?? []).filter(
    (op) => op.stream !== undefined && (op.stream.requests > 0 || (op.stream.no_first_event ?? 0) > 0),
  )
  const stepTable =
    streamOps.length <= 1
      ? ""
      : `<table><tr><th>Step</th><th>Streams</th><th>First event p50</th><th>p95</th><th>Output tokens</th><th>Endings</th></tr>
${streamOps
  .map((op) => {
    const s = op.stream!
    const tokens = s.output_tokens === 0 ? "—" : `${s.output_tokens}`
    const noFirst =
      (s.no_first_event ?? 0) > 0 ? `<br><span class="muted">${s.no_first_event} without first event</span>` : ""
    const extra = streamExtraText(s)
    const extraHtml = extra === "" ? "" : `<br><span class="muted">${escapeHtml(extra)}</span>`
    return `<tr><td><code>${escapeHtml(op.method)} ${escapeHtml(op.path)}</code><br><span class="muted">${escapeHtml(op.operation)}</span>${extraHtml}</td><td>${s.requests}</td><td>${escapeHtml(ms(s.first_event_ms.med))}</td><td>${escapeHtml(ms(s.first_event_ms.p95))}${noFirst}</td><td>${escapeHtml(tokens)}</td><td>${escapeHtml(endingsOf(s.endings))}</td></tr>`
  })
  .join("\n")}
</table>\n`
  const stages = summary.stages ?? []
  const analysis = analyzeStreams(stages, stageElapsed(stages, summary.duration_s))
  const stageRows = analysis.stages.map((row) => {
    const extra = streamExtraText(row.stage.stream!)
    const extraHtml = extra === "" ? "" : `<br><span class="muted">${escapeHtml(extra)}</span>`
    return `<tr><td>${escapeHtml(row.stage.id)}${extraHtml}</td><td>${row.stage.stream!.requests}</td><td>${escapeHtml(round(row.concurrency))}</td><td>${escapeHtml(ms(row.stage.stream!.first_event_ms.med))}</td><td>${escapeHtml(ms(row.firstEventP95))}</td><td>${escapeHtml(round(row.tokensPerS))}</td><td>${escapeHtml(round(row.streamTokensPerS))}</td></tr>`
  })
  const tallyLine = (tally: Readonly<Record<string, number>> | undefined) => {
    const entries = Object.entries(tally ?? {}).filter(([, count]) => count > 0)
    return entries.length === 0 ? "" : `; tally: ${entries.map(([name, count]) => `${name} ×${count}`).join(", ")}`
  }
  const reconnectLine =
    (stream.reconnects ?? 0) > 0
      ? `; reconnects ${stream.reconnects}${(stream.reconnect_failed ?? 0) > 0 ? ` (${stream.reconnect_failed} failed)` : ""}`
      : ""
  const protoParts: string[] = []
  if ((stream.http2_streams ?? 0) > 0) protoParts.push(`HTTP/2 ×${stream.http2_streams}`)
  if ((stream.http1_streams ?? 0) > 0) protoParts.push(`HTTP/1.1 ×${stream.http1_streams}`)
  const protoLine = protoParts.length === 0 ? "" : `; protocol: ${protoParts.join(", ")}`
  const replyLine =
    stream.reply_ms === undefined
      ? ""
      : `; command reply p50 ${ms(stream.reply_ms.med)}, p95 ${ms(stream.reply_ms.p95)}, p99 ${ms(stream.reply_ms.p99)}${(stream.reply_unanswered ?? 0) > 0 ? ` (${stream.reply_unanswered} unanswered)` : ""}`
  const moveEntries = Object.entries(stream.moves ?? {})
  const movesTable =
    moveEntries.length === 0
      ? ""
      : `<table><tr><th>Move</th><th>Step</th><th>Sent</th><th>Replies</th><th>Unanswered</th><th>Reply p50</th><th>p95</th><th>p99</th></tr>
${moveEntries
  .sort(([a], [b]) => a.localeCompare(b))
  .map(
    ([name, m]) =>
      `<tr><td><code>${escapeHtml(name)}</code></td><td>${escapeHtml(m.step)}</td><td>${m.sent}</td><td>${m.replies}</td><td>${m.unanswered}</td><td>${escapeHtml(ms(m.reply_ms.med))}</td><td>${escapeHtml(ms(m.reply_ms.p95))}</td><td>${escapeHtml(ms(m.reply_ms.p99))}</td></tr>`,
  )
  .join("\n")}
</table>\n`
  const findings = [...diagnoseStreams(summary), ...streamFindings(analysis)]
  return `<h2>Streaming</h2>
${findings.map((line) => `<p class="verdict">${escapeHtml(line)}</p>`).join("\n")}
<p class="muted">Time to first event is when the first data event of the stream arrived (an LLM's first token); the response time above lasts until the stream ended. Whole run: ${stream.requests} streams, first event p50 ${escapeHtml(ms(stream.first_event_ms.med))}, p95 ${escapeHtml(ms(stream.first_event_ms.p95))}, p99 ${escapeHtml(ms(stream.first_event_ms.p99))}${escapeHtml(noFirstRun)}${escapeHtml(firstTextRun)}${escapeHtml(firstToolRun)}${escapeHtml(toolsRun)}; output tokens ${escapeHtml(runTokens)}${extraRun === "" ? "" : `; ${escapeHtml(extraRun)}`}; ${stream.events} data events${escapeHtml(replyLine)}${escapeHtml(reconnectLine)}${escapeHtml(protoLine)}${escapeHtml(tallyLine(stream.tally))}${namedSessionsTexts(
    stream.named,
  )
    .map((line) => `; ${escapeHtml(line)}`)
    .join("")}.</p>
${stepTable}${movesTable}${
  stageRows.length === 0
    ? ""
    : `<table><tr><th>Stage</th><th>Streams</th><th>At once</th><th>First event p50</th><th>p95</th><th>Tokens/s</th><th>Tokens/s per stream</th></tr>
${stageRows.join("\n")}
</table>
<p class="muted">At once: streams per second × the mean stream length. Tokens/s per stream: output tokens of a stream over its time after the first token. Stages with fewer than ${MIN_STREAMS_PER_STAGE} streams are left out.</p>`
}`
}

/** Строка media (livekit-media): участники, подключение, первый пакет, потери, джиттер, RTT, битрейт, треки, провалы. */
export function mediaLine(media: NonNullable<SharedSummary["media"]>): string {
  const failed = Object.entries(media.failed ?? {}).filter(([, n]) => n > 0)
  return [
    `${media.participants} participants (step ${media.step})`,
    `connect p95 ${ms(media.connect_ms.p95)}`,
    `first packet p95 ${ms(media.first_ms.p95)}`,
    `loss ${(media.loss * 100).toFixed(2)}%`,
    `jitter p95 ${ms(media.jitter_ms)}`,
    ...(media.rtt_ms === undefined ? [] : [`RTT p95 ${ms(media.rtt_ms)}`]),
    `${Math.round(media.in_kbps)} kbit/s in, ${Math.round(media.out_kbps)} kbit/s out`,
    ...(media.video === undefined
      ? []
      : [`video ${Math.round(media.video.in_kbps)} kbit/s in, loss ${(media.video.loss * 100).toFixed(2)}%`]),
    `tracks ${media.tracks.received} of ${media.tracks.expected}`,
    failed.length === 0 ? "no failures" : `failed: ${failed.map(([reason, n]) => `${reason} ${n}`).join(", ")}`,
  ].join("; ")
}

/** Строка voice (voice-agents): ходы, ответы, no_audio/timeout, turn_ms и agent_speech_ms. */
export function voiceLine(voice: NonNullable<SharedSummary["voice"]>): string {
  const failed = Object.entries(voice.failed ?? {}).filter(([, n]) => n > 0)
  return [
    `${voice.turns} turns (${voice.completed} completed, ${voice.no_audio} no audio, ${voice.timeout} timeout)`,
    `turn p50 ${ms(voice.turn_ms.med)}, p95 ${ms(voice.turn_ms.p95)}, p99 ${ms(voice.turn_ms.p99)}`,
    `agent speech p50 ${ms(voice.agent_speech_ms.med)}, p95 ${ms(voice.agent_speech_ms.p95)}`,
    ...(failed.length === 0 ? [] : [`failed: ${failed.map(([reason, n]) => `${reason} ${n}`).join(", ")}`]),
  ].join("; ")
}

export function renderVoice(summary: SharedSummary): string {
  const voice = summary.voice
  if (voice === undefined || voice.turns === 0) return ""
  return `<h2>Voice</h2>
<p class="muted">${escapeHtml(voiceLine(voice))}.</p>`
}

export function renderMedia(summary: SharedSummary): string {
  const media = summary.media
  if (media === undefined || media.participants === 0) return ""
  return `<h2>Media</h2>
<p class="muted">${escapeHtml(mediaLine(media))}. Ending with the room is not a failure; loss and jitter are of the audio received from the other participants; video is measured apart.</p>`
}

/**
 * WebSocket steps: connections open at once, handshake and reply times, dropped sessions and
 * messages per stage, with what the stages say about the server.
 */
export function renderWebsocket(summary: SharedSummary): string {
  const socket = summary.websocket
  if (socket === undefined || socket.sessions === 0) return ""
  const round = (n: number) => (n >= 10 ? Math.round(n).toString() : n.toFixed(1))
  const stages = summary.stages ?? []
  const analysis = analyzeWebsockets(stages, stageElapsed(stages, summary.duration_s), slotsPerIteration(summary))
  const rows = analysis.stages.map(
    (row) =>
      `<tr${row.droppedShare >= MAX_HEALTHY_FAILED_RATE ? ' class="bad"' : ""}><td>${escapeHtml(row.stage.id)}</td><td>${row.stage.websocket!.sessions}</td><td>${escapeHtml(round(row.connections))}</td><td>${escapeHtml(ms(row.connectP95))}</td><td>${escapeHtml(ms(row.stage.websocket!.reply_ms.med))}</td><td>${escapeHtml(ms(row.replyP95))}</td><td>${(row.droppedShare * 100).toFixed(2)}%</td><td>${escapeHtml(round(row.messagesPerS))}</td></tr>`,
  )
  return `<h2>WebSocket</h2>
${websocketFindings(analysis)
  .map((line) => `<p class="verdict">${escapeHtml(line)}</p>`)
  .join("\n")}
<p class="muted">Whole run: ${socket.sessions} sessions, ${socket.dropped} closed early by the server; handshake p95 ${escapeHtml(ms(socket.connect_ms.p95))}; reply p50 ${escapeHtml(ms(socket.reply_ms.med))}, p95 ${escapeHtml(ms(socket.reply_ms.p95))}, p99 ${escapeHtml(ms(socket.reply_ms.p99))}; ${socket.messages} messages received; a session lasted ${escapeHtml(ms(socket.session_ms.avg))} on average.${(socket.endings?.aborted ?? 0) > 0 ? ` ${socket.endings!.aborted} more were still open when the run stopped (time limit or stop): they are not counted.` : ""}${escapeHtml(websocketCounters(socket))}${socket.ping_ms === undefined ? "" : ` Ping p50 ${escapeHtml(ms(socket.ping_ms.med))}, p95 ${escapeHtml(ms(socket.ping_ms.p95))}${(socket.ping_lost ?? 0) > 0 ? `, ${socket.ping_lost} without an answer` : ""}.`}${socket.closed === undefined ? "" : ` Closing codes: ${escapeHtml(closeCodesText(socket.closed))}.`} The response time above is the handshake.</p>
${
  rows.length === 0
    ? ""
    : `<table><tr><th>Stage</th><th>Sessions</th><th>Open at once</th><th>Handshake p95</th><th>Reply p50</th><th>Reply p95</th><th>Dropped</th><th>Messages/s</th></tr>
${rows.join("\n")}
</table>
<p class="muted">Open at once: sessions per second × the mean session length. Reply: from a message sent to the message that answers it. Stages with fewer than ${MIN_SESSIONS_PER_STAGE} sessions are left out.</p>`
}`
}

/** Quarters of a long soak run, with a warning when p95 grows from q1 to q4. */
export function renderSoakQuarters(summary: SharedSummary): string {
  const quarters = summary.soak_quarters
  if (quarters === undefined || quarters.length === 0) return ""
  const drift = detectSoakDrift(summary)
  const labels: Record<string, string> = {
    q1: "1st quarter (0–25%)",
    q2: "2nd quarter (25–50%)",
    q3: "3rd quarter (50–75%)",
    q4: "4th quarter (75–100%)",
  }
  const rows = quarters
    .map(
      (q) =>
        `<tr><td>${escapeHtml(labels[q.quarter] ?? q.quarter)}</td><td>${q.requests}</td><td>${escapeHtml(ms(q.latency_ms.med))}</td><td>${escapeHtml(ms(q.latency_ms.p95))}</td><td>${escapeHtml(ms(q.latency_ms.p99))}</td><td>${(q.failed_rate * 100).toFixed(2)}%</td></tr>`,
    )
    .join("\n")
  const banner =
    drift === undefined
      ? `<p class="muted">No steady latency growth from the first quarter to the fourth.</p>`
      : `<p class="warn"><strong>Latency drifted over time:</strong> p95 grew from ${escapeHtml(ms(drift.start_p95_ms))} in the 1st quarter to ${escapeHtml(ms(drift.end_p95_ms))} in the 4th (+${Math.round((drift.growth_ratio - 1) * 100)}%, +${escapeHtml(ms(drift.delta_ms))}). This looks like gradual degradation: a memory or connection leak, growing queues or growing tables.</p>`
  return `<h2>Soak quarters</h2>
${banner}
<table class="stages"><tr><th>Window</th><th>Requests</th><th>p50</th><th>p95</th><th>p99</th><th>Errors</th></tr>
${rows}
</table>`
}

const reasonLabel = (reason: string) =>
  reason === "check"
    ? "response check"
    : reason === "too_slow"
      ? "slower than the duration check"
      : reason === "2xx"
        ? "unexpected 2xx"
        : reason === "no_response"
          ? "no response"
          : reason === "stream_error"
            ? "error in stream"
            : reason === "closed_early"
              ? "closed early"
              : reason === "encode_failed"
                ? "message not encoded"
                : reason === "send_backlog"
                  ? "target stopped reading"
                  : reason === "pong_timeout"
                    ? "no answer to a ping"
                    : reason === "reconnect_exhausted"
                      ? "attempts to reconnect ran out"
                      : reason === "connect_error"
                        ? "refused by Socket.IO"
                        : reason === "unsupported_version"
                          ? "old Socket.IO protocol"
                          : reason

/** The step → reasons table and whether the errors come from load; empty without errors. */
export function renderFailures(summary: SharedSummary, conditions: Conditions, texts = true): string {
  const steps: ReadonlyArray<SharedStepFailures> = summary.failures ?? []
  if (steps.length === 0) return ""
  const totals = new Map<string, number>()
  for (const step of steps)
    for (const [reason, count] of Object.entries(step.reasons)) totals.set(reason, (totals.get(reason) ?? 0) + count)
  const failed = [...totals.values()].reduce((sum, count) => sum + count, 0)
  const fromScenario = [...totals].filter(([reason]) => !loadReason(reason)).reduce((sum, [, count]) => sum + count, 0)
  // A staircase that held at least one stage found a limit: errors above it come from load, whatever the code.
  const limitFound =
    (measuredStages(summary.stages).length > 1 || summary.search !== undefined) &&
    lastHeldStage(summary, conditions) !== undefined
  const verdict =
    !limitFound && summary.failed_rate >= 0.01 && fromScenario * 2 >= failed
      ? `<p class="warn"><strong>Most errors do not come from load</strong> (${fromScenario} of ${failed}): the scenario or the target's protection causes them (4xx, redirects, response checks). This run does not show the system's limit: fix LOAD/ or the staging setup, smoke again, and only then run under load.</p>`
      : ""
  const rows = steps
    .map((step) => {
      const reasons = Object.entries(step.reasons)
        .sort((a, b) => b[1] - a[1])
        .map(([reason, count]) => `<code>${escapeHtml(reasonLabel(reason))}</code> × ${escapeHtml(count)}`)
        .join(", ")
      const tooLarge =
        step.output_limit === undefined
          ? ""
          : `<br><span class="muted">${escapeHtml(outputLimitText(step.output_limit))}</span>`
      const network = (step.transport ?? [])
        .slice(0, 4)
        .map((t) => `<br><span class="muted">${escapeHtml(transportText(t))}</span>`)
        .join("")
      const said = (texts ? errorTextLines(step) : [])
        .map((line) => `<br><span class="muted">${escapeHtml(line)}</span>`)
        .join("")
      const share = step.requests > 0 ? ` (${((step.failed / step.requests) * 100).toFixed(1)}%)` : ""
      return `<tr><td><code>${escapeHtml(step.method)} ${escapeHtml(step.path)}</code><br><span class="muted">${escapeHtml(step.operation)}</span></td><td>${escapeHtml(step.requests)}</td><td>${escapeHtml(step.failed)}${share}</td><td>${reasons}${tooLarge}${network}${said}</td></tr>`
    })
    .join("\n")
  const hints = [...totals]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([reason]) => `<li><code>${escapeHtml(reasonLabel(reason))}</code> — ${escapeHtml(reasonHint(reason))}.</li>`)
    .concat(
      [...new Set(steps.flatMap((step) => step.transport ?? []).map((t) => t.code))]
        .filter((code) => code in TRANSPORT_HINTS_EN && !totals.has(code))
        .slice(0, 4)
        .map((code) => `<li><code>${escapeHtml(code)}</code> — ${escapeHtml(TRANSPORT_HINTS_EN[code])}.</li>`),
    )
    .join("\n")
  return `<h2>Errors by step</h2>
${verdict}
<table class="failures"><tr><th>Step</th><th>Requests</th><th>Errors</th><th>Reasons</th></tr>
${rows}
</table>
<ul>
${hints}
</ul>`
}

/** Cache-answered responses by step; says the run measured the cache when it answered more than half. */
export function renderCacheHits(summary: SharedSummary): string {
  // Строка с нулём попаданий нужна сравнению с базой: здесь она не «ответ кеша».
  const steps: ReadonlyArray<SharedStepCacheHits> = (summary.cache_hits ?? []).filter((step) => step.hits > 0)
  if (steps.length === 0) return ""
  const hits = steps.reduce((sum, step) => sum + step.hits, 0)
  const verdict =
    summary.requests > 0 && hits * 2 > summary.requests
      ? `<p class="warn"><strong>Most responses came from a cache</strong> (${escapeHtml(hits)} of ${escapeHtml(summary.requests)}): this run measured the cache (a CDN or proxy), not the backend, and its limit is the cache's. Vary the URLs between iterations (<code>capacitylab-load check</code> lists the steps that repeat) or test an address the cache does not serve, then smoke again.</p>`
      : `<p class="muted">These responses did not reach the backend; the rest of the run did.</p>`
  const rows = steps
    .map((step) => {
      const sources = Object.entries(step.sources)
        .sort((a, b) => b[1] - a[1])
        .map(([source, count]) => `${escapeHtml(cacheName(source))} × ${escapeHtml(count)}`)
        .join(", ")
      const share = step.requests > 0 ? ` (${((step.hits / step.requests) * 100).toFixed(0)}%)` : ""
      return `<tr><td><code>${escapeHtml(step.method)} ${escapeHtml(step.path)}</code><br><span class="muted">${escapeHtml(step.operation)}</span></td><td>${escapeHtml(step.requests)}</td><td>${escapeHtml(step.hits)}${share}</td><td>${sources}</td></tr>`
    })
    .join("\n")
  return `<h2>Responses a cache answered</h2>
${verdict}
<table class="cache"><tr><th>Step</th><th>Requests</th><th>From a cache</th><th>Answered by (response headers)</th></tr>
${rows}
</table>`
}

/** Response time by step and workflow duration, with the baseline and own spread when known. */
export function renderLatencyBreakdown(summary: SharedSummary, options?: { readonly shared?: boolean }): string {
  const operations = summary.operations ?? []
  const workflows = summary.workflows ?? []
  if (operations.length < 2 && workflows.length < 2) return ""
  const shared = options?.shared === true
  const previous = shared ? undefined : summary.previous
  const noise = shared ? undefined : summary.noise
  const spread = (value: number | undefined) => (value === undefined ? "—" : `±${(value * 100).toFixed(0)}%`)
  const baseCells = (base: number | undefined, now: number) =>
    previous === undefined
      ? ""
      : `<td>${base === undefined ? "—" : escapeHtml(ms(base))}</td><td>${base === undefined ? "—" : delta(base, now, true)}</td>`
  const head = (first: string, count: string) =>
    `<tr><th>${first}</th><th>${count}</th><th>p50</th><th>p95</th><th>p99</th>${previous === undefined ? "" : "<th>Baseline p95</th><th>Change</th>"}${noise === undefined ? "" : "<th>p95 spread</th>"}</tr>`
  const streamNote = (row: NonNullable<SharedSummary["operations"]>[number]) => {
    if (row.stream === undefined) return ""
    const noFirst = (row.stream.no_first_event ?? 0) > 0 ? `, ${row.stream.no_first_event} without first event` : ""
    const firstText =
      row.stream.first_text_ms === undefined ? "" : `, first text p95 ${escapeHtml(ms(row.stream.first_text_ms.p95))}`
    const firstTool =
      row.stream.first_tool_ms === undefined ? "" : `, first tool p95 ${escapeHtml(ms(row.stream.first_tool_ms.p95))}`
    const extra = streamExtraText(row.stream)
    return `<br><span class="muted">first event p50 ${escapeHtml(ms(row.stream.first_event_ms.med))}, p95 ${escapeHtml(ms(row.stream.first_event_ms.p95))}${escapeHtml(noFirst)}${escapeHtml(firstText)}${escapeHtml(firstTool)}${extra === "" ? "" : `; ${escapeHtml(extra)}`}</span>`
  }
  /** Отправка без подтверждения времени не имеет: «0 мс» было бы неправдой. */
  const took = ({ requests, wire }: NonNullable<SharedSummary["operations"]>[number], value: number) =>
    requests > 0 && (wire?.counts?.["untimed"] ?? 0) >= requests ? "—" : escapeHtml(ms(value))
  const wireNote = ({ wire }: NonNullable<SharedSummary["operations"]>[number]) => {
    if (wire === undefined) return ""
    const codes = Object.entries(wire.codes ?? {}).map(([code, n]) => `${code} ×${n}`)
    const counted = Object.entries(wire.counts ?? {}).map(([name, n]) =>
      name === "untimed" ? `, ${n} without a confirmation: delivery is unknown` : `, ${n} ${name.replaceAll("_", " ")}`,
    )
    const commands = Object.entries(wire.commands ?? {}).map(([name, took]) => `${name} p95 ${ms(took.p95)}`)
    const parts = [
      `${wire.sent} sent, ${wire.received} received, ${wire.opened} connections${counted.join("")}`,
      ...(codes.length === 0 ? [] : [`codes: ${codes.join(", ")}`]),
      ...(commands.length === 0 ? [] : [`from the start of the step: ${commands.join(", ")}`]),
    ]
    return `<br><span class="muted">${escapeHtml(parts.join("; "))}</span>`
  }
  const stepRows = operations
    .map(
      (row) =>
        `<tr><td><code>${escapeHtml(row.method)} ${escapeHtml(row.path)}</code><br><span class="muted">${escapeHtml(row.operation)}</span>${streamNote(row)}${wireNote(row)}</td><td>${escapeHtml(row.requests)}</td><td>${took(row, row.latency_ms.med)}</td><td>${took(row, row.latency_ms.p95)}</td><td>${took(row, row.latency_ms.p99)}</td>${baseCells(previous?.operations_p95?.[row.operation], row.latency_ms.p95)}${noise === undefined ? "" : `<td>${spread(noise.operations[row.operation])}</td>`}</tr>`,
    )
    .join("\n")
  const workflowRows = workflows
    .map(
      (row) =>
        `<tr><td>${escapeHtml(row.workflow)}</td><td>${escapeHtml(row.iterations)}</td><td>${escapeHtml(ms(row.duration_ms.med))}</td><td>${escapeHtml(ms(row.duration_ms.p95))}</td><td>${escapeHtml(ms(row.duration_ms.p99))}</td>${baseCells(previous?.workflows_p95?.[row.workflow], row.duration_ms.p95)}${noise === undefined ? "" : `<td>${spread(noise.workflows[row.workflow])}</td>`}</tr>`,
    )
    .join("\n")
  const noiseNote = shared
    ? ""
    : noise === undefined
      ? `<p class="muted">${escapeHtml("The p95 spread appears once the key has at least three comparable runs (same address, LOAD/ and schedule).")}</p>`
      : `<p class="muted">${escapeHtml(`p95 spread is (max − min) / median over the last ${noise.runs} comparable runs; overall ±${(noise.p95 * 100).toFixed(0)}%. The CLI gate adds it to the regression each step and workflow may have.`)}</p>`
  return `<h2>Response time by step and workflow</h2>
${operations.length >= 2 ? `<table class="stages">${head("Step", "Requests")}\n${stepRows}\n</table>` : ""}
${workflows.length >= 2 ? `<table class="stages">${head("Workflow (iteration duration)", "Iterations")}\n${workflowRows}\n</table>` : ""}
${noiseNote}`
}

/** What each region's generator measured in a multi-region run; a lost part has no numbers. */
export function renderRegions(summary: SharedSummary): string {
  const regions = summary.regions
  if (regions === undefined || regions.length === 0) return ""
  // Части одного региона (media-machines) различаются номером: «fra #2».
  const labelOf = (region: string, index: number) =>
    regions.filter((other) => other.region === region).length > 1 ? `${region} #${index + 1}` : region
  const rows = regions
    .map((part, index) => {
      const share = `${Number((part.share * 100).toFixed(1))}%`
      if (part.lost || part.requests === undefined)
        return `<tr><td>${escapeHtml(labelOf(part.region, index))}</td><td>${share}</td><td colspan="5">${escapeHtml(lostRegionText(part))}</td></tr>`
      const latency = part.latency_ms
      return `<tr><td>${escapeHtml(labelOf(part.region, index))}</td><td>${share}</td><td>${part.requests}</td><td>${(part.rps_actual ?? 0).toFixed(1)}</td><td>${latency ? ms(latency.med) : "—"}</td><td>${latency ? ms(latency.p95) : "—"}</td><td>${((part.failed_rate ?? 0) * 100).toFixed(2)}%</td></tr>`
    })
    .join("\n")
  return `<h2>Regions</h2>
<table class="stages"><tr><th>Region</th><th>Share of plan</th><th>Requests</th><th>Requests/s</th><th>p50</th><th>p95</th><th>Errors</th></tr>
${rows}
</table>
<p class="muted">The generators started together, each with its share of the plan. Overall percentiles come from the merged histograms of the regions.</p>`
}

/** The machines of a run; one machine in each region is already in the table of regions. */
export function renderMachines({ parts = [], regions }: SharedSummary): string {
  if (parts.length < 2 || (regions !== undefined && regions.length >= parts.length)) return ""
  const rows = parts.map(({ name, share, requests, latency_ms, failed_rate, cpu_peak_pct, lost_at_s, outlier }) => {
    const label = `<td>${escapeHtml(name)}${outlier === undefined ? "" : ` <strong>(${outlier.join(", ")})</strong>`}</td><td>${Number((share * 100).toFixed(1))}%</td>`
    if (lost_at_s !== undefined)
      return `<tr>${label}<td colspan="5">lost at ${Number(lost_at_s.toFixed(0))} s</td></tr>`
    return `<tr>${label}<td>${requests ?? "—"}</td><td>${latency_ms ? ms(latency_ms.med) : "—"}</td><td>${latency_ms ? ms(latency_ms.p95) : "—"}</td><td>${pctOf(failed_rate ?? 0)}</td><td>${cpu_peak_pct === undefined ? "—" : `${cpu_peak_pct.toFixed(0)}%`}</td></tr>`
  })
  return `<h2>Machines</h2>
<table class="stages"><tr><th>Machine</th><th>Share of plan</th><th>Requests</th><th>p50</th><th>p95</th><th>Errors</th><th>Peak CPU</th></tr>
${rows.join("\n")}
</table>`
}

type DiagnosticsSpec = Pick<ReportPublicSpec, "stop_conditions" | "target_origin" | "target_origins" | "client">
type DiagnosticsOptions = { readonly shared?: boolean }

/** Insights minus what the verdict already says and what LOAD/ turned off: `top` by the cabinet's quota, then the rest. */
function diagnosticsOf(summary: SharedSummary, spec?: DiagnosticsSpec, options?: DiagnosticsOptions) {
  const safeSummary = options?.shared === true ? ({ ...summary, previous: undefined } as SharedSummary) : summary
  const conditions = spec?.stop_conditions?.conditions
  const off = spec?.client?.notes_off ?? {}
  const triggered = triggeredInsightsOf(safeSummary, undefined, {
    ...(conditions === undefined ? {} : { conditions }),
    targetOriginsCount: Math.max(1, spec?.target_origins?.length ?? 1),
  }).filter((i) => i.rule !== "not_delivered" && i.rule !== "slo_stop" && off[i.rule] === undefined)
  const top = selectInsights(triggered)
  return { top, rest: triggered.filter((insight) => !top.includes(insight)) }
}

/** Diagnostics in the static report: same rules, texts and quota as the cabinet; the rest is under Notes. */
export function renderDiagnostics(
  summary: SharedSummary,
  spec?: DiagnosticsSpec,
  options?: DiagnosticsOptions,
): string {
  const { top } = diagnosticsOf(summary, spec, options)
  if (top.length === 0) return ""
  return `<h2>Diagnostics</h2>
<ul class="diagnostics">${top.map((i) => `<li>${escapeHtml(insightLineEn(i))}</li>`).join("\n")}</ul>`
}

/** С этой доли занятых портов отчёт о них говорит. */
const PORTS_NEAR = 0.8
const pctOf = (share: number) => `${(share * 100).toFixed(1)}%`

/** The requests of each step by label, and the metrics the scenario records itself. */
export function renderLabelsAndMetrics(summary: Pick<SharedSummary, "labels" | "custom" | "regions">): string {
  const metrics = summary.custom ?? []
  const cell = (text: string) => `<td>${escapeHtml(text)}</td>`
  const sets = summary.labels ?? []
  const nameOf = (names: readonly string[], v: readonly string[]) =>
    names.map((name, i) => `${name}=${v[i]}`).join(", ")
  const steps = sets
    .filter((set) => set.kind === "step")
    .flatMap(({ of, names, rows, other, folded }) =>
      [
        ...rows.map((row) => ({ title: nameOf(names, row.v), row })),
        ...(other === undefined
          ? []
          : [{ title: `everything else, about ${folded?.values ?? 0} combinations`, row: other }]),
      ].map(
        ({ title, row }) =>
          `<tr>${cell(of)}${cell(title)}<td>${row.requests}</td><td>${pctOf(row.requests === 0 ? 0 : row.failed / row.requests)}</td>${cell(ms(row.p50_ms))}${cell(ms(row.p95_ms))}${cell(ms(row.p99_ms))}</tr>`,
      ),
    )
  const own = metrics.flatMap(({ name, kind, unit, value, stages = [] }) => {
    const split = sets.find((set) => set.kind === "metric" && set.of === name)
    const line = (title: string, of: MetricCell) => `<tr>${cell(title)}${cell(metricText(kind, of, unit))}</tr>`
    return [
      line(name, value),
      ...(stages.length < 2 ? [] : stages.map((stage) => line(`${name}, stage ${stage.stage}`, stage.value))),
      ...(split?.rows ?? []).flatMap((row) =>
        row.value === undefined ? [] : [line(`${name}, ${nameOf(split!.names, row.v)}`, row.value)],
      ),
      ...(split?.other?.value === undefined ? [] : [line(`${name}, everything else`, split.other.value)]),
    ]
  })
  const parts = (summary.regions ?? []).length > 1 && metrics.some(({ kind }) => kind === "gauge")
  return [
    ...(steps.length === 0
      ? []
      : [
          `<h2>By label</h2><div class="table-scroll"><table><tr><th>Step</th><th>Labels</th><th>Requests</th><th>Errors</th><th>p50</th><th>p95</th><th>p99</th></tr>\n${steps.join("\n")}\n</table></div>`,
        ]),
    ...(own.length === 0
      ? []
      : [
          `<h2>Metrics of the scenario</h2><div class="table-scroll"><table><tr><th>Metric</th><th>Value</th></tr>\n${own.join("\n")}\n</table></div>${parts ? `<p class="muted">A gauge is not added up over machines: its last value is the latest record of any of them.</p>` : ""}`,
        ]),
  ].join("\n")
}

/** What the server says about its own time, and each answer of a chain of redirects. */
export function renderServerAndHops(
  summary: Pick<
    SharedSummary,
    "server_timing" | "server_timing_invalid" | "hops" | "operations" | "requests" | "auxiliary"
  >,
): string {
  const cells = (row: { med_ms: number; p95_ms: number; p99_ms: number }) =>
    [row.med_ms, row.p95_ms, row.p99_ms].map((value) => `<td>${escapeHtml(ms(value))}</td>`).join("")
  const invalid = summary.server_timing_invalid ?? 0
  const server = [...Map.groupBy(summary.server_timing ?? [], (row) => row.step)].flatMap(([step, rows]) => {
    const total = rows.find((row) => row.name === "total")
    const whole = summary.operations?.find((row) => row.operation === step)?.latency_ms
    return [
      ...rows.map(
        (row) => `<tr><td>${escapeHtml(step)}</td><td>${escapeHtml(row.name)}</td><td>${row.n}</td>${cells(row)}</tr>`,
      ),
      ...(total === undefined || whole === undefined
        ? []
        : [
            `<tr><td>${escapeHtml(step)}</td><td>answer minus total (network, queue)</td><td></td>${cells({
              med_ms: Math.max(0, whole.med - total.med_ms),
              p95_ms: Math.max(0, whole.p95 - total.p95_ms),
              p99_ms: Math.max(0, whole.p99 - total.p99_ms),
            })}</tr>`,
          ]),
    ]
  })
  const hops = summary.hops ?? []
  const extra = (summary.auxiliary ?? [])
    .filter((row) => row.purpose === "hop" || row.purpose === "auth")
    .reduce((sum, row) => sum + row.requests, 0)
  return [
    ...(server.length === 0 && invalid === 0
      ? []
      : [
          `<h2>Server-Timing</h2>${server.length === 0 ? "" : `<table><tr><th>Step</th><th>Metric</th><th>Answers</th><th>p50</th><th>p95</th><th>p99</th></tr>\n${server.join("\n")}\n</table>`}${invalid === 0 ? "" : `<p class="muted">${invalid} metrics had a duration that is not a time: they are not counted.</p>`}`,
        ]),
    ...(hops.length === 0
      ? []
      : [
          `<h2>Redirects, answer by answer</h2><p class="muted">${summary.requests} requests of the scenario, ${summary.requests + extra} sent over the network.</p><table><tr><th>Step</th><th>Answer</th><th>Requests</th><th>Codes</th><th>p50</th><th>p95</th><th>p99</th></tr>\n${hops
            .map(
              (row) =>
                `<tr><td>${escapeHtml(row.step)}</td><td>${row.hop}${row.kind === "auth" ? " (sign-in)" : ""}</td><td>${row.requests}</td><td>${escapeHtml(
                  Object.entries(row.statuses ?? {})
                    .map(([code, n]) => `${code === "0" ? "no answer" : code} ×${n}`)
                    .join(", "),
                )}</td>${cells(row)}</tr>`,
            )
            .join("\n")}\n</table>`,
        ]),
  ].join("\n")
}

const tlsText = (
  { tls_connections: rows = [] }: Pick<SharedSummary, "tls_connections">,
  { full, resumed, full_ms, resumed_ms }: TlsHandshakes,
): string => {
  const timed = (count: number, ms: TlsHandshakes["full_ms"]) =>
    `${count}${ms === undefined ? "" : ` (p50 ${ms.med.toFixed(1)} ms, p95 ${ms.p95.toFixed(1)} ms)`}`
  const agreed = rows.map(({ version, cipher, group, connections }) =>
    [version === "" ? "" : `TLS ${version}`, cipher, group, `×${connections}`].filter((part) => part !== "").join(" "),
  )
  return `<p><strong>TLS handshakes:</strong> ${timed(full, full_ms)} full, ${timed(resumed, resumed_ms)} resumed. ${escapeHtml(agreed.join("; "))}.</p>`
}

/** Меньше стольких дней до конца сертификата — предупреждение; у движка тот же предел. */
const CERTIFICATE_DAYS = 14
const certificateText = (row: Certificate): string => {
  const names = [...row.names, ...(row.names_more === undefined ? [] : [`${row.names_more} more`])].join(", ")
  const text = `${row.host}: ${row.subject || "no subject"} (${names}), issued by ${row.issuer}, chain of ${row.chain_len}, valid until ${row.not_after.slice(0, 10)}, ${row.days_left} days left${row.unverified === true ? "; not verified: certificate checks are off" : ""}`
  return `<p${row.days_left < CERTIFICATE_DAYS ? ' class="warn"' : ""}><strong>Certificate</strong> of ${escapeHtml(text)}.</p>`
}

/** HTTP timing phases, connection reuse, OK vs Error latency, and payload throughput/size. */
export function renderHttpTiming(
  summary: SharedSummary,
  spec?: Pick<ReportPublicSpec, "target_origins" | "target_origin">,
  options?: { readonly shared?: boolean },
): string {
  const timing = summary.timing_ms
  const phases: string[] = []
  const phaseLabels = {
    blocked: "Blocked (waiting for a connection)",
    dns: "DNS",
    connect: "Connect",
    tls: "TLS",
    dial: "Dial (DNS+Connect+TLS)",
    send: "Send (Request body)",
    wait: "Wait (TTFB)",
    receive: "Receive (Download)",
  } as const
  for (const phase of ["blocked", "dns", "connect", "tls", "dial", "send", "wait", "receive"] as const) {
    const value = timing?.[phase]
    if (value === undefined) continue
    phases.push(
      `<tr><td>${escapeHtml(phaseLabels[phase])}</td><td>${escapeHtml(ms(value.med))}</td><td>${escapeHtml(ms(value.p95))}</td><td>${value.p99 === undefined ? "—" : escapeHtml(ms(value.p99))}</td></tr>`,
    )
  }
  const parts: string[] = []
  if (phases.length > 0) {
    parts.push(
      `<h3>HTTP timing phases</h3><table><tr><th>Phase</th><th>p50</th><th>p95</th><th>p99</th></tr>\n${phases.join("\n")}\n</table>`,
    )
  }
  const connections = connectionLines(summary)
  if (connections.length > 0)
    parts.push(`<p><strong>Connections:</strong> ${connections.map(escapeHtml).join("<br>")}</p>`)
  const rows = options?.shared === true ? [] : (summary.connections?.by_address ?? [])
  if (rows.length > 1 || rows.some((row) => row.refused + row.reset > 0))
    parts.push(
      `<h3>Connections by address</h3><table><tr><th>Address</th><th>Opened</th><th>Refused</th><th>Reset</th><th>Requests</th><th>p95</th></tr>\n${rows
        .map(
          (row) =>
            `<tr${row.refused + row.reset > 0 ? ' class="bad"' : ""}><td>${escapeHtml(row.address === "_other" ? "the rest" : `${row.address} ${row.host}`)}</td><td>${row.opened}</td><td>${row.refused}</td><td>${row.reset}</td><td>${row.requests}</td><td>${row.p95_ms === undefined ? "—" : escapeHtml(ms(row.p95_ms))}</td></tr>`,
        )
        .join("\n")}\n</table>`,
    )
  if (summary.connections === undefined && summary.new_conns !== undefined && summary.requests > 0) {
    const targets = Math.max(1, spec?.target_origins?.length ?? 1)
    const peakInFlight = Math.max(0, ...(summary.timeline ?? []).map((p) => p.in_flight))
    const allowance = peakInFlight * targets
    const excess = Math.max(0, summary.new_conns - allowance)
    const reuse = Math.min(1, Math.max(0, 1 - excess / summary.requests))
    parts.push(
      `<p><strong>Connection reuse:</strong> ${pctOf(reuse)} (${summary.new_conns} new connections of ${summary.requests} requests).</p>`,
    )
  }
  if (summary.tls_handshakes !== undefined) parts.push(tlsText(summary, summary.tls_handshakes))
  for (const row of summary.certificates ?? []) parts.push(certificateText(row))
  if (summary.ports !== undefined && summary.ports.in_use_max >= PORTS_NEAR * summary.ports.limit) {
    parts.push(
      `<p class="warn"><strong>Generator ports:</strong> up to ${summary.ports.in_use_max} of ${summary.ports.limit} were taken at once. Beyond the limit new connections fail with generator_ports: close them with connections.close: reset, or start from more addresses.</p>`,
    )
  }
  if (summary.generator_errors !== undefined) {
    parts.push(
      `<p class="warn"><strong>Generator errors, not the target's:</strong> ${escapeHtml(generatorErrorsText(summary.generator_errors))}. These requests never left the generator: they are not in the request count, the error rate or the SLO.</p>`,
    )
  }
  if (summary.addresses !== undefined && summary.addresses.length > 0) {
    const uneven = unevenAddresses(summary.addresses)
    parts.push(
      `<p><strong>Target addresses</strong> (dns.select ${escapeHtml(summary.dns_select ?? "")}): ${escapeHtml(addressesText(summary.addresses))}.${uneven === undefined ? "" : ` ${escapeHtml(unevenAddressesText(uneven))}`}</p>`,
    )
  }
  if (summary.overrides !== undefined && summary.overrides.length > 0)
    parts.push(
      `<p><strong>Address overrides:</strong> ${overridesText(summary.overrides).map(escapeHtml).join("; ")}. The load did not go where DNS points.</p>`,
    )
  if (summary.families !== undefined)
    parts.push(`<p>Connections: ${summary.families.v4} over IPv4, ${summary.families.v6} over IPv6.</p>`)
  for (const line of dnsText(summary.dns ?? [])) parts.push(`<p>DNS: ${escapeHtml(line)}.</p>`)
  if (summary.resent !== undefined) {
    const rows = (summary.operations ?? []).flatMap((op) => {
      const text = resentText(op.resent)
      return text === "" ? [] : [`<br><code>${escapeHtml(op.operation)}</code>: ${escapeHtml(text)}`]
    })
    parts.push(
      `<p><strong>Sent beyond the requests above:</strong> ${escapeHtml(resentText(summary.resent))}. The scenario does not see these; the target's own request count is higher by them.${rows.join("")}</p>`,
    )
  }
  if (summary.auxiliary !== undefined && summary.auxiliary.length > 0)
    parts.push(
      `<p><strong>Requests the generator added itself:</strong> they load the target, but are not in the request count, the error rate or the SLO.${summary.auxiliary.map((row) => `<br>${escapeHtml(auxiliaryText(row))}`).join("")}</p>`,
    )
  if (summary.preflights !== undefined) parts.push(`<p>${escapeHtml(preflightText(summary.preflights))}.</p>`)
  if (summary.browser_cache !== undefined) parts.push(`<p>${escapeHtml(browserCacheText(summary.browser_cache))}.</p>`)
  if (summary.resources !== undefined) parts.push(`<p>${escapeHtml(pageResourcesText(summary.resources))}.</p>`)
  const calls = (summary.operations ?? []).flatMap((op) =>
    op.grpc === undefined ? [] : [`<br><code>${escapeHtml(op.operation)}</code>: ${escapeHtml(grpcText(op.grpc))}`],
  )
  const graphql = (summary.operations ?? []).flatMap((op) =>
    op.graphql === undefined
      ? []
      : [`<br><code>${escapeHtml(op.operation)}</code>: ${escapeHtml(graphqlText(op.graphql))}`],
  )
  if (graphql.length > 0) parts.push(`<p><strong>GraphQL answers with errors:</strong>${graphql.join("")}</p>`)
  const mcp = (summary.operations ?? []).flatMap((op) =>
    op.mcp === undefined ? [] : [`<br><code>${escapeHtml(op.operation)}</code>: ${escapeHtml(mcpText(op.mcp))}`],
  )
  if (mcp.length > 0) parts.push(`<p><strong>MCP calls:</strong>${mcp.join("")}</p>`)
  const links = (summary.operations ?? []).flatMap((op) => {
    const text = op.connection === undefined ? undefined : connectionText(op.connection, options?.shared !== true)
    return text === undefined ? [] : [`<br><code>${escapeHtml(op.operation)}</code>: ${escapeHtml(text)}`]
  })
  if (links.length > 0) parts.push(`<p><strong>Connections by step:</strong>${links.join("")}</p>`)
  if (calls.length > 0) parts.push(`<p><strong>gRPC calls by status:</strong>${calls.join("")}</p>`)
  const versions = httpVersionsText(summary.operations ?? [])
  if (versions !== "") parts.push(`<p><strong>Responses by HTTP version:</strong> ${versions}.</p>`)
  const traffic = trafficLine(summary)
  if (traffic !== undefined) parts.push(`<p><strong>Traffic:</strong> ${escapeHtml(traffic)}.</p>`)
  if (traffic === undefined && summary.bytes_in !== undefined && summary.duration_s > 0) {
    const mbps = summary.bytes_in / summary.duration_s / 1_000_000
    const avgBytes = summary.requests > 0 ? summary.bytes_in / summary.requests : 0
    parts.push(
      `<p><strong>Payload:</strong> ${mbps.toFixed(3)} MB/s, average response size ${Math.round(avgBytes)} B (total ${summary.bytes_in} B).</p>`,
    )
    const compressed = (summary.operations ?? []).flatMap((op) => {
      const text = compressionText(op)
      return text === undefined ? [] : [`<br><code>${escapeHtml(op.operation)}</code>: ${escapeHtml(text)}`]
    })
    if (compressed.length > 0) parts.push(`<p><strong>Compressed responses:</strong>${compressed.join("")}</p>`)
  }
  if (summary.failed_rate > 0 && summary.latency_hist !== undefined && summary.err_latency_hist !== undefined) {
    const okHist = subtractHistograms(summary.latency_hist, summary.err_latency_hist)
    const q = (hist: Histogram, q: number) => histogramQuantile(hist, q)
    const row = (name: string, hist: Histogram) =>
      `<tr><td>${name}</td><td>${escapeHtml(q(hist, 0.5) === undefined ? "—" : ms(q(hist, 0.5)!))}</td><td>${escapeHtml(q(hist, 0.95) === undefined ? "—" : ms(q(hist, 0.95)!))}</td><td>${escapeHtml(q(hist, 0.99) === undefined ? "—" : ms(q(hist, 0.99)!))}</td></tr>`
    parts.push(
      `<h3>OK vs Error latency</h3><table><tr><th>Class</th><th>p50</th><th>p95</th><th>p99</th></tr>\n${row("OK latency", okHist)}\n${row("Error latency", summary.err_latency_hist)}\n</table>`,
    )
  }
  return parts.length === 0 ? "" : `<h2>HTTP timing and payload</h2>\n${parts.join("\n")}`
}

const CODE_CLASSES = [
  ["2xx", "hsl(210 45% 72%)"],
  ["3xx", "hsl(210 10% 65%)"],
  ["4xx", "hsl(38 85% 50%)"],
  ["5xx", "hsl(8 70% 45%)"],
  ["no answer", "hsl(285 35% 40%)"],
] as const
const PHASE_LINES = [
  ["connect", "hsl(38 85% 45%)"],
  ["wait", "hsl(210 80% 42%)"],
  ["receive", "hsl(150 50% 35%)"],
] as const

/** Codes and p95 of the phases over time: in which second the errors began and what had grown before. */
export function renderBreakdown(summary: Pick<SharedSummary, "timeline" | "reduced">): string {
  const points = (summary.timeline ?? []).filter((point) => point.more !== undefined && point.sent > 0)
  if (points.length === 0)
    return summary.reduced?.some((row) => row.what === "timeline_more")
      ? `<p class="muted">Codes and phases per second did not fit into the summary.</p>`
      : ""
  if (points.length < 2) return ""
  const [left, width, height] = [44, 600, 90]
  const start = points[0]!.t_s
  const span = points.at(-1)!.t_s + points.at(-1)!.seconds - start
  const x = (t: number) => (left + ((t - start) / span) * width).toFixed(1)
  const legend = (items: ReadonlyArray<readonly [string, string]>) =>
    items.map(([name, color]) => `<span style="color:${color}">■</span> ${name}`).join(" ")
  const svg = (label: string, max: string, inside: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${label}" viewBox="0 0 ${left + width + 8} ${height + 24}" width="100%" style="max-width:${left + width + 8}px"><text x="${left - 4}" y="14" text-anchor="end" font-size="10" fill="currentColor">${escapeHtml(max)}</text>${inside}<text x="${left}" y="${height + 20}" font-size="10" fill="currentColor">${escapeHtml(Math.round(start))} s</text><text x="${left + width}" y="${height + 20}" text-anchor="end" font-size="10" fill="currentColor">${escapeHtml(Math.round(start + span))} s</text></svg>`

  const rate = (point: TimelinePoint) =>
    point.more!.status.reduce((sum, n) => sum + n, 0) / Math.max(point.seconds, 0.001)
  const top = Math.max(1, ...points.map(rate))
  const bars = points.flatMap((point) => {
    const { status, reasons = {} } = point.more!
    const note = `${Math.round(point.t_s)} s: ${CODE_CLASSES.flatMap(([name], i) => (status[i] ? [`${name} ${status[i]}`] : [])).join(", ")}${Object.entries(
      reasons,
    )
      .map(([name, n]) => ` · ${name} ×${n}`)
      .join("")}`
    let floor = height
    return CODE_CLASSES.flatMap(([, color], i) => {
      const n = status[i] ?? 0
      if (n === 0) return []
      const tall = (n / Math.max(point.seconds, 0.001) / top) * (height - 6)
      floor -= tall
      const wide = Math.max(1, (point.seconds / span) * width - 0.5)
      return [
        `<rect x="${x(point.t_s)}" y="${floor.toFixed(1)}" width="${wide.toFixed(1)}" height="${tall.toFixed(1)}" fill="${color}"><title>${escapeHtml(note)}</title></rect>`,
      ]
    })
  })
  const p95 = (point: TimelinePoint, phase: "connect" | "wait" | "receive") => point.more!.phases?.[phase]?.[1]
  const slowest = Math.max(0.001, ...points.flatMap((point) => PHASE_LINES.map(([phase]) => p95(point, phase) ?? 0)))
  const lines = PHASE_LINES.map(([phase, color]) => {
    const at = points.flatMap((point) => {
      const value = p95(point, phase)
      return value === undefined
        ? []
        : [`${x(point.t_s + point.seconds / 2)},${(height - (value / slowest) * (height - 6)).toFixed(1)}`]
    })
    return `<polyline points="${at.join(" ")}" fill="none" stroke="${color}" stroke-width="1.5"/>`
  })
  return `<section class="breakdown"><h2>Codes and phases over time</h2>
<p class="muted">Requests/s by answer: ${legend(CODE_CLASSES)}</p>
${svg("Answers by code over time", `${top.toFixed(0)}/s`, bars.join(""))}
<p class="muted">p95 of a phase: ${legend(PHASE_LINES)}</p>
${svg("Phases over time", ms(slowest), lines.join(""))}</section>`
}

/** Compact pure-SVG latency heatmap over timeline histograms (≤ 120 columns × ≤ 32 rows). */
export function renderLatencyHeatmap(
  timeline: ReadonlyArray<TimelinePoint> | undefined,
  marks: ReadonlyArray<RunMark> = [],
): string {
  const points = (timeline ?? []).filter(
    (p): p is TimelinePoint & { latency_hist: Histogram } =>
      p.latency_hist !== undefined && histogramTotal(p.latency_hist) > 0,
  )
  if (points.length < 5) return ""
  const groupSize = Math.ceil(points.length / 120)
  const columns: Array<{ t_s: number; hist: Histogram }> = []
  for (let i = 0; i < points.length; i += groupSize) {
    const group = points.slice(i, i + groupSize)
    const hist = addHistograms(group.map((p) => p.latency_hist))
    if (hist !== undefined) columns.push({ t_s: group[0]!.t_s, hist })
  }
  if (columns.length === 0) return ""
  let scale = 1
  let rawMin = 0
  let rawMax = -1
  let span = 0
  const maxScale = Math.min(...columns.map((c) => c.hist.scale))
  const scaleCandidates = [...new Set([3, 2, 1].map((candidate) => Math.min(candidate, maxScale)))]
  for (const candidate of scaleCandidates) {
    const downs = columns.map((c) => downscale(c.hist, candidate))
    let minIndex = Infinity
    let maxIndex = -Infinity
    for (const h of downs) {
      for (let i = 0; i < h.counts.length; i++) {
        if ((h.counts[i] ?? 0) > 0) {
          minIndex = Math.min(minIndex, h.offset + i)
          maxIndex = Math.max(maxIndex, h.offset + i)
        }
      }
    }
    if (!Number.isFinite(minIndex)) continue
    scale = candidate
    rawMin = minIndex
    rawMax = maxIndex
    span = maxIndex - minIndex + 1
    if (span <= 32) break
  }
  if (span <= 0) return ""
  const rows = Math.min(32, span)
  const middleStart = span > 32 ? rawMin + Math.floor((span - 30) / 2) : rawMin
  const middleEnd = middleStart + 29
  const rowOf = (index: number): number => {
    if (span <= 32) return index - rawMin
    if (index < middleStart) return 0
    if (index > middleEnd) return 31
    return 1 + (index - middleStart)
  }
  const cellW = 3
  const cellH = 8
  const left = 44
  const top = 18
  const width = left + columns.length * cellW + 8
  const height = top + rows * cellH + 24
  const parts: string[] = []
  columns.forEach((col, colIndex) => {
    const h = downscale(col.hist, scale)
    const total = histogramTotal(h)
    if (total === 0) return
    const rowCounts = new Array<number>(rows).fill(0)
    for (let i = 0; i < h.counts.length; i++) {
      const count = h.counts[i] ?? 0
      if (count <= 0) continue
      const row = rowOf(h.offset + i)
      rowCounts[row] = (rowCounts[row] ?? 0) + count
    }
    for (let row = 0; row < rows; row++) {
      const count = rowCounts[row] ?? 0
      if (count <= 0) continue
      const share = count / total
      const lightness = Math.round(92 - 62 * Math.min(1, share))
      const x = left + colIndex * cellW
      const y = top + row * cellH
      parts.push(
        `<rect x="${x}" y="${y}" width="${cellW}" height="${cellH}" fill="hsl(210 80% ${lightness}%)"><title>${escapeHtml(Number(col.t_s.toFixed(1)))} s · ${escapeHtml(pctOf(share))}: ${count}</title></rect>`,
      )
    }
  })
  const labelCandidates = [
    { text: "10 ms", value: 10_000 },
    { text: "50 ms", value: 50_000 },
    { text: "200 ms", value: 200_000 },
    { text: "1 s", value: 1_000_000 },
  ]
    .flatMap(({ text, value }) => {
      const index = Math.ceil(Math.log2(value) * 2 ** scale) - 1
      if (index < rawMin || index > rawMax) return []
      return [{ text, row: rowOf(index) }]
    })
    .sort((a, b) => a.row - b.row)
  const placedLabels: Array<{ text: string; y: number }> = []
  for (const label of labelCandidates) {
    const y = top + (label.row + 0.5) * cellH
    if (placedLabels.length > 0 && y - placedLabels[placedLabels.length - 1]!.y < 11) continue
    placedLabels.push({ text: label.text, y })
  }
  const labels = placedLabels
    .map(
      ({ text, y }) =>
        `<text x="2" y="${Number(y.toFixed(1))}" font-size="9" fill="#555" dominant-baseline="middle">${escapeHtml(text)}</text>`,
    )
    .join("")
  const xTicks = [0, Math.floor(columns.length / 2), columns.length - 1]
    .filter((n, i, arr) => n >= 0 && arr.indexOf(n) === i)
    .map(
      (n) =>
        `<text x="${left + n * cellW}" y="${top + rows * cellH + 15}" font-size="9" fill="#555" text-anchor="${n === 0 ? "start" : n === columns.length - 1 ? "end" : "middle"}" data-at="${columns[n]!.t_s}">${escapeHtml(Number(columns[n]!.t_s.toFixed(1)))} s</text>`,
    )
    .join("")
  // Отметка стоит у первого столбца не раньше неё; после последнего рисовать негде — она в списке.
  const markLines = marks
    .flatMap((mark) => {
      const column = columns.findIndex((col) => col.t_s * 1000 >= mark.at_ms)
      if (column < 0) return []
      const x = left + column * cellW
      return `<line class="run-mark" x1="${x}" x2="${x}" y1="${top - 6}" y2="${top + rows * cellH}" stroke="#c0392b" stroke-dasharray="3 2"><title>${markTime(mark.at_ms)} ${escapeHtml(mark.text)}</title></line>`
    })
    .join("")
  return `<section class="latency-heatmap"><h2>Latency Heatmap</h2><svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Latency Heatmap" data-columns="${columns.length}" data-rows="${rows}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${labels}${parts.join("")}${markLines}${xTicks}</svg></section>`
}

const reportSpecOf = looseObjectReader<ReportPublicSpec>()
/** Сводка из D1: только summary/2 (прежние переведены в D1 задачей 22a). */
const reportSummaryOf: (json: string) => SharedSummary = jsonReader(StoredSummary)

export function renderReport(
  run: ReportRunInput,
  designCss: string,
  options: Readonly<{
    view?: TimesView | undefined
    selected?: Selected | undefined
    incomplete?: boolean
    /** Текст public/report-view.js: его передаёт CLI, как и `designCss`. */
    script?: string
    /** Готовая разметка после отчёта: тела ответов, только в файл на диске. */
    tail?: string
  }> = {},
): string {
  // A run without a summary (stopped, never started, no result) gets a status page, not a report.
  if (run.summary === null || run.summary === undefined) return renderPending(run, designCss)
  const { header, body } = reportParts(run, run.summary, options)
  return page(
    `Load test report ${run.id}`,
    `<h1>Load test report</h1>\n${header}\n${body}${options.tail ?? ""}`,
    designCss,
    "",
    options.script,
  )
}

/**
 * The report without its page: `header` (target, mode, digest) and `body` (every section, already escaped).
 * The account's analysis page (src/ui/report.tsx) puts its charts between them.
 */
export function reportParts(
  run: ReportRunInput,
  summaryJson: string,
  options?: Readonly<{
    shared?: boolean
    view?: TimesView | undefined
    /** Какие шаги и ступени показать; итоги — по всем. */
    selected?: Selected | undefined
    /** В файле нет итога прогона: числа — до обрыва. */
    incomplete?: boolean
  }>,
): { header: string; body: string } {
  const shared = options?.shared === true
  const spec = reportSpecOf(run.spec)
  const summary = reportSummaryOf(summaryJson)
  // Строки таблиц — отобранные, вердикты и итоги — по целой сводке.
  const shown = shownPart(summary, options?.selected)
  const row = (name: string, value: string) => `<tr><td>${name}</td><td>${escapeHtml(value)}</td></tr>`
  const statuses = Object.entries(summary.statuses)
    .map(([name, count]) => row(`Responses ${escapeHtml(name)}`, String(count)))
    .join("")
  // Главные числа — без разогрева; таблица фаз, потоков и сбоев ниже считает весь прогон.
  const headline = measuredView(summary)
  const measured = measuredLine(summary)
  const reduced = reducedLine(summary)
  const unmeasured = unmeasuredLine(summary)
  const list = (title: string, lines: ReadonlyArray<string>) =>
    lines.length === 0
      ? ""
      : `<h2>${title}</h2>\n<ul class="diagnostics">${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("\n")}</ul>`
  const machine = machineLine(summary)
  const notes =
    (failedSetup(summary) !== undefined ? "" : list("Warnings", warningLines(summary))) +
    (machine === undefined ? "" : `<p class="warn">${escapeHtml(machine)}.</p>`)
  const outcomes =
    list("Iterations that did not finish", outcomeLines(headline)) +
    list("End of the schedule and pace", endLines(summary)) +
    list("Users", userSetupLines(summary)) +
    list("Visitors", visitorLines(summary)) +
    list("Data rows", [...dataLines(summary), ...skewLines(summary)]) +
    list("Queues and maps", storeLines(summary)) +
    list("Direct calls", directCallLines(summary)) +
    list("Deliveries", deliveryLines(summary)) +
    list("Helpers, not in the totals", helperLines(summary)) +
    list("Saved files", captureLines(summary)) +
    list("File of details by second", detailLines(summary)) +
    list("Files of raw requests", sampleFileLines(summary)) +
    list("Apdex: how many answers were fast enough", apdexLines(summary, spec.apdex)) +
    list("Awkward strings that failed", naughtyLines(summary)) +
    list(
      "Load in requests",
      [requestRateLine(summary)].filter((line) => line !== undefined),
    ) +
    list("Target addresses", targetAddressLines(summary)) +
    list("Proxies in front of the target", proxyLines(summary)) +
    list("Request caps", throttleLines(summary)) +
    list("Gathering points", gatherLines(summary)) +
    list("Limited steps", limitLines(summary)) +
    list("Simulated steps", simulatedLines(summary))
  const loadWorkflows = spec.workflows.filter((w) => w.background !== true)
  const workflowsLabel = loadWorkflows.map((w) => `${w.id} (${w.steps} step${w.steps === 1 ? "" : "s"})`).join(", ")
  const modeLabel = spec.smoke
    ? `smoke (${loadWorkflows.length} workflow${loadWorkflows.length === 1 ? "" : "s"})`
    : spec.closed
      ? `closed: ${spec.closed.users} users, at most ${spec.closed.max_rate ?? spec.rps} it/s, ${spec.duration_s} s (at most ~${spec.planned_iterations} iterations)`
      : summary.search?.unit === "rooms"
        ? `capacity search ${searchRangeText(summary.search)}, ${summary.duration_s} s`
        : `peak ${spec.rps} it/s for ${spec.duration_s} s (~${spec.planned_iterations} iterations)`
  const setupFail = failedSetup(summary)
  const setupFailed = setupFail !== undefined
  const setupBlock =
    setupFail === undefined
      ? ""
      : `<p class="verdict"><strong>Setup failed</strong>${escapeHtml(setupPlace(setupFail))}: no load ran, so the run has no load numbers. Fix the setup workflow and smoke again.</p>`
  const { teardown: _teardown, ...withoutTeardown } = summary
  const teardownWarn =
    (summary.teardown?.ok === false
      ? `<p class="warn"><strong>Teardown failed</strong>${summary.teardown.step ? ` at step ${escapeHtml(summary.teardown.step)}` : ""}: test data may be left on the target; remove it by hand. The load numbers stand.</p>`
      : "") +
    setupNotes(withoutTeardown)
      .map((note) => `<p class="warn">${escapeHtml(note[0]!.toUpperCase() + note.slice(1))}.</p>`)
      .join("")
  const backgroundTable =
    summary.background === undefined || summary.background.length === 0
      ? ""
      : `<h2>Background workflows</h2><p class="muted">Ran alongside the load at their own rate; not in the numbers, the verdict or the gate.</p><table><tr><th>Workflow</th><th>Iterations</th><th>Requests</th><th>Errors</th><th>p95</th></tr>${summary.background
          .map(
            (row) =>
              `<tr><td>${escapeHtml(row.workflow)}</td><td>${escapeHtml(row.iterations)}</td><td>${escapeHtml(row.requests)}</td><td>${(row.failed_rate * 100).toFixed(2)}%</td><td>${escapeHtml(ms(row.latency_ms.p95))}</td></tr>`,
          )
          .join("")}</table>`
  const groupP95 = (times: { p95: number } | undefined) => (times === undefined ? "–" : escapeHtml(ms(times.p95)))
  const groupTable =
    (summary.groups ?? []).length === 0
      ? ""
      : `<h2>Groups of steps</h2><p class="muted">One pass of a group: with its pauses, and only the time spent waiting for answers.</p><table><tr><th>Group</th><th>Passes</th><th>Failed</th><th>p95 with pauses</th><th>p95 of the answers</th></tr>${[
          ...Map.groupBy(summary.groups ?? [], ({ workflow }) => workflow),
        ]
          .map(
            ([workflow, rows]) =>
              `<tr><th colspan="5">${escapeHtml(workflow)}</th></tr>${rows
                .map(({ path, runs, failed = 0, duration_ms, response_ms }) => {
                  const parts = path.split("/")
                  return `<tr><td style="padding-left:${parts.length * 1.2}em">${escapeHtml(parts.at(-1))}</td><td>${escapeHtml(runs)}</td><td>${((failed / Math.max(runs, 1)) * 100).toFixed(2)}%</td><td>${groupP95(duration_ms)}</td><td>${groupP95(response_ms)}</td></tr>`
                })
                .join("")}`,
          )
          .join("")}</table>`
  const chargeNote =
    spec.local || spec.source !== undefined || shared ? "" : `<p class="muted">${escapeHtml(chargeLine(run))}</p>`
  const extraRows = [
    summary.business_operations !== undefined ? row("Workflows completed", String(summary.business_operations)) : "",
    summary.response_check_passed !== undefined
      ? row("Response checks passed", `${(summary.response_check_passed * 100).toFixed(2)}%`)
      : "",
  ].join("")
  const droppedWarn = [
    summary.unsent_dispatch > 0
      ? `<p class="warn"><strong>The generator fell behind and did not start ${escapeHtml(summary.unsent_dispatch)} iterations</strong> while it had room for them: this run did not deliver the planned load.</p>`
      : "",
    summary.iteration_budget !== undefined && summary.iteration_budget.not_started + summary.iteration_budget.cut > 0
      ? `<p class="warn">${escapeHtml(budgetText(summary.iteration_budget))}</p>`
      : "",
    summary.stop === undefined ? "" : `<p class="warn">${escapeHtml(stoppedText(summary.stop))}</p>`,
    summary.unsent_slot > 0
      ? `<p class="warn"><strong>${escapeHtml(summary.unsent_slot)} iterations never started:</strong> every slot was busy. Either the target was too slow for the load, or the run hit <code>--max-vus</code>: raise it (up to 2500) only if responses were fast.</p>`
      : "",
  ].join("")
  const overlapWarn = !spec.overlapped
    ? ""
    : shared
      ? `<p class="warn"><strong>Another run on the same address:</strong> Another run loaded the same target at the same time. Response times and the limit may be skewed.</p>`
      : `<p class="warn"><strong>Another run on the same address:</strong> another run of this key loaded the same target at the same time. Response times and the limit may be skewed, so this run is never picked as an automatic baseline.</p>`
  const sloStop = summary.slo_stop
  const sloBlock =
    sloStop === undefined
      ? ""
      : `<p class="verdict"><strong>The run stopped on its SLO</strong>${sloStop.stage_id ? ` at stage ${escapeHtml(sloStop.stage_id)}` : ""}: ${sloStop.breached.map(escapeHtml).join("; ")}. Later stages did not run.</p>`
  const warned = warnedConditions(summary, spec.stop_conditions?.conditions)
  const warnedBlock =
    warned.length === 0
      ? ""
      : `<p class="warn"><strong>Broken, but only a warning:</strong> ${warned.map(escapeHtml).join("; ")}.</p>`
  const stopLine = spec.stop_conditions
    ? ` · SLO stop: ${escapeHtml(describeStopConditions(spec.stop_conditions))}`
    : ""
  const targetStop = summary.target_stop
  const targetStopBlock =
    targetStop === undefined
      ? ""
      : `<p class="verdict"><strong>The run stopped itself: ${
          targetStop.reason === "not_ready"
            ? escapeHtml(targetStop.detail ?? "the target never got ready")
            : targetStop.reason === "certificate"
              ? "the target showed a certificate that is not valid for its name (unknown issuer or another name), or the name resolved to a private address"
              : "the target gave no HTTP response to ten requests in a row (connection refused or reset, a failed TLS handshake, or timeouts)"
        }.</strong> The run has no load numbers and does not show the target's limit. Check that the target is up and that its name, port and certificate point at your service, then smoke again.</p>`
  const generatorStopBlock =
    summary.generator_stop === undefined
      ? ""
      : `<p class="verdict"><strong>The run stopped itself:</strong> ${escapeHtml(generatorStopText(summary.generator_stop))}. Count only what ran before it.</p>`
  const scenarioStop = summary.scenario_stop
  const scenarioStopBlock =
    scenarioStop === undefined
      ? ""
      : `<p class="verdict"><strong>The scenario ${scenarioStop.mode === "mark" ? "marked" : "stopped"} the run</strong> at ${escapeHtml(`${scenarioStop.workflow}.${scenarioStop.step}`)} after ${escapeHtml(scenarioStop.at_s)} s (${escapeHtml(scenarioStop.count)} times): ${escapeHtml(scenarioStop.reason)}.</p>`
  const controlBlock =
    (summary.control ?? []).length === 0
      ? ""
      : `<p class="verdict"><strong>${escapeHtml(controlText(summary.control!))}.</strong> Its limits are shown, not judged, and no run is compared with it.</p>`
  const abort = summary.generator_abort
  const abortWarn =
    abort === undefined
      ? ""
      : `<p class="warn"><strong>The generator cut the run short</strong> (exit code ${escapeHtml(abort.exit_code)}${abort.reason ? `: <code>${escapeHtml(abort.reason)}</code>` : ""}). The results are incomplete: count only what ran; this run does not prove the target's limit. Support has been notified.</p>`
  const originsLabel = (spec.target_origins ?? [spec.target_origin]).join(", ")
  const tagsLine = spec.tags === undefined ? "" : ` · tags: ${spec.tags.map(escapeHtml).join(", ")}`
  const ownMachine = [
    ...(spec.machine?.cpus === undefined ? [] : [`${spec.machine.cpus} cores`]),
    ...(spec.machine?.memory_mb === undefined ? [] : [`${Math.round(spec.machine.memory_mb)} MB of memory`]),
  ].join(", ")
  const footerGenerator = spec.local
    ? "locally in the offline runner"
    : spec.source !== undefined
      ? "on the customer's own machine"
      : spec.machines !== undefined
        ? `on ${spec.machines} machines in ${escapeHtml(spec.region ?? DEFAULT_REGION)} with a shared start`
        : spec.regions !== undefined && summary.regions !== undefined
          ? `in ${summary.regions.length} regions with a shared start`
          : `in region ${escapeHtml(spec.region ?? spec.regions?.[0]?.region ?? DEFAULT_REGION)}`
  // По публичной ссылке видны только движок и время: команда, настройки, сборка и имена секретов — владельцу.
  const passportLines = passportRows({
    summary,
    engine: spec.engine,
    ...(shared ? {} : { client: spec.client }),
  })
  const passport =
    passportLines.length === 0
      ? ""
      : `\n<table class="passport">${passportLines.map(([name, value]) => row(name, value)).join("")}</table>`
  const startedAt = run.startedAt ?? (summary.started_at === undefined ? undefined : Date.parse(summary.started_at))
  const loadStart = run.loadStartedAt ?? (summary.started_at === undefined ? startedAt : Date.parse(summary.started_at))
  const linkContext = { links: spec.client?.links, runId: run.id, startedAt }
  const header = `${run.name ? `<p class="run-name"><strong>${escapeHtml(run.name)}</strong></p>` : ""}<p><code>${escapeHtml(originsLabel)}</code> · ${escapeHtml(workflowsLabel)}<br>
<span class="muted">${escapeHtml(modeLabel)}${stopLine}${tagsLine} · digest ${escapeHtml(spec.digest.slice(0, 19))} · run ${escapeHtml(run.id)} · ${escapeHtml(new Date(run.createdAt).toISOString())}</span></p>${options?.incomplete === true ? '<p class="warn"><strong>Incomplete:</strong> the file has no result of the run, so its numbers stop where it was cut.</p>' : ""}${options?.selected === undefined ? "" : `<p class="warn">${escapeHtml(options.selected.note)}</p>`}${passport}${shared ? "" : runLogsLink(linkContext, summary.duration_s)}${notesHtml(run)}${setupFailed ? "" : reportTools(summary, startedAt)}`
  const sourceNote =
    spec.source === undefined
      ? ""
      : `<p class="warn"><strong>Run on the customer's own machine</strong>${ownMachine === "" ? "" : ` (${escapeHtml(ownMachine)})`} and uploaded: CapacityLab did not measure these numbers.</p>`
  const body = `${sourceNote}${setupBlock}
${abortWarn}
${sloBlock}
${warnedBlock}
${targetStopBlock}${generatorStopBlock}${scenarioStopBlock}${controlBlock}
${chargeNote}
${teardownWarn}
${setupFailed ? "" : `<p class="big">p95 ${escapeHtml(ms(headline.latency_ms.p95))} · errors ${(headline.failed_rate * 100).toFixed(2)}%</p>${measured === undefined ? "" : `<p class="muted">${escapeHtml(measured)}</p>`}`}
${setupFailed || options?.view === undefined ? "" : renderTimes(shown, options.view)}
${droppedWarn}
${overlapWarn}
${notes}
${setupFailed ? "" : renderDiagnostics(summary, spec, { shared })}
${setupFailed ? "" : renderFailures(shown, spec.stop_conditions?.conditions, !shared)}
${setupFailed ? "" : renderChecks(shown, escapeHtml)}
${setupFailed || shared ? "" : renderFailureExamples(shown, escapeHtml)}
${setupFailed || shared ? "" : renderWaterfall(shown, linkContext)}
${setupFailed || shared ? "" : renderExamples(shown, linkContext)}
${setupFailed ? "" : renderOutputMisses(shown, escapeHtml)}
${setupFailed ? "" : renderCacheHits(shown)}
${setupFailed || shared ? "" : renderComparison(summary, spec.stop_conditions?.conditions)}
${setupFailed ? "" : groupTable}
${backgroundTable}
<table><tr><th>Metric</th><th>Value</th></tr>
${measured === undefined ? "" : row("Measured part", measured)}
${row("HTTP requests sent", String(headline.requests))}
${extraRows}
${row("Actual rate", `${headline.rps_actual.toFixed(1)} requests/s`)}
${row("Iterations not started", String(unsentIterations(summary)))}
${row("Failed", `${(headline.failed_rate * 100).toFixed(2)}%`)}
${statuses}
${row("Response time, mean", ms(headline.latency_ms.avg))}
${row("Response time, median", ms(headline.latency_ms.med))}
${row("Response time, p90", ms(headline.latency_ms.p90))}
${row("Response time, p95", ms(headline.latency_ms.p95))}
${row("Response time, p99", ms(headline.latency_ms.p99))}
${row("Response time, max", ms(headline.latency_ms.max))}
${otlpLines(summary)
  .map((line) => row("OTLP export", line))
  .join("\n")}
</table>
${setupFailed ? "" : renderHttpTiming(shown, spec, { shared })}
${setupFailed ? "" : renderDistributions(shown)}
${setupFailed ? "" : renderServerAndHops(shown)}
${setupFailed ? "" : renderLabelsAndMetrics(shown)}
${setupFailed ? "" : renderStream(shown)}
${setupFailed ? "" : renderWebsocket(shown)}
${setupFailed ? "" : renderVoice(summary)}${setupFailed ? "" : renderMedia(summary)}
${renderLatencyBreakdown(measuredView(shown), { shared })}
${outcomes}${unmeasured === undefined ? "" : `<p class="muted">${escapeHtml(unmeasured)}</p>`}${reduced === undefined ? "" : `<p class="muted">${escapeHtml(reduced)}</p>`}
${setupFailed ? "" : renderBreakdown(shown)}
${setupFailed ? "" : renderLatencyHeatmap(shown.timeline, run.marks)}
${renderRegions(summary)}${renderMachines(summary)}
${renderSoakQuarters(summary)}
${renderSearch(summary.search, summary.stages, spec.stop_conditions?.conditions)}
${setupFailed ? "" : renderLatencyVsLoad(summary, spec.stop_conditions?.conditions)}
${setupFailed || loadStart === undefined ? "" : renderServerMetrics(run.serverMetrics, { startedMs: loadStart, load: summary }, { shared })}
${summary.search?.unit === "rooms" ? renderRoomStages(summary.search) : summary.stages !== undefined && summary.stages.length > 1 ? renderStages(summary, spec.stop_conditions, options?.selected?.keepsStage) : ""}
${
  setupFailed
    ? ""
    : renderNotes(
        diagnosticsOf(summary, spec, { shared }).rest,
        measurementNotes(summary, spec.stop_conditions?.conditions),
        spec.client?.notes_off,
        { shared },
      )
}
${renderTape(run.journal)}
<p class="muted">Load was generated ${summary.precision === "coarse" ? "by the previous generator" : "by the CapacityLab engine"} ${footerGenerator}.</p>`
  return { header, body: `<style>${LOAD_CHARTS_CSS}</style>${withHeads(body)}` }
}

/** Строка заголовков таблицы — в `thead`: при печати она повторяется на каждой странице. */
const withHeads = (html: string): string =>
  html.replace(/(<table\b[^>]*>)\s*(<tr>(?:<th\b[^>]*>(?:(?!<\/?t[hdr]\b).)*<\/th>)+<\/tr>)/gsu, "$1<thead>$2</thead>")

/** Панель отчёта: скрыта, пока её не откроет public/report-view.js. */
function reportTools(summary: SharedSummary, startedAt: number | undefined): string {
  const names = (summary.operations ?? []).map(({ operation }) => operation)
  const clock =
    startedAt === undefined
      ? ""
      : `<label>Time <select data-started="${startedAt}"><option value="">from the start</option><option value="local">local</option><option value="utc">UTC</option></select></label>`
  const search =
    names.length < 2
      ? ""
      : `<label>Step <input type="search" list="report-steps"></label><datalist id="report-steps">${names.map((name) => `<option value="${escapeHtml(name)}"></option>`).join("")}</datalist><span class="muted" data-hidden></span>`
  return `<div class="report-tools" hidden>${clock}${search}</div>`
}

/** The percentiles the reader chose, for the run, its stages, steps and workflows. */
function renderTimes(summary: SharedSummary, view: TimesView): string {
  const [head = [], ...rows] = timesTable(summary, view)
  const line = (cells: readonly string[], tag: "th" | "td") =>
    `<tr>${cells.map((cell) => `<${tag}>${escapeHtml(cell)}</${tag}>`).join("")}</tr>`
  return `<h2>Response time</h2><div class="table-scroll"><table class="stages">${line(head, "th")}
${rows.map((row) => line(row, "td")).join("\n")}</table></div>`
}

/** What the run cost: the accepted price, less the refund for machine minutes it did not use. */
export const chargeLine = (run: Pick<ReportRunInput, "price" | "refunded">): string => {
  const credits = (n: number) => `${n} credit${n === 1 ? "" : "s"}`
  return run.refunded > 0
    ? `Charged ${run.price - run.refunded} of ${credits(run.price)}, ${run.refunded} refunded.`
    : `Charged ${credits(run.price)}.`
}

/** No report yet, or none coming: a short page with the run's state. */
export function renderPending(
  run: Pick<ReportRunInput, "id" | "status" | "error" | "price" | "refunded">,
  designCss: string,
): string {
  const waiting = run.status === "starting" || run.status === "running"
  const text = {
    starting: "The generator is starting.",
    running: "The run is in progress. This page refreshes itself.",
    done: "The report is being prepared.",
    failed: `The run did not take place (${run.error ?? "reason unknown"}). ${chargeLine(run)}`,
    stopped: `The run was stopped; there is no report. ${chargeLine(run)}`,
  }[run.status]
  return page(
    `Run ${run.id}`,
    `<h1>Run ${escapeHtml(run.id)}</h1><p>${escapeHtml(text)}</p>`,
    designCss,
    waiting ? '<meta http-equiv="refresh" content="5">' : "",
  )
}
