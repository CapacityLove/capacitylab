/**
 * The testing program after a cloud run: smoke → find the limit → confirm → soak → re-test.
 * Pure functions; the CLI prints the result so agents relay the next step to their user.
 */
import { failedSetup, setupPlace } from "../shared/analysis/setups.js"
import type { CloudRunState, CloudRunSummary, CloudStepCacheHits, CloudStepFailures } from "./cloud-runner.js"
import { DEFAULT_ROOM_SEARCH_HOLD, DEFAULT_SEARCH_HOLD, DEFAULT_SEARCH_PRECISION } from "./search.js"
import { metricLimits, checkLimits, searchHoldMaxSeconds } from "../shared/load-plan.js"
import { poolLines, preparedLines } from "../shared/analysis/run-notes.js"
import { measuredStages, measuredView } from "../shared/analysis/measured.js"
import { EXPORT_ADVICE, exportFailed } from "../shared/analysis/ending.js"
import { unsentShare } from "../shared/analysis/run-flaw.js"
import {
  searchStageShortfall,
  searchTooFewCause,
  searchAnswer,
  searchDecisionLines,
  searchFirstInconclusive,
  searchRangeText,
} from "../shared/analysis/search-answer.js"
import { detectSoakDrift, MAX_HEALTHY_FAILED_RATE, MIN_HEALTHY_DELIVERED } from "../shared/analysis/stages.js"
import { heldIsLowerBound, heldTargetRps, lastHeldStage, topStageUnjudged } from "../shared/analysis/staircase.js"
import {
  cacheName,
  loadReason,
  otlpLines,
  outputLimitText,
  reasonHint,
  addressesText,
  dnsText,
  generatorErrorsText,
  auxiliaryText,
  resentText,
  unevenAddresses,
  unevenAddressesText,
  TRANSPORT_HINTS_EN,
  errorTextLines,
  transportText,
} from "../shared/analysis/texts.js"
import type { ClosedRun, CompiledExecutionSpec } from "./spec.js"
import { limitFlag } from "./stop-limits.js"
import { onAllRequests, percentileName } from "../shared/load-plan.js"
import { DEFAULT_STOP_WINDOW_SECONDS, type StopConditions } from "./stop.js"
import type { SharedStopCondition as StopCondition } from "../shared/analysis/verdict.js"
import { MAX_RUN_VUS } from "./contracts/index.js"
import {
  driftStep,
  durationArg,
  nextStepDiagnosis,
  programCompleteStep,
  rateArg,
  statusNextStep as sharedStatusNextStep,
  type SuggestedLoad,
} from "../shared/analysis/next-step.js"
import { overloadAdvice } from "../shared/analysis/self-check.js"
import { type Insight, type InsightsOptions, triggeredInsightsOf } from "../shared/analysis/views/insights.js"
import { insightLineEn } from "../shared/analysis/views/insight-text.js"

export { lastHeldStage, loadReason }

type Conditions = readonly StopCondition[] | undefined

/** What the analysis needs to know about the run: its SLO and how many addresses it calls. */
export const findingOptions = (conditions: Conditions, target: CloudRunState["target"]): InsightsOptions => ({
  ...(conditions === undefined ? {} : { conditions }),
  targetOriginsCount: Math.max(1, target?.origins?.length ?? 1),
})

/** The flags of a run that say where it goes and how it is sent: the next run of the program needs the same ones. */
export type RerunFlags = {
  readonly target: readonly string[]
  readonly env?: string | undefined
  readonly apiUrl?: string | undefined
  readonly secretsFile?: string | undefined
  readonly region?: string | undefined
  readonly regions?: Readonly<Record<string, number>> | undefined
  readonly machines?: number | undefined
  readonly machineSize?: number | undefined
  readonly resolve?: readonly string[] | undefined
  readonly insecure?: boolean
  readonly otel?: boolean
  readonly allowOverlap?: boolean
}

