/**
 * Stop conditions: when a run stops itself because the target broke an SLO. They come from the
 * `x-capacitylab-load.stop` block of the Arazzo document or from `--stop-when`, and compile into the
 * `stopConditions` of the load plan that the engine checks on every stage.
 * Pure parsing and validation only.
 */
import { Predicate, Result, Schema } from "effect"
import { roleWorkflows } from "./contracts/index.js"
import type { WorkflowProgram } from "./contracts/index.js"
import { groupPaths } from "./contracts/step-groups.js"
import { durationMs, parseDurationSeconds } from "./duration.js"
import { limitTitle } from "../shared/analysis/limits.js"
import { ERROR_SNIPPET_CHARS } from "./errors.js"
import { AUTO_SLICE } from "./stop-slices.js"
import { flagLimit, groupRefusals, type LimitScope, placeRefusals, takeLimits } from "./stop-limits.js"

/** One condition and the `stopConditions` block of an execution-spec: the Worker's schema checks them too. */
export type { SloBound, StopCondition, StopConditions } from "../shared/load-plan.js"
import {
  metricLimits,
  checkLimits,
  boundOf,
  type Limit,
  narrowed,
  PLAN_OPERATIONS_MAX,
  SCOPE_ROWS_MAX,
  SLO_METRICS,
  type CheckLimit,
  type SloBound,
  type SloMetric,
  type StopCondition,
  type StopConditions,
} from "../shared/load-plan.js"

export type StopPercentile = SloBound["percentile"]

export const DEFAULT_STOP_WINDOW_SECONDS = 20
/** The bounds of the window a stop condition is judged over, in seconds (5 s … 1 h). */
export const STOP_WINDOW_SECONDS = { minimum: 5, maximum: 3600 } as const
/** The largest latency a stop condition may name, in milliseconds (600 s). */
const MAX_STOP_LATENCY_MS = 600_000
const MAX_CONDITIONS = 8

/** What one condition bounds, over all requests: the fields of `--stop-when` and `--slo`. */
export type StopBounds = Omit<
  StopCondition,
  "label" | "workflows" | "operations" | "each" | "severity" | "group" | "labels"
>

/** A time other than the request latency, which a condition writes as `pNN`. */
type StepMetric = Exclude<SloMetric, "latency">

/** The steps each of these times is measured on and a typical bound for the help and the error messages. */
const STEP_METRICS: Readonly<Record<StepMetric, Readonly<{ example: string; steps: "stream" | "voice" | "reply" }>>> = {
  first_event: { example: "2s", steps: "stream" },
  first_text: { example: "1s", steps: "stream" },
  first_tool: { example: "3s", steps: "stream" },
  tpot: { example: "50ms", steps: "stream" },
  reply: { example: "500ms", steps: "reply" },
  turn: { example: "2s", steps: "voice" },
}
const STEP_METRIC_NAMES = SLO_METRICS.filter((metric): metric is StepMetric => metric !== "latency")

/** For the help of `--stop-when` and `--slo`: `first_event_p95>2s, …, reply_p95>500ms`. */
export const stepBoundsHelp = (sign: ">" | "<"): string =>
  STEP_METRIC_NAMES.map((name) => `${name}_p95${sign}${STEP_METRICS[name].example}`).join(", ")

export type StopIssue = Readonly<{ pointer: string; message: string }>

/** Прежние поля порогов принимают `800 MS`. */
const spaced = (value: string) => value.toLowerCase().replaceAll(/(\d)\s+(?=[a-z])/gu, "$1")

/** `800ms`, `2s` or a number of milliseconds → milliseconds within 1 ms … 600 s. */
export function parseLatencyMs(value: unknown): number | undefined {
  let ms: number | undefined
  if (typeof value === "number") ms = value
  else if (typeof value === "string") {
    ms = durationMs(spaced(value))
  }
  if (ms === undefined || !Number.isFinite(ms)) return undefined
  const rounded = Math.round(ms)
  return rounded >= 1 && rounded <= MAX_STOP_LATENCY_MS ? rounded : undefined
}

/** Longest WebSocket element (`timeout`, `hold`, `barrier.timeout`, `answer.reply.timeout`): 60 minutes. */
export const MAX_SESSION_MS = 3_600_000

/**
 * A session duration (`500ms`, `5s`, `20m` or a number of ms) → ms within [`minMs`, `maxMs`], or undefined:
 * `check` refuses a value out of range rather than replace it with a default (load-websocket, «Long sessions»).
 */
export function parseSessionDurationMs(value: unknown, maxMs: number = MAX_SESSION_MS, minMs = 1): number | undefined {
  let ms: number | undefined
  if (typeof value === "number") ms = value
  else if (typeof value === "string") {
    ms = durationMs(spaced(value))
  }
  if (ms === undefined || !Number.isFinite(ms)) return undefined
  const rounded = Math.round(ms)
  return rounded >= minMs && rounded <= maxMs ? rounded : undefined
}

