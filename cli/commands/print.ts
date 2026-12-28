// How the commands print a LOAD/ folder, a run, a schedule and the rest of the service's answers.
import { apdexLines } from "../../shared/analysis/apdex.js"
import { targetEntries } from "../../shared/target-urls.js"
import { HELPER_CONCURRENCY } from "../../shared/program/helpers.js"
import { browserCacheText, preflightText } from "../../shared/analysis/texts.js"
import { serverMetricsLines } from "../../shared/analysis/views/server-metrics.js"
import { EXPORT_ADVICE, exportFailed } from "../../shared/analysis/ending.js"
import { tokenUsageText } from "../../shared/analysis/token-usage.js"
import type { TokenUsage } from "../../shared/analysis/summary.js"
import { controlText } from "../../shared/analysis/control-text.js"
import { orderedSetups } from "../contracts/workload.js"
import { warning } from "../output.js"
import type { ParsedLoadFolder } from "../folder.js"
import { searchStageCount, type LoadPlan } from "../../shared/load-plan.js"
import { planCurve } from "../../shared/analysis/views/run.js"
import { formatCostMicros } from "../../shared/analysis/report.js"
import {
  modelRampUpSeconds,
  modelRate,
  profileEngineOf,
  profilePlan,
  type CompiledExecutionSpec,
  type CompileSpecOptions,
  type StopConditions,
} from "../spec.js"
import { describeSearch, searchStages } from "../search.js"
import { describeTelemetry } from "../telemetry.js"
import { limitBreach } from "../../shared/analysis/limits.js"
import { checkLimitName, checkLimits, metricLimits, percentileName } from "../../shared/load-plan.js"
import { describeOtlp, describeRunFindings, findingOptions, statusNextStep } from "../next-step.js"
import { runHeld } from "../../shared/analysis/run-flaw.js"
import { measuredView } from "../../shared/analysis/measured.js"
import {
  RATE_CAPPED_TEXT,
  lostRegionText,
  machineLine,
  connectionLines,
  measuredLine,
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
  metricText,
  trafficLine,
  unmeasuredLine,
  warningLines,
} from "../../shared/analysis/run-notes.js"
import { generatorStopText, overloadText } from "../../shared/analysis/self-check.js"
import { STAGE_OUTCOME_EN, liveStageLine } from "../../shared/analysis/search-answer.js"
import { foldShapes } from "../../shared/analysis/shapes.js"
import { budgetText, detectSoakDrift, stageElapsed, stageLevel, stoppedText } from "../../shared/analysis/stages.js"
import { analyzeStreams, streamFindings } from "../../shared/analysis/streams.js"
import {
  adaptiveHoldNote,
  defaultErrorsOf,
  stageVerdicts,
  type SharedStopCondition as StopCondition,
} from "../../shared/analysis/verdict.js"
import {
  analyzeWebsockets,
  websocketFindings,
  slotsPerIteration,
  namedSessionsTexts,
  websocketCounters,
} from "../../shared/analysis/websockets.js"
import {
  DEFAULT_VIEW,
  phasesTable,
  stageStepsTable,
  type TimesView,
  timesTable,
  timesText,
} from "../../shared/analysis/views/percentile-table.js"
import { limitText, runVerdict, scopeText, type VerdictFile } from "../../shared/analysis/verdict-file.js"
import type { SummaryMode } from "../run-options.js"
import { describeProfile, spanOf, type RunProfile } from "../profiles.js"
import { runComparisonOf, type RunComparison } from "../../shared/analysis/views/diff.js"
import { diffLines } from "../../shared/analysis/views/diff-text.js"
import { engineDrainS, iterationBoundsOf, plannedPhases } from "../../shared/engine-load.js"
import { setupSeconds } from "../../shared/plan-roles.js"
import { failedSetup, failedSetupText, setupNotes } from "../../shared/analysis/setups.js"
import { setupRows, setupWorkflows } from "../contracts/setup-rows.js"
import { passportRows } from "../../shared/analysis/client-info.js"
import { describeScenarioStop } from "../gate.js"
import { describeRegions, heaviestRegion, regionShares } from "../region.js"
import type { EngineId } from "../../shared/requirements.js"
import {
  chargeLine,
  describeTargetStop,
  type CloudSchedule,
  type CloudWindows,
  type CloudRunState,
} from "../cloud-runner.js"