const shellArg = (value: string) => (/^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`)

/** The command suggestions start from; the load itself (rate, users, search) is what each of them adds. */
export function rerunCommand(dir: string, flags: RerunFlags): string {
  const regions = Object.entries(flags.regions ?? {}).map(([region, weight]) => `${region}:${weight}`)
  return [
    "capacitylab-load run",
    // `--plan <file>` stands where the folder does.
    dir.startsWith("--plan ") ? dir : shellArg(dir),
    ...(flags.env === undefined ? [] : [`--env ${flags.env}`]),
    ...flags.target.map((target) => `--target ${shellArg(target)}`),
    ...(flags.region === undefined ? [] : [`--region ${flags.region}`]),
    ...(regions.length === 0 ? [] : [`--regions ${regions.join(",")}`]),
    ...(flags.machines === undefined ? [] : [`--machines ${flags.machines}`]),
    ...(flags.machineSize === undefined ? [] : [`--machine-size ${flags.machineSize}`]),
    ...(flags.secretsFile === undefined ? [] : [`--secrets-file ${shellArg(flags.secretsFile)}`]),
    ...(flags.apiUrl === undefined ? [] : [`--api-url ${shellArg(flags.apiUrl)}`]),
    ...(flags.resolve ?? []).map((rule) => `--resolve ${shellArg(rule)}`),
    ...(flags.insecure ? ["--insecure"] : []),
    ...(flags.otel ? ["--otel"] : []),
    ...(flags.allowOverlap ? ["--allow-overlap"] : []),
  ].join(" ")
}

const stepLabel = (step: Pick<CloudStepFailures, "method" | "path" | "operation">) =>
  `${step.method} ${step.path} (${step.operation})`

/** A capacity search's answer and why each stage went where it did; undefined without a search. */
export function describeSearchResult(
  summary: CloudRunSummary,
  conditions?: readonly StopCondition[],
): string | undefined {
  const search = summary.search
  if (search === undefined) return undefined
  // The stages and the SLO name the cause of too few answers: a stage too short for the SLO's sample or a silent target.
  const context = { ...(summary.stages ? { stages: summary.stages } : {}), ...(conditions ? { conditions } : {}) }
  return [
    `Capacity search ${searchRangeText(search)}: ${searchAnswer(search, context)}`,
    ...searchDecisionLines(search).map((line) => `  ${line}`),
  ].join("\n")
}

/** What the live OTLP export sent and dropped; undefined without telemetry. */
export function describeOtlp(summary: CloudRunSummary): string | undefined {
  const lines = otlpLines(summary).map((line) => `OTLP export: ${line}`)
  return lines.length === 0 ? undefined : lines.join("\n")
}

/** Failed requests by step, most first, and what their reasons mean; undefined without failures. */
export function describeFailures(summary: CloudRunSummary): string | undefined {
  const steps = summary.failures ?? []
  if (steps.length === 0) return undefined
  const lines = ["Failed requests by step (most first):"]
  for (const step of steps.slice(0, 5)) {
    const reasons = Object.entries(step.reasons)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `${reason} x${count}`)
      .join(", ")
    lines.push(`  ${stepLabel(step)}: ${step.failed} of ${step.requests} failed - ${reasons}`)
    if (step.output_limit !== undefined) lines.push(`    ${outputLimitText(step.output_limit)}`)
    for (const line of errorTextLines(step)) lines.push(`    ${line}`)
    for (const row of (step.transport ?? []).slice(0, 3)) {
      const hint = TRANSPORT_HINTS_EN[row.code]
      lines.push(`    ${transportText(row)}${hint === undefined ? "" : ` (${hint})`}`)
    }
  }
  if (steps.length > 5) lines.push(`  ... ${steps.length - 5} more steps in the report`)
  const totals = new Map<string, number>()
  for (const step of steps)
    for (const [reason, count] of Object.entries(step.reasons)) totals.set(reason, (totals.get(reason) ?? 0) + count)
  for (const [reason] of [...totals].sort((a, b) => b[1] - a[1]).slice(0, 3))
    lines.push(`  ${reason}: ${reasonHint(reason)}`)
  return lines.join("\n")
}

/** Where the load went when the target's name has several addresses; undefined with one. */
function describeAddresses(summary: CloudRunSummary): string | undefined {
  const rows = summary.addresses ?? []
  const uneven = unevenAddresses(rows)
  const lines = [
    ...(rows.length === 0 ? [] : [`addresses: ${addressesText(rows)}`]),
    ...(uneven === undefined ? [] : [`  ${unevenAddressesText(uneven)}`]),
    ...dnsText(summary.dns ?? []).map((line) => `dns: ${line}`),
  ]
  return lines.length === 0 ? undefined : lines.join("\n")
}

/** Sendings the scenario does not see, by step; undefined without them. */
function describeResent(summary: CloudRunSummary): string | undefined {
  if (summary.resent === undefined) return undefined
  const rows = (summary.operations ?? []).filter((op) => op.resent !== undefined)
  return [
    `Sent beyond ${summary.requests} requests: ${resentText(summary.resent)}`,
    ...rows.slice(0, 5).map((op) => `  ${stepLabel(op)}: ${resentText(op.resent)}`),
  ].join("\n")
}

/** Requests the generator added itself, by purpose and step; undefined without them. */
function describeAuxiliary({ auxiliary }: CloudRunSummary): string | undefined {
  if (auxiliary === undefined || auxiliary.length === 0) return undefined
  return [
    "Requests the generator added itself (not in the count above, the errors or the SLO):",
    ...auxiliary.slice(0, 5).map((row) => `  ${auxiliaryText(row)}`),
  ].join("\n")
}

const topSource = (step: CloudStepCacheHits) => Object.entries(step.sources).sort((a, b) => b[1] - a[1])[0]?.[0] ?? ""

/** Responses a cache answered, when they are more than half of all requests; undefined otherwise. */
function cacheDominated(summary: CloudRunSummary): { hits: number; step: CloudStepCacheHits } | undefined {
  const steps = summary.cache_hits ?? []
  const hits = steps.reduce((sum, step) => sum + step.hits, 0)
  const top = steps[0]
  return top !== undefined && summary.requests > 0 && hits * 2 > summary.requests ? { hits, step: top } : undefined
}

/** Responses a cache answered by step, most first, and what that means; undefined without any. */
export function describeCacheHits(summary: CloudRunSummary): string | undefined {
  // A row with no hits is there for the comparison with a baseline: no cache answered that step.
  const steps = (summary.cache_hits ?? []).filter((step) => step.hits > 0)
  if (steps.length === 0) return undefined
  const lines = ["Responses a cache answered, by its response headers (most first):"]
  for (const step of steps.slice(0, 5)) {
    const share = step.requests > 0 ? ` (${((step.hits / step.requests) * 100).toFixed(0)}%)` : ""
    lines.push(`  ${stepLabel(step)}: ${step.hits} of ${step.requests}${share} from ${cacheName(topSource(step))}`)
  }
  if (steps.length > 5) lines.push(`  ... ${steps.length - 5} more steps in the report`)
  lines.push(
    cacheDominated(summary) !== undefined
      ? "  Most responses came from a cache: this run measured the cache, not the backend."
      : "  These responses did not reach the backend; the rest of the run did.",
  )
  return lines.join("\n")
}

/**
 * Failures the scenario or the target's protection caused (most 4xx, 3xx, failed checks): when
 * they are most of a run's failures, the run did not measure capacity. Undefined otherwise.
 */
function scenarioFailures(
  summary: CloudRunSummary,
): { failed: number; scenario: number; step: CloudStepFailures; reason: string } | undefined {
  const steps = summary.failures ?? []
  if (summary.failed_rate < 0.01 || steps.length === 0) return undefined
  let failed = 0
  let scenario = 0
  let top: { step: CloudStepFailures; reason: string; count: number } | undefined
  for (const step of steps)
    for (const [reason, count] of Object.entries(step.reasons)) {
      failed += count
      if (loadReason(reason)) continue
      scenario += count
      if (top === undefined || count > top.count) top = { step, reason, count }
    }
  return top !== undefined && scenario * 2 >= failed
    ? { failed, scenario, step: top.step, reason: top.reason }
    : undefined
}

/** The closed model with this many users under the run's own ceiling and ramp-up, wherever the run took them from. */
const usersArg = (closed: ClosedRun, users: number) =>
  `--max-rate ${rateArg(closed.maxRate)} --users ${users}${closed.rampUpSeconds > 0 ? ` --ramp-up ${durationArg(closed.rampUpSeconds)}` : ""}`

/**
 * After a closed-model run: did this population hold, and was it the users or the ceiling that
 * set the rate? A run at its ceiling says nothing about more users until the ceiling is raised.
 */
function closedNextStep(
  s: NonNullable<CloudRunState["summary"]>,
  closed: ClosedRun,
  workflows: number,
  totalSeconds: number,
  rerun: string,
): string {
  const users = closed.users
  const iterations = s.business_operations
  // The ramp-up starts users gradually: count half of it, as the ceiling's own planning does not.
  const seconds = Math.max(1, totalSeconds - closed.rampUpSeconds / 2)
  const reached = iterations === undefined ? undefined : iterations / seconds
  if (s.failed_rate >= 0.01) {
    const fewer = Math.max(workflows, Math.floor(users / 2))
    return fewer < users
      ? `${users} users did not hold (${(s.failed_rate * 100).toFixed(1)} % errors): find the population it holds with fewer users:\n  ${rerun} --cloud ${usersArg(closed, fewer)} --duration 10m`
      : `${users} users did not hold (${(s.failed_rate * 100).toFixed(1)} % errors) and there is one per workflow already: fix the failing steps (see the report) before adding load`
  }
  if (reached !== undefined && reached >= closed.maxRate * 0.95)
    return `the run hit its ceiling (about ${rateArg(reached)} of at most ${rateArg(closed.maxRate)} it/s): these users would go faster, so the ceiling, not the target, set the rate. Raise it (within the key's rate) to see what ${users} users do:\n  ${rerun} --cloud ${usersArg({ ...closed, maxRate: closed.maxRate * 2 }, users)}`
  const more = Math.min(MAX_RUN_VUS, users * 2)
  const result = `${users} users held (p95 ${Math.round(s.latency_ms.p95)} ms${reached !== undefined ? `, about ${rateArg(reached)} it/s` : ""})`
  return more > users
    ? `${result}. To see where this population breaks, add users (and keep --max-rate above the rate they reach):\n  ${rerun} --cloud ${usersArg(closed, more)} --duration 10m`
    : `${result} at the 2,500-user limit of one run.`
}

/** The next step `status <run> --wait` can give without LOAD/: shared pure implementation. */
export function statusNextStep(run: CloudRunState): string | undefined {
  return sharedStatusNextStep(run)
}

/** A staircase that nothing stopped and whose top stage did not break. */
function topStageStands(summary: CloudRunSummary, conditions: Conditions): boolean {
  const stages = measuredStages(summary.stages)
  const top = stages.at(-1)
  return (
    summary.search === undefined &&
    stages.length > 1 &&
    top !== undefined &&
    summary.slo_stop === undefined &&
    lastHeldStage(summary, conditions)?.id === top.id
  )
}

/** A staircase where every stage held and nothing stopped it: no limit was reached yet. */
export const heldEveryStage = (summary: CloudRunSummary, conditions: Conditions): boolean =>
  topStageStands(summary, conditions) && !topStageUnjudged(summary, conditions)

/** How far one more search climbs above a staircase that held: this many times its top, at most. */
const HIGHER_SEARCH_TIMES = 4
/** With the key's ceiling known, the climb may go further, but not past this many times the top. */
const HIGHER_SEARCH_MAX_TIMES = 10
/** Stop conditions a suggested staircase carries when the run had none. */
const DEFAULT_STOP_WHEN = "p95>800ms,errors>5%"

/** A rate for a suggested stage: whole numbers from 10 up, one decimal below. */
const stageRate = (value: number) => (value >= 10 ? Math.round(value) : Number(value.toFixed(1)))

/**
 * Stop conditions as `--stop-when` repeats them: only conditions over all requests fit the flag.
 * Undefined when the document scopes them to workflows or operations (it applies them again by itself).
 */
function stopWhenArg(stop: StopConditions | undefined, sign: ">" | "<" = ">"): string | undefined {
  if (stop === undefined) return DEFAULT_STOP_WHEN.replaceAll(">", sign)
  const [condition, ...more] = stop.conditions
  if (
    condition === undefined ||
    more.length > 0 ||
    !onAllRequests(condition) ||
    condition.timeShare !== undefined ||
    // `--stop-when` has no words for these: the document applies them again by itself.
    metricLimits(condition).some((limit) => limitFlag(limit, sign) === undefined) ||
    checkLimits(condition).some((limit) => limit.check !== undefined)
  )
    return undefined
  const parts = [
    ...condition.bounds.map((bound) => `${percentileName(bound)}${sign}${bound.maxMs}ms`),
    ...(condition.errorRatio === undefined ? [] : [`errors${sign}${Number((condition.errorRatio * 100).toFixed(2))}%`]),
    ...metricLimits(condition).flatMap((limit) => limitFlag(limit, sign) ?? []),
    ...checkLimits(condition).map((limit) => `checks${sign}${Number((limit.value * 100).toFixed(2))}%`),
  ]
  return parts.length > 0 ? parts.join(",") : undefined
}

/**
 * The run that goes on searching after every stage held: a ramp + hold staircase from the top that
 * held up to a few times it, within the key's ceiling for one run when that is known.
 */
function higherSearch(
  s: CloudRunSummary,
  compiled: CompiledExecutionSpec,
  rerun: string,
  profiles: readonly string[],
  keyMaxRps: number | undefined,
): string {
  const stages = measuredStages(s.stages)
  const top = stages.at(-1)!.target_rps
  const ceiling = keyMaxRps !== undefined && keyMaxRps > 0 ? keyMaxRps : undefined
  if (ceiling !== undefined && ceiling <= top * 1.05)
    return `${rateArg(top)} it/s is already the key's ceiling for one run (${rateArg(ceiling)} it/s), so this key cannot climb higher: tell your user the limit is above it, and ask for a higher max_rps: capacitylab-load feedback "please raise max_rps to search above ${rateArg(ceiling)} it/s"`
  const highest = ceiling !== undefined ? Math.min(ceiling, top * HIGHER_SEARCH_MAX_TIMES) : top * HIGHER_SEARCH_TIMES
  const ratio = (highest / top) ** (1 / 4)
  const rates: number[] = []
  for (let i = 1; i <= 4; i++) {
    const rate =
      i === 4
        ? ceiling !== undefined && highest === ceiling
          ? Math.floor(ceiling * 10) / 10
          : stageRate(highest)
        : stageRate(top * ratio ** i)
    if (rate > top && rate > (rates.at(-1) ?? 0)) rates.push(rate)
  }
  // Hold each stage as long as the run held its own stages (a ramp has start_rps ≠ target_rps), but
  // keep the new staircase within the run's own length, which fit the key's duration ceiling.
  const holds = stages.filter((stage) => stage.start_rps === stage.target_rps).map((stage) => stage.duration_s)
  const runSeconds = stages.reduce((sum, stage) => sum + stage.duration_s, 0)
  const hold = `${Math.max(60, Math.min(Math.max(...holds, 0), Math.floor(runSeconds / rates.length) - 10))}s`
  const ladder = rates.map((rate) => `${rate}:10s,${rate}:${hold}`).join(",")
  const start = rateArg(top)
  const within = ceiling !== undefined ? `, within the key's ${rateArg(ceiling)} it/s for one run` : ""
  const intro = `climb on from ${start} it/s until a stage breaks (up to ${rateArg(rates.at(-1) ?? highest)} it/s${within}; if every stage holds again, climb again from the new top):`
  if (profiles.includes("search"))
    return (
      `${intro}\n  ${rerun} --cloud --profile search --start-rps ${start} --stages ${ladder}` +
      `\n  (or update x-capacitylab-load.runs.search to {start: ${start}, stages: "${ladder}"} and run --profile search)`
    )
  const stop = stopWhenArg(compiled.stopConditions)
  const window =
    compiled.stopConditions !== undefined && compiled.stopConditions.windowSeconds !== DEFAULT_STOP_WINDOW_SECONDS
      ? ` --stop-window ${durationArg(compiled.stopConditions.windowSeconds)}`
      : ""
  return `${intro}\n  ${rerun} --cloud --start-rps ${start} --stages ${ladder}${stop !== undefined ? ` --stop-when "${stop}"${window}` : ""}`
}

/** Keep a step of the program in LOAD/ so the next run repeats it exactly. */
const keepStep = (profiles: readonly string[], name: string, fields: string) =>
  profiles.includes(name)
    ? `\n  (or update x-capacitylab-load.runs.${name} to {${fields}} and run --profile ${name})`
    : `\n  Keep it in LOAD/ as x-capacitylab-load.runs.${name}: {${fields}}, then run --profile ${name}`

const TARGET_ADVICE = {
  certificate: "fix the target's certificate or DNS record",
  no_response: "bring the target up, or fix its address (name and port)",
  not_ready: "wait until the service answers SERVING, or give `ready` a longer timeout",
}

/** A run that measured nothing: setup failed, the target stopped it, or the generator cut it short. */
function blockedRunStep(run: CloudRunState, s: CloudRunSummary, rerun: string): string | undefined {
  const setup = failedSetup(s)
  if (setup !== undefined)
    return `fix the setup workflow (it failed${setupPlace(setup).replace(/ \(HTTP (\d+)\)/u, " with HTTP $1")}), then smoke again; the load waits for setup and did not run:\n  ${rerun} --cloud --smoke`
  if (s.target_stop)
    return `${TARGET_ADVICE[s.target_stop.reason]}, then smoke again; the run stopped itself and measured nothing:\n  ${rerun} --cloud --smoke`
  if (s.generator_stop) {
    const { reason, cause: code, seconds } = s.generator_stop
    if (reason === "proxy")
      return `bring the proxy up, or fix its address and password, then run again: the proxy failed (${code}), so the target was not measured to the end`
    const advice = overloadAdvice({ causes: [{ code, seconds, worst: 100 }] })
    return `${advice || "lower the rate, or use a stronger machine"}, then run again: the generator ran out of its own resources, so the target was not measured to the end`
  }
  if (s.generator_abort?.reason?.startsWith("files_limit"))
    return `raise the open files limit of this machine (ulimit -n in the shell, LimitNOFILE in a systemd unit), then run again: ${s.generator_abort.reason}`
  if (exportFailed(s.generator_abort?.reason)) return `${EXPORT_ADVICE}: ${s.generator_abort!.reason}`
  if (s.generator_abort) {
    return `run it again; if it is cut short again, report it: capacitylab-load feedback "what happened" --run ${run.id}`
  }
  return undefined
}

/** A run whose failures come from the scenario, or whose answers came from a cache: fix LOAD/ first. */
function unrepresentativeRunStep(
  s: CloudRunSummary,
  compiled: CompiledExecutionSpec,
  rerun: string,
): string | undefined {
  // A staircase that held a stage found a limit: errors above it are load, whatever their status.
  const stepped = measuredStages(s.stages).length > 1 || s.search !== undefined
  const scenario =
    compiled.smoke || (stepped && lastHeldStage(s, compiled.stopConditions?.conditions) !== undefined)
      ? undefined
      : scenarioFailures(s)
  if (scenario !== undefined) {
    return `${scenario.scenario} of ${scenario.failed} failed requests come from the scenario or the target's protection, not from load (most: ${scenario.reason} on ${stepLabel(scenario.step)}: ${reasonHint(scenario.reason)}). This run does not show capacity: fix LOAD/ or the staging setup and smoke again before repeating it:\n  ${rerun} --cloud --smoke`
  }
  // A smoke answered from a cache is the cheapest place to catch it: a staircase would measure the cache too.
  const cached = cacheDominated(s)
  if (cached !== undefined) {
    return `${cached.hits} of ${s.requests} responses came from a cache (most: ${cacheName(topSource(cached.step))} on ${stepLabel(cached.step)}). This run measured the cache, not the backend: vary the URLs (capacitylab-load check lists the steps that repeat) or test an address the cache does not serve, then smoke again:\n  ${rerun} --cloud --smoke`
  }
  return undefined
}

/** After a smoke: fix it, or run the document's users, or search the limit with a staircase. */
function smokeNextStep(
  clean: boolean,
  compiled: CompiledExecutionSpec,
  rerun: string,
  profiles: readonly string[],
): string {
  if (!clean) return "fix the failing steps (see the report), then smoke again before sending load"
  if (compiled.modelKind === "closed")
    return profiles.includes("users")
      ? `run the document's population:\n  ${rerun} --cloud --profile users`
      : `run the document's users for 10 minutes and see whether they hold:\n  ${rerun} --cloud --duration 10m` +
          keepStep(profiles, "users", "duration: 10m")
  return profiles.includes("search")
    ? `find the limit with the document's staircase:\n  ${rerun} --cloud --profile search`
    : `find the limit with a ramp + hold staircase past your expected peak and your SLO as stop conditions, e.g.\n  ${rerun} --cloud --start-rps 5 --stages 5:10s,5:60s,10:10s,10:60s,20:10s,20:60s,40:10s,40:60s --stop-when "p95>800ms,errors>5%"` +
        keepStep(
          profiles,
          "search",
          'start: 5, stages: "5:10s,5:60s,10:10s,10:60s,20:10s,20:60s,40:10s,40:60s", stop: {when: [{p95: 800ms, errors: 5%}]}',
        )
}

/** After a staircase: search lower, search higher or confirm the goal, or confirm 75 % of the limit. */
function staircaseNextStep(
  s: CloudRunSummary,
  compiled: CompiledExecutionSpec,
  rerun: string,
  profiles: readonly string[],
  nominalRate: number | undefined,
  keyMaxRps: number | undefined,
): string {
  const conditions = compiled.stopConditions?.conditions
  const held = lastHeldStage(s, conditions)
  if (held === undefined) {
    return "no stage held: search again with a staircase that starts lower"
  }
  if (topStageStands(s, conditions) && topStageUnjudged(s, conditions)) {
    const topRate = rateArg(held.target_rps)
    return `no stage broke up to ${topRate} it/s, but there is too little data to judge the SLO there: run longer at that rate:\n  ${rerun} --cloud --rps ${topRate} --duration 20m`
  }
  // Every stage held and nothing stopped the run: no limit was reached. Whether that is a goal met
  // (the business needs this rate) or an unfinished search (it needs the headroom) is the user's
  // question (llms.txt, The testing program): give the exact run for each.
  if (heldEveryStage(s, conditions)) {
    const times =
      nominalRate !== undefined && nominalRate > 0 && held.target_rps / nominalRate >= 1.05
        ? `, ${rateArg(held.target_rps / nominalRate)}x the document's nominalRate`
        : ""
    const topRate = rateArg(held.target_rps)
    return (
      `every stage held, up to ${topRate} it/s${times}: no limit was reached. The next run depends on the question your user asked:` +
      `\n  "How much can it take?" (the limit, the point where it starts to fail): the search is not finished; ${higherSearch(s, compiled, rerun, profiles, keyMaxRps)}` +
      `\n  "Will it hold N times today's traffic?" with ${topRate} it/s as that target: the goal is met for a short hold; prove it for 20 minutes at that rate:\n  ${rerun} --cloud --rps ${topRate} --duration 20m` +
      keepStep(profiles, "confirm", `rps: ${topRate}, duration: 20m`)
    )
  }
  const confirmRate = rateArg(held.target_rps * 0.75)
  return (
    `confirm 75 % of the last stage that held (${held.id}, ${rateArg(held.target_rps)} it/s) for 20 minutes:\n  ${rerun} --cloud --rps ${confirmRate} --duration 20m` +
    keepStep(profiles, "confirm", `rps: ${confirmRate}, duration: 20m`)
  )
}

/** The flags that repeat a search's SLO, precision and hold (the defaults are left out). */
function searchArgs(compiled: CompiledExecutionSpec, holdMaxOverride?: number): string {
  const slo = stopWhenArg(compiled.stopConditions, "<")
  const precision = compiled.plan.search?.precision
  const rooms = compiled.plan.search?.unit === "rooms"
  const defaults = rooms ? DEFAULT_ROOM_SEARCH_HOLD : DEFAULT_SEARCH_HOLD
  const holdMin = compiled.plan.adaptiveHold?.minSeconds ?? defaults.minSeconds
  const holdMax =
    holdMaxOverride ?? (compiled.plan.search === undefined ? defaults.maxSeconds : searchHoldMaxSeconds(compiled.plan))
  return [
    slo !== undefined && compiled.stopConditions !== undefined ? ` --slo "${slo}"` : "",
    !rooms && precision !== undefined && precision !== DEFAULT_SEARCH_PRECISION
      ? ` --precision ${Number((precision * 100).toFixed(2))}%`
      : "",
    holdMin !== defaults.minSeconds || holdMax !== defaults.maxSeconds ? ` --hold ${holdMin}s..${holdMax}s` : "",
  ].join("")
}

/**
 * After a capacity search: its answer is `last_pass` (its stages do not climb in order). Held up to `to`: search
 * higher from `to`, or confirm `to` as the goal; a limit found: confirm 75 % of `last_pass` with a plain hold; no
 * stage passed: search lower.
 */
function searchNextStep(
  search: NonNullable<CloudRunSummary["search"]>,
  stages: CloudRunSummary["stages"],
  compiled: CompiledExecutionSpec,
  rerun: string,
  profiles: readonly string[],
): string {
  const args = searchArgs(compiled)
  if (search.unit === "rooms") return roomSearchNextStep(search, compiled, rerun, args)
  // Too few answers because the stages were shorter than the SLO's sample: a lower from would make it worse.
  const cause =
    search.end === "too_few" ? searchTooFewCause(search, stages, compiled.stopConditions?.conditions) : undefined
  if (cause?.short !== undefined) {
    const { short } = cause
    const holdMin = cause.holdMinSeconds ?? DEFAULT_SEARCH_HOLD.minSeconds
    const atFrom = searchStageShortfall(
      {
        rps: search.from,
        holdMinSeconds: holdMin,
        holdMaxSeconds: cause.holdMaxSeconds ?? DEFAULT_SEARCH_HOLD.maxSeconds,
      },
      compiled.stopConditions?.conditions,
    )
    const longer = `${rerun} --cloud --search ${rateArg(search.from)}..${rateArg(search.to)}${searchArgs(compiled, atFrom?.holdNeeded ?? short.holdNeeded)}`
    const higher =
      short.fromNeeded <= search.to
        ? `\n  ${rerun} --cloud --search ${rateArg(short.fromNeeded)}..${rateArg(search.to)}${args}\n  or keep from and lengthen the stages:`
        : ""
    return `the stages were too short for the SLO's sample (${short.by} needs at least ${short.need} answers per stage), not a sign of the target's limit: ${higher === "" ? "lengthen the stages:" : "start the search higher:"}${higher}\n  ${longer}`
  }
  if (search.last_pass === undefined) {
    if (search.end === "stopped" || search.end === "not_delivered")
      return `the search ended before any stage passed (${search.end === "stopped" ? "the run was stopped" : "the generator could not deliver the rate"}): run it again:\n  ${rerun} --cloud --search ${rateArg(search.from)}..${rateArg(search.to)}${args}`
    // The first stage did not fail but stayed inconclusive by hold.max: a longer stage decides it, a lower from does not.
    const first = searchFirstInconclusive(search, stages)
    if (first !== undefined) {
      const holdMax = 2 * (first.holdMaxSeconds ?? DEFAULT_SEARCH_HOLD.maxSeconds)
      return `the first stage (${rateArg(first.rps)} it/s) was inconclusive by hold.max${first.unstable ? ": it passed its SLO, but its p95 did not settle (a noisy target)" : ""}, not a fail: run it with longer stages:\n  ${rerun} --cloud --search ${rateArg(search.from)}..${rateArg(search.to)}${searchArgs(compiled, holdMax)}`
    }
    const lower = Math.max(0.001, Number((search.from / 4).toFixed(3)))
    return `no stage passed, not even ${rateArg(search.from)} it/s: check the errors by step; if the scenario is fine, search lower:\n  ${rerun} --cloud --search ${rateArg(lower)}..${rateArg(search.from)}${args}`
  }
  if (search.end === "holds_to") {
    const top = rateArg(search.to)
    const higher = `${top}..${rateArg(search.to * 2)}`
    // A search profile is `find` (load-format.md §7.2): `search` is the init template's staircase, not to be replaced.
    const keep = keepStep(profiles, "find", `search: {from: ${top}, to: ${rateArg(search.to * 2)}}`)
    return (
      `every stage held, up to ${top} it/s: no limit was reached. The next run depends on the question your user asked:` +
      `\n  "How much can it take?": search on from the top:\n  ${rerun} --cloud --search ${higher}${args}${keep}` +
      `\n  "Will it hold N times today's traffic?" with ${top} it/s as that target: prove it for 20 minutes at that rate:\n  ${rerun} --cloud --rps ${top} --duration 20m` +
      keepStep(profiles, "confirm", `rps: ${top}, duration: 20m`)
    )
  }
  const confirmRate = rateArg(search.last_pass * 0.75)
  return (
    `confirm 75 % of the last rate the search held (${rateArg(search.last_pass)} it/s) for 20 minutes:\n  ${rerun} --cloud --rps ${confirmRate} --duration 20m` +
    keepStep(profiles, "confirm", `rps: ${confirmRate}, duration: 20m`)
  )
}

/** After a search of rooms (room-search): its levels are games in play at once, not rates. */
function roomSearchNextStep(
  search: NonNullable<CloudRunSummary["search"]>,
  compiled: CompiledExecutionSpec,
  rerun: string,
  args: string,
): string {
  const many = search.unit_names?.many ?? "rooms"
  const again = (from: number, to: number, hold = args) => `${rerun} --cloud --search ${from}..${to}${hold}`
  if (search.end === "holds_to")
    return `every stage held, up to ${search.to} ${many} at once: search on from the top:
  ${again(search.to, search.to * 2)}`
  if (search.end === "too_few")
    return `a stage got too few replies to moves to judge the SLO: check that the ${many} make measured moves (answer with reply) after seating, or lengthen the stages:
  ${again(search.from, search.to, searchArgs(compiled, 2 * searchHoldMaxSeconds(compiled.plan)))}`
  if (search.last_pass === undefined) {
    if (search.end === "stopped" || search.end === "not_delivered")
      return `the search ended before any stage passed: run it again:
  ${again(search.from, search.to)}`
    return search.from > 1
      ? `no stage passed, not even ${search.from} ${many} at once: check the errors by step; if the scenario is fine, search lower:
  ${again(1, search.from)}`
      : `no stage passed, not even one ${search.unit_names?.one ?? "room"}: check the errors by step and the seating (logins, lobby, barrier).`
  }
  return `the server holds ${search.last_pass} ${many} at once${search.first_fail === undefined ? "" : ` and fails at ${search.first_fail}`}: repeat the same search after a change to compare:
  ${again(search.from, search.to)}`
}

/** After a constant run: soak drift, the closed model, a release re-test, then confirm, soak and release. */
function constantNextStep(
  s: CloudRunSummary,
  compiled: CompiledExecutionSpec,
  rerun: string,
  profiles: readonly string[],
  gated: boolean,
  clean: boolean,
): string {
  const keep = (name: string, fields: string) => keepStep(profiles, name, fields)
  const rate = plannedRate(compiled)
  // p95 grew from the first quarter to the last (a leak or a growing queue): the run did not hold
  // steady even without errors, so the program is not complete and the same run comes again.
  const drift = gated || !clean ? undefined : detectSoakDrift(s)
  if (drift !== undefined) {
    const seconds = compiled.totalDurationSeconds
    const load = compiled.closed !== undefined ? `users: ${compiled.closed.users}` : `rps: ${rateArg(rate)}`
    return (
      driftStep(
        drift,
        seconds,
        `${rerun} --cloud ${compiled.closed !== undefined ? usersArg(compiled.closed, compiled.closed.users) : `--rps ${rateArg(rate)}`}`,
      ) + (seconds >= 3600 ? keep("soak", `${load}, duration: ${durationArg(seconds)}`) : "")
    )
  }
  if (!gated && compiled.closed !== undefined)
    return closedNextStep(s, compiled.closed, compiled.workflows.length, compiled.totalDurationSeconds, rerun)
  if (gated) {
    return `this was a release re-test: the gate verdict is above. Ship if it passed; run the same re-test for every release (add it to CI only if your user agrees: every run is charged; https://capacitylab.dev/docs/ci.md), and search the limit again after big changes or before a planned peak`
  }
  if (!clean) {
    return `${rateArg(rate)} it/s did not hold (errors or dropped iterations): search again with a staircase below it`
  }
  if (compiled.totalDurationSeconds < 600) {
    return `a short constant run is not a confirmation: hold the rate for 20 minutes (use 70–80 % of the limit if you found one):\n  ${rerun} --cloud --rps ${rateArg(rate)} --duration 20m`
  }
  if (compiled.totalDurationSeconds < 3600) {
    return (
      `check stability at this rate for 3 hours in the background:\n  ${rerun} --cloud --rps ${rateArg(rate)} --duration 3h --detach` +
      keep("soak", `rps: ${rateArg(rate)}, duration: 3h`)
    )
  }
  if (!profiles.includes("release"))
    return programCompleteStep(keep("release", `rps: ${rateArg(rate)}, duration: 10m, gate: true`))
  return "the program is complete for now: re-test with the same command after releases or infrastructure changes and before a planned peak, add new user-facing functionality to LOAD/ as it ships, and every 1-3 months take the load profile (mix, nominalRate) again from fresh traffic data: https://capacitylab.dev/docs/workload-profile.md"
}

/** The command that runs this load with the run's own model: a rate, users or rooms; undefined when it has none. */
function loadCommand(rerun: string, compiled: CompiledExecutionSpec, load: SuggestedLoad): string | undefined {
  const rooms = compiled.plan.search?.unit === "rooms"
  if (load.kind === "search") {
    if (compiled.closed !== undefined) return undefined
    const from = rooms ? Math.max(1, Math.floor(load.from)) : rateArg(load.from)
    const to = rooms ? Math.max(2, Math.ceil(load.to)) : rateArg(load.to)
    return `${rerun} --cloud --search ${from}..${to}${searchArgs(compiled)}`
  }
  if (rooms) return undefined
  const model =
    compiled.closed === undefined
      ? `--rps ${rateArg(load.rate ?? plannedRate(compiled))}`
      : usersArg(compiled.closed, compiled.closed.users)
  return `${rerun} --cloud ${model} --duration ${durationArg(load.seconds)}`
}

const plannedRate = (compiled: CompiledExecutionSpec) =>
  compiled.workflows.reduce((sum, workflow) => sum + workflow.peakRps, 0)

/** The diagnosis that comes before the program's own steps (`nextStepDiagnosis`), with a command for this run's model. */
function diagnosticNextStep(
  s: CloudRunSummary,
  target: CloudRunState["target"],
  compiled: CompiledExecutionSpec,
  rerun: string,
): string | undefined {
  const step = nextStepDiagnosis(s, {
    ...findingOptions(compiled.stopConditions?.conditions, target),
    closed: compiled.closed !== undefined,
  })
  const command = step?.retry && loadCommand(rerun, compiled, step.retry.load)
  return command === undefined ? step?.message : `${step!.problem} ${step!.retry!.text}\n  ${command}`
}

/**
 * The testing program's next step after a cloud run (smoke → find the limit → confirm → soak →
 * re-test), with a ready command. Agents relay this to their user.
 */
export function nextStep(
  run: CloudRunState,
  compiled: CompiledExecutionSpec,
  rerun: string,
  profiles: readonly string[] = [],
  /** The run was a release re-test (it ran with the gate). */
  gated = false,
  /** x-capacitylab-load.model.nominalRate of an open model: today's rate, to say how many times it the run held. */
  nominalRate?: number,
  /** The key's rate ceiling for one run (`me`), when known: a higher staircase stays within it. */
  keyMaxRps?: number,
): string | undefined {
  if (run.summary === null) return undefined
  const s = measuredView(run.summary)
  const blocked = blockedRunStep(run, s, rerun)
  if (blocked !== undefined) return blocked
  // Same rule as the gate and the program: errors below 1 %, at most 5 % of iterations not started.
  const clean = s.failed_rate < MAX_HEALTHY_FAILED_RATE && unsentShare(s) <= 1 - MIN_HEALTHY_DELIVERED
  const unrepresentative = unrepresentativeRunStep(s, compiled, rerun)
  if (unrepresentative !== undefined) return unrepresentative
  if (compiled.smoke) return smokeNextStep(clean, compiled, rerun, profiles)
  const diagnosed = diagnosticNextStep(s, run.target, compiled, rerun)
  if (diagnosed !== undefined) return diagnosed
  if (s.search !== undefined) return searchNextStep(s.search, s.stages, compiled, rerun, profiles)
  if (measuredStages(s.stages).length > 1)
    return staircaseNextStep(s, compiled, rerun, profiles, nominalRate, keyMaxRps)
  return constantNextStep(s, compiled, rerun, profiles, gated, clean)
}

const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "-" : ""}${Math.abs(value).toFixed(0)}%`
const change = (before: number, after: number) => (before > 0 ? ` (${signed(((after - before) / before) * 100)})` : "")

/** "Before → after" against the run the service compared this one with; undefined without one. */
export function describeComparison(whole: CloudRunSummary, conditions: Conditions): string | undefined {
  const summary = measuredView(whole)
  const previous = summary.previous
  if (previous === undefined) return undefined
  const parts = [
    `p50 ${Math.round(previous.latency_ms.med)} -> ${Math.round(summary.latency_ms.med)} ms${change(previous.latency_ms.med, summary.latency_ms.med)}`,
    `p95 ${Math.round(previous.latency_ms.p95)} -> ${Math.round(summary.latency_ms.p95)} ms${change(previous.latency_ms.p95, summary.latency_ms.p95)}`,
    `p99 ${Math.round(previous.latency_ms.p99)} -> ${Math.round(summary.latency_ms.p99)} ms${change(previous.latency_ms.p99, summary.latency_ms.p99)}`,
    `errors ${(previous.failed_rate * 100).toFixed(2)}% -> ${(summary.failed_rate * 100).toFixed(2)}%`,
  ]
  const heldNow = heldTargetRps(summary, conditions)
  if (previous.held_rps !== undefined && heldNow !== undefined) {
    // A search that failed no stage only says "at least": a percentage against it would mislead.
    const before = previous.held_lower_bound === true,
      now = heldIsLowerBound(summary)
    parts.unshift(
      before || now
        ? `limit ${before ? "≥ " : ""}${previous.held_rps} -> ${now ? "≥ " : ""}${heldNow} it/s (lower bound, not compared)`
        : `limit ${previous.held_rps} -> ${heldNow} it/s${change(previous.held_rps, heldNow)}`,
    )
  }
  const caveats = [
    previous.same_scenario ? "" : "LOAD/ changed since",
    previous.same_schedule ? "" : "different schedule: compare the limit, not latency",
    previous.other_region === undefined
      ? ""
      : `the baseline ran from another region (${previous.other_region}): its latency is not comparable`,
    previous.pause_factor === summary.pause_factor ? "" : "pauses differ (--pauses): the load is not the same",
  ].filter(Boolean)
  const when = previous.created_at.slice(0, 16).replace("T", " ")
  return `Compared with run ${previous.run_id.slice(0, 8)} (${when} UTC${previous.explicit ? ", baseline" : previous.pinned ? ", pinned baseline" : ""}): ${parts.join(", ")}${caveats.length > 0 ? ` [approximate: ${caveats.join("; ")}]` : ""}`
}

/** Diagnoses the terminal shows in blocks of their own: the stage table, the errors, the caches and the SLO stop. */
const SHOWN_ELSEWHERE: ReadonlySet<Insight["rule"]> = new Set(["errors", "cache", "not_delivered", "slo_stop"])

/** What the summary says beyond its numbers, one line each: the same for a cloud run and an offline one. */
export const describeRunFindings = (s: CloudRunSummary, options: InsightsOptions): readonly string[] =>
  [
    describeSearchResult(s, options.conditions),
    describeFailures(s),
    s.generator_errors === undefined
      ? undefined
      : `Generator errors, not the target's: ${generatorErrorsText(s.generator_errors)}`,
    ...poolLines(s),
    ...preparedLines(s),
    describeAddresses(s),
    describeResent(s),
    describeAuxiliary(s),
    describeCacheHits(s),
    ...triggeredInsightsOf(s, undefined, options)
      .filter((insight) => !SHOWN_ELSEWHERE.has(insight.rule))
      .map(insightLineEn),
    describeComparison(s, options.conditions),
  ].filter((line): line is string => line !== undefined && line !== "")
