// Local HTML report generation and offline baseline comparison for CLI runs.
// Pure helpers over shared/analysis/report.ts — safe to bundle into the public cloud-only CLI.
import { comparableFactsFromSummary, comparableFactsOf, comparableReason } from "../shared/analysis/comparability.js"
import { differsOf } from "../shared/analysis/previous.js"
import { snapshotOfBase } from "../shared/analysis/snapshot.js"
import { existsSync, readFileSync } from "node:fs"
import { Option, Result, Schema } from "effect"
import { basename, resolve } from "node:path"
import type { RunJournal } from "../shared/analysis/run-journal.js"
import { renderReport, type ReportPublicSpec, type ReportRunInput } from "../shared/analysis/report.js"
import type { CloudRunState, CloudRunSummary } from "./cloud-runner.js"
import { Summary, SUMMARY_SCHEMA } from "../shared/analysis/summary.js"
import type { StopCondition } from "../shared/load-plan.js"
import type { TimesView } from "../shared/analysis/views/percentile-table.js"
import { text } from "../shared/schema-fields.js"
import type { Selected } from "../shared/analysis/selection.js"
// Дизайн-система кабинета: встраивается в отдельный HTML-отчёт текстом (Bun собирает её в CLI).
import designCss from "../public/ui.css" with { type: "text" }
import viewScript from "../public/report-view.js" with { type: "text" }

function toStatus(status: string): ReportRunInput["status"] {
  if (
    status === "starting" ||
    status === "running" ||
    status === "done" ||
    status === "failed" ||
    status === "stopped"
  ) {
    return status
  }
  if (status === "armed") return "starting"
  // Остановленный прогон движка ещё досылает сводку: он идёт.
  if (status === "stopping") return "running"
  return "done"
}

/** Render a standalone HTML report locally from a finished CloudRunState (cloud or offline). */
export function renderRunHtmlReport(
  run: CloudRunState,
  options: Readonly<{
    local?: boolean
    view?: TimesView | undefined
    selected?: Selected | undefined
    incomplete?: boolean
    journal?: RunJournal | undefined
    /** Bodies of the captured failures: only for a file on the disk. */
    tail?: string | undefined
  }> = {},
): string {
  const target = run.target
  const publicSpec: ReportPublicSpec = {
    target_origin: target?.origin ?? "unknown",
    ...(target?.origins ? { target_origins: target.origins } : {}),
    digest: target?.digest ?? "local",
    workflows: target?.workflows ?? [],
    rps: target?.rps ?? run.summary?.rps_actual ?? 0,
    duration_s: target?.duration_s ?? Math.round(run.summary?.duration_s ?? 0),
    planned_iterations: target?.planned_iterations ?? run.summary?.business_operations ?? 0,
    smoke: target?.smoke === true,
    ...(target?.region ? { region: target.region } : {}),
    ...(target?.regions ? { regions: target.regions } : {}),
    ...(target?.closed ? { closed: target.closed } : {}),
    ...(target?.stop_conditions ? { stop_conditions: target.stop_conditions } : {}),
    ...(target?.apdex ? { apdex: target.apdex } : {}),
    ...(run.tags && run.tags.length > 0 ? { tags: run.tags } : {}),
    ...(target?.overlapped ? { overlapped: true as const } : {}),
    ...(run.client === undefined ? {} : { client: run.client }),
    ...(options.local || target?.local ? { local: true as const } : {}),
  }
  const createdAt = run.created_at ? Date.parse(run.created_at) : Date.now()
  const startedAt = Date.parse(run.load_started_at ?? run.started_at ?? "")
  const reportRun: ReportRunInput = {
    id: run.id,
    status: toStatus(run.status),
    error: run.error,
    price: run.price,
    refunded: run.refunded ?? 0,
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    ...(Number.isFinite(startedAt) ? { startedAt } : {}),
    spec: JSON.stringify(publicSpec),
    summary: run.summary === null ? null : JSON.stringify(run.summary),
    ...(run.name === undefined ? {} : { name: run.name }),
    ...(run.note === undefined ? {} : { note: run.note }),
    ...(run.marks === undefined ? {} : { marks: run.marks }),
    journal: options.journal,
    ...(run.load_started_at === undefined ? {} : { loadStartedAt: Date.parse(run.load_started_at) }),
    serverMetrics: run.server_metrics,
  }
  return renderReport(reportRun, designCss, { ...options, script: viewScript })
}

/** The longest `previous.run_id` of summary/2: a longer one would make the summary unreadable as a baseline. */
const RUN_ID_MAX = 64

