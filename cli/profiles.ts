/**
 * Named run profiles: `x-capacitylab-load.runs` keeps each run of the testing program in LOAD/ —
 * its schedule, VUs, stop conditions and release gate — so `run --profile <name>` repeats it
 * exactly and code review sees it change. Command-line flags override a profile's fields.
 * Pure parsing and validation only.
 */
import {
  REGRESSION_METRICS,
  REGRESSION_RULES_MAX,
  type RegressionMetric,
  type RegressionRule,
} from "../shared/analysis/regression.js"
import { Predicate, Result, Schema } from "effect"
import { DEFAULT_PERCENTILES } from "../shared/analysis/percentiles.js"
import {
  parsePercentiles,
  TIME_UNITS,
  type TimesView,
  VIEW_COLUMNS,
} from "../shared/analysis/views/percentile-table.js"
import { DEFAULT_GATE, type GateOptions } from "./gate.js"
import {
  DEFAULT_DURATION_SECONDS,
  DEFAULT_MAX_DURATION_SECONDS,
  type IterationBudget,
  parseDurationSeconds,
  type StageSpec,
} from "./spec.js"
import { isBareDuration, parseUnitSeconds } from "./duration.js"
import { parseShape, parseStagesField, stageLabel, parseCountOver } from "./schedule-forms.js"
import {
  ambiguousShare,
  parseShare,
  parseLatencyMs,
  parseStopBlock,
  type StopConditions,
  type StopIssue,
  type StopScope,
} from "./stop.js"
import { parsePauseFactor, parseSeed } from "./pause.js"
import { parseTags } from "./tags.js"
import { parseMachines } from "./region.js"
import { didYouMean, nearestName } from "../shared/analysis/suggest.js"
import { afterCommandSchema, beforeCommandSchema, MAX_RUN_VUS } from "./contracts/index.js"
import { ENGINE_MAX_IN_FLIGHT } from "../shared/load-plan.js"
import { ERROR_SNIPPET_CHARS } from "./errors.js"
import { shareOf, sizeFor, type EngineLoad, type Sizing } from "../shared/generator-size.js"

import {
  checkSearchHold,
  describeSearch,
  searchSeconds,
  DEFAULT_SEARCH_HOLD,
  DEFAULT_SEARCH_PRECISION,
  parseSearchPrecision,
  parseSearchRange,
  type SearchSpec,
} from "./search.js"

export type RunProfile = Readonly<{
  name: string
  /** Constant rate (iterations/s) and its duration; absent when the profile is a staircase. */
  rps?: number
  durationSeconds?: number
  /** A staircase of ramps and holds, and its starting rate. */
  stages?: readonly StageSpec[]
  startRps?: number
  maxVUs?: number
  /** The load in requests/s; `unit: requests`: the rates of the stages are requests/s too. */
  requestsPerSecond?: number
  unit?: "requests"
  /** Requests of an iteration on average, by workflow, where the scenario does not tell. */
  requestsPerIteration?: Readonly<Record<string, number>>
  /** Closed model: concurrent users, the iterations/s ceiling and the ramp-up in seconds. */
  users?: number
  maxRate?: number
  rampUpSeconds?: number
  /** The closed model by stages (`targetRps` counts users) or for a number of iterations. */
  userStages?: readonly StageSpec[]
  rampDownGraceSeconds?: number
  budget?: IterationBudget
  maxDurationSeconds?: number
  /** Iterations still running this long after the schedule are cut (`drain`). */
  hardDrainSeconds?: number
  /** A start without a free slot waits (default) or is skipped. */
  onBusy?: "wait" | "skip"
  /** Seconds of warm-up before the schedule (`warmup`), outside the totals, the SLO and the gate. */
  warmupSeconds?: number
  /** Every pause of the scenario times this (`pauses`). */
  pauseFactor?: number
  /** What the random choices come from (`seed`). */
  seed?: string
  /** How many machines of one region share the load; absent — as the document says, else as many as it needs. */
  machines?: number
  /** Replaces the document's `stop` block for this profile; `none` runs without stop conditions. */
  stop?: StopConditions | "none"
  /** The release gate this profile runs with (`--gate`), with its limits. */
  gate?: GateOptions
  /** Tags of the cloud runs of this profile (`--tag` adds more). */
  tags?: readonly string[]
  /** The percentiles, unit and columns its results are shown with. */
  view?: TimesView
  /** Fields whose duration has no unit: read as seconds, `check` says so. */
  bareDurations?: readonly string[]
  /** A capacity search instead of a schedule (`search: {from, to, precision, hold}`). */
  search?: SearchSpec
  /** Workflows of the mix with a schedule of their own; the profile's is shared by the others. */
  schedules?: Readonly<Record<string, OwnSchedule>>
}>

/** A workflow's own schedule: any schedule of a profile, a start later than the run's and its closed model. */
export type OwnSchedule = Pick<
  RunProfile,
  | "rps"
  | "durationSeconds"
  | "stages"
  | "startRps"
  | "maxVUs"
  | "users"
  | "maxRate"
  | "rampUpSeconds"
  | "userStages"
  | "rampDownGraceSeconds"
  | "budget"
  | "maxDurationSeconds"
  | "hardDrainSeconds"
  | "onBusy"
> &
  Readonly<{
    startAfterSeconds?: number
    after?: Readonly<{ workflow: string; maxWaitSeconds: number }>
    think?: string
    pace?: string
  }>

const MAX_PROFILES = 16
const NAME = /^[A-Za-z0-9_-]{1,40}$/u