/** `5%` or a ratio such as 0.05 → a ratio strictly between 0 and 1. */
export function parseErrorRatio(value: unknown): number | undefined {
  let ratio: number | undefined
  if (typeof value === "number") ratio = value
  else if (typeof value === "string") {
    const match = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/u.exec(value)
    if (match) ratio = Number(match[1]) / 100
  }
  return ratio !== undefined && ratio > 0 && ratio < 1 ? ratio : undefined
}

/** `5%` or a ratio such as 0.05 → a ratio within 0 … max; undefined otherwise. Used by the release gate. */
export function parseShare(value: unknown, max: number): number | undefined {
  let ratio: number | undefined
  if (typeof value === "number") ratio = value
  else if (typeof value === "string") {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(%?)\s*$/u.exec(value)
    if (match) ratio = Number(match[1]) / (match[2] === "%" ? 100 : 1)
  }
  return ratio !== undefined && Number.isFinite(ratio) && ratio >= 0 && ratio <= max ? ratio : undefined
}

/** `20s`, `1m` or a number of seconds → seconds within 5 s … 1 h. */
export function parseWindowSeconds(value: unknown): number | undefined {
  let seconds: number | undefined
  if (typeof value === "number") seconds = value
  else if (typeof value === "string") {
    const parsed = parseDurationSeconds(spaced(value))
    if (Result.isSuccess(parsed)) seconds = parsed.success
  }
  return seconds !== undefined &&
    Number.isSafeInteger(seconds) &&
    seconds >= STOP_WINDOW_SECONDS.minimum &&
    seconds <= STOP_WINDOW_SECONDS.maximum
    ? seconds
    : undefined
}

/** `10s`, `1m` or a number of seconds → seconds within 1 s … 1 h. */
function parseSliceSeconds(value: string | number): number | undefined {
  const parsed = typeof value === "string" ? parseDurationSeconds(spaced(value)) : Result.succeed(value)
  return Result.isSuccess(parsed) &&
    Number.isSafeInteger(parsed.success) &&
    parsed.success >= 1 &&
    parsed.success <= 3600
    ? parsed.success
    : undefined
}

/** A bare 1 or more as a share: 1 % or 100 %? The gate refuses it (`--gate-errors`, a profile's `gate`). */
export const ambiguousShare = (value: unknown): boolean =>
  (typeof value === "number" || (typeof value === "string" && /^\s*\d+(\.\d+)?\s*$/u.test(value))) && Number(value) >= 1

const names = Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(PLAN_OPERATIONS_MAX))
/** The largest `delay`, seconds, and `minSamples` of a stop block. */
const MAX_STOP_DELAY_SECONDS = 3600
const MAX_MIN_SAMPLES = 1_000_000
const PERCENTILES = ["p50", "p90", "p95", "p99"] as const
const percentileKeys = {
  p50: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  p90: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  p95: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  p99: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
}
const onePercentile = Schema.Struct(percentileKeys)
const conditionSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60))),
  ...percentileKeys,
  errors: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  /** Failed checks among those that ran: of all checks, or of one by its name. */
  checks: Schema.optionalKey(
    Schema.Union([
      Schema.String,
      Schema.Finite,
      Schema.Struct({ name: Schema.NonEmptyString, failed: Schema.Union([Schema.String, Schema.Finite]) }),
    ]),
  ),
  /** Time to the first event of streaming steps: `{p95: 2s}` (one percentile, like the latency). */
  first_event: Schema.optionalKey(onePercentile),
  /** Time to the first visible text / first tool call of streaming steps. */
  first_text: Schema.optionalKey(onePercentile),
  first_tool: Schema.optionalKey(onePercentile),
  /** Время на выходной токен потоков с usage: `{p95: 50ms}`. */
  tpot: Schema.optionalKey(onePercentile),
  /** Time from a WebSocket message to its reply: `{p95: 500ms}`. */
  reply: Schema.optionalKey(onePercentile),
  /** Time from the end of say (or start of listen) to the agent's answer: `{p95: 2s}`. */
  turn: Schema.optionalKey(onePercentile),
  workflows: Schema.optionalKey(names),
  operations: Schema.optionalKey(names),
  exclude: Schema.optionalKey(
    Schema.Struct({ workflows: Schema.optionalKey(names), operations: Schema.optionalKey(names) }),
  ),
  /** Judge every operation (or workflow) of the scope alone. Text, so that a wrong word gets a hint. */
  each: Schema.optionalKey(Schema.String),
  severity: Schema.optionalKey(Schema.Literals(["fail", "warn"])),
  /** The share of the time the condition must hold, and the length of one slice of it. */
  during: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  slice: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
})
const stopBlockSchema = Schema.Struct({
  window: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  /** How long after the start of the load a broken window does not stop the run. */
  delay: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  /** A window where a condition has fewer requests is not judged. */
  minSamples: Schema.optionalKey(Schema.Finite),
  when: Schema.Array(conditionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_CONDITIONS)),
})
const decodeStopBlock = Schema.decodeUnknownResult(stopBlockSchema, { onExcessProperty: "error" })