export function printWindows(entry: CloudWindows, prefix = "") {
  const list = entry.windows.map((window) => `${window.days} ${window.from}-${window.to}`).join("; ")
  console.log(
    `${prefix}${entry.host}: ${list} (${entry.tz})${entry.open_now === undefined ? "" : entry.open_now ? " — open now" : " — closed now"}`,
  )
}
export function printFolderSummary(
  folder: ParsedLoadFolder,
  options: { readonly search?: boolean; readonly engine?: EngineId } = {},
) {
  const { workload, manifest } = folder
  const totalWeight = workload.businessOperations.reduce((sum, bo) => sum + (workload.mix[bo.id] ?? 0), 0)
  console.log(`OK  ${folder.arazzoPath}`)
  console.log(`    application:  ${manifest.application}`)
  if (folder.sourceNames.length > 1) {
    console.log(`    sources:      ${folder.sourceNames.join(", ")}`)
  }
  const model = workload.model
  if (workload.setup)
    console.log(`    setup:        ${setupWorkflows(workload.setup).join(", ")} (once before the load)`)
  if (workload.teardown)
    console.log(`    teardown:     ${setupWorkflows(workload.teardown).join(", ")} (once after the load)`)
  for (const [id, { rate }] of Object.entries(workload.background ?? {}))
    console.log(`    background:   ${id} at ${rate} it/s`)
  console.log(
    model.kind === "open"
      ? `    nominalRate:  ${model.nominalRate} rps${model.arrivals === "poisson" ? ", poisson arrivals" : ""}`
      : `    model:        closed, ${model.users} users, at most ${model.maxRate} it/s${model.think ? `, think ${typeof model.think === "string" ? model.think : JSON.stringify(model.think)}` : ""}${model.rampUp !== undefined ? `, ramp-up ${model.rampUp}` : ""}`,
  )
  console.log(`    digest:       ${folder.digest}`)
  console.log(
    folder.regions !== undefined
      ? `    regions:      ${describeRegions(folder.regions, model.kind === "open" ? model.nominalRate : undefined)}`
      : `    region:       ${folder.region ?? "not set"}`,
  )
  for (const note of folder.notes)
    console.log(note.startsWith("warning: ") ? `warnings: ${warning("scenario", note.slice(9))}` : `    ${note}`)
  console.log(`    workflows (${workload.businessOperations.length}):`)
  for (const bo of workload.businessOperations) {
    const weight = workload.mix[bo.id] ?? 0
    const pct = totalWeight > 0 ? ((weight / totalWeight) * 100).toFixed(1) : "0.0"
    const room = workload.rooms?.[bo.id]?.size
    const codecs = bo.steps.flatMap((step) => {
      const codec = (step.websocket as { codec?: { protobuf: { send: string; receive: string } } } | undefined)?.codec
        ?.protobuf
      return codec === undefined ? [] : [` protobuf ${codec.send} / ${codec.receive}`]
    })
    console.log(
      `      - ${bo.id} (${bo.name}): weight=${weight} (${pct}%), steps=${bo.steps.length}${bo.program ? " [workflow]" : ""}${room === undefined ? "" : ` [room ${room}]`}${codecs.join(",")}`,
    )
    // A search of rooms holds `to` rooms, not the model rate: its rows warning comes from the compiled plan.
    if (room !== undefined && options.search !== true) {
      const rows = roomRowsWarning(folder, bo.id, room, totalWeight > 0 ? weight / totalWeight : 1)
      if (rows !== undefined) console.log(`warnings: ${warning("room_rows", rows)}`)
    }
  }
  for (const part of folder.disabled)
    console.log(`    disabled: ${part.workflow}${part.step === undefined ? "" : `/${part.step}`} — ${part.reason}`)
  const dataEntries = Object.entries(folder.parsedData)
  const binEntries = Object.entries(folder.binaryFiles)
  const externalEntries = Object.entries(folder.externalData)
  if (dataEntries.length > 0 || externalEntries.length > 0 || binEntries.length > 0) {
    console.log(`    data:`)
    for (const [name, rows] of dataEntries) {
      console.log(`      - ${name}: ${rows.length} rows`)
    }
    for (const [name, { plan, chosen }] of externalEntries) {
      console.log(
        `      - ${name}: ${plan.rows} rows in a file outside the plan (${plan.compression ?? plan.format}, ${plan.bytes} bytes${chosen ? "; too large for the plan" : ""}); Blood engine only, \`enterprise run\``,
      )
    }
    for (const [name, bin] of binEntries) {
      console.log(`      - ${name}: ${bin.filename} (${bin.contentType}, ${bin.bytes} bytes)`)
    }
  }
  if (folder.secretNames.length > 0) {
    console.log(`    secrets:      ${folder.secretNames.join(", ")}`)
  }
  if (folder.stop) {
    console.log(`    stop when:    ${describeStop(folder.stop)}`)
  }
  const profiles = Object.values(folder.profiles ?? {})
  if (profiles.length > 0) {
    console.log(`    run profiles (--profile <name>):`)
    for (const profile of profiles) {
      console.log(`      - ${profile.name}: ${profileText(folder, profile, folder.regions, options.engine)}`)
      const plan = profile.schedules === undefined ? undefined : profilePlan(folder, profile)
      if (plan !== undefined) console.log(`        ${curveText(plan)}`)
    }
  }
}
/** The load of workflows with schedules of their own put together: its curve, its peak and its end. */
export function curveText(plan: LoadPlan): string {
  const curve = planCurve(
    { rps: 0, duration_s: 0, workflows: [], schedule: plannedPhases(plan.workflows) },
    null,
    "tps",
  )
  const rate = (value: number) => +value.toFixed(value < 10 ? 2 : 1)
  const peak = curve.reduce((best, point) => (point.v > best.v ? point : best))
  const points = curve.map(({ t, v }) => `${t === 0 ? "0s" : spanOf(t)} ${rate(v)}`)
  const shown = points.length > 24 ? [...points.slice(0, 23), "...", points.at(-1)!] : points
  return `together, it/s: ${shown.join(", ")}; peak ${rate(peak.v)} at ${peak.t === 0 ? "0s" : spanOf(peak.t)}, ends at ${spanOf(curve.at(-1)!.t)}`
}
export function describeStop(stop: StopConditions, windowed = true): string {
  const conditions = stop.conditions.map((condition) => {
    const parts = [
      ...condition.bounds.map((bound) => `${percentileName(bound).replaceAll("_", " ")} >= ${bound.maxMs}ms`),
      ...(condition.errorRatio === undefined ? [] : [`errors >= ${+(condition.errorRatio * 100).toFixed(2)}%`]),
      ...metricLimits(condition).map(limitBreach),
      ...checkLimits(condition).map((limit) => `${checkLimitName(limit)} >= ${+(limit.value * 100).toFixed(2)}%`),
    ]
    const scope =
      condition.timeShare !== undefined
        ? ` in more than ${+(100 - condition.timeShare.share * 100).toFixed(2)}% of the time`
        : condition.each === undefined
          ? ""
          : ` on each ${condition.each}`
    return `${condition.label}${condition.severity === "warn" ? " (warning only)" : ""}: ${parts.join(" or ")}${scope}`
  })
  const late = stop.delaySeconds ? `, not before ${stop.delaySeconds}s of load` : ""
  return windowed
    ? `${conditions.join("; ")} (judged after ${stop.windowSeconds}s of each stage${late})`
    : conditions.join("; ")
}
/** The final schedule of a run, whatever mix of flags, profile and document it came from. */
export function loadText(compiled: CompiledExecutionSpec): string {
  const mix = compiled.plan.workflows.filter(({ role }) => role === "load")
  const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0)
  const byWorkflow = (counts: readonly number[]) =>
    `${total(counts)} iterations (${mix.map(({ id }, index) => `${id} ${counts[index]}`).join(", ")})`
  const closed = compiled.closed
  if (closed !== undefined) {
    const counts = mix.map(({ arrivals }) =>
      arrivals.kind === "closed" && arrivals.iterations !== undefined && "total" in arrivals.iterations
        ? arrivals.iterations.total
        : undefined,
    )
    return counts.every((count) => count !== undefined)
      ? `${byWorkflow(counts)}, ${closed.users} users, at most ${closed.maxDurationSeconds}s`
      : `${closed.users} users for ${compiled.totalDurationSeconds}s`
  }
  const phases = mix[0]?.phases ?? []
  return phases
    .map((phase, index) => {
      const own = mix.map(({ phases }) => phases[index]!)
      if (own.every(({ count }) => count !== undefined))
        return `${byWorkflow(own.map(({ count }) => count!))} in ${phase.durationSeconds}s`
      const [from, to] = [total(own.map((row) => row.startRateMilli)), total(own.map((row) => row.rateMilli))]
      return `${from === to ? "" : `${from / 1000}-`}${to / 1000}/s for ${phase.durationSeconds}s`
    })
    .join(", ")
}
/** What `run` is about to send, before it does: the plan in words, its regions, stop conditions, secrets and tags. */
export function printRunHeader(run: {
  /** Absent: a plan compiled earlier (`--plan`). */
  readonly folder: ParsedLoadFolder | undefined
  readonly compiled: CompiledExecutionSpec
  readonly options: CompileSpecOptions
  readonly profile: RunProfile | undefined
  readonly tags: readonly string[]
  /** What of the profile the flags replaced. */
  readonly overrides?: readonly string[]
  readonly apiUrl: string
  readonly region: string | undefined
  readonly regions: ParsedLoadFolder["regions"]
  /** `--machines`. */
  readonly machines?: number | undefined
}) {
  const { folder, compiled, options, profile, tags, apiUrl, region, regions } = run
  const modeLabel = `CapacityLab Cloud (${apiUrl}, ${regions === undefined ? `region ${region}` : compiled.smoke ? `region ${heaviestRegion(regions)}, the heaviest of regions` : `regions ${describeRegions(regions)}`})`

  const targetsLabel = targetEntries(compiled.plan)
    .map(([name, url]) => (Object.keys(compiled.plan.targets).length > 1 ? `${name}=${url}` : url))
    .join(", ")

  console.error(
    `Running ${folder?.arazzoPath ?? "a ready plan"} against ${targetsLabel} via ${modeLabel} (${
      compiled.smoke
        ? "smoke: 1 iter/workflow"
        : options.search !== undefined
          ? `capacity search, up to ${compiled.totalDurationSeconds}s`
          : `${compiled.totalDurationSeconds}s`
    })`,
  )
  if (folder?.environment !== undefined) console.error(`  environment: ${folder.environment.name}`)
  if (options.search !== undefined)
    console.error(
      `  search: ${describeSearch(compiled.plan.search?.unit === "rooms" ? { ...options.search, unit: "rooms" } : options.search, compiled.plan.search?.units)}; at most ${searchStages(options.search)} stages, each at most hold.max plus ${
        compiled.plan.search?.unit === "rooms"
          ? "a 10 s pause"
          : "an adaptive recovery pause (3 s..min(30 s, max(10 s, floor(hold.max/2))))"
      } after a fail. The price is for that bound; the minutes the search does not use are refunded`,
    )
  if (!compiled.smoke && options.search === undefined) console.error(`  load: ${loadText(compiled)}`)
  for (const line of run.overrides ?? []) console.error(`    ${line}`)
  if (profile && folder)
    console.error(
      `  profile: ${profile.name} (${profileText(folder, run.machines === undefined ? profile : { ...profile, machines: run.machines }, regions, options.engine)})`,
    )
  if (compiled.stopConditions)
    console.error(
      `  ${options.search !== undefined ? "each stage fails when" : "stop when"}: ${describeStop(compiled.stopConditions, options.search === undefined)}`,
    )
  if (tags.length > 0) console.error(`  tags: ${tags.join(", ")}`)
  // Names only: which values leave this machine for the target is the user's to see (#271).
  const secretNames = Object.keys(compiled.secretSlots)
  if (secretNames.length > 0)
    console.error(`  secrets sent to the target: ${secretNames.join(", ")} (values not shown)`)
  if (compiled.plan.telemetry !== undefined)
    console.error(`  telemetry: ${describeTelemetry(compiled.plan.telemetry, compiled.plan.telemetryMore)}`)
  if (compiled.setup) console.error(`  setup: ${compiled.setup} runs once before the load starts`)
  if (compiled.teardown) console.error(`  teardown: ${compiled.teardown} runs once after the load`)
  for (const row of compiled.background ?? [])
    console.error(`  background: ${row.id} at ${row.rate} it/s for the whole run, reported apart`)
  for (const [name, { concurrency = HELPER_CONCURRENCY }] of Object.entries(compiled.plan.helpers ?? {})) {
    const machines = run.machines ?? 1
    const all = machines === 1 ? "" : ` from each of ${machines} machines, ${concurrency * machines} together`
    console.error(`  helper: ${name}, up to ${concurrency} requests at once${all}; not in the totals`)
  }
  const unmeasured = compiled.plan.workflows[0]?.phases.filter((phase) => phase.measure === false) ?? []
  if (unmeasured.length > 0)
    console.error(
      `  not measured: ${unmeasured.map((phase) => `${phase.id} (${phase.durationSeconds}s)`).join(", ")}; out of the totals, the SLO and the gate`,
    )
  const closedRun = compiled.closed
  if (closedRun)
    console.error(
      `  closed model: ${closedRun.users} users, at most ${closedRun.maxRate} it/s` +
        `${closedRun.thinkMaxMs > 0 ? `, think ${closedRun.thinkMinMs === closedRun.thinkMaxMs ? `${closedRun.thinkMinMs}ms` : `${closedRun.thinkMinMs}-${closedRun.thinkMaxMs}ms`}` : ""}` +
        `${closedRun.rampUpSeconds > 0 ? `, ramp-up ${closedRun.rampUpSeconds}s` : ""}` +
        `${closedRun.stages === undefined ? "" : `, ${closedRun.stages.length} stages of users`}` +
        `${closedRun.budget === undefined ? "" : `, ${"total" in closedRun.budget ? `${closedRun.budget.total} iterations` : `${closedRun.budget.perUser} iterations each`} within ${closedRun.maxDurationSeconds}s`}`,
    )
  for (const wf of compiled.workflows) {
    const rateText = compiled.smoke
      ? wf.roomSize === undefined
        ? "1 iter"
        : `1 room of ${wf.roomSize} members, priced with its drain (up to ${Math.ceil(engineDrainS(compiled.plan) / 60)} min)`
      : closedRun
        ? `${wf.maxVUs} users, at most ${wf.peakRps.toFixed(2)} it/s`
        : compiled.plan.search?.unit === "rooms" && wf.roomSize !== undefined
          ? `rooms of ${wf.roomSize} members, as many in play as the stage says`
          : `peak ${wf.peakRps.toFixed(2)} rps, maxVUs ${wf.maxVUs}`
    console.error(`  - ${wf.id}: weight=${wf.weight} (${(wf.share * 100).toFixed(1)}%), ${wf.steps} steps, ${rateText}`)
  }
}
/** DRAFT program: one line per step (rate, result) once the chain has ended. */
export function printProgramSummary(rows: ReadonlyArray<{ schedule: CloudSchedule; run?: CloudRunState }>) {
  console.log("Program:")
  for (const { schedule, run } of rows) {
    const rate = run?.target?.rps
    const summary = run?.summary ?? null
    // The search is meant to end on an SLO stop; a confirm or soak step held only if runHeld says so.
    const result =
      run === undefined
        ? schedule.status
        : summary?.slo_stop !== undefined
          ? `stopped by SLO at ${summary.slo_stop.stage_id ?? "?"}`
          : run.status !== "done" || summary === null
            ? run.status
            : schedule.step === "search"
              ? "held"
              : !runHeld(summary)
                ? "did not hold"
                : detectSoakDrift(summary) !== undefined
                  ? "did not pass: p95 drifted up (see above)"
                  : "held"
    console.log(
      `  ${(schedule.step ?? "").padEnd(8)} ${rate === undefined ? "" : `${rate} it/s `}${result}${run?.report_url ? `  ${run.report_url}` : ""}`,
    )
  }
  const last = rows.at(-1)?.schedule
  if (last?.error) console.log(`  Stopped: ${last.error.message}`)
}
export function printSchedule(schedule: CloudSchedule) {
  const line = `  [${schedule.id}]${schedule.step ? ` step=${schedule.step}` : ""} status=${schedule.status} start_at=${schedule.start_at}`
  console.error(schedule.run_id ? `${line} run=${schedule.run_id}` : line)
  if (schedule.next_schedule_id) console.error(`  Next step: capacitylab-load status ${schedule.next_schedule_id}`)
  if (schedule.error)
    console.error(
      `  ${schedule.status === "failed" ? "Failed" : "Last attempt"}: ${schedule.error.code}: ${schedule.error.message}`,
    )
}
/** `status` knows no LOAD/: it names a next step only when the summary alone settles it (soak drift, a soak that held). */
export function printStatusNextStep(run: CloudRunState) {
  const next = statusNextStep(run)
  if (next) console.log(`Next step (testing program; tell your user where they are): ${next}`)
}
export function printCloudStatus(state: CloudRunState) {
  const tags = state.tags !== undefined && state.tags.length > 0 ? `, tags ${state.tags.join(", ")}` : ""
  console.error(`  [${state.id}] status=${state.status} (price=${state.price} credits${tags})`)
}
/** Prints each closed stage of the live progress once and each change of the signals: the summary has the verdict of record. */
export function stageAndSignalPrinter(): (state: Readonly<Partial<Pick<CloudRunState, "stages" | "signals">>>) => void {
  const printed = new Map<string, string>()
  let signals = ""
  return (state) => {
    for (const stage of state.stages ?? []) {
      const line = liveStageLine(stage)
      if (printed.get(stage.id) === line) continue
      printed.set(stage.id, line)
      console.error(`  stage ${line}`)
    }
    const sig = state.signals as
      | {
          queue_buildup?: { stage_id?: string; p95_rise_pct?: number }
          attribution?: { scope?: string; region?: string; delta_p95_ms?: number }
          generator_degraded?: Array<{ part?: string; reasons?: string[] }>
        }
      | undefined
    if (sig !== undefined) {
      const parts: string[] = []
      if (sig.queue_buildup !== undefined)
        parts.push(
          `queue_buildup ${sig.queue_buildup.stage_id ?? ""} +${(sig.queue_buildup.p95_rise_pct ?? 0).toFixed(1)}%`,
        )
      if (sig.attribution !== undefined)
        parts.push(
          `attribution ${sig.attribution.scope ?? ""} ${sig.attribution.region ?? ""} +${(sig.attribution.delta_p95_ms ?? 0).toFixed(0)}ms`,
        )
      for (const g of sig.generator_degraded ?? [])
        parts.push(`generator_degraded ${g.part ?? ""}: ${(g.reasons ?? []).join(",")}`)
      const next = parts.join("; ")
      if (next !== signals) {
        signals = next
        if (next !== "") console.error(`  signal ${next}`)
      }
    }
  }
}
/** The live failures of a running run: `play: 3 failed — media: token ×3`. */
export function printLiveFailures(lines: ReadonlyArray<string>) {
  for (const line of lines) console.error(`  live ${line}`)
}
export function printCloudWarning(message: string) {
  console.error(`  warning: ${warning("service", message)}`)
}
/** A profile in words, priced for the regions it would run from. */
const profileText = (
  folder: ParsedLoadFolder,
  profile: RunProfile,
  regions: ParsedLoadFolder["regions"],
  engine?: EngineId,
) =>
  describeProfile(
    profile,
    modelRate(folder.workload.model),
    modelRampUpSeconds(folder.workload.model),
    roleTime(folder.workload),
    regions === undefined ? undefined : regionShares(regions).map((part) => part.share),
    profileEngineOf(folder, profile, engine, regions),
  )
