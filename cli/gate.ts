/**
 * The release gate for CI (`--gate`) and the Markdown summary for a pull request (`--markdown`).
 * Pure functions over a finished run; the gate names the reason the CLI ends with (cli/exit-codes.ts).
 */
import { type ApdexTarget, apdexRules } from "../shared/analysis/apdex.js"
import { controlText } from "../shared/analysis/control-text.js"
import { failedSetup, failedSetupText } from "../shared/analysis/setups.js"
import { markTime, noteMarkdown } from "../shared/analysis/note.js"
import { type RegressionRule, regressionGate } from "../shared/analysis/regression.js"
import { type TimesView, timesTable } from "../shared/analysis/views/percentile-table.js"
import type { CloudRunState, CloudRunSummary } from "./cloud-runner.js"
import { type Ending, type ExitReason, flawReason, PASSED, scenarioStopReason } from "../shared/analysis/ending.js"
import { unsentIterations, unsentShare, runFlaw } from "../shared/analysis/run-flaw.js"
import { type Selected, shownPart } from "../shared/analysis/selection.js"
import { errorTextLines } from "../shared/analysis/texts.js"
import { measuredView } from "../shared/analysis/measured.js"
import { measuredLine, warningLines } from "../shared/analysis/run-notes.js"
import { detailText, failedCheckLines, failureExamplesOf } from "../shared/analysis/checks.js"
import { searchFirstInconclusive } from "../shared/analysis/search-answer.js"
import { generatorStopText, overloadAdvice, overloadText } from "../shared/analysis/self-check.js"
import { MIN_HEALTHY_DELIVERED } from "../shared/analysis/stages.js"
import { heldIsLowerBound, heldTargetRps } from "../shared/analysis/staircase.js"
import {
  conditionFails,
  DEFAULT_ERROR_RATIO,
  defaultErrorsOf,
  eachText,
  limitsErrors,
  type SharedStopCondition,
  type StageVerdict,
} from "../shared/analysis/verdict.js"
import {
  budgetRules,
  deliveredRule,
  gateRuleName,
  type GateRule,
  judgedStage,
  warnedConditions,
  WHOLE_RUN,
} from "../shared/analysis/verdict-file.js"
import { MIN_ANSWERS, runComparisonOf, type DiffFinding } from "../shared/analysis/views/diff.js"
import { diffLines, factorText, findingText } from "../shared/analysis/views/diff-text.js"

export type GateOptions = Readonly<{
  /** Fail at this share of failed requests or above (default 0.01); 0 fails on any error. */
  maxErrorRatio: number
  /**
   * Fail when a p95 (overall, a step's or a workflow's) is worse than a comparable baseline by more
   * than this share plus that item's own run-to-run spread, when the service measured it (default 0.2).
   */
  maxP95Regression: number
  /** The profile's rules against the baseline (`gate.regression`); `maxP95Regression` applies beside them. */
  regression?: readonly RegressionRule[]
  /** `--fail-on-slo`: the run's SLO and the default error limit; no baseline. */
  sloOnly?: true
}>

export const DEFAULT_GATE: GateOptions = { maxErrorRatio: 0.01, maxP95Regression: 0.2 }
export const FAIL_ON_SLO_GATE: GateOptions = { ...DEFAULT_GATE, maxErrorRatio: DEFAULT_ERROR_RATIO, sloOnly: true }

export type GateResult = Readonly<{
  passed: boolean
  /** Why it failed; empty when it passed. */
  failures: readonly string[]
  /** What it could not check, e.g. no comparable baseline. */
  notes: readonly string[]
  /** The rules of `gate[]` in capacitylab.verdict/1; the SLO conditions are not repeated here. */
  rules: readonly GateRule[]
  /** What the run ended with; the first cause in the order of cli/exit-codes.ts. */
  ending: Ending
}>

/** The causes a gate can find, first the one that is told. */
const CAUSES = [
  "generator_failed",
  "setup_failed",
  "target_down",
  "target_not_ready",
  "no_requests",
  "not_measured",
  "gate_failed",
] as const satisfies readonly ExitReason[]

const gateResult = (
  failures: readonly string[],
  notes: readonly string[],
  causes: ReadonlySet<ExitReason>,
  legacy: number,
  rules: readonly GateRule[],
): GateResult => ({
  passed: failures.length === 0,
  failures,
  notes,
  rules,
  ending:
    failures.length === 0 ? PASSED : { reason: CAUSES.find((cause) => causes.has(cause)) ?? "gate_failed", legacy },
})