const numberOrText = Schema.Union([Schema.Finite, Schema.String])
const regressionSchema = Schema.Struct({
  metric: Schema.Literals(Object.keys(REGRESSION_METRICS) as [RegressionMetric, ...RegressionMetric[]]),
  stat: Schema.String,
  max: Schema.String,
  operations: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  workflows: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
})
const scheduleFields = {
  rps: Schema.optionalKey(Schema.Finite),
  duration: Schema.optionalKey(numberOrText),
  /** Read by cli/schedule-forms.ts: a refusal names the stage and its field. */
  stages: Schema.optionalKey(Schema.Json),
  shape: Schema.optionalKey(Schema.Json),
  iterations: Schema.optionalKey(Schema.Finite),
  over: Schema.optionalKey(numberOrText),
  start: Schema.optionalKey(Schema.Finite),
  maxVUs: Schema.optionalKey(Schema.Finite),
  users: Schema.optionalKey(Schema.Json),
  startUsers: Schema.optionalKey(Schema.Finite),
  rampDownGrace: Schema.optionalKey(numberOrText),
  iterationsPerUser: Schema.optionalKey(Schema.Finite),
  maxDuration: Schema.optionalKey(numberOrText),
  maxRate: Schema.optionalKey(Schema.Finite),
  rampUp: Schema.optionalKey(numberOrText),
  drain: Schema.optionalKey(numberOrText),
  onBusy: Schema.optionalKey(Schema.Literals(["wait", "skip"])),
}
const ownScheduleSchema = Schema.Struct({
  ...scheduleFields,
  startAfter: Schema.optionalKey(numberOrText),
  after: Schema.optionalKey(Schema.String),
  maxWait: Schema.optionalKey(numberOrText),
  think: Schema.optionalKey(Schema.String),
  pace: Schema.optionalKey(Schema.String),
})
const decodeOwnSchedule = Schema.decodeUnknownResult(ownScheduleSchema, { onExcessProperty: "error" })
export const profileSchema = Schema.Struct({
  ...scheduleFields,
  requestsPerSecond: Schema.optionalKey(Schema.Finite),
  unit: Schema.optionalKey(Schema.Literal("requests")),
  requestsPerIteration: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  /** Read by `parseSchedules`: a refusal names the workflow and its field. */
  schedules: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  warmup: Schema.optionalKey(numberOrText),
  pauses: Schema.optionalKey(Schema.String),
  seed: Schema.optionalKey(numberOrText),
  machines: Schema.optionalKey(Schema.Finite),
  stop: Schema.optionalKey(Schema.Json),
  gate: Schema.optionalKey(
    Schema.Union([
      Schema.Literal(true),
      Schema.Struct({
        errors: Schema.optionalKey(numberOrText),
        p95: Schema.optionalKey(numberOrText),
        regression: Schema.optionalKey(Schema.Array(regressionSchema)),
      }),
    ]),
  ),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Values of the README's `variables` for this profile; read before the document is (cli/variables.ts). */
  vars: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.Finite, Schema.String, Schema.Boolean]))),
  /** Programs around the run of this profile; cli/folder.ts reads them, cli/prepare-command.ts starts them. */
  before: Schema.optionalKey(beforeCommandSchema),
  after: Schema.optionalKey(afterCommandSchema),
  view: Schema.optionalKey(
    Schema.Struct({
      percentiles: Schema.optionalKey(Schema.Array(numberOrText)),
      unit: Schema.optionalKey(Schema.Literals(TIME_UNITS)),
      columns: Schema.optionalKey(Schema.NonEmptyArray(Schema.Literals(VIEW_COLUMNS))),
    }),
  ),
  search: Schema.optionalKey(
    Schema.Struct({
      from: Schema.Finite,
      to: Schema.Finite,
      precision: Schema.optionalKey(numberOrText),
      hold: Schema.optionalKey(
        Schema.Struct({ min: Schema.optionalKey(numberOrText), max: Schema.optionalKey(numberOrText) }),
      ),
    }),
  ),
})
const decodeProfile = Schema.decodeUnknownResult(profileSchema, { onExcessProperty: "error" })

type Scope = StopScope

type ProfileEntry = typeof profileSchema.Type
type ScheduleEntry = Schema.Struct.Type<typeof scheduleFields>
type Mutable<T> = { -readonly [K in keyof T]: T[K] }
type MutableProfile = { -readonly [K in keyof RunProfile]: RunProfile[K] }

/** A staircase (stages, start), a named shape or a constant rate (rps, duration). */
function parseScheduleKeys(entry: ScheduleEntry, at: string, profile: MutableProfile, issues: StopIssue[]): void {
  if (entry.over !== undefined && entry.iterations === undefined)
    issues.push({ pointer: at, message: "over goes with iterations: {iterations: 5000, over: 10m}" })
  const given = (["stages", "shape", "iterations"] as const).filter(
    (name) => entry[name] !== undefined && (name !== "iterations" || entry.over !== undefined),
  )
  const [key] = given
  if (key !== undefined) {
    if (entry.rps !== undefined || entry.duration !== undefined || given.length > 1)
      issues.push({
        pointer: at,
        message:
          "A profile is either a staircase (stages, start), a shape, iterations with over or a constant rate (rps, duration), only one of them",
      })
    const parsed =
      key === "stages"
        ? parseStagesField(entry.stages)
        : key === "shape"
          ? parseShape(entry.shape)
          : parseCountOver(entry.iterations!, entry.over!)
    if (Result.isFailure(parsed))
      issues.push({
        pointer: `${at}${key === "iterations" ? "" : `/${key}`}${parsed.failure.at}`,
        message: parsed.failure.message,
      })
    else {
      profile.stages = parsed.success.stages
      if (parsed.success.startRps !== undefined) profile.startRps = parsed.success.startRps
    }
    if (entry.start !== undefined) {
      if (Result.isSuccess(parsed) && parsed.success.startRps !== undefined)
        issues.push({ pointer: `${at}/start`, message: `start goes with a list of stages: this ${key} has its own` })
      else if (!Number.isFinite(entry.start) || entry.start < 0)
        issues.push({ pointer: `${at}/start`, message: "start is a rate of 0 or more iterations/s" })
      else profile.startRps = entry.start
    }
    return
  }
  if (entry.start !== undefined)
    issues.push({ pointer: `${at}/start`, message: "start belongs to a staircase (stages)" })
  if (entry.rps !== undefined) {
    if (!Number.isFinite(entry.rps) || entry.rps <= 0)
      issues.push({ pointer: `${at}/rps`, message: "rps is a rate above 0 iterations/s" })
    else profile.rps = entry.rps
  }
  if (entry.duration !== undefined) {
    const parsed = parseDurationSeconds(entry.duration)
    if (Result.isFailure(parsed)) issues.push({ pointer: `${at}/duration`, message: parsed.failure })
    else profile.durationSeconds = parsed.success
  }
}