/** What setup and teardown add to the machine's time: a minute each, or their own timeouts. */
const roleTime = (workload: ParsedLoadFolder["workload"]) =>
  setupSeconds(orderedSetups(workload, workload.setup).map((row) => ({ ...row, id: row.workflow }))) +
  setupRows(workload.teardown).reduce((sum, row) => sum + row.timeoutSeconds, 0)
type RunSummary = NonNullable<CloudRunState["summary"]>

/** What ended or cut the run short: an SLO, a failed setup or teardown, the target, the generator; and the background. */
function printRunEvents(summary: CloudRunState["summary"]) {
  const sloStop = summary?.slo_stop
  if (sloStop) {
    console.log(`Stopped by SLO${sloStop.stage_id ? ` at ${sloStop.stage_id}` : ""}: ${sloStop.breached.join("; ")}`)
  }
  const setup = failedSetup(summary ?? {})
  if (setup !== undefined) console.log(`S${failedSetupText(setup)}: the load did not start.`)
  for (const note of setupNotes(summary ?? {}))
    console.error(`  warning: ${warning(note.startsWith("teardown") ? "teardown_failed" : "setup", `${note}.`)}`)
  printRunInterruptions(summary)
}

/** The background workflows, and a stop by the target or the generator. */
function printRunInterruptions(summary: CloudRunState["summary"]) {
  for (const row of summary?.background ?? [])
    console.log(
      `Background ${row.workflow}: ${row.iterations} iterations, ${row.requests} requests, errors ${(row.failed_rate * 100).toFixed(2)}%, p95 ${Math.round(row.latency_ms.p95)} ms (outside the load's numbers)`,
    )
  const targetStop = summary?.target_stop
  if (targetStop) console.log(`Stopped: ${describeTargetStop(targetStop)}.`)
  if (summary?.generator_stop) console.log(`Stopped: ${generatorStopText(summary.generator_stop)}.`)
  const scenarioStop = summary?.scenario_stop
  if (scenarioStop) console.log(`Stopped: ${describeScenarioStop(scenarioStop)}.`)
  if ((summary?.control ?? []).length > 0) console.log(`${controlText(summary!.control!)}.`)
  const abort = summary?.generator_abort
  if (abort && exportFailed(abort.reason)) console.log(`Stopped: ${abort.reason}; ${EXPORT_ADVICE}.`)
  else if (abort) {
    console.error(
      `  warning: ${warning("generator_aborted", `the generator cut this run short (exit ${abort.exit_code}${abort.reason ? `: ${abort.reason}` : ""}); results are incomplete and support was notified.`)}`,
    )
  }
}