export type StopScope = Readonly<{
  workflows: readonly string[]
  operations: readonly string[]
  /** Operations of load workflows marked with `x-capacitylab-stream`; when present, `first_event` is checked against it. */
  streamOperations?: readonly string[]
  /** Load workflows containing at least one `x-capacitylab-stream` step. */
  streamWorkflows?: readonly string[]
  /** Operations of load workflows marked with `x-capacitylab-websocket`. */
  wsOperations?: readonly string[]
  /** Operations of load workflows with WebSocket replies. */
  wsReplyOperations?: readonly string[]
  /** Operations of load workflows with two-channel streaming `commands[].reply`. */
  streamReplyOperations?: readonly string[]
  /** Operations of load workflows with `x-capacitylab-voice`. */
  voiceOperations?: readonly string[]
  /** Load workflows containing at least one voice step. */
  voiceWorkflows?: readonly string[]
  /** Operations whose every step has `measure: off`: no totals, nothing to judge. */
  offOperations?: readonly string[]
  /** Operations that end with the sending (a datagram nobody answers): they have no latency. */
  untimedOperations?: readonly string[]
  /** Checks of the load steps; no `name` — the author gave none. */
  checks?: ReadonlyArray<Readonly<{ name?: string; operation: string; workflow: string }>>
}> &
  LimitScope

type StopStep = Readonly<{
  operationId: string
  stream?: unknown
  streamConfig?: unknown
  websocket?: unknown
  grpc?: unknown
  voice?: unknown
  measure?: unknown
  labels?: Readonly<Record<string, unknown>> | undefined
  metadata?: Readonly<Record<string, unknown>> | undefined
  checks?: unknown
}>

/** Whether a WebSocket step measures replies: an `answers` entry or a message with `reply`; `expect` only waits. */
export function measuresReplies(step: Pick<StopStep, "websocket" | "grpc">): boolean {
  const session = (step.websocket ?? step.grpc) as
    | { answers?: ReadonlyArray<{ reply?: unknown }>; messages?: ReadonlyArray<Record<string, unknown>> }
    | undefined
  return (
    (session?.answers ?? []).some((answer) => answer.reply !== undefined) ||
    (session?.messages ?? []).some((message) => "reply" in message)
  )
}

/** Whether a two-channel streaming step measures replies: a command that sends and declares `reply`. */
const streamMeasuresReplies = (step: StopStep): boolean => {
  const config = step.streamConfig as { commands?: ReadonlyArray<Record<string, unknown>> } | undefined
  return (config?.commands ?? []).some((command) => "send" in command && command["reply"] !== undefined)
}

/** What the document's stop conditions may name, and which of its steps each kind of bound applies to. */
export function stopScopeOf(
  workload: Parameters<typeof roleWorkflows>[0] &
    Readonly<{
      operations: ReadonlyArray<{ readonly id: string }>
      businessOperations: ReadonlyArray<{
        readonly id: string
        readonly steps: ReadonlyArray<StopStep>
        readonly program?: WorkflowProgram | undefined
      }>
    }>,
  settings?: Readonly<Record<string, unknown>>,
  untimedOperations: readonly string[] = [],
): StopScope {
  // Setup, teardown and background requests never reach the stop conditions: no scope names them.
  const roles = roleWorkflows(workload)
  const load = workload.businessOperations.filter((business) => !roles.has(business.id))
  const operations = (has: (step: StopStep) => boolean) => [
    ...new Set(load.flatMap((business) => business.steps.filter(has).map((step) => step.operationId))),
  ]
  const workflows = (has: (step: StopStep) => boolean) =>
    load.filter((business) => business.steps.some(has)).map((business) => business.id)
  const streams = (step: StopStep) => step.stream !== undefined
  const speaks = (step: StopStep) => step.voice !== undefined
  const measured = operations((step) => step.measure !== "off")
  const steps = load.flatMap((business) => business.steps)
  const named = (rows: unknown) => (Array.isArray(rows) ? (rows as ReadonlyArray<{ name: string }>) : [])
  const checksOf = (step: StopStep) => (step.checks ?? []) as ReadonlyArray<{ readonly name?: string }>
  return {
    metrics: named(settings?.["metrics"]) as NonNullable<LimitScope["metrics"]>,
    deliveries: Object.keys(settings?.["deliveries"] ?? {}),
    tallies: steps.flatMap((step) =>
      [step.streamConfig, step.websocket].flatMap((block) =>
        Predicate.isObject(block) && Predicate.isObject(block["tally"]) ? Object.keys(block["tally"]) : [],
      ),
    ),
    workflowOperations: Object.fromEntries(
      load.map((business) => [business.id, business.steps.map((step) => step.operationId)]),
    ),
    groups: Object.fromEntries(
      load.map(({ id, program }) => [id, program === undefined ? [] : [...groupPaths(program)]]),
    ),
    labels: Object.fromEntries(
      [...Map.groupBy(steps, (step) => step.operationId)].map(([id, own]) => [
        id,
        own.flatMap((step) => Object.keys(step.labels ?? {})),
      ]),
    ),
    labelValues: Object.fromEntries(
      (named(settings?.["labels"]) as ReadonlyArray<{ name: string; values?: readonly string[] }>).flatMap(
        ({ name, values }) => (values === undefined ? [] : [[name, values]]),
      ),
    ),
    metadata: steps.flatMap((step) => Object.keys(step.metadata ?? {})),
    workflows: load.map((business) => business.id),
    operations: workload.operations.map((operation) => operation.id),
    streamOperations: operations(streams),
    streamWorkflows: workflows(streams),
    wsOperations: operations((step) => step.websocket !== undefined),
    wsReplyOperations: operations(measuresReplies),
    streamReplyOperations: operations(streamMeasuresReplies),
    voiceOperations: operations(speaks),
    voiceWorkflows: workflows(speaks),
    offOperations: operations((step) => step.measure === "off").filter((id) => !measured.includes(id)),
    untimedOperations,
    checks: load.flatMap((business) =>
      business.steps.flatMap((step) =>
        checksOf(step).map(({ name }) => ({
          ...(name === undefined ? {} : { name }),
          operation: step.operationId,
          workflow: business.id,
        })),
      ),
    ),
  }
}