/** What the scenario itself said about the run. */
export const describeScenarioStop = (stop: NonNullable<CloudRunSummary["scenario_stop"]>): string =>
  `the scenario ${stop.mode === "mark" ? "marked" : "stopped"} the run at ${stop.workflow}.${stop.step} after ${stop.at_s} s (${stop.count} times, verdict ${stop.verdict}): ${stop.reason}`

const pct = (ratio: number) => `${+(ratio * 100).toFixed(2)}%`
const ms = (value: number) => `${Math.round(value)} ms`

/** Which run the comparison used, as a short label. */
export function baselineLabel(previous: NonNullable<CloudRunSummary["previous"]>): string {
  const kind = previous.explicit ? "--baseline" : previous.pinned ? "pinned baseline" : "previous run"
  return `run ${previous.run_id.slice(0, 8)}, ${kind}`
}

/**
 * The comparison's verdict for the gate — the same `runComparisonOf` the Markdown, the report and the cabinet show, so
 * the gate never fails on what "What changed" calls unchanged, and the reverse. `rules` — the findings that fail it:
 * a `bad` p95 (overall, a step, a workflow, a held rate, a stream or the voice turn) and a lower limit. Notes say what
 * could not be compared and why: a factor (another address, LOAD/, region…), too few answers, no histogram.
 */
function comparisonVerdict(
  summary: CloudRunSummary,
  options: GateOptions,
  conditions: readonly SharedStopCondition[] | undefined,
  rules: ReadonlySet<DiffFinding["rule"]>,
  families: ReadonlySet<string>,
  what: string,
): { failures: string[]; notes: string[]; compared: boolean } {
  const previous = summary.previous
  if (previous === undefined)
    return {
      compared: false,
      failures: [],
      notes: [`no baseline yet: ${what} not checked (pin a run with --pin-baseline)`],
    }
  const diff = runComparisonOf(summary, { conditions, maxRegression: options.maxP95Regression })!
  const label = baselineLabel(previous)
  const failures = diff.findings
    .filter((f) => f.severity === "bad" && rules.has(f.rule) && !(f.rule === "voice_shift" && f.metric !== "turn"))
    .map((f) => `${findingText(f)} against ${label}`)
  const notes: string[] = []
  const blocking = diff.factors.filter((f) => f.effect === "blocks" && f.blocks.some((family) => families.has(family)))
  if (blocking.length > 0)
    notes.push(`not compared with the baseline (${label}): ${blocking.map((f) => factorText(f)).join("; ")}`)
  if (diff.few.length > 0) {
    notes.push(
      `too few answers to compare a p95 with the baseline (needs ${MIN_ANSWERS}): ${diff.few.map((f) => `${f.name} (${f.answers})`).join(", ")}`,
    )
  }
  if (diff.unconfirmed.length > 0)
    notes.push(`no histogram to confirm a p95 change (a run by an older generator): ${diff.unconfirmed.join(", ")}`)
  return { failures, notes, compared: blocking.length === 0 }
}

const P95_FAMILIES: ReadonlySet<string> = new Set(["latency", "stage", "stream", "voice", "limit"])
const LIMIT_FAMILIES: ReadonlySet<string> = new Set(["limit"])
const P95_RULES: ReadonlySet<DiffFinding["rule"]> = new Set([
  "latency_change",
  "stage_latency",
  "stream_shift",
  "voice_shift",
  "limit_change",
])
const LIMIT_RULES: ReadonlySet<DiffFinding["rule"]> = new Set(["limit_change"])

/**
 * The gate: no SLO stop, no generator abort, errors below the limit, and every p95 (overall, per
 * step, per workflow) within the allowed regression against a comparable baseline (same LOAD/ and
 * schedule). Each item's allowed regression is `maxP95Regression` plus its own run-to-run spread
 * when the service measured it from earlier comparable runs. A missing or different baseline is a
 * note, not a failure: pin one with `--pin-baseline` or `baseline <run-id>`.
 */