function printStreams(s: RunSummary) {
  if (!s.stream || (s.stream.requests <= 0 && (s.stream.no_first_event ?? 0) <= 0)) return
  const first = s.stream.first_event_ms
  const noFirst = (s.stream.no_first_event ?? 0) > 0 ? `, no first event=${s.stream.no_first_event}` : ""
  const tokens =
    s.stream.output_tokens > 0
      ? `${s.stream.output_tokens} output tokens (${(s.stream.output_tokens / Math.max(s.duration_s, 0.001)).toFixed(1)}/s)`
      : "output tokens not reported by the stream"
  const firstText =
    s.stream.first_text_ms === undefined ? "" : `, first text p95=${Math.round(s.stream.first_text_ms.p95)}ms`
  const firstTool =
    s.stream.first_tool_ms === undefined ? "" : `, first tool p95=${Math.round(s.stream.first_tool_ms.p95)}ms`
  const tools = `, tool calls=${s.stream.tool_calls ?? 0}${s.stream.input_tokens === undefined ? "" : `, input tokens=${s.stream.input_tokens}`}`
  const extra = (st: {
    itl_ms?: { med: number; p95: number; p99: number }
    tpot_ms?: { med: number; p95: number; p99: number }
    no_tpot?: number
    finish?: Readonly<Record<string, number>>
    cost_micros?: number
    priced_streams?: number
    no_cost?: number
    requests: number
    usage?: TokenUsage
  }) => {
    const parts: string[] = []
    if (st.itl_ms !== undefined)
      parts.push(
        `ITL p50=${Math.round(st.itl_ms.med)}ms p95=${Math.round(st.itl_ms.p95)}ms p99=${Math.round(st.itl_ms.p99)}ms`,
      )
    if (st.tpot_ms !== undefined)
      parts.push(
        `TPOT p50=${Math.round(st.tpot_ms.med)}ms p95=${Math.round(st.tpot_ms.p95)}ms p99=${Math.round(st.tpot_ms.p99)}ms/token`,
      )
    if ((st.no_tpot ?? 0) > 0) parts.push(`no TPOT=${st.no_tpot}`)
    const finish = Object.entries(st.finish ?? {})
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    if (finish.length > 0) parts.push(`finish ${finish.map(([key, count]) => `${key}×${count}`).join(", ")}`)
    if (st.cost_micros !== undefined)
      parts.push(
        `estimated cost=${formatCostMicros(st.cost_micros)} (${st.priced_streams ?? 0} priced${(st.no_cost ?? 0) > 0 ? `, ${st.no_cost} without usage` : ""}; from provider usage and LOAD/ prices)`,
      )
    if (st.usage !== undefined) parts.push(...tokenUsageText(st.usage, st.requests))
    return parts.length === 0 ? "" : `, ${parts.join(", ")}`
  }
  console.log(
    `Streams: ${s.stream.requests}, first event p50=${Math.round(first.med)}ms p95=${Math.round(first.p95)}ms p99=${Math.round(first.p99)}ms${noFirst}${firstText}${firstTool}${tools}${extra(s.stream)}, ${tokens}`,
  )
  for (const line of namedSessionsTexts(s.stream.named)) console.log(`  ${line}`)
  const streamOps = (s.operations ?? []).filter(
    (op) => op.stream !== undefined && (op.stream.requests > 0 || (op.stream.no_first_event ?? 0) > 0),
  )
  if (streamOps.length > 1) {
    for (const op of streamOps) {
      const st = op.stream!
      const opNoFirst = (st.no_first_event ?? 0) > 0 ? `, no first event=${st.no_first_event}` : ""
      const opTokens = st.output_tokens > 0 ? `, ${st.output_tokens} tokens` : ""
      console.log(
        `  ${op.operation}: ${st.requests} streams, first event p50=${Math.round(st.first_event_ms.med)}ms p95=${Math.round(st.first_event_ms.p95)}ms${opNoFirst}${opTokens}${extra(st)}`,
      )
    }
  }
  const stages = s.stages ?? []
  for (const finding of streamFindings(analyzeStreams(stages, stageElapsed(stages, s.duration_s))))
    console.log(`  ${finding}`)
}