/** Why a time of steps of one sort cannot be bounded for these operations and workflows. */
function stepScopeRefusals(
  name: StepMetric,
  steps: string,
  target: Pick<StopCondition, "workflows" | "operations">,
  known: Readonly<{ operations?: readonly string[]; workflows?: readonly string[] }>,
): readonly string[] {
  const { operations, workflows } = known
  if (operations === undefined) return []
  if (operations.length === 0) return [`${name} applies only to ${steps}, and this document has none`]
  const others = (target.operations ?? []).filter((id) => !operations.includes(id))
  const named = target.workflows ?? []
  return [
    ...(others.length > 0 ? [`${name} applies only to ${steps}, not ${others.join(", ")}`] : []),
    ...(workflows !== undefined && named.length > 0 && named.every((id) => !workflows.includes(id))
      ? [`${name} applies only to ${steps}, and none of ${named.join(", ")} has one`]
      : []),
  ]
}

/** `reply` is measured over WebSocket or over two-channel streams: a condition covers steps of one sort. */
function replyScopeRefusals(target: Pick<StopCondition, "operations">, scope: StopScope): readonly string[] {
  if (scope.wsReplyOperations === undefined && scope.streamReplyOperations === undefined) return []
  const ws = scope.wsReplyOperations ?? []
  const streams = scope.streamReplyOperations ?? []
  const refusals = stepScopeRefusals(
    "reply",
    "WebSocket steps with replies or streaming steps with commands[].reply",
    { ...(target.operations === undefined ? {} : { operations: target.operations }) },
    { operations: [...ws, ...streams] },
  )
  if (refusals.length > 0) return refusals
  if (target.operations === undefined)
    return (scope.wsOperations ?? ws).length > 0 && streams.length > 0
      ? [
          "reply_pXX without operations is ambiguous when a document has both WebSocket and two-channel streaming steps: scope reply_pXX with operations",
        ]
      : []
  return target.operations.some((id) => ws.includes(id)) && target.operations.some((id) => streams.includes(id))
    ? ["reply_pXX cannot mix WebSocket and streaming operations in one condition: split them into separate conditions"]
    : []
}

const isStepMetric = (name: string): name is StepMetric => name in STEP_METRICS

const offRefusal = (operation: string): string =>
  `"${operation}" has measure: off or asks a helper, its requests are not in the totals: no condition can judge it. Remove it here or measure the step`

/** A limit on checks that none of the condition's steps has. */
function checkScopeRefusals(
  condition: Omit<StopCondition, "label">,
  scope: StopScope,
): ReadonlyArray<Readonly<{ name: "checks"; message: string }>> {
  if (scope.checks === undefined) return []
  const within = scope.checks.filter(
    ({ operation, workflow }) =>
      (condition.operations?.includes(operation) ?? true) && (condition.workflows?.includes(workflow) ?? true),
  )
  const known = [...new Set(within.flatMap(({ name }) => name ?? []))]
  return checkLimits(condition).flatMap(({ check }) => {
    if (within.length === 0) return [{ name: "checks" as const, message: "checks: no step it covers has a check" }]
    return check === undefined || known.includes(check)
      ? []
      : [
          {
            name: "checks" as const,
            message: `No step it covers has a check named "${check}" (${known.length === 0 ? "none of its checks has a name" : `known: ${known.join(", ")}`})`,
          },
        ]
  })
}

