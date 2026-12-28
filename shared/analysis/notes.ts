// Замечания отчёта (report.insights): что мешает верить числам и что сделать. Общего балла нет. Замечание
// выключают в `x-capacitylab-load.lint` с причиной, и отчёт её показывает.
import type { StopCondition } from "../load-plan"
import { escapeHtml } from "./note"
import { minSample } from "./share-test"
import { stageElapsed, stageRan } from "./stages"
import type { Summary } from "./summary"
import { boundOf } from "../load-plan"
import { insightTextEn } from "./views/insight-text"
import type { Insight, InsightRule } from "./views/insights"

/** Правила отчёта, которые можно выключить; вердикт (`slo_stop`, `not_delivered`) выключить нельзя. */
export const REPORT_RULES = [
  "no_slo",
  "few_samples",
  "old_engine",
  "errors",
  "fast_fail_distortion",
  "timeout_distortion",
  "low_connection_reuse",
  "cache",
  "stage_carryover",
  "retrograde_throughput",
  "failure_onset",
  "attribution",
  "regional_tail_spread",
  "odd_machine",
  "rate_limited",
  "knee",
  "timing_phase",
  "tail_shape",
  "coordinated_omission",
  "drift",
  "changepoint",
  "periodic_spikes",
  "faster",
  "bimodal",
  "payload_anomaly",
] as const satisfies ReadonlyArray<InsightRule | "no_slo" | "few_samples" | "old_engine">

/** Выключенные замечания: правило → причина. */
export type NotesOff = Readonly<Record<string, string>>
export type Note = Readonly<{
  rule: string
  level: "info" | "warn"
  text: string
  /** По каким числам. */
  evidence?: string
  fix: string
}>

export const NO_SLO_TEXT = "nothing says what is slow: the run ends without a pass or a fail"
export const NO_SLO_FIX = "add a limit to stop.when, such as {p95: 800ms, errors: 1%}"

/** Замечания о самом замере: порога нет, ступень короче, чем нужно порогу, прежний движок. */
export function measurementNotes(
  summary: Pick<Summary, "stages" | "duration_s" | "precision">,
  conditions: ReadonlyArray<StopCondition> | undefined,
): Note[] {
  const target = Math.max(0, ...(conditions ?? []).map((condition) => boundOf(condition, "latency")?.percentile ?? 0))
  const needed = target === 0 ? 0 : minSample(target / 100)
  const elapsed = stageElapsed(summary.stages ?? [], summary.duration_s)
  const short = (summary.stages ?? []).filter(
    (stage, index) => stage.measure !== false && stageRan(elapsed[index]!) && stage.requests < needed,
  )
  return [
    ...((conditions ?? []).length === 0
      ? [{ rule: "no_slo", level: "info", text: `No limit: ${NO_SLO_TEXT}`, fix: NO_SLO_FIX } as const]
      : []),
    ...(short.length === 0
      ? []
      : [
          {
            rule: "few_samples",
            level: "warn",
            text: `${short.length === 1 ? "A stage" : `${short.length} stages`} gave too few answers to judge p${target}`,
            evidence: `${short
              .slice(0, 3)
              .map(({ id, requests }) => `${id}: ${requests}`)
              .join(", ")}${short.length > 3 ? ", …" : ""}; p${target} needs ${needed}`,
            fix: "make the stage longer or its load higher",
          } as const,
        ]),
    ...(summary.precision === "coarse"
      ? [
          {
            rule: "old_engine",
            level: "warn",
            text: "The previous generator measured this run",
            evidence: "its histogram buckets are 21% wide",
            fix: "run it again before you compare it with a new run",
          } as const,
        ]
      : []),
  ]
}

const noteOf = (insight: Insight): Note => {
  const [text, fix] = insightTextEn(insight)
  return { rule: insight.rule, level: insight.severity === "ok" ? "info" : "warn", text, fix }
}

/** Конец отчёта: что не вошло в верхний блок и что выключено, с причинами. */
export function renderNotes(
  rest: ReadonlyArray<Insight>,
  measurement: ReadonlyArray<Note>,
  off: NotesOff = {},
  options: Readonly<{ shared?: boolean }> = {},
): string {
  const notes = [...measurement, ...rest.map(noteOf)].filter(({ rule }) => off[rule] === undefined)
  // Причины пишет клиент для своих: на публичной странице их нет.
  const hidden = options.shared === true ? [] : Object.entries(off)
  if (notes.length === 0 && hidden.length === 0) return ""
  return `<h2>Notes</h2>
<ul class="diagnostics">${[
    ...notes.map(
      ({ rule, level, text, evidence, fix }) =>
        `<li${level === "warn" ? ' class="warn"' : ""}>${escapeHtml(text)}${evidence === undefined ? "" : ` (${escapeHtml(evidence)})`}. ${escapeHtml(fix)}. <span class="muted">${escapeHtml(rule)}</span></li>`,
    ),
    ...hidden.map(
      ([rule, reason]) => `<li class="muted">${escapeHtml(rule)} is turned off: ${escapeHtml(reason)}</li>`,
    ),
  ].join("\n")}</ul>`
}