/** A previous `--summary` file: the summary itself, or a run that carries it (with its id, time and target). */
const BaselineRun = Schema.Struct({
  id: Schema.optionalKey(text(RUN_ID_MAX)),
  status: Schema.optionalKey(Schema.String),
  created_at: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  digest: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(
    Schema.Struct({
      digest: Schema.optionalKey(Schema.String),
      rps: Schema.optionalKey(Schema.Finite),
      duration_s: Schema.optionalKey(Schema.Finite),
      smoke: Schema.optionalKey(Schema.Boolean),
      origin: Schema.optionalKey(Schema.String),
      origins: Schema.optionalKey(Schema.Array(Schema.String)),
      overlapped: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  summary: Summary,
})
const decodeBareSummary = Schema.decodeUnknownOption(Schema.fromJsonString(Summary))
const decodeBaselineRun = Schema.decodeUnknownOption(Schema.fromJsonString(BaselineRun))
/** Only the summary's `schema`, top-level or in `summary`: tells an older summary from a broken file. */
const decodeSchemaOnly = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ summary: Schema.Struct({ schema: Schema.optionalKey(Schema.Unknown) }) }),
      Schema.Struct({ schema: Schema.optionalKey(Schema.Unknown), requests: Schema.Number }),
    ]),
  ),
)

/** The run about to start, as far as its baseline is judged against it. */
export type OfflineRunFacts = Readonly<{
  digest?: string
  rps: number
  duration_s: number
  smoke: boolean
  origins: readonly string[]
  tags: readonly string[]
  /** The SLO of the run about to start: it judges both sides, so a changed SLO does not look like a changed limit. */
  conditions: ReadonlyArray<StopCondition> | undefined
  /** When it starts, ms. */
  createdAt: number
}>

/**
 * Why this baseline cannot be compared, by the service's own predicate. What the file does not say (a bare summary
 * has no target, smoke mark or status) gives no reason. Its scenario and schedule are judged separately.
 */
function offlineReasons(raw: typeof BaselineRun.Type, current: OfflineRunFacts) {
  const spec = {
    target_origins: [...new Set(current.origins)],
    digest: current.digest ?? "",
    rps: current.rps,
    duration_s: current.duration_s,
    planned_iterations: 0,
    smoke: false,
  }
  const target = raw.target
  const origins = target?.origins ?? (target?.origin === undefined ? undefined : [target.origin])
  const base = {
    ...spec,
    smoke: target?.smoke === true,
    overlapped: target?.overlapped === true,
    ...(origins === undefined ? {} : { target_origins: [...new Set(origins)] }),
  }
  return comparableReason(comparableFactsOf(spec), comparableFactsFromSummary(base, raw.summary, raw.status)).reasons
}

/**
 * Load a previous local/cloud `--summary` JSON file and build `summary.previous` so offline
 * `--baseline <file.json>` works identically with `--gate`, `--markdown`, and `--report`.
 * Missing, broken and pre-summary/2 files are refused with the reason, before the engine runs.
 */
export function loadOfflineBaseline(
  baselinePath: string,
  current: OfflineRunFacts,
): Result.Result<NonNullable<CloudRunSummary["previous"]>, string> {
  const path = resolve(baselinePath)
  if (!existsSync(path)) return Result.fail(`Baseline file "${baselinePath}" not found.`)
  const text = readFileSync(path, "utf8")
  const bare = decodeBareSummary(text)
  const raw: typeof BaselineRun.Type | undefined = Option.isSome(bare)
    ? { summary: bare.value }
    : Option.getOrUndefined(decodeBaselineRun(text))
  if (raw === undefined) {
    // summary.json до summary/2 писал прежний генератор: такой базы больше не читаем, её нужно снять заново.
    const probed = decodeSchemaOnly(text)
    const schema = Option.isSome(probed)
      ? "summary" in probed.value
        ? probed.value.summary.schema
        : probed.value.schema
      : SUMMARY_SCHEMA
    return Result.fail(
      schema !== SUMMARY_SCHEMA
        ? `Baseline file "${baselinePath}" holds a summary older than ${SUMMARY_SCHEMA}: run the baseline again with this runner.`
        : `Baseline file "${baselinePath}" does not contain a valid CapacityLab summary JSON.`,
    )
  }
  const baseDigest = raw.target?.digest ?? raw.digest
  const sameScenario = baseDigest === undefined || current.digest === undefined ? true : baseDigest === current.digest
  const baseRps = raw.target?.rps
  const baseDur = raw.target?.duration_s
  const sameSchedule =
    (baseRps === undefined || Math.abs(baseRps - current.rps) < 1e-6) &&
    (baseDur === undefined || Math.abs(baseDur - current.duration_s) < 1e-6) &&
    (raw.target?.smoke === undefined || raw.target.smoke === current.smoke)
  // Tags and the hour are known only for a run (it leaves `tags` out when it has none), not for a bare summary.
  const differs =
    raw.created_at === undefined
      ? undefined
      : differsOf({ tags: raw.tags ?? [], createdAt: Date.parse(raw.created_at) }, current)
  return Result.succeed(
    snapshotOfBase(
      {
        // A bare summary has no run id: the file's name stands for it.
        run_id: raw.id ?? basename(path).slice(0, RUN_ID_MAX),
        created_at: raw.created_at ?? new Date(0).toISOString(),
        explicit: true,
        same_scenario: sameScenario,
        same_schedule: sameSchedule,
        reasons: offlineReasons(raw, current),
        ...(differs === undefined ? {} : { differs }),
      },
      raw.summary,
      current.conditions,
    ),
  )
}