/** Why the steps of the document cannot be judged by the condition's bounds, per bound. */
export function stopScopeRefusals(
  condition: Omit<StopCondition, "label">,
  scope: StopScope,
): ReadonlyArray<Readonly<{ name: string; message: string }>> {
  const untimed =
    boundOf(condition, "latency") === undefined
      ? []
      : (condition.operations ?? []).filter((id) => scope.untimedOperations?.includes(id))
  const metrics = [...condition.bounds, ...(condition.limits ?? [])].map(({ metric }) => metric)
  const steps = [...new Set(metrics)].flatMap((name) => {
    if (!isStepMetric(name)) return []
    const refusals =
      STEP_METRICS[name].steps === "reply"
        ? replyScopeRefusals(condition, scope)
        : STEP_METRICS[name].steps === "voice"
          ? stepScopeRefusals(name, "voice steps (x-capacitylab-voice)", condition, {
              ...(scope.voiceOperations === undefined ? {} : { operations: scope.voiceOperations }),
              ...(scope.voiceWorkflows === undefined ? {} : { workflows: scope.voiceWorkflows }),
            })
          : stepScopeRefusals(name, "streaming steps (x-capacitylab-stream)", condition, {
              ...(scope.streamOperations === undefined ? {} : { operations: scope.streamOperations }),
              ...(scope.streamWorkflows === undefined ? {} : { workflows: scope.streamWorkflows }),
            })
    return refusals.map((message) => ({ name, message }))
  })
  return [
    ...(untimed.length === 0
      ? []
      : [
          {
            name: "latency",
            message: `${untimed.join(", ")} ends when it is sent and nobody confirms it: it has no latency to bound`,
          },
        ]),
    ...steps,
    ...checkScopeRefusals(condition, scope),
    ...groupRefusals(condition, scope),
  ]
}

/**
 * Validate `x-capacitylab-load.stop` against the document's workflows and operations and resolve
 * each condition's include/exclude lists into explicit lists (absent = everything).
 */