export function evaluateGate(
  whole: CloudRunSummary,
  options: GateOptions = DEFAULT_GATE,
  conditions?: readonly SharedStopCondition[],
  apdex?: ApdexTarget,
): GateResult {
  // Разогрев (`measure: false`) в ворота не входит.
  const summary = measuredView(whole)
  if (summary.search !== undefined) return evaluateSearchGate(summary, summary.search, options, conditions)
  const failures: string[] = []
  const notes: string[] = []
  const rules: GateRule[] = []
  const causes = new Set<ExitReason>()
  const setup = failedSetup(summary)
  const { status: _status, output_limit: _limit, ...setupWhere } = setup ?? {}
  const flawed = flawReason(summary)
  if (flawed !== undefined) causes.add(flawed)
  let unmeasured = false
  if (summary.generator_abort) {
    failures.push(`the generator cut the run short (exit ${summary.generator_abort.exit_code}): results are incomplete`)
  }
  if (summary.target_stop) {
    failures.push(
      summary.target_stop.reason === "certificate"
        ? "the run stopped itself: the target's certificate is not valid for its name, or the name resolved to a private address"
        : "the run stopped itself: the target gave no HTTP response",
    )
  }
  if (summary.generator_stop) failures.push(`the run stopped itself: ${generatorStopText(summary.generator_stop)}`)
  if (summary.scenario_stop) {
    causes.add(scenarioStopReason(summary.scenario_stop))
    failures.push(describeScenarioStop(summary.scenario_stop))
  }
  if (setup !== undefined) failures.push(`s${failedSetupText(setupWhere)}: the load did not run`)
  const flaw = runFlaw(summary)
  if (flaw === "lost_region") {
    const lost = (summary.regions ?? []).filter((part) => part.lost === true).map((part) => part.region)
    failures.push(`no result from ${lost.join(", ")}: the load was incomplete`)
  }
  for (const { workflow, reason } of setup === undefined ? (summary.workflows_dropped ?? []) : []) {
    causes.add("not_measured")
    failures.push(`${workflow} did not run (${reason}): the load was incomplete`)
  }
  if (flaw === "no_requests") failures.push("the run sent no requests: nothing was measured")
  const dropped = unsentShare(summary)
  rules.push(deliveredRule(summary))
  if (dropped > 1 - MIN_HEALTHY_DELIVERED) {
    failures.push(
      `the generator could not start ${pct(dropped)} of the planned iterations (${unsentIterations(summary)} not started): the target was too slow for the load, raise --max-vus only if it was not`,
    )
  }
  if (summary.slo_stop) {
    failures.push(
      `stopped on an SLO breach${summary.slo_stop.stage_id ? ` at ${summary.slo_stop.stage_id}` : ""}: ${summary.slo_stop.breached.join("; ")}`,
    )
  }
  if ((summary.control ?? []).length > 0) {
    if (summary.slo_stop) return gateResult(failures, notes, causes, 3, rules)
    causes.add("not_measured")
    failures.push(`${controlText(summary.control!)}: its limits are shown, not judged`)
    return gateResult(failures, notes, causes, 1, rules)
  }
  const limited = options.sloOnly === true && limitsErrors(conditions)
  const tooManyErrors = summary.failed_rate > 0 && summary.failed_rate >= options.maxErrorRatio
  if (options.sloOnly !== true)
    rules.push({
      rule: "errors",
      limit: options.maxErrorRatio,
      value: summary.failed_rate,
      outcome: tooManyErrors ? "fail" : "pass",
    })
  if (!limited && tooManyErrors) {
    failures.push(`errors ${pct(summary.failed_rate)} >= ${pct(options.maxErrorRatio)}`)
  }
  const stage = gateStageVerdict(summary, conditions)
  if (stage !== undefined) {
    const at = stage.stage.id === WHOLE_RUN ? "" : ` at ${stage.stage.id}`
    const list = (outcome: string) => conditionList(stage, outcome)
    if (stage.outcome === "not_delivered") {
      unmeasured = true
      causes.add("generator_failed")
      const nd = stage.notDelivered!
      const why = overloadText(stage.stage)
      const advice = overloadAdvice(stage.stage)
      failures.push(
        `the generator did not deliver the load${at} (${why === "" ? "" : `${why}; `}${nd.invalidSeconds} of ${Math.round(nd.seconds)} s ${why === "" ? "with scheduler or dispatch delay over 5 ms" : "not reliable"}, ${nd.unsentDispatch} of ${Math.round(nd.planned)} planned iterations not started although a slot was free): the run measured something other than planned, ${advice === "" ? "run again" : advice}`,
      )
    } else if (stage.outcome === "too_few") {
      unmeasured = true
      causes.add("not_measured")
      const few = stage.conditions.filter((c) => c.outcome === "too_few" && c.level === undefined)
      failures.push(
        `too few answers to judge the SLO${at}: ${few.map((c) => `${c.label}: ${c.n}`).join("; ")} (a p95 needs at least 73, a p99 or errors<1% 381): run longer or at a higher rate`,
      )
    } else if (stage.outcome === "unmeasured") {
      unmeasured = true
      causes.add("not_measured")
      const missing = stage.conditions
        .filter((c) => c.outcome === "unmeasured" && c.level === undefined)
        .map((c) => c.label)
      failures.push(
        `SLO not measured${at}: the run has no data for ${missing.join("; ")}: check that its steps are sent and answered`,
      )
    } else if (stage.outcome === "inconclusive") {
      causes.add("not_measured")
      failures.push(`SLO not confirmed${at}: ${list("inconclusive")}; the limit is near, run longer to decide`)
    } else if (stage.outcome === "fail" && !summary.slo_stop) {
      // Nothing broke a bound: the SLO has no data because the requests failed.
      failures.push(
        `SLO not met${at}: ${list("fail") || `${pct(stage.stage.failed_rate)} of the requests failed, so there is no data for ${stage.conditions.map((c) => c.label).join("; ")}`}`,
      )
    }
    if (stage.coarse)
      notes.push(
        "the SLO was judged on coarse histograms (a run measured by the previous generator, buckets of 21 %): the count within a bound is approximate",
      )
  }
  if (stage !== undefined) notes.push(...rareNotes(stage))
  for (const rule of budgetRules(summary)) {
    rules.push(rule)
    if (rule.outcome === "pass") continue
    causes.add("not_measured")
    failures.push(`the work was not finished: ${rule.reason}`)
  }
  for (const rule of apdexRules(whole, apdex)) {
    rules.push(rule)
    if (rule.outcome === "pass") continue
    if (rule.outcome === "inconclusive") causes.add("not_measured")
    failures.push(rule.reason ?? rule.rule)
  }
  if (options.sloOnly === true) return gateResult(failures, notes, causes, unmeasured ? 1 : 3, rules)
  const compared = comparisonVerdict(summary, options, conditions, P95_RULES, P95_FAMILIES, "p95 regression")
  failures.push(...compared.failures)
  notes.push(...compared.notes)
  rules.push(...regressionRules("p95_regression", options, compared))
  const regression = regressionGate(summary, options.regression ?? [])
  rules.push(...regression.rows)
  failures.push(
    ...regression.rows
      .filter((row) => row.outcome === "fail")
      .map((row) => `regression: ${row.reason ?? gateRuleName(row)}`),
  )
  notes.push(...regression.notes)
  if (
    summary.previous !== undefined &&
    summary.noise === undefined &&
    compared.notes.every((note) => !note.startsWith("not compared"))
  ) {
    notes.push("run-to-run spread unknown (fewer than 3 comparable runs): every p95 is allowed the same regression")
  }
  return gateResult(failures, notes, causes, unmeasured ? 1 : 3, rules)
}