/** The groups as a tree: a row under its parent, by the last part of its path. */
export function groupLines({ groups = [], previous }: Pick<RunSummary, "groups" | "previous">): readonly string[] {
  if (groups.length === 0) return []
  const p95 = (triple: { p95: number } | undefined) => (triple === undefined ? "-" : `${Math.round(triple.p95)}ms`)
  return [
    "Groups (passes, failed, p95 with pauses, p95 of the answers):",
    ...groups.map(({ workflow, path, runs, failed = 0, cut = 0, duration_ms, response_ms }) => {
      const parts = path.split("/")
      const was = previous?.groups_p95?.[`${workflow}: ${path}`]
      const notes = `${was === undefined ? "" : ` (the base: ${Math.round(was)}ms with pauses)`}${cut === 0 ? "" : `, ${cut} cut by the stop`}`
      return `  ${workflow}: ${"  ".repeat(parts.length - 1)}${parts.at(-1)} -> ${runs}, ${((failed / Math.max(runs, 1)) * 100).toFixed(1)}%, ${p95(duration_ms)}, ${p95(response_ms)}${notes}`
    }),
  ]
}

function printWebsockets(s: RunSummary) {
  if (!s.websocket || s.websocket.sessions <= 0) return
  const w = s.websocket
  console.log(
    `WebSocket: ${w.sessions} sessions, ${w.dropped} dropped, handshake p95=${Math.round(w.connect_ms.p95)}ms, reply p50=${Math.round(w.reply_ms.med)}ms p95=${Math.round(w.reply_ms.p95)}ms, ${w.messages} messages received.${websocketCounters(w)}`,
  )
  const stages = s.stages ?? []
  for (const finding of websocketFindings(
    analyzeWebsockets(stages, stageElapsed(stages, s.duration_s), slotsPerIteration(s)),
  ))
    console.log(`  ${finding}`)
}