export function parseStopBlock(
  raw: unknown,
  scope: StopScope,
  basePointer: string,
): Result.Result<StopConditions, readonly StopIssue[]> {
  const issues: StopIssue[] = []
  const when = Predicate.isObject(raw) && Array.isArray(raw["when"]) ? (raw["when"] as readonly unknown[]) : []
  const taken = when.map((entry, index) =>
    Predicate.isObject(entry)
      ? takeLimits(entry, scope, (field, message) =>
          issues.push({ pointer: `${basePointer}/when/${index}${field === "" ? "" : `/${field}`}`, message }),
        )
      : undefined,
  )
  const decoded = decodeStopBlock(
    taken.length === 0
      ? raw
      : {
          ...(raw as Readonly<Record<string, unknown>>),
          when: when.map((entry, index) => taken[index]?.rest ?? entry),
        },
  )
  if (Result.isFailure(decoded)) {
    return Result.fail([
      ...issues,
      {
        pointer: basePointer,
        message: `Invalid stop block: ${String(decoded.failure.message ?? decoded.failure).slice(0, ERROR_SNIPPET_CHARS)}`,
      },
    ])
  }
  const block = decoded.success
  let windowSeconds = DEFAULT_STOP_WINDOW_SECONDS
  if (block.window !== undefined) {
    const parsed = parseWindowSeconds(block.window)
    if (parsed === undefined)
      issues.push({ pointer: `${basePointer}/window`, message: "window is 5s…1h, e.g. 20s or 1m" })
    else windowSeconds = parsed
  }
  const delaySeconds = block.delay === undefined ? undefined : parseDelaySeconds(block.delay)
  if (block.delay !== undefined && delaySeconds === undefined)
    issues.push({ pointer: `${basePointer}/delay`, message: "delay is 0s…1h, e.g. 30s or 2m" })
  const { minSamples } = block
  if (
    minSamples !== undefined &&
    !(Number.isSafeInteger(minSamples) && minSamples >= 1 && minSamples <= MAX_MIN_SAMPLES)
  )
    issues.push({ pointer: `${basePointer}/minSamples`, message: `minSamples is a whole number 1…${MAX_MIN_SAMPLES}` })
  const conditions: StopCondition[] = []
  block.when.forEach((entry, index) => {
    const at = `${basePointer}/when/${index}`
    const { limits: taking = [], named = false, group, labels } = taken[index] ?? {}
    const percentiles = PERCENTILES.filter((key) => entry[key] !== undefined)
    if (percentiles.length > 1)
      issues.push({ pointer: at, message: "Declare at most one latency percentile (p50, p90, p95 or p99)" })
    const bounds: SloBound[] = []
    const key = percentiles[0]
    if (key !== undefined) {
      const maxMs = parseLatencyMs(entry[key])
      if (maxMs === undefined)
        issues.push({ pointer: `${at}/${key}`, message: `${key} is a latency of 1ms…600s, e.g. 800ms or 2s` })
      else bounds.push({ metric: "latency", percentile: Number(key.slice(1)) as StopPercentile, maxMs })
    }
    let errorRatio: number | undefined
    if (entry.errors !== undefined) {
      errorRatio = parseErrorRatio(entry.errors)
      if (errorRatio === undefined)
        issues.push({
          pointer: `${at}/errors`,
          message: `errors is a share between 0% and 100%, e.g. 5%${/^\s*0(?:\.0+)?\s*%?\s*$/u.test(String(entry.errors)) ? "; for no errors at all write errors_count: 0" : ""}`,
        })
    }
    const limits: (Limit | CheckLimit)[] = [...taking]
    if (entry.checks !== undefined) {
      if (group !== undefined || labels !== undefined)
        issues.push({ pointer: `${at}/checks`, message: "checks are counted by operation, not by group or label" })
      const named = typeof entry.checks === "object" ? entry.checks : { failed: entry.checks }
      const value = parseErrorRatio(named.failed)
      if (value === undefined)
        issues.push({
          pointer: `${at}/checks`,
          message:
            "checks is the share of failed ones between 0% and 100%, e.g. 1% or {name: has a price, failed: 0.5%}",
        })
      else limits.push(checkLimit(value, "name" in named ? named.name : undefined))
    }
    for (const name of STEP_METRIC_NAMES) {
      const block = entry[name]
      if (block === undefined) continue
      const keys = PERCENTILES.filter((k) => block[k] !== undefined)
      const maxMs = keys.length === 1 ? parseLatencyMs(block[keys[0]!]) : undefined
      if (maxMs === undefined)
        issues.push({
          pointer: `${at}/${name}`,
          message: `${name} is one percentile of 1ms…600s, e.g. {p95: ${STEP_METRICS[name].example}}`,
        })
      else bounds.push({ metric: name, percentile: Number(keys[0]!.slice(1)) as StopPercentile, maxMs })
    }
    if (
      !named &&
      key === undefined &&
      entry.errors === undefined &&
      entry.checks === undefined &&
      STEP_METRIC_NAMES.every((name) => entry[name] === undefined)
    )
      issues.push({
        pointer: at,
        message: `A stop condition declares a latency percentile, errors, checks, ${STEP_METRIC_NAMES.slice(0, -1).join(", ")} or ${STEP_METRIC_NAMES.at(-1)} (one or more)`,
      })

    const resolve = (kind: "workflows" | "operations"): readonly string[] | undefined => {
      const known = scope[kind]
      for (const [list, pointer] of [
        [entry[kind], `${at}/${kind}`],
        [entry.exclude?.[kind], `${at}/exclude/${kind}`],
      ] as const)
        for (const name of list ?? [])
          if (!known.includes(name))
            issues.push({
              pointer,
              message: `Unknown ${kind === "workflows" ? "workflow" : "operation"} "${name}" (known: ${known.join(", ")})`,
            })
      const off = kind === "operations" ? (scope.offOperations ?? []) : []
      for (const name of entry[kind] ?? [])
        if (off.includes(name)) issues.push({ pointer: `${at}/${kind}`, message: offRefusal(name) })
      const included = entry[kind] ?? known.filter((name) => !off.includes(name))
      const excluded = new Set(entry.exclude?.[kind] ?? [])
      const result = included.filter((name) => !excluded.has(name))
      return entry[kind] === undefined && excluded.size === 0 ? undefined : result
    }
    const each = entry.each === "operation" || entry.each === "workflow" ? entry.each : undefined
    if (entry.each !== undefined && each === undefined)
      issues.push({
        pointer: `${at}/each`,
        message: `each is operation or workflow, not "${entry.each}"${entry.each === "step" ? ": a step is an operation here, write each: operation" : ""}`,
      })
    const workflows = resolve("workflows") ?? (each === "workflow" ? scope.workflows : undefined)
    const operations = resolve("operations") ?? (each === "operation" ? eachOperations(entry, scope) : undefined)
    if ((workflows && workflows.length === 0) || (operations && operations.length === 0))
      issues.push({ pointer: at, message: "This stop condition excludes every request" })
    const share = entry.during === undefined ? undefined : parseShare(entry.during, 1)
    const slice = entry.slice === undefined ? AUTO_SLICE : parseSliceSeconds(entry.slice)
    if (entry.during !== undefined && (share === undefined || share < 0.5 || share > 0.9999))
      issues.push({ pointer: `${at}/during`, message: "during is a share of the time from 50% to 99.99%, e.g. 99%" })
    if (slice === undefined) issues.push({ pointer: `${at}/slice`, message: "slice is 1s…1h, e.g. 10s or 1m" })
    if (entry.slice !== undefined && entry.during === undefined)
      issues.push({ pointer: `${at}/slice`, message: "slice goes with during, the share of slices in target" })
    if (entry.during !== undefined && (limits.length > 0 || each !== undefined))
      issues.push({
        pointer: `${at}/during`,
        message: "during goes with p50…p99, errors and the times of a step, without each: write another condition",
      })
    const condition: StopCondition = {
      label: entry.name ?? (each === undefined ? scopeLabel(workflows, operations, group, labels) : `each ${each}`),
      ...stopBounds(bounds, errorRatio, limits),
      ...(workflows ? { workflows } : {}),
      ...(operations ? { operations } : {}),
      ...(group === undefined ? {} : { group }),
      ...(labels === undefined ? {} : { labels }),
      ...(each === undefined ? {} : { each }),
      ...(entry.severity === "warn" ? { severity: "warn" as const } : {}),
      ...(share === undefined ? {} : { timeShare: { share, sliceSeconds: slice ?? AUTO_SLICE } }),
    }
    for (const { name, message } of stopScopeRefusals(condition, scope))
      issues.push({ pointer: name === "latency" ? at : `${at}/${name}`, message })
    for (const { field, message } of placeRefusals(condition, scope))
      issues.push({ pointer: `${at}/${field}`, message })
    conditions.push(condition)
  })
  issues.push(...rowIssues(conditions, basePointer))
  block.when.forEach(({ name }, index) => {
    const same = block.when.flatMap((entry, at) => (name !== undefined && entry.name === name ? [conditions[at]!] : []))
    if (same.length > 1 && same[0] === conditions[index] && same.some(isNew))
      issues.push({ pointer: `${basePointer}/when/${index}/name`, message: `Two conditions are named "${name}"` })
  })
  return issues.length > 0
    ? Result.fail(issues)
    : Result.succeed({
        windowSeconds,
        conditions: ownNames(
          conditions,
          block.when.map((entry) => entry.name === undefined),
        ),
        ...(delaySeconds === undefined ? {} : { delaySeconds }),
        ...(minSamples === undefined ? {} : { minSamples }),
      })
}