/** The conditions of a stage with this outcome in words; the operations of a condition with `each` in one phrase. */
function conditionList(stage: StageVerdict, outcome: string): string {
  const rows = stage.judged.filter((c) => c.outcome === outcome && c.level === undefined)
  const each = new Set(rows.filter((c) => c.each).map((c) => c.name))
  const byDefault = outcome === "fail" ? defaultErrorsOf(stage.conditions) : undefined
  return [
    ...rows.filter((c) => !c.each).map((c) => `${c.label}: ${c.during ? c.why : `${c.good} of ${c.n} within it`}`),
    ...[...each].map((name) => `${name}: ${eachText(stage.judged.filter((c) => c.each && c.name === name))}`),
    ...(byDefault === undefined ? [] : [byDefault]),
  ].join("; ")
}

/** The operations a passing condition with `each` had too few answers for. */
const rareNotes = (stage: StageVerdict): string[] =>
  [...new Set(stage.judged.filter((c) => c.each && c.outcome === "too_few" && c.level === "warn").map((c) => c.name))]
    .filter((name) => !stage.judged.some((c) => c.each && c.name === name && conditionFails(c)))
    .map((name) => `${name}: ${eachText(stage.judged.filter((c) => c.name === name && c.outcome === "too_few"))}`)

/** The comparison as rules of the verdict: a row per failure, one row when it held, none when nothing was compared. */
const regressionRules = (
  rule: string,
  options: GateOptions,
  compared: Readonly<{ failures: readonly string[]; compared: boolean }>,
): GateRule[] => {
  const limit = options.maxP95Regression
  if (!compared.compared) return []
  return compared.failures.length === 0
    ? [{ rule, limit, outcome: "pass" }]
    : compared.failures.map((reason) => ({ rule, limit, outcome: "fail" as const, reason }))
}