function printRegions(s: RunSummary) {
  if (!s.regions || s.regions.length === 0) return
  console.log("Regions (share of the plan, requests, rps, p95, errors):")
  for (const part of s.regions) {
    const share = `${+(part.share * 100).toFixed(1)}%`
    console.log(
      part.lost || part.requests === undefined
        ? `  ${part.region}: ${share} -> ${lostRegionText(part)}`
        : `  ${part.region}: ${share} -> ${part.requests} reqs, ${(part.rps_actual ?? 0).toFixed(1)} rps, p95=${part.latency_ms ? `${Math.round(part.latency_ms.p95)}ms` : "n/a"}, errors=${((part.failed_rate ?? 0) * 100).toFixed(2)}%`,
    )
  }
}

function printStages(s: RunSummary, conditions?: readonly StopCondition[]) {
  s = foldShapes(s)
  if (!s.stages || s.stages.length <= 1) return
  const verdicts = stageVerdicts(s, conditions)
  // The four outcomes need an SLO; without one only the generator's own check adds to the old line.
  const byStage = new Map(verdicts.rows.map((row) => [row.stage, row]))
  const showVerdict = verdicts.rows.some((row) => row.conditions.length > 0 || row.outcome === "not_delivered")
  const verdictOf = (stage: (typeof s.stages)[number]) => {
    const row = byStage.get(stage)
    const hold = adaptiveHoldNote(stage)
    const notes = [
      hold,
      stage.peak_rps === undefined ? "" : `average rate; peak ${stage.peak_rps} it/s`,
      stage.measure === false ? "warm-up, not in the totals" : "",
      stage.users_avg === undefined ? "" : `${stage.users_avg} users on average`,
      rateCapped(stage) ? RATE_CAPPED_TEXT : "",
    ].filter((text) => text !== "")
    const note = notes.length === 0 ? "" : ` (${notes.join("; ")})`
    if (!showVerdict || row === undefined) return note
    const byDefault = defaultErrorsOf(row.conditions)
    const slot = (stage.unsent_slot ?? 0) > 0 ? `, hit the in-flight limit: ${stage.unsent_slot} not started` : ""
    return `, verdict=${STAGE_OUTCOME_EN[row.outcome]}${row.unstable ? " (unstable)" : ""}${row.outcome === "not_delivered" && overloadText(row.stage) !== "" ? ` — ${overloadText(row.stage)}` : ""}${byDefault === undefined ? "" : ` — ${byDefault}`}${slot}${note}`
  }
  console.log("Stages (iterations/s planned -> started, p95, errors):")
  // A run stopped early (SLO, generator abort): rate over the time each stage actually ran.
  const ran = stageElapsed(s.stages, s.duration_s)
  for (const [index, stage] of s.stages.entries()) {
    const planned =
      stage.users_end !== undefined
        ? stageLevel(stage)
        : stage.start_rps === stage.target_rps
          ? `${stage.target_rps}`
          : `${stage.start_rps}->${stage.target_rps}`
    const elapsed = ran[index]!
    if (elapsed < 1) {
      console.log(`  ${stage.id}: ${planned} -> not run`)
      continue
    }
    const started = stage.business_operations / elapsed
    const streamPart =
      stage.stream && (stage.stream.requests > 0 || (stage.stream.no_first_event ?? 0) > 0)
        ? `, first event p95=${Math.round(stage.stream.first_event_ms.p95)}ms${(stage.stream.no_first_event ?? 0) > 0 ? `, no first event=${stage.stream.no_first_event}` : ""}`
        : ""
    console.log(
      `  ${stage.id}: ${planned} -> ${Number(started.toFixed(2))}, p95=${Math.round(stage.latency_ms.p95)}ms${streamPart}${stage.websocket && stage.websocket.sessions > 0 ? `, reply p95=${Math.round(stage.websocket.reply_ms.p95)}ms, closed early=${stage.websocket.dropped}` : ""}, errors=${(stage.failed_rate * 100).toFixed(2)}%${verdictOf(stage)}`,
    )
  }
  // A search's own answer replaces the line: its stages do not climb in order.
  if (!showVerdict || s.search !== undefined) return
  const { lastPass, firstFail, rows } = verdicts
  const named = (outcome: string) => rows.filter((row) => row.outcome === outcome).map((row) => row.stage.id)
  const parts = [
    lastPass ? `last pass ${lastPass.stage.id} (${stageLevel(lastPass.stage, false)})` : "no stage passed",
    firstFail ? `first fail ${firstFail.stage.id}` : "",
    named("inconclusive").length > 0
      ? `inconclusive ${named("inconclusive").join(", ")} (the limit is near: run longer)`
      : "",
    named("too_few").length > 0 ? `too few answers ${named("too_few").join(", ")}` : "",
    named("unmeasured").length > 0 ? `SLO not measured ${named("unmeasured").join(", ")}` : "",
    named("not_delivered").length > 0
      ? `generator did not deliver ${named("not_delivered").join(", ")} (not judged)`
      : "",
  ].filter((part) => part !== "")
  console.log(`  Against the SLO: ${parts.join("; ")}`)
}

/** Where the numbers come from: the time, the engine, the command with its settings and the build. */
export function printPassport(run: Pick<CloudRunState, "summary" | "client" | "target">) {
  for (const [name, value] of passportRows({ summary: run.summary, client: run.client, engine: run.target?.engine }))
    console.log(`${name.padEnd(10)} ${value}`)
}

/** The name once, the following lines under the first one. */
const aligned = (name: string, lines: ReadonlyArray<string>): string[] =>
  lines.map((line, i) => `${(i === 0 ? name : "").padEnd(12)} ${line}`)