/** A condition the summary keeps rows for: they are found by its name. */
const hasRows = (condition: StopCondition) => narrowed(condition) || metricLimits(condition).length > 0
const isNew = (condition: StopCondition) =>
  condition.group !== undefined || condition.labels !== undefined || metricLimits(condition).length > 0

/** Two conditions of one name, or more pairs of workflow and operation than a stage keeps. */
function rowIssues(conditions: readonly StopCondition[], pointer: string): StopIssue[] {
  const rows = conditions
    .filter(isNew)
    .reduce((sum, { workflows, operations }) => sum + (workflows?.length ?? 1) * (operations?.length ?? 1), 0)
  return rows > SCOPE_ROWS_MAX
    ? [
        {
          pointer: `${pointer}/when`,
          message: `The conditions name ${rows} pairs of workflow and operation, and a stage keeps ${SCOPE_ROWS_MAX}: name fewer`,
        },
      ]
    : []
}

/** Names the author did not write get a number when they repeat: a verdict finds its rows by the name. */
function ownNames(conditions: readonly StopCondition[], unnamed: readonly boolean[]): StopCondition[] {
  const taken = new Set(conditions.filter((_, index) => !unnamed[index]).map(({ label }) => label))
  return conditions.map((condition, index) => {
    const same = conditions.filter(({ label }) => label === condition.label)
    if (!unnamed[index] || !same.some(hasRows)) return condition
    let label = condition.label
    for (let n = 2; taken.has(label); n++) label = `${condition.label} (${n})`
    taken.add(label)
    return { ...condition, label }
  })
}

/** `30s`, `2m` or a number of seconds → seconds within 0 … 1 h. */
function parseDelaySeconds(value: string | number): number | undefined {
  const match = /^\s*(\d+)\s*(s|m|h)?\s*$/u.exec(String(value).toLowerCase())
  if (match === null) return undefined
  const seconds = Number(match[1]) * (match[2] === "h" ? 3600 : match[2] === "m" ? 60 : 1)
  return seconds <= MAX_STOP_DELAY_SECONDS ? seconds : undefined
}

/** The operations `each: operation` stands for without a list: those its time is measured on. */
function eachOperations(entry: typeof conditionSchema.Type, scope: StopScope): readonly string[] {
  const measured = STEP_METRIC_NAMES.filter((name) => entry[name] !== undefined).map((name) => {
    if (STEP_METRICS[name].steps === "voice") return scope.voiceOperations
    if (STEP_METRICS[name].steps === "stream") return scope.streamOperations
    return [...(scope.wsReplyOperations ?? []), ...(scope.streamReplyOperations ?? [])]
  })
  return scope.operations.filter(
    (id) => !scope.offOperations?.includes(id) && measured.every((list) => list === undefined || list.includes(id)),
  )
}

/** What an accepted stop block does not do, for `check` and `run`. */
export function stopWarnings(stop: StopConditions | undefined, loadSeconds?: number): string[] {
  if (stop === undefined) return []
  const counts = stop.conditions.flatMap(({ label, limits = [] }) =>
    limits.some(({ stat }) => stat === "count" || stat === "sum") ? [label] : [],
  )
  return [
    ...(counts.length > 0
      ? [
          `${counts.join(", ")}: a count grows with the length of the run; to compare runs of different length limit a share or a rate`,
        ]
      : []),
    ...(loadSeconds !== undefined && (stop.delaySeconds ?? 0) >= loadSeconds
      ? [`stop.delay is ${stop.delaySeconds} s and the load lasts ${loadSeconds} s: no condition can stop the run`]
      : []),
  ]
}

const checkLimit = (value: number, check?: string): CheckLimit => ({
  metric: "checks",
  stat: "share",
  op: "lt",
  value,
  ...(check === undefined ? {} : { check }),
})