/**
 * The gate of a capacity search: its answer, not its last stage. A search pushes the target past its limit on
 * purpose, so the stages that fail, the errors there and a p95 over different rates say nothing about the release.
 * It passes when the search found an answer (a bracketed limit, an inconclusive zone, or held up to `to`); it fails
 * (exit 3) when the target did not hold even `from` or stopped answering; it is unmeasured when the
 * generator did not deliver, too few answers came, or the run was stopped before the answer.
 */
function evaluateSearchGate(
  summary: CloudRunSummary,
  search: NonNullable<CloudRunSummary["search"]>,
  options: GateOptions,
  conditions: readonly SharedStopCondition[] | undefined,
): GateResult {
  const failures: string[] = []
  const causes = new Set<ExitReason>()
  const setup = failedSetup(summary)
  const { status: _status, output_limit: _limit, ...setupWhere } = setup ?? {}
  const flawed = flawReason(summary)
  if (flawed !== undefined) causes.add(flawed)
  let unmeasured = false
  if (summary.generator_abort)
    failures.push(`the generator cut the run short (exit ${summary.generator_abort.exit_code}): results are incomplete`)
  if (summary.generator_stop) failures.push(`the run stopped itself: ${generatorStopText(summary.generator_stop)}`)
  if (setup !== undefined) failures.push(`s${failedSetupText(setupWhere)}: the load did not run`)
  if (runFlaw(summary) === "no_requests") failures.push("the run sent no requests: nothing was measured")
  switch (search.end) {
    case "precision":
    case "inconclusive_zone":
    case "holds_to":
      break
    case "below_from": {
      const failed = searchFirstInconclusive(search, summary.stages) === undefined
      if (!failed) causes.add("not_measured")
      failures.push(
        failed
          ? `the target does not hold even ${search.from} it/s: the first stage of the search failed its SLO`
          : `the target is not shown to hold even ${search.from} it/s: the first stage of the search was inconclusive by hold.max (a longer hold.max decides it)`,
      )
      break
    }
    case "target_stop":
      causes.add("target_down")
      failures.push("the run stopped itself: the target gave no HTTP response during the search")
      break
    case "not_delivered":
    case "too_few":
    case "stopped":
      unmeasured = true
      causes.add(search.end === "not_delivered" ? "generator_failed" : "not_measured")
      failures.push(
        `the search found no answer (${search.end === "not_delivered" ? "the generator could not deliver a rate" : search.end === "too_few" ? "a stage got too few answers" : "the run was stopped first"}): run it again`,
      )
      break
  }
  const notes = [
    "a capacity search is gated on its answer: the error share and p95 regression are not checked (its stages above the limit fail by design)",
  ]
  const found = failures.length === 0
  const regression: GateRule[] = []
  // Against a comparable baseline (same LOAD/, same region) the limit must not drop: `limit_change` of the comparison —
  // this run failed at a rate the baseline held (or, against an older baseline snapshot, dropped by max(precision, 10 %)).
  if (options.sloOnly !== true && summary.previous !== undefined && failures.length === 0) {
    const compared = comparisonVerdict(summary, options, conditions, LIMIT_RULES, LIMIT_FAMILIES, "the limit")
    failures.push(...compared.failures)
    notes.push(...compared.notes.filter((note) => note.startsWith("not compared")))
    regression.push(...regressionRules("limit_regression", options, compared))
  }
  const rules: GateRule[] = [
    {
      rule: "search",
      ...(search.last_pass === undefined ? {} : { value: search.last_pass }),
      outcome: found
        ? "pass"
        : causes.has("generator_failed")
          ? "not_delivered"
          : causes.has("not_measured")
            ? "not_measured"
            : "fail",
    },
    ...regression,
  ]
  return gateResult(failures, notes, causes, unmeasured && summary.generator_abort === undefined ? 1 : 3, rules)
}