/** What stands behind the headline: the measured part, warnings, outcomes of iterations, the machine, what was cut. */
export function summaryNotes(whole: RunSummary): string[] {
  const measured = measuredLine(whole)
  const warnings = warningLines(whole)
  return [
    measured === undefined ? undefined : `  ${measured}`,
    ...(warnings.length === 0 ? [] : ["warnings:", ...warnings.map((line) => `  ${line}`)]),
    ...(whole.iteration_budget === undefined ? [] : [budgetText(whole.iteration_budget)]),
    ...(whole.stop === undefined ? [] : [stoppedText(whole.stop)]),
    ...outcomeLines(measuredView(whole)),
    ...endLines(whole),
    ...userSetupLines(whole),
    ...visitorLines(whole),
    ...dataLines(whole),
    ...skewLines(whole),
    ...storeLines(whole),
    ...directCallLines(whole),
    ...deliveryLines(whole),
    ...helperLines(whole),
    ...captureLines(whole),
    ...aligned("Details", detailLines(whole)),
    ...aligned("Requests", sampleFileLines(whole)),
    ...naughtyLines(whole),
    ...gatherLines(whole),
    ...aligned("Addresses", targetAddressLines(whole)),
    ...aligned("Proxies", proxyLines(whole)),
    ...throttleLines(whole),
    ...[requestRateLine(whole)].filter((line) => line !== undefined),
    ...limitLines(whole),
    ...simulatedLines(whole),
    ...aligned("Connections", connectionLines(whole)),
    ...aligned(
      "Traffic",
      [trafficLine(whole)].filter((line) => line !== undefined),
    ),
    ...aligned(
      "Metrics",
      (whole.custom ?? []).map(({ name, kind, unit, value }) => `${name}: ${metricText(kind, value, unit)}`),
    ),
    whole.preflights === undefined ? undefined : preflightText(whole.preflights),
    whole.browser_cache === undefined ? undefined : browserCacheText(whole.browser_cache),
    machineLine(whole),
    unmeasuredLine(whole),
    reducedLine(whole),
  ].filter((line) => line !== undefined)
}

/** The headline: the measured part of the run. */
function printTotals(whole: RunSummary) {
  const s = measuredView(whole)
  const errPct = (s.failed_rate * 100).toFixed(2)
  const boPart = s.business_operations !== undefined ? `, workflows=${s.business_operations}` : ""
  const droppedPart = [
    s.unsent_dispatch > 0 ? `, not started=${s.unsent_dispatch} (the generator fell behind)` : "",
    s.unsent_slot > 0 ? `, not started=${s.unsent_slot} (no free slot: a slow target or the --max-vus limit)` : "",
  ].join("")
  if (s.pause_factor !== undefined)
    console.log(`Pauses were changed (x${s.pause_factor}): not comparable with a run at the written pauses`)
  const unsent = (s.stages ?? []).reduce((sum, stage) => sum + (stage.unsent_part_lost ?? 0), 0)
  if (unsent > 0)
    console.log(`A machine of the run was lost: ${unsent} planned iterations were not sent, the others went on`)
  if (s.parallel_run === true)
    console.log("Another run was on the same machine (--allow-parallel): the numbers may have spoiled each other")
  console.log(
    `Done: ${s.requests} reqs${boPart}, ${s.rps_actual.toFixed(1)} rps, errors=${errPct}%${droppedPart}, p50=${Math.round(s.latency_ms.med)}ms p95=${Math.round(s.latency_ms.p95)}ms p99=${Math.round(s.latency_ms.p99)}ms`,
  )
}

/** Rows of a table in the compact mode. */
const COMPACT_ROWS = 20

const moreRows = (count: number) => `  ${count} more: --summary-mode full`
const shown = <Row>(rows: ReadonlyArray<Row>, mode: SummaryMode): ReadonlyArray<Row> =>
  mode === "full" ? rows : rows.slice(0, COMPACT_ROWS)

const OUTCOME_TEXT: Readonly<Record<VerdictFile["outcome"], string>> = {
  pass: "PASS",
  fail: "FAIL",
  inconclusive: "INCONCLUSIVE",
  too_few: "TOO FEW ANSWERS",
  not_measured: "NOT MEASURED",
  not_delivered: "NOT DELIVERED",
  not_run: "NO RESULT",
}

/** The conditions of the judged stage: what was set, what the run got, the outcome; what did not pass comes first. */
function printConditions(rows: VerdictFile["conditions"], mode: SummaryMode) {
  if (rows.length === 0) return
  const sorted = rows.toSorted((a, b) => Number(a.outcome === "pass") - Number(b.outcome === "pass"))
  console.log("Limits (set, got, outcome):")
  for (const row of shown(sorted, mode)) {
    const at = row.scope === undefined ? "" : ` (${scopeText(row)})`
    const level = row.level === "warn" ? ", a warning only" : ""
    console.log(`  ${limitText(row)}${at}: ${row.reason}: ${OUTCOME_TEXT[row.outcome].toLowerCase()}${level}`)
  }
  if (shown(sorted, mode).length < rows.length) console.log(moreRows(rows.length - COMPACT_ROWS))
}

const printTable = (title: string, rows: ReadonlyArray<ReadonlyArray<string>>) => {
  if (rows.length < 2) return
  console.log(title)
  for (const line of timesText(rows)) console.log(line)
}

/** The steps: all of them, or the slowest ones when they do not fit the compact table. */
function printSteps(s: RunSummary, mode: SummaryMode, view: TimesView) {
  const steps = s.operations ?? []
  const fits = mode === "full" || steps.length <= COMPACT_ROWS
  const listed = fits ? steps : steps.toSorted((a, b) => b.latency_ms.p95 - a.latency_ms.p95).slice(0, COMPACT_ROWS)
  printTable(
    fits ? "Steps:" : `Steps (the ${COMPACT_ROWS} slowest by p95):`,
    timesTable({ ...s, operations: [...listed] }, view, { rows: ["step"], rate: true }),
  )
  if (!fits) console.log(moreRows(steps.length - COMPACT_ROWS))
}

/** What only the full mode shows: the phases of a request, whole workflows and the steps of every stage. */
function printDetails(s: RunSummary, view: TimesView) {
  printTable("Phases of a request (p50 / p95):", phasesTable(s, view.unit))
  printTable("Workflows:", timesTable(s, view, { rows: ["workflow"], rate: true }))
  for (const stage of s.stages ?? []) printTable("Steps of a stage:", stageStepsTable(stage, view))
}

type Printed = Pick<CloudRunState, "id" | "status" | "summary" | "target" | "error"> &
  Pick<Partial<CloudRunState>, "client" | "server_metrics" | "load_started_at" | "started_at">