/** The closed model's users, maxRate and rampUp, and the open model's maxVUs. */
function parseVUKeys(entry: ScheduleEntry, at: string, profile: MutableProfile, issues: StopIssue[]): void {
  const closedKeys = (
    ["users", "maxRate", "rampUp", "startUsers", "rampDownGrace", "iterationsPerUser", "maxDuration"] as const
  ).some((key) => entry[key] !== undefined)
  if (
    closedKeys &&
    (entry.rps !== undefined || entry.stages !== undefined || entry.start !== undefined || entry.maxVUs !== undefined)
  )
    issues.push({
      pointer: at,
      message: "A closed-model profile takes users, maxRate, rampUp and duration, not rps, stages, start or maxVUs",
    })
  parseClosedKeys(entry, at, profile, issues)
  if (entry.maxVUs !== undefined) {
    if (!Number.isSafeInteger(entry.maxVUs) || entry.maxVUs < 1 || entry.maxVUs > ENGINE_MAX_IN_FLIGHT)
      issues.push({ pointer: `${at}/maxVUs`, message: `maxVUs is a whole number from 1 to ${ENGINE_MAX_IN_FLIGHT}` })
    else profile.maxVUs = entry.maxVUs
  }
}

/** The closed model's users, rate ceiling and ramp-up. */
function parseClosedKeys(entry: ScheduleEntry, at: string, profile: MutableProfile, issues: StopIssue[]): void {
  if (typeof entry.users === "number") {
    if (!Number.isSafeInteger(entry.users) || entry.users < 1 || entry.users > MAX_RUN_VUS)
      issues.push({ pointer: `${at}/users`, message: `users is a whole number from 1 to ${MAX_RUN_VUS}` })
    else profile.users = entry.users
  } else if (entry.users !== undefined) {
    const parsed = parseStagesField(entry.users)
    if (Result.isFailure(parsed))
      issues.push({ pointer: `${at}/users${parsed.failure.at}`, message: parsed.failure.message })
    else {
      const first = entry.startUsers ?? parsed.success.startRps
      profile.userStages = parsed.success.stages.map((stage, index) =>
        index > 0 || first === undefined || stage.fromRps !== undefined ? stage : { ...stage, fromRps: first },
      )
    }
  }
  if (typeof entry.users !== "object" && typeof entry.users !== "string")
    for (const key of ["startUsers", "rampDownGrace"] as const)
      if (entry[key] !== undefined)
        issues.push({
          pointer: `${at}/${key}`,
          message: `${key} goes with stages of users: {users: ["20:2m", "20:10m"]}`,
        })
  parseBudgetKeys(entry, at, profile, issues)
  if (entry.maxRate !== undefined) {
    if (!Number.isFinite(entry.maxRate) || entry.maxRate <= 0)
      issues.push({ pointer: `${at}/maxRate`, message: "maxRate is a rate above 0 iterations/s" })
    else profile.maxRate = entry.maxRate
  }
  if (entry.rampUp !== undefined) {
    const parsed = parseDurationSeconds(entry.rampUp)
    if (Result.isFailure(parsed)) issues.push({ pointer: `${at}/rampUp`, message: parsed.failure })
    else profile.rampUpSeconds = parsed.success
  }
}

/** The end of a closed run: a number of iterations and the time it may take at most. */
function parseBudgetKeys(entry: ScheduleEntry, at: string, profile: MutableProfile, issues: StopIssue[]): void {
  const total = entry.over === undefined ? entry.iterations : undefined
  const perUser = entry.iterationsPerUser
  if (total !== undefined && perUser !== undefined)
    issues.push({ pointer: at, message: "A profile has either iterations or iterationsPerUser" })
  for (const [key, value] of [
    ["iterations", total],
    ["iterationsPerUser", perUser],
  ] as const)
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 100_000_000))
      issues.push({ pointer: `${at}/${key}`, message: `${key} is a whole number from 1 to 100000000` })
  if (total !== undefined) profile.budget = { total }
  else if (perUser !== undefined) profile.budget = { perUser }
  if (entry.maxDuration !== undefined && profile.budget === undefined)
    issues.push({ pointer: `${at}/maxDuration`, message: "maxDuration goes with iterations or iterationsPerUser" })
  for (const [key, target, most] of [
    ["rampDownGrace", "rampDownGraceSeconds", 600],
    ["maxDuration", "maxDurationSeconds", 86_400],
  ] as const) {
    const raw = entry[key]
    if (raw === undefined) continue
    const parsed = /^0(?:s|m|h)?$/u.test(String(raw)) ? Result.succeed(0) : parseUnitSeconds(raw)
    if (Result.isFailure(parsed)) issues.push({ pointer: `${at}/${key}`, message: parsed.failure })
    else if (parsed.success > most || (key === "maxDuration" && parsed.success === 0))
      issues.push({
        pointer: `${at}/${key}`,
        message: `${key} is at most ${most}s${key === "maxDuration" ? " and above 0" : ""}`,
      })
    else profile[target] = parsed.success
  }
}