const stopBounds = (
  bounds: readonly SloBound[],
  errorRatio: number | undefined,
  limits: ReadonlyArray<Limit | CheckLimit>,
): StopBounds => ({
  bounds,
  ...(errorRatio === undefined ? {} : { errorRatio }),
  ...(limits.length === 0 ? {} : { limits }),
})

function scopeLabel(
  workflows?: readonly string[],
  operations?: readonly string[],
  group?: string,
  labels?: StopCondition["labels"],
): string {
  const parts = [
    workflows ? `workflows ${workflows.join(", ")}` : "",
    operations ? `operations ${operations.join(", ")}` : "",
    group === undefined ? "" : `group ${group}`,
    ...Object.entries(labels ?? {}).map(([name, value]) => `${name}=${value}`),
  ].filter(Boolean)
  return parts.length > 0 ? parts.join("; ") : "all requests"
}

/** `p95>800ms`, `first_event_p95<2s`: the name, the percentile, the sign and the bound. */
const PERCENTILE_PART = new RegExp(`^(?:(${STEP_METRIC_NAMES.join("|")})_)?p(50|90|95|99)\\s*([<>])\\s*(.+)$`, "u")

/**
 * The bounds of `--stop-when` (`>`: what stops the run) and `--slo` (`<`: what a stage must keep), comma-separated:
 * `p50|p90|p95|p99>Nms|Ns`, `errors>N%`, `checks>N%` (failed checks) and the same percentiles of a step's time (`STEP_METRICS`), each kind once.
 */
export function parseBounds(
  input: string,
  grammar: Readonly<{ flag: string; sign: ">" | "<"; example: string }>,
): Result.Result<StopBounds, string> {
  const { flag, sign, example } = grammar
  const bounds: SloBound[] = []
  const limits: (Limit | CheckLimit)[] = []
  let errorRatio: number | undefined
  // Имя группы в скобках — как в документе: с большими буквами и запятыми.
  const parts = input
    .replaceAll(/\[[^\]]*\]|[^[]+/gu, (text) => (text.startsWith("[") ? text : text.toLowerCase()))
    .split(/,(?![^[]*\])/u)
    .map((part) => part.trim())
    .filter(Boolean)
  for (const raw of parts) {
    const percentile = PERCENTILE_PART.exec(raw)
    const errors = /^errors\s*([<>])\s*(.+)$/u.exec(raw)
    const checks = /^checks\s*([<>])\s*(.+)$/u.exec(raw)
    const metric = (percentile?.[1] as StepMetric | undefined) ?? "latency"
    if (percentile?.[3] === sign && !bounds.some((bound) => bound.metric === metric)) {
      const maxMs = parseLatencyMs(percentile[4])
      if (maxMs === undefined) return Result.fail(`${flag} ${metric} must be 1ms…600s, got "${raw}"`)
      bounds.push({ metric, percentile: Number(percentile[2]) as StopPercentile, maxMs })
    } else if (errors?.[1] === sign && errorRatio === undefined) {
      errorRatio = parseErrorRatio(errors[2])
      if (errorRatio === undefined) return Result.fail(`${flag} errors must be between 0% and 100%, got "${raw}"`)
    } else if (percentile === null && errors === null && checks === null) {
      const limit = flagLimit(raw, sign)
      if (typeof limit === "string") return Result.fail(`${flag}: ${limit}, got "${raw}"`)
      if (
        limit === undefined ||
        limits.some((other) => limitTitle(other) === limitTitle(limit) && other.op === limit.op)
      )
        return Result.fail(`Invalid ${flag} part "${raw}" (use e.g. ${example}; each kind once)`)
      limits.push(limit)
    } else if (checks?.[1] === sign && !limits.some(({ metric }) => metric === "checks")) {
      const value = parseErrorRatio(checks[2])
      if (value === undefined) return Result.fail(`${flag} checks must be between 0% and 100%, got "${raw}"`)
      limits.push(checkLimit(value))
    } else return Result.fail(`Invalid ${flag} part "${raw}" (use e.g. ${example}; each kind once)`)
  }
  return parts.length === 0
    ? Result.fail(`Invalid ${flag} "${input}" (use e.g. ${example})`)
    : Result.succeed(stopBounds(bounds, errorRatio, limits))
}

/** `--stop-when`: `none`, `slo` or the bounds of `parseBounds`. */
export type StopWhen =
  Readonly<{ kind: "none" }> | Readonly<{ kind: "slo" }> | Readonly<{ kind: "conditions"; condition: StopBounds }>

export function parseStopWhen(input: string): Result.Result<StopWhen, string> {
  const text = input.trim().toLowerCase()
  if (text === "none") return Result.succeed({ kind: "none" })
  if (text === "slo") return Result.succeed({ kind: "slo" })
  return Result.map(
    parseBounds(input, { flag: "--stop-when", sign: ">", example: "p95>800ms,errors>5%, slo or none" }),
    (condition) => ({ kind: "conditions", condition }),
  )
}