export type PrintOptions = Readonly<{
  mode?: SummaryMode | undefined
  view?: TimesView | undefined
  /** `--fail-on-slo` of a run without stop conditions: the conditions of the document. */
  slo?: readonly StopCondition[] | undefined
}>

/**
 * A finished run as every CLI prints it: the verdict by the run's own conditions, its limits, the stages, the steps,
 * the main causes and what the measurement is worth. The caller adds the link and the next command.
 */
export function printResult(run: Printed, { mode = "compact", view, slo }: PrintOptions = {}) {
  const { summary } = run
  if (summary === null) {
    if (run.error) console.error(`Run ended with status=${run.status}: ${run.error}`)
    return
  }
  const conditions = run.target?.stop_conditions?.conditions ?? slo
  const verdict = runVerdict(run, conditions, run.target?.apdex)
  console.log(`Verdict: ${OUTCOME_TEXT[verdict.outcome]}`)
  if (mode === "off") return
  printRunEvents(summary)
  printTotals(summary)
  printConditions(verdict.conditions, mode)
  // The tables cover the measured part; streams, stages and failures the whole run.
  const s = measuredView(summary)
  const times = view ?? DEFAULT_VIEW
  printStages(s, conditions)
  if (view !== undefined) printTable("Times:", timesTable(s, view, { rows: ["run", "stage", "workflow"] }))
  printSteps(s, mode, times)
  if (mode === "full") printDetails(s, times)
  printStreams(s)
  printWebsockets(s)
  for (const line of groupLines(s)) console.log(line)
  printRegions(s)
  for (const line of describeRunFindings(s, findingOptions(conditions, run.target))) console.log(line)
  const diff = runComparisonOf(s, { conditions })
  if (diff !== undefined) printDiff(diff, { ids: { base: diff.previous.run_id, run: run.id } })
  for (const line of [...summaryNotes(summary), ...aligned("Apdex", apdexLines(summary, run.target?.apdex))])
    console.log(line)
  const startedMs = Date.parse(run.load_started_at ?? summary.started_at ?? run.started_at ?? "")
  if (run.server_metrics !== undefined && !Number.isNaN(startedMs))
    for (const line of serverMetricsLines(run.server_metrics, { startedMs, load: summary })) console.log(line)
  const otlp = describeOtlp(s)
  if (otlp) console.log(otlp)
  printPassport(run)
}

/**
 * What changed against the baseline and which differences explain it, after "Compared with run …":
 * factors first, then up to six findings (all with `all`). False when there was nothing to print.
 */
export function printDiff(
  diff: Pick<RunComparison, "factors" | "findings" | "unchanged">,
  options: { all?: boolean; ids?: { base: string; run: string } } = {},
): boolean {
  const lines = diffLines(diff, options)
  for (const line of lines) console.log(line)
  return lines.length > 0
}

export function printCloudRun(run: CloudRunState, options: PrintOptions = {}) {
  printResult(run, options)
  const charge = chargeLine(run)
  if (charge !== undefined && options.mode !== "off") console.log(charge)
  const captured = run.summary?.captured
  if (captured !== undefined && captured.requests > 0 && options.mode !== "off")
    console.log(
      `Captured ${captured.requests} failed request${captured.requests === 1 ? "" : "s"}${captured.dropped > 0 ? ` (${captured.dropped} more did not fit)` : ""}: capacitylab-load failures ${run.id}`,
    )
  if (run.report_url) {
    console.log(`Report: ${run.report_url}`)
  } else {
    console.log("Report: private (not served by the service; pass --report report.html to render locally)")
  }
}
/** A feedback item as feedback and feedback-status print it. */
export function printFeedback(item: { id: string; status: string; run_id?: string | null; reply?: string | null }) {
  console.log(`Feedback ${item.id}: ${item.status}${item.run_id ? ` (run ${item.run_id})` : ""}`)
  if (item.reply) console.log(`Reply: ${item.reply}`)
}

/** A search of rooms (room-search): `sequential` rows against every member it may start. */
export function roomSearchRowsWarning(
  folder: ParsedLoadFolder,
  plan: {
    readonly search?: {
      readonly unit?: "rooms"
      readonly fromMilli: number
      readonly toMilli: number
      readonly precision: number
    }
  },
): string | undefined {
  const search = plan.search
  if (search?.unit !== "rooms") return undefined
  const { workload } = folder
  for (const bo of workload.businessOperations) {
    const size = workload.rooms?.[bo.id]?.size
    if (size === undefined) continue
    // Cancelled and replaced rooms take new rows: an upper estimate is `to` rooms anew on every stage.
    const members = (search.toMilli / 1000) * size * searchStageCount(search)
    for (const [input, generator] of Object.entries(bo.inputs)) {
      if (generator.kind !== "row" || generator.order !== "sequential" || generator.secretTable !== undefined) continue
      const rows = folder.externalData[generator.data]?.plan.rows ?? folder.parsedData[generator.data]?.length ?? 0
      if (rows < members)
        return `${bo.id}: input ${input} reads ${rows} rows of ${generator.data} in order, but the search of rooms may start up to ${members} members (to × size × stages, with cancelled and replaced rooms): rows will repeat while their users may still be in a game. Add rows or lower to.`
    }
  }
  return undefined
}

/**
 * A room's members take `sequential` rows `room × size + seat`: fewer rows than the members in flight (an upper
 * estimate: rate × the longest iteration × size) give two live members one user, and many servers keep one socket a user.
 */
export function roomRowsWarning(folder: ParsedLoadFolder, id: string, size: number, share: number): string | undefined {
  const { workload } = folder
  const bo = workload.businessOperations.find((candidate) => candidate.id === id)
  if (bo === undefined || workload.model.kind !== "open") return undefined
  const held = Math.max(1, iterationBoundsOf({ program: { steps: bo.steps } as never }).held)
  const members = Math.ceil(workload.model.nominalRate * share * held * size)
  for (const [input, generator] of Object.entries(bo.inputs)) {
    if (generator.kind !== "row" || generator.order !== "sequential" || generator.secretTable !== undefined) continue
    const rows = folder.externalData[generator.data]?.plan.rows ?? folder.parsedData[generator.data]?.length ?? 0
    if (rows < members)
      return `${id}: input ${input} reads ${rows} rows of ${generator.data} in order, but about ${members} room members may be in flight at once: two live members would share a row (a user). Add rows or lower the rate.`
  }
  return undefined
}