/** `requestsPerSecond`, `unit: requests` and `requestsPerIteration`: a load in requests. */
function parseRequestKeys(
  entry: ProfileEntry,
  scope: Scope,
  at: string,
  profile: MutableProfile,
  issues: StopIssue[],
): void {
  const { requestsPerSecond, unit, requestsPerIteration } = entry
  if (requestsPerSecond !== undefined) {
    if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0)
      issues.push({ pointer: `${at}/requestsPerSecond`, message: "requestsPerSecond is a rate above 0 requests/s" })
    const other = (
      ["rps", "stages", "shape", "iterations", "iterationsPerUser", "users", "maxRate", "search"] as const
    ).find((key) => entry[key] !== undefined)
    if (other !== undefined)
      issues.push({
        pointer: `${at}/requestsPerSecond`,
        message: `requestsPerSecond is the load by itself: drop ${other}${other === "stages" ? ", or write unit: requests next to the stages" : ""}`,
      })
    profile.requestsPerSecond = requestsPerSecond
  }
  if (unit !== undefined) {
    if (entry.stages === undefined)
      issues.push({
        pointer: `${at}/unit`,
        message: "unit: requests goes with stages; a constant load is requestsPerSecond",
      })
    profile.unit = unit
  }
  if (requestsPerIteration !== undefined) {
    if (requestsPerSecond === undefined && unit === undefined)
      issues.push({
        pointer: `${at}/requestsPerIteration`,
        message: "requestsPerIteration goes with requestsPerSecond or unit: requests",
      })
    for (const [id, value] of Object.entries(requestsPerIteration))
      if (!scope.workflows.includes(id))
        issues.push({
          pointer: `${at}/requestsPerIteration/${id}`,
          message: `No workflow \`${id}\` in mix${didYouMean(id, scope.workflows)}`,
        })
      else if (!Number.isFinite(value) || value <= 0 || value > 1_000_000)
        issues.push({
          pointer: `${at}/requestsPerIteration/${id}`,
          message: "requestsPerIteration is a number above 0, at most 1000000",
        })
    profile.requestsPerIteration = requestsPerIteration
  }
}

/** `drain` and `onBusy`. */
function parseEndKeys(entry: ScheduleEntry, at: string, profile: MutableProfile, issues: StopIssue[]): void {
  if (entry.drain !== undefined) {
    const parsed = /^0(?:s|m|h)?$/u.test(String(entry.drain)) ? Result.succeed(0) : parseUnitSeconds(entry.drain)
    if (Result.isFailure(parsed)) issues.push({ pointer: `${at}/drain`, message: parsed.failure })
    else if (parsed.success > 3600) issues.push({ pointer: `${at}/drain`, message: "drain is at most 1h" })
    else profile.hardDrainSeconds = parsed.success
  }
  if (entry.onBusy !== undefined) profile.onBusy = entry.onBusy
}

/** `schedules`: a workflow of the mix with a schedule of its own leaves the shared one. */
function parseSchedules(
  written: Readonly<Record<string, unknown>>,
  scope: Scope,
  at: string,
  profile: MutableProfile,
  issues: StopIssue[],
): void {
  const schedules: Record<string, OwnSchedule> = {}
  for (const [id, raw] of Object.entries(written)) {
    const pointer = `${at}/${id}`
    if (!scope.workflows.includes(id)) {
      const near = nearestName(id, scope.workflows)
      issues.push({
        pointer,
        message: `No workflow \`${id}\` in mix${near === undefined ? "" : `: did you mean \`${near}\`?`}`,
      })
      continue
    }
    const decoded = decodeOwnSchedule(raw)
    if (Result.isFailure(decoded)) {
      issues.push({
        pointer,
        message: `Invalid schedule: ${String(decoded.failure.message ?? decoded.failure).slice(0, ERROR_SNIPPET_CHARS)}`,
      })
      continue
    }
    const entry = decoded.success
    const own: MutableProfile & Mutable<Pick<OwnSchedule, "startAfterSeconds" | "after">> = { name: id }
    parseScheduleKeys(entry, pointer, own, issues)
    parseVUKeys(entry, pointer, own, issues)
    parseEndKeys(entry, pointer, own, issues)
    if (entry.startAfter !== undefined) {
      const parsed = parseUnitSeconds(entry.startAfter)
      if (Result.isFailure(parsed)) issues.push({ pointer: `${pointer}/startAfter`, message: parsed.failure })
      else own.startAfterSeconds = parsed.success
    }
    parseAfter(id, entry, scope, pointer, own, issues)
    const { name: _name, ...schedule } = own
    schedules[id] = {
      ...schedule,
      ...(entry.think === undefined ? {} : { think: entry.think }),
      ...(entry.pace === undefined ? {} : { pace: entry.pace }),
    }
  }
  for (const id of Object.keys(schedules)) {
    const seen = [id]
    for (let next = schedules[id]!.after?.workflow; next !== undefined; next = schedules[next]?.after?.workflow) {
      if (seen.includes(next)) {
        issues.push({
          pointer: `${at}/${id}/after`,
          message: `\`after\` goes in a circle: ${[...seen, next].join(" after ")}`,
        })
        break
      }
      seen.push(next)
    }
  }
  profile.schedules = schedules
}