/** The gate's stage; without SLO conditions only the generator's own check counts (the error limit covers the rest). */
function gateStageVerdict(summary: CloudRunSummary, conditions: readonly SharedStopCondition[] | undefined) {
  const verdict = judgedStage(summary, conditions)
  return verdict === undefined || (verdict.outcome !== "not_delivered" && verdict.conditions.length === 0)
    ? undefined
    : verdict
}

const signed = (before: number, after: number) => {
  if (before <= 0) return ""
  const change = Math.round((after / before - 1) * 100)
  return change === 0 ? "0%" : `${change > 0 ? "+" : "−"}${Math.abs(change)}%`
}
/** Text for a Markdown table cell or list item: one line, no pipe that would split a cell. */
const cell = (text: string) => text.replace(/\|/gu, "\\|").replace(/[\r\n]+/gu, " ")
/** Text inside an inline code span: one line, no backtick. */
const code = (text: string) => text.replace(/`/gu, "'").replace(/[\r\n]+/gu, " ")

/** What an offline run stopped by SIGINT or SIGTERM says in the terminal and in the Markdown summary. */
/** The broken warnings and the windows left unjudged; in GitHub Actions the warnings are annotations too. */
export function printWarned(
  summary: CloudRunSummary | null,
  conditions: readonly SharedStopCondition[] | undefined,
  githubActions: boolean,
): void {
  if (summary === null) return
  for (const line of warnedConditions(summary, conditions)) {
    console.log(`Warning: ${line}`)
    if (githubActions)
      console.log(`::warning::${line.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`)
  }
  const skipped = summary.slo_skipped_windows ?? 0
  if (skipped > 0) console.log(`Not judged for the stop: ${skipped} windows with fewer requests than stop.minSamples`)
}

export const STOPPED_BY_SIGNAL = "Stopped by a signal: the summary covers the run up to the stop."

/**
 * A Markdown summary of a finished run for a pull request or release, with the gate if one ran. `options` — the gate's
 * thresholds: "what changed" is judged against `--gate-p95`, the same allowance the gate used (else 20 %).
 * `stoppedBySignal` — an offline run the operator stopped: its numbers cover only the time up to the stop.
 */
export function renderMarkdown(
  run: CloudRunState,
  gate?: GateResult,
  options?: GateOptions,
  stoppedBySignal = false,
  view?: TimesView,
  selected?: Selected,
): string {
  const summary = run.summary === null ? null : measuredView(run.summary)
  // The rows of the tables; the totals, the gate and the comparison are for the whole run.
  const shown = run.summary === null ? null : measuredView(shownPart(run.summary, selected))
  // An offline run has no page to open by a short id: `local_` alone would take most of the eight characters.
  const id = run.target?.local === true ? run.id : run.id.slice(0, 8)
  const title =
    gate === undefined
      ? `### CapacityLab run ${id}`
      : `### CapacityLab gate: ${gate.passed ? "passed" : "failed"} (run ${id})`
  const lines = [title, ""]
  if (run.name !== undefined) lines.push(`**${noteMarkdown(run.name)}**`, "")
  if (run.note !== undefined) lines.push(noteMarkdown(run.note), "")
  if (run.marks !== undefined && run.marks.length > 0)
    lines.push(...run.marks.map((mark) => `- \`${markTime(mark.at_ms)}\` ${noteMarkdown(mark.text)}`), "")
  if (stoppedBySignal) lines.push(STOPPED_BY_SIGNAL, "")
  if (summary === null || shown === null) {
    lines.push(`The run ended with status \`${run.status}\`${run.error ? `: ${cell(run.error)}` : ""}.`, "")
  } else {
    if (gate !== undefined) {
      for (const failure of gate.failures) lines.push(`- Failure: ${cell(failure)}`)
      for (const note of gate.notes) lines.push(`- Note: ${cell(note)}`)
      if (gate.failures.length + gate.notes.length > 0) lines.push("")
    }
    const previous = summary.previous
    const conditions = run.target?.stop_conditions?.conditions
    const warned = warnedConditions(summary, conditions)
    if (warned.length > 0) lines.push(...warned.map((line) => `- Warning: ${cell(line)}`), "")
    const errors = (ratio: number) => `${(ratio * 100).toFixed(2)}%`
    if (previous !== undefined) {
      lines.push(`| | Baseline (${baselineLabel(previous)}) | This run | Change |`, "|---|---|---|---|")
      const heldNow = heldTargetRps(summary, conditions)
      if (previous.held_rps !== undefined && heldNow !== undefined) {
        const before = previous.held_lower_bound === true,
          now = heldIsLowerBound(summary)
        lines.push(
          `| Limit, it/s | ${before ? "≥ " : ""}${previous.held_rps} | ${now ? "≥ " : ""}${heldNow} | ${before || now ? "lower bound, not compared" : signed(previous.held_rps, heldNow)} |`,
        )
      }
      lines.push(
        `| p50 | ${ms(previous.latency_ms.med)} | ${ms(summary.latency_ms.med)} | ${signed(previous.latency_ms.med, summary.latency_ms.med)} |`,
        `| p95 | ${ms(previous.latency_ms.p95)} | ${ms(summary.latency_ms.p95)} | ${signed(previous.latency_ms.p95, summary.latency_ms.p95)} |`,
        `| p99 | ${ms(previous.latency_ms.p99)} | ${ms(summary.latency_ms.p99)} | ${signed(previous.latency_ms.p99, summary.latency_ms.p99)} |`,
        `| Errors | ${errors(previous.failed_rate)} | ${errors(summary.failed_rate)} | |`,
        `| Requests/s | ${previous.rps_actual.toFixed(1)} | ${summary.rps_actual.toFixed(1)} | |`,
      )
      const diff = runComparisonOf(summary, {
        conditions,
        ...(options === undefined ? {} : { maxRegression: options.maxP95Regression }),
      })
      // Factors ("Not compared: …") are in the same lines: what differed and what it kept out of the comparison.
      const diffText = diff === undefined ? [] : diffLines(diff, { ids: { base: previous.run_id, run: run.id } })
      if (diffText.length > 0)
        lines.push("", "**What changed**", "", ...diffText.map((line) => `- ${cell(line.trim())}`))
    } else {
      lines.push(
        "| | This run |",
        "|---|---|",
        `| p50 / p95 / p99 | ${ms(summary.latency_ms.med)} / ${ms(summary.latency_ms.p95)} / ${ms(summary.latency_ms.p99)} |`,
        `| Errors | ${errors(summary.failed_rate)} |`,
        `| Requests/s | ${summary.rps_actual.toFixed(1)} |`,
      )
    }
    const measured = measuredLine(summary)
    if (measured !== undefined) lines.push("", `_${measured}_`)
    for (const line of warningLines(summary)) lines.push("", `- Warning: ${cell(line)}`)
    if (selected !== undefined) lines.push("", `_${selected.note}_`)
    lines.push("")
    if (view !== undefined) {
      const [head = [], ...rows] = timesTable(shown, view).map((row) => row.map(cell))
      const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`
      lines.push(line(head), line(head.map(() => "---")), ...rows.map(line), "")
    }
    const steps = shown.failures ?? []
    if (steps.length > 0) {
      lines.push("**Failed requests by step**", "")
      for (const step of steps.slice(0, 5)) {
        const reasons = Object.entries(step.reasons)
          .sort((a, b) => b[1] - a[1])
          .map(([reason, count]) => `${reason} ×${count}`)
          .join(", ")
        lines.push(
          `- \`${code(`${step.method} ${step.path}`)}\` (${code(step.operation)}): ${step.failed} of ${step.requests} — ${reasons}`,
          ...errorTextLines(step).map((line) => `  - ${code(line)}`),
        )
      }
      lines.push("")
    }
    const checks = failedCheckLines(shown, code)
    if (checks.length > 0) lines.push("**Failed checks**", "", ...checks, "")
    const examples = failureExamplesOf(shown, 5)
    if (examples.length > 0)
      lines.push(
        "**Expected and received**",
        "",
        ...examples.map(
          ({ operation, trace_id, detail }) =>
            `- ${code(operation)}: \`${code(detailText(detail))}\` (trace ${trace_id})`,
        ),
        "",
      )
  }
  if (run.report_url) lines.push(`[Report](${run.report_url})`, "")
  return lines.join("\n")
}