/** `after`: the workflow starts when another one has ended, and does not if that takes longer than `maxWait`. */
function parseAfter(
  id: string,
  entry: Readonly<{ after?: string; maxWait?: number | string }>,
  scope: Scope,
  pointer: string,
  own: Mutable<Pick<OwnSchedule, "after">>,
  issues: StopIssue[],
): void {
  if (entry.after === undefined) {
    if (entry.maxWait !== undefined)
      issues.push({ pointer: `${pointer}/maxWait`, message: "maxWait goes with `after`" })
    return
  }
  if (!scope.workflows.includes(entry.after)) {
    const near = nearestName(entry.after, scope.workflows)
    issues.push({
      pointer: `${pointer}/after`,
      message: `No workflow \`${entry.after}\` in mix${near === undefined ? "" : `: did you mean \`${near}\`?`}`,
    })
    return
  }
  if (entry.maxWait === undefined) {
    issues.push({
      pointer: `${pointer}/maxWait`,
      message: `Write how long ${id} waits after the schedule of ${entry.after} ends, e.g. maxWait: 3m`,
    })
    return
  }
  const wait = parseUnitSeconds(entry.maxWait)
  if (Result.isFailure(wait)) issues.push({ pointer: `${pointer}/maxWait`, message: wait.failure })
  else if (wait.success < 1 || wait.success > 3600)
    issues.push({ pointer: `${pointer}/maxWait`, message: "maxWait is 1s to 1h" })
  else own.after = { workflow: entry.after, maxWaitSeconds: wait.success }
}

/** A capacity search: the range, the precision (default 10 %) and hold.min..hold.max (default 20s..120s), alone. */
function parseSearchKey(entry: ProfileEntry, at: string, profile: MutableProfile, issues: StopIssue[]): void {
  const search = entry.search
  if (search === undefined) return
  const others = (
    [
      "rps",
      "duration",
      "stages",
      "shape",
      "iterations",
      "start",
      "users",
      "iterationsPerUser",
      "maxRate",
      "rampUp",
      "drain",
      "onBusy",
      "schedules",
      "warmup",
      "stop",
    ] as const
  ).filter((key) => entry[key] !== undefined)
  if (others.length > 0)
    issues.push({
      pointer: at,
      message: `A search profile finds the rate itself and judges each stage by the SLO (x-capacitylab-load.slo): drop ${others.join(", ")}`,
    })
  const range = parseSearchRange(`${search.from}..${search.to}`)
  if (Result.isFailure(range))
    issues.push({ pointer: `${at}/search`, message: `search: from and to are ${range.failure}` })
  const precision =
    search.precision === undefined ? Result.succeed(DEFAULT_SEARCH_PRECISION) : parseSearchPrecision(search.precision)
  if (Result.isFailure(precision))
    issues.push({ pointer: `${at}/search/precision`, message: `precision is ${precision.failure}` })
  const seconds = (value: number | string | undefined, fallback: number, key: "min" | "max") => {
    if (value === undefined) return fallback
    const parsed = parseDurationSeconds(String(value))
    if (Result.isFailure(parsed)) issues.push({ pointer: `${at}/search/hold/${key}`, message: parsed.failure })
    return Result.getOrUndefined(parsed)
  }
  const min = seconds(search.hold?.min, DEFAULT_SEARCH_HOLD.minSeconds, "min")
  const max = seconds(search.hold?.max, DEFAULT_SEARCH_HOLD.maxSeconds, "max")
  if (min === undefined || max === undefined) return
  const hold = checkSearchHold(min, max)
  if (Result.isFailure(hold)) issues.push({ pointer: `${at}/search/hold`, message: hold.failure })
  if (Result.isSuccess(range) && Result.isSuccess(precision) && Result.isSuccess(hold))
    profile.search = {
      ...range.success,
      precision: precision.success,
      ...hold.success,
      ...(search.hold === undefined ? { holdDefaulted: true } : {}),
    }
}

/** `15%` of the baseline, or the metric's own unit: `200ms`, `5/s`; for errors percent are points of the share. */
function parseAllowance(raw: string, unit: "ms" | "per_s" | "share"): RegressionRule["max"] | undefined {
  const share = /%\s*$/u.test(raw) ? parseShare(raw, 10) : undefined
  if (share !== undefined) return unit === "share" ? { units: share } : { share }
  const units =
    unit === "ms"
      ? parseLatencyMs(raw)
      : unit === "per_s"
        ? Number(/^\s*(\d+(?:\.\d+)?)\/s\s*$/u.exec(raw)?.[1])
        : undefined
  return units !== undefined && Number.isFinite(units) ? { units } : undefined
}

/** `gate.regression`: a rule that could never apply is refused here, before the run costs anything. */
function parseRegression(
  entries: ReadonlyArray<typeof regressionSchema.Type>,
  at: string,
  profile: MutableProfile,
  scope: Scope,
  issues: StopIssue[],
): RegressionRule[] {
  if (entries.length > REGRESSION_RULES_MAX)
    issues.push({ pointer: at, message: `regression takes up to ${REGRESSION_RULES_MAX} rules` })
  if (entries.length > 0 && profile.search !== undefined)
    issues.push({ pointer: at, message: "a search is compared by the rate it held: drop regression" })
  return entries.flatMap((entry, index) => {
    const pointer = `${at}/${index}`
    const refuse = (message: string) => {
      issues.push({ pointer, message })
      return []
    }
    const metric: (typeof REGRESSION_METRICS)[RegressionMetric] = REGRESSION_METRICS[entry.metric]
    const allowed = "scope" in metric ? metric.scope : undefined
    const given = (["operations", "workflows"] as const).filter((kind) => entry[kind] !== undefined)
    const [kind] = given
    if (given.length > 1 || (kind !== undefined && kind !== allowed?.kind))
      return refuse(
        allowed === undefined
          ? `${entry.metric} is compared for the whole run only: drop ${given.join(" and ")}`
          : `${entry.metric} takes ${allowed.kind}, not ${given.filter((one) => one !== allowed.kind).join(" and ")}`,
      )
    const names = kind === undefined ? undefined : entry[kind]
    const stats: ReadonlyArray<string> = names === undefined ? metric.stats : (allowed?.stats ?? [])
    if (stats.length === 0) return refuse(`${entry.metric} needs ${allowed?.kind}, e.g. ${allowed?.kind}: [checkout]`)
    if (!stats.includes(entry.stat))
      return refuse(`stat of ${entry.metric}${kind === undefined ? "" : ` by ${kind}`} is ${stats.join(", ")}`)
    const known = kind === undefined ? [] : scope[kind]
    const unknown = (names ?? []).filter((name) => !known.includes(name))
    if (unknown.length > 0)
      return refuse(`no such ${kind}: ${unknown.join(", ")}; the document has ${known.join(", ")}`)
    const steps = {
      first_event: scope.streamOperations,
      first_text: scope.streamOperations,
      tpot: scope.streamOperations,
      turn: scope.voiceOperations,
      reply: scope.wsReplyOperations && [...scope.wsReplyOperations, ...(scope.streamReplyOperations ?? [])],
    }
    const { metric: name } = entry
    if (name in steps && steps[name as keyof typeof steps]?.length === 0)
      return refuse(`no step of the load has ${name}: the rule would never apply`)
    const max = parseAllowance(entry.max, metric.unit)
    if (max === undefined)
      return refuse(
        `max is ${metric.unit === "ms" ? "15% or 200ms" : metric.unit === "per_s" ? "5% or 5/s" : "1% (points of the error share)"}`,
      )
    return [{ metric: name, stat: entry.stat, max, ...(names === undefined ? {} : { names }) }]
  })
}

/** The release gate's limits: shares written with % or below 1, the defaults when left out. */
function parseGateKey(
  gate: NonNullable<ProfileEntry["gate"]>,
  at: string,
  profile: MutableProfile,
  scope: Scope,
  issues: StopIssue[],
): void {
  const limits = gate === true ? {} : gate
  // As with --gate-errors: `1%` or a share such as 0.01.
  const share = (value: unknown, max: number) => (ambiguousShare(value) ? undefined : parseShare(value, max))
  const errors = limits.errors === undefined ? DEFAULT_GATE.maxErrorRatio : share(limits.errors, 1)
  const p95 = limits.p95 === undefined ? DEFAULT_GATE.maxP95Regression : share(limits.p95, 10)
  if (errors === undefined)
    issues.push({
      pointer: `${at}/gate/errors`,
      message: "gate.errors is a share from 0% to 100%, written with % (1%) or as a share below 1 (0.01)",
    })
  if (p95 === undefined)
    issues.push({
      pointer: `${at}/gate/p95`,
      message: "gate.p95 is a share from 0% to 1000%, written with % (20%) or as a share below 1 (0.2)",
    })
  const regression = parseRegression(limits.regression ?? [], `${at}/gate/regression`, profile, scope, issues)
  if (errors !== undefined && p95 !== undefined)
    profile.gate = { maxErrorRatio: errors, maxP95Regression: p95, ...(regression.length === 0 ? {} : { regression }) }
}

/** One decoded profile's fields, checked; problems go to `issues`. */
function parseProfileEntry(
  name: string,
  entry: ProfileEntry,
  scope: Scope,
  at: string,
  issues: StopIssue[],
): RunProfile {
  const profile: MutableProfile = { name }
  const bare = (["duration", "rampUp", "warmup"] as const).filter(
    (key) => entry[key] !== undefined && isBareDuration(entry[key]),
  )
  if (bare.length > 0) profile.bareDurations = bare
  parseScheduleKeys(entry, at, profile, issues)
  parseVUKeys(entry, at, profile, issues)
  if (entry.warmup !== undefined) {
    const parsed = parseDurationSeconds(entry.warmup)
    if (Result.isFailure(parsed)) issues.push({ pointer: `${at}/warmup`, message: parsed.failure })
    else profile.warmupSeconds = parsed.success
  }
  parseEndKeys(entry, at, profile, issues)
  parseRequestKeys(entry, scope, at, profile, issues)
  if (entry.schedules !== undefined) parseSchedules(entry.schedules, scope, `${at}/schedules`, profile, issues)
  parseSearchKey(entry, at, profile, issues)
  if (entry.pauses !== undefined) {
    const factor = parsePauseFactor(entry.pauses)
    if (Result.isFailure(factor)) issues.push({ pointer: `${at}/pauses`, message: factor.failure })
    else profile.pauseFactor = factor.success
  }
  if (entry.seed !== undefined) {
    const seed = parseSeed(String(entry.seed))
    if (Result.isFailure(seed)) issues.push({ pointer: `${at}/seed`, message: seed.failure })
    else profile.seed = seed.success
  }
  if (entry.machines !== undefined) {
    const machines = parseMachines(entry.machines)
    if (Result.isFailure(machines)) issues.push({ pointer: `${at}/machines`, message: machines.failure })
    else profile.machines = machines.success
  }
  if (entry.stop !== undefined) {
    if (entry.stop === "none") profile.stop = "none"
    else {
      const parsed = parseStopBlock(entry.stop, scope, `${at}/stop`)
      if (Result.isFailure(parsed)) issues.push(...parsed.failure)
      else profile.stop = parsed.success
    }
  }
  if (entry.gate !== undefined) parseGateKey(entry.gate, at, profile, scope, issues)
  if (entry.view !== undefined) {
    const { percentiles, unit = "auto", columns = VIEW_COLUMNS } = entry.view
    const parsed = percentiles === undefined ? Result.succeed(DEFAULT_PERCENTILES) : parsePercentiles(percentiles)
    if (Result.isFailure(parsed)) issues.push({ pointer: `${at}/view/percentiles`, message: parsed.failure })
    else profile.view = { percentiles: parsed.success, unit, columns }
  }
  if (entry.tags !== undefined) {
    const parsed = parseTags(entry.tags)
    if (Result.isFailure(parsed)) issues.push({ pointer: `${at}/tags`, message: parsed.failure })
    else if (parsed.success.length > 0) profile.tags = parsed.success
  }
  return profile
}

/** Validate `x-capacitylab-load.runs` against the document's workflows and operations. */
export function parseRunProfiles(
  raw: unknown,
  scope: Scope,
  basePointer: string,
): Result.Result<Readonly<Record<string, RunProfile>>, readonly StopIssue[]> {
  if (!Predicate.isObject(raw)) {
    return Result.fail([
      {
        pointer: basePointer,
        message: "runs is a map of profile names to profiles, e.g. release: {rps: 30, duration: 10m}",
      },
    ])
  }
  const entries = Object.entries(raw)
  const issues: StopIssue[] = []
  if (entries.length === 0 || entries.length > MAX_PROFILES)
    issues.push({ pointer: basePointer, message: `runs declares 1 to ${MAX_PROFILES} profiles` })
  const profiles: Record<string, RunProfile> = {}
  for (const [name, value] of entries) {
    const at = `${basePointer}/${name}`
    if (!NAME.test(name)) {
      issues.push({ pointer: at, message: "A profile name has 1 to 40 letters, digits, _ and -" })
      continue
    }
    const decoded = decodeProfile(value)
    if (Result.isFailure(decoded)) {
      issues.push({
        pointer: at,
        message: `Invalid profile: ${String(decoded.failure.message ?? decoded.failure).slice(0, ERROR_SNIPPET_CHARS)}`,
      })
      continue
    }
    profiles[name] = parseProfileEntry(name, decoded.success, scope, at, issues)
  }
  return issues.length > 0 ? Result.fail(issues) : Result.succeed(profiles)
}

/**
 * What a profile loads the generator engine's machine with at its peak, and how long the engine finishes iterations
 * after its schedule: the service's own computation (`admitPlan`) over the compiled plan
 * (`profileEngineOf` in spec.ts). It sizes the machine and lengthens the minutes of the price.
 */
export type SearchEngine = Readonly<{
  load: EngineLoad
  drainS: number
  machines: number
  sizing?: Sizing
  /** The engine's capacity is not measured yet: the number of machines is an estimate. */
  estimated?: boolean
}>

/**
 * Approximate price of a profile: the generator machine's minutes (the run's length with its ramp-up,
 * plus `overheadSeconds` for setup and teardown, rounded up) times the machine's rate: 1 credit a minute for
 * performance-1x, 2 for 2x, 4 for 4x (`engineCpus`, the service's table; the price the service charges is the
 * authoritative one). With `engine` (the compiled plan's load and drain) the machine follows the engine's peak load
 * (requests per iteration, new connections, sessions) and the minutes add the engine's drain, as the service prices
 * it. Without it (the plan did not compile) the estimate counts one request per iteration of the peak rate, shared
 * connections, no sessions and no drain.
 */
export function profileCredits(
  profile: RunProfile,
  nominalRate: number,
  modelRampUpSeconds = 0,
  overheadSeconds = 0,
  /** Shares of the plan per region for a run from several regions: each region pays its own machine. */
  shares: ReadonlyArray<number> = [1],
  /** The compiled plan's engine load and drain (`profileEngineOf`). */
  engine?: SearchEngine,
): number {
  const closed =
    profile.userStages !== undefined ||
    profile.budget !== undefined ||
    profile.users !== undefined ||
    profile.maxRate !== undefined ||
    profile.rampUpSeconds !== undefined
  // Each workflow after another is paid for as if it waited to the last second.
  const endOf = (id: string): number => {
    const own = profile.schedules?.[id]
    if (own === undefined) return scheduleSecondsOf(profile, modelRampUpSeconds)
    const before = own.after === undefined ? 0 : endOf(own.after.workflow) + own.after.maxWaitSeconds
    return before + (own.startAfterSeconds ?? 0) + scheduleSecondsOf(own, modelRampUpSeconds)
  }
  const seconds = Math.max(
    profile.search === undefined ? scheduleSecondsOf(profile, modelRampUpSeconds) : searchSeconds(profile.search),
    ...Object.keys(profile.schedules ?? {}).map(endOf),
  )
  const rate = Math.ceil(
    closed
      ? (profile.maxRate ?? nominalRate)
      : profile.search !== undefined
        ? profile.search.toRps
        : profile.stages !== undefined
          ? Math.max(profile.startRps ?? 0, ...profile.stages.flatMap((stage) => [stage.fromRps ?? 0, stage.targetRps]))
          : (profile.requestsPerSecond ?? profile.rps ?? nominalRate),
  )
  const minutes = Math.ceil(((profile.warmupSeconds ?? 0) + seconds + overheadSeconds + (engine?.drainS ?? 0)) / 60)
  const load: EngineLoad = engine?.load ?? { perIterationRate: 0, requestRate: rate, sessions: 0 }
  const cpus = (share: number): number => sizeFor(shareOf(load, share), engine?.sizing ?? { engine: "go" })
  // A load over one machine splits into equal machines of one region, each with the whole `load`.
  return shares.reduce((total, share) => total + Math.max(1, minutes * cpus(share)), 0) * (engine?.machines ?? 1)
}

/** How long a schedule is, from its own start. */
function scheduleSecondsOf(own: OwnSchedule, modelRampUpSeconds: number): number {
  const stages = own.userStages ?? own.stages
  if (stages !== undefined) return stages.reduce((total, stage) => total + stage.durationSeconds, 0)
  if (own.budget !== undefined) return own.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS
  const people = own.users !== undefined || own.maxRate !== undefined || own.rampUpSeconds !== undefined
  return (people ? (own.rampUpSeconds ?? modelRampUpSeconds) : 0) + (own.durationSeconds ?? DEFAULT_DURATION_SECONDS)
}

export const spanOf = (seconds: number) =>
  [
    [Math.floor(seconds / 3600), "h"],
    [Math.floor(seconds / 60) % 60, "m"],
    [seconds % 60, "s"],
  ]
    .flatMap(([amount, unit]) => (amount === 0 ? [] : [`${amount}${unit}`]))
    .join("")

/** The stages as they run and their total length; a shape is one item. */
function describeStages(stages: readonly StageSpec[], startRps: number | undefined): string {
  const total = stages.reduce((sum, stage) => sum + stage.durationSeconds, 0)
  const shape = stages[0]?.shape
  if (shape !== undefined) {
    const peak = Math.max(...stages.flatMap((stage) => [stage.fromRps ?? 0, stage.targetRps]))
    return `shape ${shape} up to ${peak} it/s, ${spanOf(total)} in ${stages.length} pieces`
  }
  const list = stages.map((stage) => stageLabel(stage, (seconds) => `${seconds}s`))
  return `stages ${startRps === undefined ? "" : `from ${startRps} `}${list.join(",")}${stages.length === 1 ? "" : ` (${stages.length} stages, ${spanOf(total)})`}`
}

/** A schedule in words: its rates or users, its end and its start. */
function scheduleParts(profile: OwnSchedule): string[] {
  const parts: string[] = []
  if (profile.stages !== undefined) parts.push(describeStages(profile.stages, profile.startRps))
  if (profile.users !== undefined) parts.push(`${profile.users} users`)
  if (profile.userStages !== undefined)
    parts.push(`users ${profile.userStages.map((stage) => stageLabel(stage, (seconds) => `${seconds}s`)).join(",")}`)
  if (profile.budget !== undefined)
    parts.push(
      `${"total" in profile.budget ? `${profile.budget.total} iterations` : `${profile.budget.perUser} iterations each`} in at most ${profile.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS}s`,
    )
  if (profile.maxRate !== undefined) parts.push(`at most ${profile.maxRate} it/s`)
  if (profile.rampUpSeconds !== undefined) parts.push(`ramp-up ${profile.rampUpSeconds}s`)
  if (profile.rps !== undefined) parts.push(`${profile.rps} it/s`)
  if (profile.durationSeconds !== undefined) parts.push(`for ${profile.durationSeconds}s`)
  if (profile.hardDrainSeconds !== undefined) parts.push(`cut ${profile.hardDrainSeconds}s after the schedule`)
  if (profile.onBusy === "skip") parts.push("skips a start without a free slot")
  if (profile.after !== undefined)
    parts.push(`after ${profile.after.workflow} (waits at most ${spanOf(profile.after.maxWaitSeconds)})`)
  if (profile.startAfterSeconds !== undefined) parts.push(`starts after ${profile.startAfterSeconds}s`)
  return parts
}

/** One line per profile for `check` and the run header, with its approximate price (the machine's minutes). */
export function describeProfile(
  profile: RunProfile,
  nominalRate: number,
  modelRampUpSeconds = 0,
  overheadSeconds = 0,
  shares?: ReadonlyArray<number>,
  engine?: SearchEngine,
): string {
  const parts: string[] = []
  if (profile.search !== undefined) parts.push(`search ${describeSearch(profile.search)}`)
  parts.push(...scheduleParts(profile))
  if (profile.requestsPerSecond !== undefined) parts.push(`${profile.requestsPerSecond} requests/s`)
  if (profile.unit !== undefined) parts.push("the rates are requests/s")
  if (profile.warmupSeconds !== undefined) parts.push(`after a ${profile.warmupSeconds}s warm-up`)
  for (const [id, own] of Object.entries(profile.schedules ?? {})) parts.push(`${id}: ${scheduleParts(own).join(", ")}`)
  if (profile.maxVUs !== undefined) parts.push(`maxVUs ${profile.maxVUs}`)
  if (profile.pauseFactor !== undefined) parts.push(`pauses x${profile.pauseFactor}`)
  if (profile.seed !== undefined) parts.push(`seed ${profile.seed}`)
  if (profile.stop === "none") parts.push("no stop conditions")
  else if (profile.stop !== undefined)
    parts.push(
      `own stop (${profile.stop.conditions.length} condition${profile.stop.conditions.length === 1 ? "" : "s"})`,
    )
  if (profile.gate !== undefined)
    parts.push(
      `gate ${profile.gate.maxErrorRatio === 0 ? "no errors" : `errors<${+(profile.gate.maxErrorRatio * 100).toFixed(2)}%`} p95<+${+(profile.gate.maxP95Regression * 100).toFixed(2)}%${profile.gate.regression === undefined ? "" : ` and ${profile.gate.regression.length} regression rule${profile.gate.regression.length === 1 ? "" : "s"}`}`,
    )
  if (profile.tags !== undefined) parts.push(`tags ${profile.tags.join(", ")}`)
  const credits = profileCredits(profile, nominalRate, modelRampUpSeconds, overheadSeconds, shares, engine)
  parts.push(
    `≈ ${credits} credit${credits === 1 ? "" : "s"}${shares !== undefined && shares.length > 1 ? ` over ${shares.length} regions` : engine !== undefined && engine.machines > 1 ? ` on ${engine.machines} machines${engine.estimated ? " (their capacity is an estimate)" : ""}` : ""}`,
  )
  return parts.join(", ")
}
