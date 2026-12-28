import type { ApdexTarget } from "../shared/analysis/apdex.js"
import { apdexTarget } from "./apdex.js"
import type { Samples } from "../shared/program/samples.js"
import { planSamples } from "./raw-samples.js"
import { previewRefusal } from "./preview.js"
import { roleEntries, setupEntries, teardownEntries, withRoles } from "../shared/plan-roles.js"
import type { SetupRow } from "./contracts/setup-rows.js"
import { orderedSetups, setupSources } from "./contracts/workload.js"
import { createHash } from "node:crypto"
import { rowRefusal } from "./repeats.js"
import { cacheRefusal, cookieRefusal } from "./contracts/cookie-refusal.js"
import { clientCertificateRefusal, proxySourceRefusal, userStateRefusal } from "./contracts/step-effects.js"
import { captureRefusal } from "./contracts/capture-files.js"
import { deliveryRefusal } from "./contracts/deliveries.js"
import { helperRefusal } from "./contracts/helpers.js"
import { storeRefusal } from "./contracts/stores.js"
import { readyRefusal } from "./arazzo/ready-setting.js"
import type { Ready } from "../shared/program/ready.js"
import { declareLabels, observationRefusal } from "./contracts/step-observations.js"
import { parsePause, type Pause, withPauses } from "./pause.js"
import { slotSecrets } from "../shared/program/http-settings.js"
import { networkIssue } from "./network.js"
import { type HostRules, mergeHosts } from "../shared/program/network-settings.js"
import type { PauseShape } from "../shared/program/client.js"
import { Predicate, Result, Schema } from "effect"
import { protobufColumnRefusals } from "./protobuf-ranges.js"
import { MOVES_MAX } from "../shared/analysis/summary.js"
import {
  CAPACITYLAB_LOAD_RUN_CORRELATION_HEADER,
  EXTERNAL_HTTP_COMPILER_VERSION,
  EXTERNAL_HTTP_TRACE_CONTEXT,
  TARGET_TELEMETRY_CORRELATION_PROFILE,
  MAX_NOMINAL_RATE,
  MAX_RUN_VUS,
} from "./contracts/index.js"
import { openPhases, shareByWeight, splitCounts, splitByWeight } from "../shared/open-plan.js"
import {
  metricLimits,
  ADAPTIVE_HOLD_MIN_SECONDS,
  ADAPTIVE_HOLD_SHORTEST_SECONDS,
  LOAD_PLAN_SCHEMA,
  LoadPlan,
  type PlanWorkflow,
} from "../shared/load-plan.js"
import { planReceiversOf, telemetrySecretsOf, type TelemetrySpec } from "./telemetry.js"
import { planSearchOf, roomSearchOf, searchFromRefusal, searchSeconds, type SearchSpec, type Slo } from "./search.js"
import { maxStreamTimeoutSeconds } from "../shared/analysis/streams.js"
import { roomJudged } from "../shared/analysis/verdict.js"
import { emptyPartRefusal } from "../shared/segments.js"
import { admitPlan } from "../shared/admission.js"
import { CAPACITY_ESTIMATED } from "../shared/generator-size.js"
import {
  CLOUD_ENGINE,
  ENGINES,
  capabilityRefusal,
  readsUser,
  requirementsOf,
  type EngineId,
} from "../shared/requirements.js"
import { openInFlightOf, schedulesEnd } from "../shared/engine-load.js"
import { gatherRefusal } from "../shared/gather.js"
import { requestCapRefusal } from "../shared/request-cap.js"
import { targetPoolRefusal } from "../shared/target-urls.js"
import { allNodes } from "../shared/workflow-nodes.js"
import type { ProgramNode } from "../shared/load-plan.js"
import type { ParsedLoadFolder } from "./folder.js"
import type { OwnSchedule, RunProfile } from "./profiles.js"
import {
  DEFAULT_STOP_WINDOW_SECONDS,
  STOP_WINDOW_SECONDS,
  measuresReplies,
  stopScopeOf,
  stopScopeRefusals,
  type StopConditions,
  type StopPercentile,
  type StopWhen,
} from "./stop.js"
import { sumLimit } from "./stop-limits.js"
import { withSlices } from "./stop-slices.js"
import { collectSecrets, resolveTargetBaseUrls, splitBalance, withBalancedTargets, withProxies } from "./spec-target.js"
import type { WirePlan } from "./arazzo/wire-step.js"
import { modelRate, parseThink } from "./spec-parse.js"
import { parseDurationSeconds } from "./duration.js"
import { parseDurationRange } from "./client.js"
import { stageStarts } from "./schedule-forms.js"
import { inIterations, meanRate, mixAverage, type RequestLoad } from "./request-rate.js"
export { modelRate, modelRampUpSeconds, parseThink } from "./spec-parse.js"
export { parseDurationSeconds } from "./duration.js"
export { parseStages } from "./schedule-forms.js"

export { parseStopWhen, type StopConditions, type StopWhen } from "./stop.js"

export type StageSpec = Readonly<{
  /** Target total RPS at the end of this stage (split across workflows by x-capacitylab-load.mix). */
  targetRps: number
  /** Duration of this stage in whole seconds. */
  durationSeconds: number
  /** `false`: the stage runs and is paid for, but stays out of the run's totals, its SLO and the gate. */
  measure?: false
  /** The rate this stage starts at (`=400:2m` starts and stays at 400); default: where the one before ended. */
  fromRps?: number
  /** The named shape this stage is a piece of (`shape: {bell: …}`): the report shows them as one row. */
  shape?: string
  /** Exactly this many iterations over the stage; `targetRps` is then their average rate. */
  count?: number
  /** `size` iterations at once at the start of the stage and then every `everySeconds`. */
  burst?: Readonly<{ size: number; everySeconds?: number }>
}>

/** What the debug journal keeps of a request: its headers, or its bodies too. */
export type DebugMode = "headers" | "full"

export type CompileSpecOptions = Readonly<{
  /** Single/default target origin, e.g. https://shop.example.com. */
  target?: string
  /** Named target origins matching Arazzo sourceDescriptions[].name, e.g. { auth: "https://auth.example.com", api: "https://api.example.com" }. */
  targets?: Readonly<Record<string, string>>
  smoke?: boolean
  /** Total RPS across all workflows (defaults to x-capacitylab-load.model.nominalRate). */
  rps?: number
  /** Duration in seconds for constant-rate runs (defaults to 30s). */
  durationSeconds?: number
  /** Optional multi-stage schedule (overrides rps/duration). */
  stages?: readonly StageSpec[]
  /** Starting RPS for multi-stage runs (defaults to first stage's targetRps). */
  startRps?: number
  /** Maximum total VUs across all scenarios (default: each workflow gets what its rate, pauses and holds need). */
  maxVUs?: number
  /** The load in requests/s instead of `rps`, or stages whose rates count requests; `inIterations` turns it into rates. */
  requestsPerSecond?: number
  unit?: "requests"
  requestsPerIteration?: Readonly<Record<string, number>>
  /** The load was written in requests: how many an iteration of each workflow sends on average. */
  requestAverages?: Readonly<Record<string, number>>
  /** Closed model: concurrent users (defaults to x-capacitylab-load.model.users). */
  users?: number
  /** Closed model: the iterations/s ceiling across all users (defaults to model.maxRate). */
  maxRate?: number
  /** Closed model: seconds to start all users linearly (defaults to model.rampUp, else 0). */
  rampUpSeconds?: number
  /** Closed model: the users by stages (`targetRps` of a stage counts users); replaces users, rampUp and the duration. */
  userStages?: readonly StageSpec[]
  /** Closed model: seconds an extra user's iteration may still take before it is cut (default 30). */
  rampDownGraceSeconds?: number
  /** Closed model: the run ends after this many iterations, of all users or of each, at the latest by `maxDurationSeconds`. */
  budget?: IterationBudget
  maxDurationSeconds?: number
  /** Seconds after the schedule when the iterations still running are cut (`drain`); absent: they are waited for. */
  hardDrainSeconds?: number
  /** Open model: a start without a free slot waits (default) or is skipped. */
  onBusy?: "wait" | "skip"
  /** Exactly this many iterations of either model (`--iterations`); the duration is then the longest it may take. */
  iterations?: number
  /** Seconds of warm-up before the schedule, at its starting rate (`--warmup`): outside the totals, SLO and gate. */
  warmupSeconds?: number
  /** Workflows with a schedule of their own; the others share the run's by weight. */
  schedules?: Readonly<Record<string, OwnSchedule>>
  /** The engine the plan is for: what only a report shows goes to the engine that takes it. */
  engine?: EngineId
  /** Every pause of the scenario times this (`--pauses`), 0 for none; default 1. */
  pauseFactor?: number
  /** What every random choice of the run comes from (`--seed`); default: the run id. */
  seed?: string
  /** One pass with a journal of every request (`--debug`): needs `smoke`. */
  debug?: DebugMode
  insecureSkipTLSVerify?: boolean
  /** Address overrides of `--resolve`: stronger than `x-capacitylab-load.hosts`. */
  hosts?: HostRules
  /** Close each hold as soon as its verdict is clear (`--adaptive-hold`): the plan's `adaptiveHold`. */
  adaptiveHold?: boolean
  /** A capacity search instead of a schedule (`--search` or a search profile): the plan's `search` and `adaptiveHold`. */
  search?: SearchSpec
  /** The SLO a search judges each stage by (`--slo`); default x-capacitylab-load.slo. */
  slo?: Slo
  /** Stop the run when the target breaks these conditions (`--stop-when`); `slo` uses x-capacitylab-load.slo. */
  stopWhen?: StopWhen
  /** Seconds of a stage (or of the run) observed before its stop conditions are judged (default 20). */
  stopWindowSeconds?: number
  /** A run profile's own stop block (`x-capacitylab-load.runs.<name>.stop`); `none` disables. `stopWhen` wins. */
  profileStop?: StopConditions | "none"
  /** The file of details (`--detail`); default `x-capacitylab-load.detail`. */
  detail?: boolean
  /** The file of raw requests (`--samples…`); default `x-capacitylab-load.samples`. */
  samples?: Samples
  /** Live OTLP export (`--otel` from the environment); default `x-capacitylab-load.telemetry`. */
  telemetry?: TelemetrySpec
}>

/** Stop conditions as compiled into the spec: `--stop-when` replaces the document's `stop` block. */
function resolveStopConditions(
  folder: ParsedLoadFolder,
  options: CompileSpecOptions,
): Result.Result<StopConditions | undefined, string> {
  const documentStop = options.profileStop === "none" ? undefined : (options.profileStop ?? folder.stop)
  const windowSeconds = options.stopWindowSeconds ?? documentStop?.windowSeconds ?? DEFAULT_STOP_WINDOW_SECONDS
  if (
    !Number.isSafeInteger(windowSeconds) ||
    windowSeconds < STOP_WINDOW_SECONDS.minimum ||
    windowSeconds > STOP_WINDOW_SECONDS.maximum
  ) {
    return Result.fail(`--stop-window must be between 5s and 1h, got ${String(windowSeconds)}s`)
  }
  const when = options.stopWhen
  if (when === undefined) {
    return Result.succeed(documentStop ? { ...documentStop, windowSeconds } : undefined)
  }
  if (when.kind === "none") return Result.succeed(undefined)
  if (when.kind === "conditions") {
    return Result.succeed({ windowSeconds, conditions: [{ label: "all requests", ...when.condition }] })
  }
  return sloStopConditions(folder.workload, windowSeconds)
}

/** Why the SLO's `errorRatio: 0` cannot be judged: no sample proves exactly zero errors (#772). */
export function sloErrorRatioRefusal(workload: ParsedLoadFolder["workload"]): string | undefined {
  const part = workload.slo?.aggregate ?? workload.slo?.default
  return part?.errorRatio === 0
    ? "x-capacitylab-load.slo has errorRatio: 0, and no run can prove exactly zero errors. Name the share you accept, e.g. errorRatio: 0.01"
    : undefined
}

/** `--stop-when slo`: the document's aggregate (or default) SLO as one stop condition. */
function sloStopConditions(
  workload: ParsedLoadFolder["workload"],
  windowSeconds: number,
): Result.Result<StopConditions, string> {
  const refused = sloErrorRatioRefusal(workload)
  if (refused !== undefined) return Result.fail(`--stop-when slo: ${refused}`)
  const part = workload.slo?.aggregate ?? workload.slo?.default
  const latency = part?.latency
  // `errorRatio: 1` reaches the engine: it turns the default limit of errors off.
  const errorRatio = part?.errorRatio
  if (latency === undefined && (errorRatio === undefined || errorRatio === 1)) {
    return Result.fail(
      "--stop-when slo needs x-capacitylab-load.slo.aggregate or slo.default with a latency or an error ratio between 0 and 1",
    )
  }
  return Result.succeed({
    windowSeconds,
    conditions: [
      {
        label: "SLO",
        bounds:
          latency === undefined
            ? []
            : [
                {
                  metric: "latency",
                  percentile: Number(latency.percentile.slice(1)) as StopPercentile,
                  maxMs: latency.maxMs,
                },
              ],
        ...(errorRatio !== undefined ? { errorRatio } : {}),
      },
    ],
  })
}

/**
 * The SLO a capacity search judges every stage by, as the plan's stop conditions over all requests: `--slo`, else the
 * document's aggregate (or default) SLO. The engine refuses a search without one.
 */
export function searchStopConditions(
  workload: ParsedLoadFolder["workload"],
  slo?: Slo,
): Result.Result<StopConditions, string> {
  if (slo !== undefined)
    return Result.succeed({ windowSeconds: DEFAULT_STOP_WINDOW_SECONDS, conditions: [{ label: "SLO", ...slo }] })
  const fromDocument = sloStopConditions(workload, DEFAULT_STOP_WINDOW_SECONDS)
  return Result.isSuccess(fromDocument)
    ? fromDocument
    : Result.fail(
        'A capacity search judges every stage by an SLO: pass --slo "p95<800ms,errors<1%" or declare x-capacitylab-load.slo.aggregate (or slo.default) with a latency or an error ratio between 0 and 1',
      )
}

/** What a search cannot run with, its SLO, and a first stage that gets enough iterations to be judged. */
function resolveSearch(
  folder: ParsedLoadFolder,
  options: CompileSpecOptions,
  search: SearchSpec,
  smoke: boolean,
): Result.Result<StopConditions, string> {
  if (smoke) return Result.fail("--smoke runs one iteration of every workflow: drop --search")
  const closedOptions = (["users", "maxRate", "rampUpSeconds"] as const).filter((key) => options[key] !== undefined)
  if (folder.workload.model.kind !== "open" || closedOptions.length > 0)
    return Result.fail(
      `A capacity search needs the open model (a rate)${closedOptions.length > 0 ? `: drop ${closedOptions.map((key) => (key === "rampUpSeconds" ? "rampUp" : key)).join(", ")} (users and a rate ceiling are the closed model)` : "; the closed model runs users for --duration"}`,
    )
  if (
    options.rps !== undefined ||
    options.durationSeconds !== undefined ||
    options.stages !== undefined ||
    options.startRps !== undefined
  )
    return Result.fail("A capacity search finds the rate itself: drop --rps, --duration, --stages and --start-rps")
  if (options.stopWhen !== undefined || options.stopWindowSeconds !== undefined)
    return Result.fail(
      "A capacity search judges each stage by its SLO instead of stop windows: use --slo instead of --stop-when and --stop-window",
    )
  if (options.warmupSeconds !== undefined)
    return Result.fail(
      "A capacity search has no warm-up: it judges every stage. Drop warmup, or warm the target with a run before the search",
    )
  const stop = searchStopConditions(folder.workload, options.slo)
  if (Result.isFailure(stop)) return stop
  const sum = stop.success.conditions.map(sumLimit).find((limit) => limit !== undefined)
  if (sum !== undefined)
    return Result.fail(
      `A capacity search cannot judge \`${sum}\`: its stages differ in load and length. Limit a percentile, avg, max or a share`,
    )
  if (search.unit === "rooms") {
    const refused = roomSearchRefusal(folder, stop.success)
    return refused === undefined ? stop : Result.fail(refused)
  }
  const refused = searchFromRefusal(
    search,
    stop.success,
    streamTimeoutSecondsFor(stop.success.conditions, folder.workload),
  )
  return refused === undefined ? stop : Result.fail(refused)
}

/** A search of rooms names its level as the scenario names the room workflow's unit (`x-capacitylab-load.units`). */
function roomSearchUnitsOf(folder: ParsedLoadFolder, search: SearchSpec): { units?: { one: string; many: string } } {
  if (search.unit !== "rooms") return {}
  const bo = folder.workload.businessOperations.find((candidate) => folder.workload.rooms?.[candidate.id] !== undefined)
  const pace = roomStartEveryOf(folder)
  return {
    ...(bo === undefined ? {} : { units: { one: bo.unit.one, many: bo.unit.many } }),
    ...(pace === undefined ? {} : { roomStartEveryMs: pace }),
  }
}

/** Rooms of a search start at the scenario's rate (`model.nominalRate`), at most one a second (room-search). */
function roomStartEveryOf(folder: ParsedLoadFolder): number | undefined {
  const model = folder.workload.model
  if (model.kind !== "open" || !(model.nominalRate > 0)) return undefined
  return Math.min(3_600_000, Math.max(1000, Math.round(1000 / model.nominalRate)))
}

/**
 * What a search of rooms cannot run with (load-rooms, «Check limits rooms in the first release»): its stages judge moves
 * in play, so the SLO is `reply_pXX` and/or `errors` (a latency percentile would judge logins and handshakes, which a
 * search of rooms does not judge), and the room's session must measure replies.
 */
function roomSearchRefusal(folder: ParsedLoadFolder, stop: StopConditions): string | undefined {
  const conditions = stop.conditions
  const metrics = new Set(conditions.flatMap((condition) => condition.bounds.map((bound) => bound.metric)))
  if (metrics.has("latency"))
    return 'A search of rooms does not judge seating latency (logins, handshakes): use reply_pXX and/or errors instead of pXX, e.g. --slo "reply_p95<800ms,errors<5%"'
  if ((["first_event", "first_text", "first_tool", "tpot"] as const).some((metric) => metrics.has(metric)))
    return 'A search of rooms does not judge streaming first_event/first_text/first_tool/tpot: use reply_pXX and/or errors instead, e.g. --slo "reply_p95<800ms,errors<5%"'
  if (metrics.has("turn"))
    return 'A search of rooms does not judge voice turn latency: use reply_pXX and/or errors instead, e.g. --slo "reply_p95<800ms,errors<5%"'
  if (conditions.some((condition) => metricLimits(condition).length > 0))
    return 'A search of rooms judges only reply_pXX and errors, e.g. --slo "reply_p95<800ms,errors<5%"'
  if (conditions.some((condition) => condition.limits !== undefined))
    return 'A search of rooms does not judge checks: use reply_pXX and/or errors instead, e.g. --slo "reply_p95<800ms,errors<5%"'
  if (!conditions.some(roomJudged))
    return 'A search of rooms judges every stage by the replies to moves or by errors: pass --slo "reply_p95<800ms,errors<5%" or declare it in x-capacitylab-load.slo'
  const workflows = folder.workload.businessOperations.filter((bo) => folder.workload.rooms?.[bo.id] !== undefined)
  if (!workflows.some((bo) => bo.steps.some(measuresReplies)))
    return "A search of rooms judges the replies to moves: the room's WebSocket step needs an answer with reply or a message with reply or expect"
  return undefined
}

/** Максимальный timeout целевого streaming-шага ( секунд, default 300) для tpot-условий. */
export function streamTimeoutSecondsFor(
  conditions: ReadonlyArray<StopConditions["conditions"][number]> | undefined,
  workload: ParsedLoadFolder["workload"],
): number {
  const steps = workload.businessOperations.flatMap((bo) =>
    bo.steps
      .filter((step) => step.stream !== undefined)
      .map((step) => ({
        workflow: bo.id,
        operation: step.operationId,
        stream: step.stream,
        ...(step.timeoutMilliseconds === undefined ? {} : { timeoutMilliseconds: step.timeoutMilliseconds }),
      })),
  )
  return maxStreamTimeoutSeconds(conditions, steps)
}

/**
 * Why a workflow could not be judged at `from`: its share of the first stage (`from` split by weight, as the engine
 * splits it) gives less than one iteration in hold.max.
 */
export function searchShareRefusal(
  search: SearchSpec,
  workflows: ReadonlyArray<Readonly<{ id: string; weight: number }>>,
): string | undefined {
  const { fromMilli } = planSearchOf(search)
  const sum = workflows.reduce((total, workflow) => total + workflow.weight, 0)
  for (const workflow of workflows) {
    const milli = Math.round((fromMilli * workflow.weight) / sum)
    if (milli * search.holdMaxSeconds < 1000)
      return `search: workflow "${workflow.id}" gets ${milli / 1000} it/s of the first stage (${search.fromRps} it/s split by the mix): less than one iteration in hold.max ${search.holdMaxSeconds}s. Raise from or hold.max`
  }
  return undefined
}

/** Why a search cannot judge the mix: some workflow's share of the first stage is too small. */
function searchMixRefusal(search: SearchSpec, load: readonly PlanWorkflow[]): string | undefined {
  if (search.unit === "rooms") return undefined
  return searchShareRefusal(
    search,
    load.map((workflow) => ({ id: workflow.id, weight: workflow.phases[0]?.rateMilli ?? 0 })),
  )
}

export type WorkflowScheduleSummary = Readonly<{
  id: string
  name: string
  weight: number
  share: number
  peakRps: number
  maxVUs: number
  steps: number
  /** Members of each room (`rooms` of LOAD/); undefined — no room. */
  roomSize?: number
}>

/** The closed model a run was compiled with: its users, rate ceiling, pauses and ramp-up. */
export type IterationBudget = Readonly<{ total: number } | { perUser: number }>
export const DEFAULT_MAX_DURATION_SECONDS = 600
const DEFAULT_RAMP_DOWN_GRACE_SECONDS = 30

export type ClosedRun = Readonly<{
  stages?: ReadonlyArray<Readonly<{ startUsers: number; users: number; durationSeconds: number; measure?: false }>>
  rampDownGraceSeconds?: number
  budget?: IterationBudget
  maxDurationSeconds?: number
  users: number
  maxRate: number
  thinkMinMs: number
  thinkMaxMs: number
  thinkShape?: PauseShape
  /** From start to start of a user's iterations. */
  paceMinMs?: number
  paceMaxMs?: number
  rampUpSeconds: number
}>

export type CompiledExecutionSpec = Readonly<{
  /** План `capacitylab.load-plan/1`: его шлёт облачный прогон. */
  plan: LoadPlan
  /** Present when the run uses the closed model (fixed users under a rate ceiling). */
  closed?: ClosedRun
  /** The document's model, for a smoke run too (absent: open). */
  modelKind?: "open" | "closed"
  /** Compiled stop conditions, absent without --stop-when or for --smoke. */
  stopConditions?: StopConditions
  /** Bounds of Apdex: they judge the summary, the engine has no use for them. */
  apdex?: ApdexTarget
  /** Maps authored secret name -> secret slot (CAPACITYLAB_SECRET_0, ...). */
  secretSlots: Readonly<Record<string, string>>
  /** Tables outside the plan: name → the file on this machine. */
  dataPaths?: Readonly<Record<string, string>>
  /** An environment's names for the secrets: authored name -> the name its value is looked up under. */
  secretAliases?: Readonly<Record<string, string>>
  workflows: readonly WorkflowScheduleSummary[]
  totalDurationSeconds: number
  smoke: boolean
  /** Workflows outside the mix: once before and after the load, and in the background. */
  setup?: string
  teardown?: string
  background?: ReadonlyArray<Readonly<{ id: string; rate: number }>>
}>

/** Duration of a constant-rate or closed-model run when neither the flag nor the profile sets one. */
export const DEFAULT_DURATION_SECONDS = 30
/** Seconds the engine lets running iterations finish after a workflow's schedule ends. */
const GRACEFUL_STOP_SECONDS = 10
/** A closed model's pause between iterations when the document sets none. */
const DEFAULT_THINK = "0ms"

type ParsedWorkload = ParsedLoadFolder["workload"]
type BusinessOperation = ParsedWorkload["businessOperations"][number]
type MixEntry = Readonly<{ bo: BusinessOperation; weight: number }>

/** Operations as harness.js expects them (query parameters folded into the path), and each one's source. */
function buildOperations(workload: ParsedWorkload) {
  const operationSourceById = new Map<string, string>()
  const operations = workload.operations.map((op) => {
    const queryEntries = Object.entries(op.query)
    const path = queryEntries.length > 0 ? `${op.path}?${new URLSearchParams(op.query).toString()}` : op.path
    if (op.source !== undefined) operationSourceById.set(op.id, op.source)
    return {
      id: op.id,
      name: op.name,
      ...(op.source !== undefined ? { deploymentId: op.source } : {}),
      method: op.method,
      path,
      headers: op.headers,
      ...(op.body === undefined ? {} : { body: op.body }),
      ...(op.websocket === true ? { websocket: true as const } : {}),
      ...(op.maxResponseBytes === undefined ? {} : { maxResponseBytes: op.maxResponseBytes }),
      ...(op.graphql === undefined ? {} : { graphql: op.graphql }),
      ...(op.soap === undefined ? {} : { soap: op.soap }),
      ...(op.cloud === undefined ? {} : { cloud: op.cloud }),
      expectedStatuses: op.expectedStatuses,
      responseChecks: op.responseChecks,
      businessRefusals: op.businessRefusals,
    }
  })
  return { operations, operationSourceById }
}

/**
 * The closed model takes users and a rate ceiling; the open model a rate schedule. Flags of the
 * other model are a mistake, not something to ignore.
 */
function resolveClosedRun(
  model: ParsedWorkload["model"],
  options: CompileSpecOptions,
  smoke: boolean,
  workflows: number,
): Result.Result<ClosedRun | undefined, string> {
  const byStages = options.userStages !== undefined || options.budget !== undefined
  if (model.kind === "open" && byStages)
    return Result.fail("Stages of users and a number of iterations by users need x-capacitylab-load.model.kind: closed")
  const closedFlags =
    options.users !== undefined || options.maxRate !== undefined || options.rampUpSeconds !== undefined
  if (model.kind === "open") {
    if (closedFlags) return Result.fail("--users, --max-rate and --ramp-up need x-capacitylab-load.model.kind: closed")
    return Result.succeed(undefined)
  }
  if (smoke) {
    if (closedFlags)
      return Result.fail("--smoke runs one iteration of every workflow: drop --users, --max-rate and --ramp-up")
    return Result.succeed(undefined)
  }
  if (
    options.rps !== undefined ||
    (options.stages !== undefined && options.stages.length > 0) ||
    options.startRps !== undefined
  )
    return Result.fail(
      "The closed model runs users, not a rate: use --users, --max-rate, --ramp-up and --duration instead of --rps, --stages or --start-rps",
    )
  if (options.maxVUs !== undefined)
    return Result.fail("The closed model runs one VU per user: use --users instead of --max-vus")
  return closedRunOf(model, options, workflows)
}

/** The closed run's users, rate ceiling, ramp-up and pauses, from the flags over the document's model. */
function closedRunOf(
  model: Extract<ParsedWorkload["model"], { kind: "closed" }>,
  options: CompileSpecOptions,
  workflows: number,
): Result.Result<ClosedRun, string> {
  const population = populationOf(
    options.iterations === undefined
      ? options
      : {
          users: options.users ?? model.users,
          budget: { total: options.iterations },
          ...(options.durationSeconds === undefined ? {} : { maxDurationSeconds: options.durationSeconds }),
        },
  )
  if (Result.isFailure(population)) return Result.fail(population.failure)
  const users = options.users ?? population.success.peak ?? model.users
  if (!Number.isSafeInteger(users) || users < workflows || users > MAX_RUN_VUS)
    return Result.fail(
      `users must be a whole number from ${workflows} (one per workflow in the mix) to ${MAX_RUN_VUS}, got ${String(users)}`,
    )
  const maxRate = options.maxRate ?? model.maxRate
  if (!Number.isFinite(maxRate) || maxRate <= 0 || maxRate > MAX_NOMINAL_RATE)
    return Result.fail(
      `The rate ceiling must be above 0 and at most ${MAX_NOMINAL_RATE} iterations/s, got ${String(maxRate)}`,
    )
  if (Math.round(maxRate * 1000) < workflows)
    return Result.fail(
      `The rate ceiling ${maxRate} is too low for ${workflows} workflows: give each at least 0.001 iterations/s`,
    )
  let rampUpSeconds = options.rampUpSeconds ?? 0
  if (population.success.run.stages !== undefined) {
    if (rampUpSeconds > 0) return Result.fail("Stages of users have their own ramps: drop rampUp")
  } else if (options.rampUpSeconds === undefined && model.rampUp !== undefined) {
    const parsed = parseDurationSeconds(String(model.rampUp))
    if (Result.isFailure(parsed)) return Result.fail(`x-capacitylab-load.model.rampUp: ${parsed.failure}`)
    rampUpSeconds = parsed.success
  }
  const think: Result.Result<Pause, string> = Predicate.isObject(model.think)
    ? Result.mapError(parsePause(model.think, false), (failure) => `think ${failure}`)
    : parseThink(model.think ?? DEFAULT_THINK)
  if (Result.isFailure(think)) return Result.fail(`x-capacitylab-load.model.${think.failure}`)
  const pace = model.pace === undefined ? undefined : parsePace(model.pace)
  if (pace !== undefined && Result.isFailure(pace)) return Result.fail(`x-capacitylab-load.model.${pace.failure}`)
  const budget = population.success.run.budget
  if (budget !== undefined && "total" in budget && budget.total < users)
    return Result.fail(`${budget.total} iterations are fewer than ${users} users: raise iterations or lower users`)
  if (budget !== undefined && rampUpSeconds >= population.success.run.maxDurationSeconds!)
    return Result.fail("rampUp is shorter than maxDuration")
  return Result.succeed({
    ...population.success.run,
    users,
    maxRate,
    thinkMinMs: think.success.minMs,
    thinkMaxMs: think.success.maxMs,
    ...(think.success.shape === undefined ? {} : { thinkShape: think.success.shape }),
    ...(pace === undefined ? {} : { paceMinMs: pace.success.minMs, paceMaxMs: pace.success.maxMs }),
    rampUpSeconds,
  })
}

/** `pace` of the model: a duration or a range, up to a day. */
function parsePace(raw: string): Result.Result<Readonly<{ minMs: number; maxMs: number }>, string> {
  const range = parseDurationRange(raw, false)
  if (Result.isFailure(range)) return Result.fail(`pace ${range.failure}`)
  return range.success.minMs < 1 || range.success.maxMs > 86_400_000 ? Result.fail("pace is from 1ms to 24h") : range
}

/** The stages of users or the number of iterations, as the options give them; `peak` — the most users of the stages. */
function populationOf(
  options: CompileSpecOptions,
): Result.Result<Readonly<{ peak?: number; run: Partial<ClosedRun> }>, string> {
  const { userStages, budget } = options
  if (options.users === undefined && userStages !== undefined) {
    if (budget !== undefined) return Result.fail("A run has either stages of users or a number of iterations, not both")
    if (options.durationSeconds !== undefined)
      return Result.fail(
        "Stages of users have their own durations: drop the duration, or give a fixed number of users too",
      )
    if ((options.warmupSeconds ?? 0) > 0)
      return Result.fail("Stages of users have no warmup: write it as a stage with measure: false")
    const starts = stageStarts(userStages, options.startRps)
    const stages = userStages.map(({ targetRps, durationSeconds, measure }, index) => ({
      startUsers: starts[index]!,
      users: targetRps,
      durationSeconds,
      ...(measure === undefined ? {} : { measure }),
    }))
    const wrong = stages
      .flatMap((stage) => [stage.startUsers, stage.users])
      .find((n) => !Number.isSafeInteger(n) || n < 0 || n > MAX_RUN_VUS)
    if (wrong !== undefined || userStages.some((stage) => stage.burst !== undefined || stage.count !== undefined))
      return Result.fail(
        `A stage of users has a whole number of users from 0 to ${MAX_RUN_VUS}${wrong === undefined ? "" : `, got ${wrong}`}`,
      )
    const peak = Math.max(...stages.flatMap((stage) => [stage.startUsers, stage.users]))
    return Result.succeed({
      peak,
      run: { stages, rampDownGraceSeconds: options.rampDownGraceSeconds ?? DEFAULT_RAMP_DOWN_GRACE_SECONDS },
    })
  }
  if (budget === undefined) return Result.succeed({ run: {} })
  if (options.durationSeconds !== undefined)
    return Result.fail("A number of iterations ends the run by itself: write maxDuration instead of duration")
  return Result.succeed({
    run: { budget, maxDurationSeconds: options.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS },
  })
}

/** The run's duration from the options, at least 1 s. */
function durationOf(options: CompileSpecOptions): Result.Result<number, string> {
  const durationSeconds = options.durationSeconds ?? DEFAULT_DURATION_SECONDS
  if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 1) {
    return Result.fail(`Duration must be at least 1s, got ${String(durationSeconds)}`)
  }
  return Result.succeed(durationSeconds)
}

type Schedule = Readonly<{ stages: readonly StageSpec[]; startRps: number }>

/** The rate schedule: the closed model's ceiling, one smoke second, the given stages or a constant rate. */
function resolveSchedule(
  model: ParsedWorkload["model"],
  options: CompileSpecOptions,
  smoke: boolean,
  closed: ClosedRun | undefined,
): Result.Result<Schedule, string> {
  if (closed?.stages !== undefined)
    return Result.succeed({
      stages: closed.stages.map(({ durationSeconds, measure }) => ({
        targetRps: closed.maxRate,
        durationSeconds,
        ...(measure === undefined ? {} : { measure }),
      })),
      startRps: closed.maxRate,
    })
  if (closed !== undefined) {
    const duration =
      closed.maxDurationSeconds === undefined
        ? durationOf(options)
        : Result.succeed(closed.maxDurationSeconds - closed.rampUpSeconds)
    if (Result.isFailure(duration)) return Result.fail(duration.failure)
    const rampUp =
      closed.rampUpSeconds > 0 ? [{ targetRps: closed.maxRate, durationSeconds: closed.rampUpSeconds }] : []
    return Result.succeed({
      stages: [...rampUp, { targetRps: closed.maxRate, durationSeconds: duration.success }],
      startRps: closed.maxRate,
    })
  }
  if (smoke) return Result.succeed({ stages: [{ targetRps: 1, durationSeconds: 1 }], startRps: 1 })
  if (options.stages && options.stages.length > 0) {
    return Result.succeed({ stages: options.stages, startRps: stageStarts(options.stages, options.startRps)[0]! })
  }
  const rps = options.rps ?? modelRate(model)
  if (!Number.isFinite(rps) || rps <= 0) {
    return Result.fail(`Total RPS must be positive, got ${String(rps)}`)
  }
  if (options.iterations !== undefined) return countedSchedule(options.iterations, rps, options.durationSeconds)
  const duration = durationOf(options)
  if (Result.isFailure(duration)) return Result.fail(duration.failure)
  return Result.succeed({ stages: [{ targetRps: rps, durationSeconds: duration.success }], startRps: rps })
}

/** `iterations` starts at `rps`: whole seconds, so the rate is the nearest one below it. A shorter duration refuses. */
function countedSchedule(
  iterations: number,
  rps: number,
  longest = DEFAULT_MAX_DURATION_SECONDS,
): Result.Result<Schedule, string> {
  const durationSeconds = Math.max(1, Math.ceil(iterations / rps - 1e-9))
  if (durationSeconds > longest)
    return Result.fail(
      `${iterations} iterations at ${rps}/s take ${durationSeconds}s, longer than ${longest}s: raise --rps or --duration`,
    )
  const rate = iterations / durationSeconds
  return Result.succeed({ stages: [{ targetRps: rate, durationSeconds, count: iterations }], startRps: rate })
}

type ScenarioBase = Readonly<{
  id: string
  deploymentId: string
  operationId: string
  businessOperation: BusinessOperation
  /** Members of each room; undefined — no room. */
  roomSize?: number | undefined
  /** Steps of a user before the first and after the last iteration. */
  userSteps?: Readonly<Partial<Record<"userSetup" | "userTeardown", BusinessOperation>>>
}>

type BuiltScenario = Readonly<{ workflow: PlanWorkflow; peakRps: number }>

/** Workflow плана без расписания: кто он, где его хост и его программа. */
/** The workflow's program in the plan: the operation without the names of its unit. */
function programOf({ unit: _unit, ...program }: BusinessOperation): PlanWorkflow["program"] {
  return program
}

const planBase = (base: ScenarioBase) => ({
  id: base.id,
  deploymentId: base.deploymentId,
  operationId: base.operationId,
  program: programOf(base.businessOperation),
  ...(base.roomSize === undefined ? {} : { room: { size: base.roomSize } }),
  ...Object.fromEntries(
    Object.entries(base.userSteps ?? {}).map(([side, business]) => [side, programOf(business)] as const),
  ),
})

function smokeScenario(base: ScenarioBase): BuiltScenario {
  return {
    workflow: {
      ...planBase(base),
      role: "load",
      arrivals: { kind: "once" },
      phases: [
        {
          id: "smoke",
          startsAfterSeconds: 0,
          durationSeconds: 60,
          startRateMilli: 1000,
          rateMilli: 1000,
        },
      ],
      maxInFlight: base.roomSize ?? 1,
      drainSeconds: GRACEFUL_STOP_SECONDS,
    },
    peakRps: 0,
  }
}

/**
 * A fixed population: this workflow's users run iterations back to back, each after a pause,
 * and the harness holds each iteration until its turn under the workflow's share of the ceiling.
 */
function closedScenario(
  base: ScenarioBase,
  input: Readonly<{
    closed: ClosedRun
    users: number
    maxRateMilli: number
    stages: readonly StageSpec[]
    totalDurationSeconds: number
    warmupSeconds: number
    /** The workflow's own users by stages and its own iterations. */
    population: ClosedRun["stages"]
    total: number | undefined
  }>,
): BuiltScenario {
  const { population, total } = input
  const { closed, users, maxRateMilli, stages, warmupSeconds } = input
  // The users start in the warm-up too: a population still growing is not the load being measured.
  const warmup = warmupSeconds > 0 ? closed.rampUpSeconds + warmupSeconds : 0
  return {
    workflow: {
      ...planBase(base),
      role: "load",
      arrivals: {
        kind: "closed",
        maxRateMilli,
        thinkMinMs: closed.thinkMinMs,
        thinkMaxMs: closed.thinkMaxMs,
        ...(closed.thinkShape === undefined ? {} : { thinkShape: closed.thinkShape }),
        ...(closed.paceMaxMs === undefined ? {} : { paceMinMs: closed.paceMinMs!, paceMaxMs: closed.paceMaxMs }),
        rampUpSeconds: closed.rampUpSeconds,
        holdSeconds:
          population === undefined
            ? warmupSeconds + stages[stages.length - 1]!.durationSeconds
            : input.totalDurationSeconds,
        ...(population === undefined
          ? {}
          : {
              stages: population.map(({ measure: _measure, ...stage }) => stage),
              rampDownGraceSeconds: closed.rampDownGraceSeconds!,
            }),
        ...(closed.budget === undefined
          ? {}
          : {
              iterations: total === undefined ? closed.budget : { total },
              maxDurationSeconds: closed.maxDurationSeconds!,
            }),
      },
      // One phase for the whole measured run: the ceiling is not a target the run must reach.
      phases: openPhases({
        stages:
          population === undefined
            ? [{ targetRps: maxRateMilli / 1000, durationSeconds: input.totalDurationSeconds - warmup }]
            : stages.map((stage) => ({ ...stage, targetRps: maxRateMilli / 1000 })),
        startRps: maxRateMilli / 1000,
        share: 1,
        warmupSeconds: warmup,
      }).phases,
      maxInFlight: users,
      drainSeconds: GRACEFUL_STOP_SECONDS,
    },
    peakRps: maxRateMilli / 1000,
  }
}

function openScenario(
  base: ScenarioBase,
  input: Readonly<{
    schedule: Schedule
    share: number
    warmupSeconds: number
    /** The workflow's share of an explicit `--max-vus`. */
    vus: number | undefined
    /** A search of rooms: the rooms in play at its last stage. */
    roomsTo: number | undefined
    /** The workflow's part of each stage with an exact number of iterations. */
    counts: ReadonlyArray<number | undefined>
  }>,
): BuiltScenario {
  const { phases, peakRps } = openPhases({
    stages: input.schedule.stages,
    startRps: input.schedule.startRps,
    share: input.share,
    warmupSeconds: input.warmupSeconds,
    counts: input.counts,
  })
  const workflow = {
    ...planBase(base),
    role: "load" as const,
    arrivals: { kind: "open" as const },
    phases,
    drainSeconds: GRACEFUL_STOP_SECONDS,
  }
  return { workflow: { ...workflow, maxInFlight: openInFlightOf(workflow, input) }, peakRps }
}

/** `model.arrivals: poisson` spaces every open workflow's ticks at random (from the seed of the run). */
function withIntervals(model: ParsedWorkload["model"], workflows: readonly PlanWorkflow[]): PlanWorkflow[] {
  if (model.kind !== "open" || model.arrivals !== "poisson") return [...workflows]
  return workflows.map((workflow) =>
    workflow.arrivals.kind === "open" ? { ...workflow, arrivals: { kind: "open", intervals: "poisson" } } : workflow,
  )
}

/** `drain` and `onBusy` of the profile, for every workflow with a schedule; its own ones stay. */
function withEnd(
  workflows: readonly PlanWorkflow[],
  options: Pick<CompileSpecOptions, "hardDrainSeconds" | "onBusy">,
): PlanWorkflow[] {
  const { hardDrainSeconds, onBusy } = options
  return workflows.map((workflow) => {
    const { arrivals } = workflow
    if (arrivals.kind === "once") return workflow
    return {
      ...workflow,
      ...(hardDrainSeconds === undefined || workflow.hardDrainSeconds !== undefined ? {} : { hardDrainSeconds }),
      ...(onBusy !== "skip" || arrivals.kind !== "open" || workflow.role === "background"
        ? {}
        : { arrivals: { ...arrivals, onBusy } }),
    }
  })
}

type RoleEntry = Readonly<{ id: string; deploymentId: string; businessOperation: BusinessOperation }>

/** A background workflow's scenario: its own rate for the whole run, one iteration in a smoke. */
function backgroundScenario(
  entry: RoleEntry,
  input: Readonly<{ rate: number; smoke: boolean; totalDurationSeconds: number }>,
): PlanWorkflow {
  const { rate, smoke, totalDurationSeconds } = input
  const bo = entry.businessOperation
  const rateMilli = Math.max(1, Math.round(rate * 1000))
  const seconds = smoke ? 60 : totalDurationSeconds
  const workflow = {
    ...planBase({
      id: bo.id,
      deploymentId: entry.deploymentId,
      operationId: bo.steps[0]!.operationId,
      businessOperation: bo,
    }),
    role: "background" as const,
    arrivals: smoke ? { kind: "once" as const } : { kind: "open" as const },
    phases: [
      {
        id: "background",
        startsAfterSeconds: 0,
        durationSeconds: seconds,
        startRateMilli: rateMilli,
        rateMilli,
      },
    ],
    drainSeconds: GRACEFUL_STOP_SECONDS,
  }
  return { ...workflow, maxInFlight: smoke ? 1 : openInFlightOf(workflow) }
}

/** The folder's binary files as the spec carries them. */
function binaryFilesOf(folder: ParsedLoadFolder) {
  const sent = folder.workload.operations.some(({ body }) => body?.kind === "binary")
  return Object.fromEntries(
    Object.entries(folder.binaryFiles).map(([name, file]) => [
      name,
      {
        format: "binary" as const,
        filename: file.filename,
        contentType: file.contentType,
        content: file.content,
        ...(sent
          ? {
              size: file.bytes,
              sha256: createHash("sha256").update(file.content, "base64").digest("hex"),
            }
          : {}),
      },
    ]),
  )
}

/** Mix workflows with a positive weight (from x-capacitylab-load.mix). */
function mixEntriesOf(workload: ParsedWorkload): MixEntry[] {
  return workload.businessOperations
    .map((bo) => ({ bo, weight: workload.mix[bo.id] ?? 0 }))
    .filter((entry) => entry.weight > 0)
}

/** What every scenario of one compilation shares. */
type CompileContext = Readonly<{
  workload: ParsedWorkload
  smoke: boolean
  operationSourceById: ReadonlyMap<string, string>
  defaultDeploymentId: string
}>

type MixScenarios = Readonly<{
  planWorkflows: PlanWorkflow[]
  workflows: WorkflowScheduleSummary[]
}>

/** Why an exact number does not divide: a workflow of the mix gets less than one iteration. A curve counts as a whole. */
function emptyCountRefusal(
  stages: readonly StageSpec[],
  counts: ReturnType<typeof splitCounts>,
  mix: readonly MixEntry[],
): string | undefined {
  for (const [index, { bo }] of mix.entries())
    for (const [at, stage] of stages.entries()) {
      const same =
        stage.shape === undefined ? [at] : stages.flatMap(({ shape }, i) => (shape === stage.shape ? [i] : []))
      const own = same.map((i) => counts[i]?.[index])
      if (own.some((count) => count !== undefined) && own.every((count) => count === 0))
        return `stage ${at + 1} starts fewer iterations than the mix has workflows: ${bo.id} gets none. Raise the number or drop the workflow`
    }
  return undefined
}

/** The scenarios of the mix workflows, each at its weight's share of the load. */
function mixScenarios(
  ctx: CompileContext,
  input: Readonly<{
    mixEntries: readonly MixEntry[]
    closed: ClosedRun | undefined
    schedule: Schedule
    totalDurationSeconds: number
    warmupSeconds: number
    maxVUs: number | undefined
    roomsTo: number | undefined
  }>,
): Result.Result<MixScenarios, string> {
  const { smoke } = ctx
  const { mixEntries, closed, schedule, totalDurationSeconds, warmupSeconds, maxVUs, roomsTo } = input
  const weights = mixEntries.map((entry) => entry.weight)
  const totalWeight = mixEntries.reduce((sum, entry) => sum + entry.weight, 0)
  const closedUsers = closed === undefined ? undefined : splitByWeight(closed.users, weights)
  const populations = closed?.stages?.map((stage) => {
    const [from, to] = [shareByWeight(stage.startUsers, weights), shareByWeight(stage.users, weights)]
    return weights.map((_, index) => ({ ...stage, startUsers: from[index]!, users: to[index]! }))
  })
  // Предел — наибольшее своё население: доли соседних ступеней округляются порознь.
  const peaks =
    populations === undefined
      ? undefined
      : weights.map((_, index) =>
          Math.max(1, ...populations.flatMap((row) => [row[index]!.startUsers, row[index]!.users])),
        )
  const totals =
    closed?.budget === undefined || !("total" in closed.budget)
      ? undefined
      : shareByWeight(closed.budget.total, weights)
  const short = totals?.findIndex((total, index) => total < closedUsers![index]!) ?? -1
  if (short >= 0)
    return Result.fail(
      `${mixEntries[short]!.bo.id} gets ${totals![short]} iterations for ${closedUsers![short]} users: raise iterations`,
    )
  const closedRates = closed === undefined ? undefined : splitByWeight(Math.round(closed.maxRate * 1000), weights)
  // Явный --max-vus делится по весам на целые доли, в сумме ровно он; без него предел у каждого workflow свой.
  const vus = maxVUs === undefined ? undefined : splitByWeight(Math.max(mixEntries.length, maxVUs), weights)
  const counts = splitCounts(schedule.stages, weights)
  const unserved = emptyCountRefusal(schedule.stages, counts, mixEntries)
  if (unserved !== undefined) return Result.fail(unserved)
  const planWorkflows: PlanWorkflow[] = []
  const workflows: WorkflowScheduleSummary[] = []

  for (const [entryIndex, { bo, weight }] of mixEntries.entries()) {
    const share = weight / totalWeight
    const firstStep = bo.steps[0]
    if (!firstStep) {
      return Result.fail(`Business operation "${bo.id}" has no steps`)
    }
    const roomSize = ctx.workload.rooms?.[bo.id]?.size
    const base: ScenarioBase = {
      id: bo.id,
      deploymentId: ctx.operationSourceById.get(firstStep.operationId) ?? ctx.defaultDeploymentId,
      operationId: firstStep.operationId,
      businessOperation: bo,
      roomSize,
      userSteps: Object.fromEntries(
        Object.entries(ctx.workload.userSteps?.[bo.id] ?? {}).flatMap(([side, id]) => {
          const steps = ctx.workload.businessOperations.find((candidate) => candidate.id === id)
          return steps === undefined ? [] : [[side, steps] as const]
        }),
      ),
    }
    const { workflow, peakRps } = smoke
      ? smokeScenario(base)
      : closed !== undefined && closedUsers !== undefined && closedRates !== undefined
        ? closedScenario(base, {
            closed,
            users: peaks?.[entryIndex] ?? closedUsers[entryIndex]!,
            maxRateMilli: closedRates[entryIndex]!,
            stages: schedule.stages,
            totalDurationSeconds,
            population: populations?.map((stage) => stage[entryIndex]!),
            total: totals?.[entryIndex],
            warmupSeconds,
          })
        : openScenario(base, {
            schedule,
            share,
            warmupSeconds,
            vus: vus?.[entryIndex],
            roomsTo,
            counts: counts.map((row) => row?.[entryIndex]),
          })
    planWorkflows.push(workflow)
    workflows.push({
      id: bo.id,
      name: bo.name,
      weight,
      share,
      peakRps,
      maxVUs: workflow.maxInFlight,
      steps: bo.steps.length,
      ...(roomSize === undefined ? {} : { roomSize }),
    })
  }
  return Result.succeed({ planWorkflows, workflows })
}

/** The document's model for one workflow: `users` and the like make it closed, a rate makes it open. */
function ownModel(
  id: string,
  own: OwnSchedule,
  model: ParsedWorkload["model"],
): Result.Result<ParsedWorkload["model"], string> {
  const { think, pace } = own
  const closed = [own.users, own.userStages, own.budget, own.maxRate, own.rampUpSeconds, think, pace].some(
    (value) => value !== undefined,
  )
  const base = model.kind === "closed" ? model : undefined
  if (closed) {
    const users = own.users ?? base?.users ?? (own.userStages === undefined ? undefined : 1)
    const maxRate = own.maxRate ?? base?.maxRate
    if (users === undefined || maxRate === undefined)
      return Result.fail(`schedules.${id}: users need both users and maxRate`)
    return Result.succeed({
      kind: "closed",
      users,
      maxRate,
      ...((think ?? base?.think) === undefined ? {} : { think: (think ?? base?.think)! }),
      ...((pace ?? base?.pace) === undefined ? {} : { pace: (pace ?? base?.pace)! }),
    })
  }
  if (own.rps === undefined && own.stages === undefined)
    return Result.fail(`schedules.${id}: write a rate (rps, duration), stages, or users with maxRate`)
  return Result.succeed({ kind: "open", nominalRate: own.rps ?? 1 })
}

/** A workflow with a schedule of its own: compiled alone, then moved to its start; its stages carry its number. */
function ownScenario(
  ctx: CompileContext,
  own: OwnSchedule,
  entry: MixEntry,
  index: number,
): Result.Result<MixScenarios & { readonly endsAt: number }, string> {
  const failed = (failure: string) =>
    failure.startsWith("schedules.") ? failure : `schedules.${entry.bo.id}: ${failure}`
  const model = ownModel(entry.bo.id, own, ctx.workload.model)
  if (Result.isFailure(model)) return Result.fail(model.failure)
  const { startAfterSeconds = 0, after, think: _think, pace: _pace, ...options } = own
  if (model.success.kind === "closed" && own.onBusy !== undefined)
    return Result.fail(failed("onBusy is for the open model"))
  const closed = resolveClosedRun(model.success, options, false, 1)
  if (Result.isFailure(closed)) return Result.fail(failed(closed.failure))
  const schedule = resolveSchedule(model.success, options, false, closed.success)
  if (Result.isFailure(schedule)) return Result.fail(failed(schedule.failure))
  const totalDurationSeconds = schedule.success.stages.reduce((sum, stage) => sum + stage.durationSeconds, 0)
  const built = mixScenarios(ctx, {
    mixEntries: [entry],
    closed: closed.success,
    schedule: schedule.success,
    totalDurationSeconds,
    warmupSeconds: 0,
    maxVUs: own.maxVUs,
    roomsTo: undefined,
  })
  if (Result.isFailure(built)) return Result.fail(failed(built.failure))
  return Result.succeed({
    endsAt: startAfterSeconds + totalDurationSeconds,
    workflows: built.success.workflows,
    planWorkflows: withEnd(built.success.planWorkflows, options).map((workflow) => ({
      ...workflow,
      ...(after === undefined ? {} : { after }),
      arrivals:
        workflow.arrivals.kind === "closed" && startAfterSeconds > 0
          ? { ...workflow.arrivals, startAfterSeconds }
          : workflow.arrivals,
      phases: workflow.phases.map((phase) => ({
        ...phase,
        id: `${index}.${phase.id}`,
        startsAfterSeconds: phase.startsAfterSeconds + startAfterSeconds,
      })),
    })),
  })
}

/**
 * Workflows outside the mix. Setup and teardown run once, before and after the load; a background
 * workflow runs at its own rate for the whole run (one iteration in a smoke), reported apart.
 */
function outsideMixScenarios(ctx: CompileContext, totalDurationSeconds: number) {
  const { workload, smoke } = ctx
  const roleEntry = (id: string | undefined): RoleEntry | undefined => {
    const bo = id === undefined ? undefined : workload.businessOperations.find((candidate) => candidate.id === id)
    if (bo === undefined) return undefined
    const first = bo.steps[0]!
    return {
      id: bo.id,
      deploymentId: ctx.operationSourceById.get(first.operationId) ?? ctx.defaultDeploymentId,
      businessOperation: bo,
    }
  }
  /** Имя в документе — прежние поля плана, список — `setups` и `teardowns`. */
  const roleRows = (value: ParsedLoadFolder["workload"]["setup"]) =>
    typeof value === "string"
      ? []
      : orderedSetups(workload, value).flatMap((row) => {
          const entry = roleEntry(row.workflow)
          return entry === undefined ? [] : [{ ...entry, row }]
        })
  const single = (value: ParsedLoadFolder["workload"]["setup"]) =>
    typeof value === "string" ? roleEntry(value) : undefined
  const roles = {
    setupEntry: single(workload.setup),
    teardownEntry: single(workload.teardown),
    setupRows: roleRows(workload.setup),
    teardownRows: roleRows(workload.teardown),
  }
  const background: Array<{ id: string; rate: number }> = []
  const planWorkflows: PlanWorkflow[] = []
  for (const [id, { rate }] of Object.entries(workload.background ?? {})) {
    const entry = roleEntry(id)
    if (entry === undefined) continue
    background.push({ id, rate })
    planWorkflows.push(backgroundScenario(entry, { rate, smoke, totalDurationSeconds }))
  }
  return { roles, background, planWorkflows }
}

/**
 * Why `--adaptive-hold` cannot run with this schedule: it judges holds (a stage at the same rate as the one before,
 * at least 20 s), so a smoke run, the closed model and a schedule of ramps only are refused.
 */
function adaptiveHoldRefusal(schedule: Schedule, smoke: boolean, closed: boolean): string | undefined {
  if (smoke) return "--adaptive-hold judges full stages: drop it for --smoke"
  if (closed)
    return "--adaptive-hold needs the open model (a rate schedule); the closed model runs users for --duration"
  const starts = stageStarts(schedule.stages, schedule.startRps)
  const holds = schedule.stages.filter(
    (stage, index) =>
      stage.targetRps === starts[index] &&
      stage.targetRps > 0 &&
      stage.measure !== false &&
      stage.durationSeconds >= ADAPTIVE_HOLD_SHORTEST_SECONDS,
  )
  if (holds.length === 0)
    return `--adaptive-hold closes holds, and this schedule has none: repeat a target to hold it for ${ADAPTIVE_HOLD_SHORTEST_SECONDS}s or more, e.g. --stages 10:10s,10:60s`
  return undefined
}

/** Workflow вне смеси (setup, teardown) в плане. */
const roleOf = (entry: RoleEntry) => ({
  id: entry.id,
  deploymentId: entry.deploymentId,
  program: programOf(entry.businessOperation),
})

const roleRowOf = ({ row, ...entry }: RoleEntry & Readonly<{ row: SetupRow }>) => ({
  ...roleOf(entry),
  ...(row.for.length === 0 ? {} : { for: row.for }),
  required: row.required,
  timeoutSeconds: row.timeoutSeconds,
  dependsOn: row.dependsOn,
})

type OutsideRoles = ReturnType<typeof outsideMixScenarios>["roles"]

/** Входы `{kind: setup}`: у списка подготовок каждый называет свою, у единственной имени в плане нет. */
function withSetupNames(plan: LoadPlan, workload: ParsedLoadFolder["workload"]): LoadPlan {
  if (!JSON.stringify([plan.workflows, ...roleEntries(plan)]).includes('"kind":"setup"')) return plan
  const listed = typeof workload.setup !== "string"
  const named = <A extends Readonly<{ inputs: PlanWorkflow["program"]["inputs"] }>>(holder: A): A => ({
    ...holder,
    inputs: Object.fromEntries(
      Object.entries(holder.inputs).map(([name, generator]) => {
        if (generator.kind !== "setup") return [name, generator]
        const { workflow: _workflow, ...rest } = generator
        const source = listed ? setupSources(workload, generator)[0] : undefined
        return [name, source === undefined ? rest : { ...rest, workflow: source }]
      }),
    ),
  })
  const inEntry = <A extends Readonly<{ program: PlanWorkflow["program"] }>>(entry: A): A => {
    const { program } = entry
    const inner = program.program
    return {
      ...entry,
      program: {
        ...named(program),
        ...(inner === undefined
          ? {}
          : {
              program: {
                ...inner,
                workflows: Object.fromEntries(Object.entries(inner.workflows).map(([id, one]) => [id, named(one)])),
              },
            }),
      },
    }
  }
  return { ...withRoles(plan, inEntry), workflows: plan.workflows.map(inEntry) }
}

/** Посев хранилища называет подготовку, как входы `setup`: по имени, если их список. */
function seededStores(stores: unknown, workload: ParsedLoadFolder["workload"]) {
  return Object.fromEntries(
    Object.entries(stores as NonNullable<LoadPlan["stores"]>).map(([name, store]) => {
      if (store.seed === undefined || !("from" in store.seed)) return [name, store]
      const { workflow, ...seed } = store.seed
      const from = { kind: "setup" as const, from: seed.from, ...(workflow === undefined ? {} : { workflow }) }
      const source = typeof workload.setup === "string" ? undefined : setupSources(workload, from)[0]
      return [name, { ...store, seed: source === undefined ? seed : { ...seed, workflow: source } }]
    }),
  )
}

/** Сам план `capacitylab.load-plan/1`. */
function assemblePlan(
  folder: ParsedLoadFolder,
  options: CompileSpecOptions,
  parts: Readonly<{
    targetBaseUrls: Readonly<Record<string, string>>
    requestRateMilli: number | undefined
    operations: LoadPlan["operations"]
    stopConditions: StopConditions | undefined
    roles: OutsideRoles
    workflows: readonly PlanWorkflow[]
    samples: Samples | undefined
  }>,
): Readonly<{ plan: LoadPlan; secretSlots: Readonly<Record<string, string>> }> {
  const { stopConditions } = parts
  const { setupEntry, teardownEntry, setupRows, teardownRows } = parts.roles
  const telemetry = options.telemetry ?? folder.telemetry
  const { secretSlots, requiredSecretEnv, inputSecretEnvironment, operationSecrets, secretData } = collectSecrets(
    folder,
    telemetrySecretsOf(telemetry),
  )
  const files = binaryFilesOf(folder)
  const plan: LoadPlan = {
    schema: LOAD_PLAN_SCHEMA,
    compilerVersion: EXTERNAL_HTTP_COMPILER_VERSION,
    loadPlanDigest: folder.digest,
    title: folder.workload.name,
    ...(options.engine === "blood" && folder.variables.length > 0
      ? { variables: Object.fromEntries(folder.variables.map(({ name, value }) => [name, String(value)])) }
      : {}),
    ...(options.engine === "blood" && folder.environment !== undefined ? { environment: folder.environment.name } : {}),
    ...(options.engine === "blood" && folder.preview.length > 0 ? { preview: folder.preview } : {}),
    ...(options.engine !== CLOUD_ENGINE && parts.requestRateMilli !== undefined
      ? { requestRateMilli: parts.requestRateMilli }
      : {}),
    targets: parts.targetBaseUrls,
    operations: parts.operations,
    ...(Object.keys(folder.parsedData).length > 0 ? { data: folder.parsedData } : {}),
    ...(Object.keys(folder.externalData).length > 0
      ? { dataFiles: Object.fromEntries(Object.entries(folder.externalData).map(([name, { plan }]) => [name, plan])) }
      : {}),
    ...(Object.keys(secretData).length > 0 ? { secretData } : {}),
    ...(Object.keys(files).length > 0 ? { files } : {}),
    ...(folder.protobuf === undefined ? {} : { protobuf: folder.protobuf }),
    ...(Object.keys(inputSecretEnvironment).length > 0 ? { inputSecretEnvironment } : {}),
    requiredSecretEnv,
    secrets: operationSecrets,
    correlation: {
      profile: TARGET_TELEMETRY_CORRELATION_PROFILE,
      traceContext: EXTERNAL_HTTP_TRACE_CONTEXT,
      loadRunIdHeader: CAPACITYLAB_LOAD_RUN_CORRELATION_HEADER,
    },
    ...(options.insecureSkipTLSVerify ? { insecureSkipTLSVerify: true } : {}),
    ...(options.debug === undefined ? {} : { debug: { mode: options.debug } }),
    ...(stopConditions ? { stopConditions } : {}),
    ...(options.search !== undefined
      ? {
          adaptiveHold: { minSeconds: options.search.holdMinSeconds },
          search: { ...planSearchOf(options.search), ...roomSearchUnitsOf(folder, options.search) },
        }
      : options.adaptiveHold === true
        ? { adaptiveHold: { minSeconds: ADAPTIVE_HOLD_MIN_SECONDS } }
        : {}),
    ...(telemetry === undefined ? {} : planReceiversOf(telemetry, (secret) => secretSlots[secret]!)),
    ...((options.detail ?? folder.detail) === true ? { detail: true as const } : {}),
    ...(parts.samples === undefined ? {} : { samples: parts.samples }),
    ...(setupEntry === undefined ? {} : { setup: roleOf(setupEntry) }),
    ...(teardownEntry === undefined ? {} : { teardown: roleOf(teardownEntry) }),
    ...(setupRows.length === 0 ? {} : { setups: setupRows.map(roleRowOf) }),
    ...(teardownRows.length === 0 ? {} : { teardowns: teardownRows.map(roleRowOf) }),
    workflows: parts.workflows,
  }
  return { plan, secretSlots }
}

/**
 * Compile a validated LOAD/ folder into the plan `capacitylab.load-plan/1` the engine runs.
 * Workflow weights come directly from `x-capacitylab-load.mix` in the Arazzo file.
 */
export function compileExecutionSpec(
  folder: ParsedLoadFolder,
  written: CompileSpecOptions,
): Result.Result<CompiledExecutionSpec, string> {
  const iterations = inIterations(folder, written)
  if (Result.isFailure(iterations)) return Result.fail(iterations.failure)
  let options = withBalancedTargets(folder, iterations.success)
  const targetsResult = resolveTargetBaseUrls(folder.sourceNames, options, folder.settings.wire)
  if (Result.isFailure(targetsResult)) return Result.fail(targetsResult.failure)
  const { targetBaseUrls, defaultDeploymentId } = targetsResult.success

  const { workload } = folder
  const smoke = options.smoke === true
  const { operations, operationSourceById } = buildOperations(workload)
  const ctx: CompileContext = {
    workload,
    smoke,
    operationSourceById,
    defaultDeploymentId,
  }

  const mixEntries = mixEntriesOf(workload)
  if (mixEntries.length === 0) {
    return Result.fail("x-capacitylab-load.mix has no workflows with positive weight")
  }

  const model = workload.model
  const rooms = Object.keys(workload.rooms ?? {})
  // A search of a scenario with rooms counts rooms in play at once (room-search): one workflow, the one with the room.
  let search = options.search
  if (search !== undefined && rooms.length > 0) {
    const asRooms = roomSearchOf(search)
    if (Result.isFailure(asRooms)) return Result.fail(asRooms.failure)
    search = asRooms.success
    if (mixEntries.length !== 1 || !rooms.includes(mixEntries[0]!.bo.id))
      return Result.fail(
        `A search of rooms runs one workflow, the one with the room: the mix has ${mixEntries.map((entry) => entry.bo.id).join(", ")}. Leave one room workflow in the mix (a profile or another scenario)`,
      )
    options = { ...options, search }
  }
  const searchStop = search === undefined ? undefined : resolveSearch(folder, options, search, smoke)
  if (searchStop !== undefined && Result.isFailure(searchStop)) return Result.fail(searchStop.failure)
  if (model.kind === "closed" && options.onBusy !== undefined)
    return Result.fail("onBusy is for the open model: a user of the closed model always has its slot")
  const schedules = smoke ? {} : (options.schedules ?? {})
  const unknown = Object.keys(schedules).find((id) => !mixEntries.some(({ bo }) => bo.id === id))
  if (unknown !== undefined) return Result.fail(`schedules: ${unknown} has no weight in the mix of this run`)
  const shared = mixEntries.filter(({ bo }) => !Object.hasOwn(schedules, bo.id))
  if (shared.length < mixEntries.length && (search !== undefined || options.adaptiveHold === true))
    return Result.fail("A workflow with its own schedule does not combine with a search or --adaptive-hold")
  if (shared.length === 0 && [options.rps, options.stages, options.users].some((value) => value !== undefined))
    return Result.fail("Every workflow of the mix has its own schedule: drop the one of the profile or of the flags")
  const closedResult =
    shared.length === 0 ? Result.succeed(undefined) : resolveClosedRun(model, options, smoke, shared.length)
  if (Result.isFailure(closedResult)) return Result.fail(closedResult.failure)
  const closed = closedResult.success
  // A search plans one hold at `to` per workflow (its rate is the workflow's share); the engine turns it into stages.
  const scheduleResult: Result.Result<Schedule, string> =
    search === undefined
      ? resolveSchedule(model, options, smoke, closed)
      : search.unit === "rooms"
        ? // The engine keeps the level of rooms itself and starts them one a second: the phase's rate means nothing.
          Result.succeed({ stages: [{ targetRps: 1, durationSeconds: search.holdMaxSeconds }], startRps: 1 })
        : Result.succeed({
            stages: [{ targetRps: search.toRps, durationSeconds: search.holdMaxSeconds }],
            startRps: search.toRps,
          })
  if (Result.isFailure(scheduleResult)) return Result.fail(scheduleResult.failure)
  const schedule = scheduleResult.success
  if (schedule.stages.every((stage) => stage.measure === false))
    return Result.fail("Every stage has measure: false: leave at least one stage to measure")
  // A smoke run has no schedule, and so no warm-up.
  const warmupSeconds = smoke ? 0 : (options.warmupSeconds ?? 0)
  if (warmupSeconds > 0 && schedule.startRps === 0)
    return Result.fail(
      "warmup holds the rate the schedule starts from, and this one starts from 0: raise the starting rate, or write the warm-up as stages with measure: false",
    )
  const sharedSeconds =
    search === undefined
      ? schedule.stages.reduce((sum, s) => sum + s.durationSeconds, warmupSeconds)
      : searchSeconds(search)
  if (rooms.length > 0 && options.adaptiveHold === true)
    return Result.fail(`Rooms (${rooms.join(", ")}) run full stages: drop --adaptive-hold`)
  if (options.adaptiveHold === true && search === undefined) {
    const refused = adaptiveHoldRefusal(schedule, smoke, closed !== undefined)
    if (refused !== undefined) return Result.fail(refused)
  }

  const common = mixScenarios(ctx, {
    mixEntries: shared,
    closed,
    schedule,
    totalDurationSeconds: sharedSeconds,
    warmupSeconds,
    maxVUs: options.maxVUs,
    roomsTo: search?.unit === "rooms" ? search.toRps : undefined,
  })
  if (Result.isFailure(common)) return Result.fail(common.failure)
  const mix = { planWorkflows: common.success.planWorkflows, workflows: common.success.workflows }
  let totalDurationSeconds = shared.length === 0 ? 0 : sharedSeconds
  for (const [index, entry] of mixEntries.entries()) {
    const written = Object.hasOwn(schedules, entry.bo.id) ? schedules[entry.bo.id] : undefined
    if (written === undefined) continue
    const own = ownScenario(ctx, written, entry, index)
    if (Result.isFailure(own)) return Result.fail(own.failure)
    // The mix keeps its order: the shared workflows before this one are already in place.
    mix.planWorkflows.splice(index, 0, ...own.success.planWorkflows)
    mix.workflows.splice(index, 0, ...own.success.workflows)
    totalDurationSeconds = Math.max(totalDurationSeconds, own.success.endsAt)
  }
  totalDurationSeconds = Math.max(totalDurationSeconds, schedulesEnd(mix.planWorkflows))
  const outside = outsideMixScenarios(ctx, totalDurationSeconds)
  const { roles, background } = outside

  const mixRefused = search === undefined ? undefined : searchMixRefusal(search, mix.planWorkflows)
  if (mixRefused !== undefined) return Result.fail(mixRefused)

  const stopResolved = searchStop ?? (smoke ? Result.succeed(undefined) : resolveStopConditions(folder, options))
  if (Result.isFailure(stopResolved)) return Result.fail(stopResolved.failure)
  const timed = stopResolved.success?.conditions.find(({ timeShare }) => timeShare !== undefined)
  if (timed !== undefined && (search !== undefined || options.adaptiveHold === true))
    return Result.fail(`${timed.label}: during does not go with a capacity search or an adaptive hold`)
  const sliced =
    stopResolved.success === undefined ? Result.succeed(undefined) : withSlices(stopResolved.success, mix.planWorkflows)
  if (Result.isFailure(sliced)) return Result.fail(sliced.failure)
  const stopConditions = sliced.success
  // The document's block was checked with its folder; `--stop-when`, `--slo` and the document's SLO are checked here.
  const scope = stopScopeOf(folder.workload, folder.settings.run, folder.settings.wire?.untimed)
  const refused = stopConditions?.conditions.flatMap((condition) => stopScopeRefusals(condition, scope))[0]
  if (refused !== undefined) return Result.fail(refused.message)

  const requestRateMilli =
    options.requestAverages === undefined
      ? undefined
      : Math.round(
          meanRate(schedule.stages, schedule.startRps) * mixAverage(workload.mix, options.requestAverages) * 1000,
        )
  const planWorkflows = withEnd(withIntervals(model, [...mix.planWorkflows, ...outside.planWorkflows]), options)
  const askedSamples = options.samples ?? folder.samples
  const samples = askedSamples === undefined ? undefined : planSamples(askedSamples, planWorkflows)
  if (samples !== undefined && Result.isFailure(samples)) return Result.fail(samples.failure)
  const { plan, secretSlots } = assemblePlan(folder, options, {
    requestRateMilli,
    targetBaseUrls,
    operations,
    stopConditions,
    roles,
    workflows: planWorkflows,
    samples: samples?.success,
  })

  // A smoke run is one pass of each workflow: a profile may still give it users.
  const people = new Set(
    Object.values(folder.profiles ?? {}).flatMap(({ schedules: own = {} }) =>
      Object.entries(own).flatMap(([id, { users, userStages }]) => ((users ?? userStages) === undefined ? [] : [id])),
    ),
  )
  const isOpen = (entry: PlanWorkflow | NonNullable<LoadPlan["setup"]>) =>
    "arrivals" in entry && entry.arrivals.kind !== "once"
      ? entry.arrivals.kind === "open"
      : model.kind === "open" && !people.has(entry.id)
  const userless = [...plan.workflows, ...roleEntries(plan)].find(
    (entry) =>
      readsUser(entry.program) &&
      (("role" in entry && entry.role === "background") ||
        (isOpen(entry) && folder.settings.workflows[entry.id]?.["userOptions"] === undefined)),
  )
  if (userless !== undefined)
    return Result.fail(
      `Workflow "${userless.id}" reads {kind: user} or {kind: userIteration}: user exists only in the closed model. Use {kind: iteration} for a number that never repeats`,
    )

  const movesRefused = planMovesRefusal(plan.workflows)
  if (movesRefused !== undefined) return Result.fail(movesRefused)

  const accepted = checkedPlan(
    withoutSecretTables(
      withSettings(
        {
          ...withPauses(withSetupNames(plan, workload), options.pauseFactor ?? 1),
          ...(options.seed === undefined ? {} : { seed: options.seed }),
        },
        folder,
        defaultDeploymentId,
        secretSlots,
        options.hosts,
      ),
    ),
    options.engine,
  )
  if (Result.isFailure(accepted)) return Result.fail(accepted.failure)
  if (accepted.success.search !== undefined && JSON.stringify(accepted.success.workflows).includes("$run.progress"))
    return Result.fail("`$run.progress` is not defined in a capacity search: its length is not known in advance")
  const userRefused =
    userStateRefusal(accepted.success) ??
    cookieRefusal(accepted.success) ??
    cacheRefusal(accepted.success) ??
    proxySourceRefusal(accepted.success) ??
    clientCertificateRefusal(accepted.success) ??
    rowRefusal(accepted.success) ??
    captureRefusal(accepted.success) ??
    helperRefusal(accepted.success) ??
    readyRefusal(accepted.success) ??
    deliveryRefusal(accepted.success, folder.settings.wire?.endpoints) ??
    storeRefusal(accepted.success, Object.keys(folder.regions ?? {}).length > 1) ??
    observationRefusal(accepted.success) ??
    gatherRefusal(accepted.success) ??
    requestCapRefusal(accepted.success) ??
    targetPoolRefusal(accepted.success)
  if (userRefused !== undefined) return Result.fail(userRefused)
  const preview = previewRefusal(accepted.success, folder.preview)
  if (preview !== undefined) return Result.fail(preview)

  return Result.succeed({
    plan: accepted.success,
    ...(closed !== undefined ? { closed } : {}),
    modelKind: model.kind,
    ...setupNames("setup", setupEntries(plan)),
    ...setupNames("teardown", teardownEntries(plan)),
    ...(background.length === 0 ? {} : { background }),
    ...(stopConditions ? { stopConditions } : {}),
    ...(folder.apdex === undefined ? {} : { apdex: apdexTarget(folder.apdex, accepted.success.workflows) }),
    secretSlots,
    ...(Object.keys(folder.externalData).length === 0
      ? {}
      : { dataPaths: Object.fromEntries(Object.entries(folder.externalData).map(([name, { file }]) => [name, file])) }),
    ...(folder.environment === undefined ? {} : { secretAliases: folder.environment.secrets }),
    workflows: mix.workflows,
    totalDurationSeconds,
    smoke,
  })
}

/** The columns of a secret table are in `secretData` of the plan: its `row` inputs name the table only. */
function withoutSecretTables(built: unknown): unknown {
  const plan = built as LoadPlan
  if (plan.secretData === undefined) return plan
  const bare = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(bare)
      : Predicate.isObject(value)
        ? Object.fromEntries(
            Object.entries(value).flatMap(([key, item]) =>
              key === "secretTable" && value["kind"] === "row" ? [] : [[key, bare(item)]],
            ),
          )
        : value
  const { workflows, setup, teardown } = plan
  return {
    ...plan,
    ...(bare({
      workflows,
      ...(setup === undefined ? {} : { setup }),
      ...(teardown === undefined ? {} : { teardown }),
    }) as object),
  }
}

const setupNames = (role: "setup" | "teardown", entries: ReadonlyArray<Readonly<{ id: string }>>) =>
  entries.length === 0 ? {} : { [role]: entries.map(({ id }) => id).join(", ") }

/** The folder's `x-capacitylab-load` settings in the plan; the plan's schema refuses a field it does not declare. */
function withSettings(
  plan: LoadPlan,
  folder: ParsedLoadFolder,
  onlyTarget: string,
  slots: Readonly<Record<string, string>>,
  resolved: HostRules | undefined,
): unknown {
  const { run, targets, workflows, wire } = folder.settings
  // The only source is deployed under the name `--target` gave it.
  const { targetOptions: options, targetPools } = splitBalance(
    plan.targets,
    Object.entries(targets).map(([name, options]) => [folder.sourceNames.length === 1 ? onlyTarget : name, options]),
  )
  const { proxies, targetOptions } = withProxies(run, options)
  return {
    ...withRoles(plan, (entry) => withSlots(entry, slots)),
    ...run,
    ...(proxies === undefined ? {} : { proxies: proxies.map((one) => slotSecrets(one, slots)) }),
    ...(run["ready"] === undefined
      ? {}
      : { ready: readyTargets(run["ready"] as unknown as Ready, folder.sourceNames, onlyTarget) }),
    ...(run["stores"] === undefined ? {} : { stores: seededStores(run["stores"], folder.workload) }),
    ...(wire === undefined ? {} : withWire(plan, wire, slots)),
    ...(resolved === undefined ? {} : { hosts: mergeHosts(resolved, (run["hosts"] ?? []) as unknown as HostRules) }),
    ...(targetPools === undefined ? {} : { targetPools }),
    ...(targetOptions.length === 0 ? {} : { targetOptions: slotSecrets(Object.fromEntries(targetOptions), slots) }),
    workflows: plan.workflows.map((workflow) => {
      const { cookies, ...own } = workflows[workflow.id] ?? {}
      return {
        ...withSlots(workflow, slots),
        ...own,
        ...(cookies === undefined ? {} : { cookies: slotSecrets(cookies, slots) }),
      }
    }),
  }
}

/** Пробы готовности с именами целей плана вместо имён источников. */
const readyTargets = (ready: Ready, sources: readonly string[], onlyTarget: string): Ready =>
  ready.map((probe) =>
    sources.length === 1 && probe.deploymentId === sources[0] ? { ...probe, deploymentId: onlyTarget } : probe,
  )

/** Цели и операции не по HTTP: под своим протоколом, глаголом и подписью. */
function withWire(plan: LoadPlan, wire: WirePlan, slots: Readonly<Record<string, string>>) {
  // Соединений не нужно больше, чем итераций разом.
  const inFlight = plan.workflows.reduce((sum, { maxInFlight }) => sum + maxInFlight, 0)
  const endpoints = Object.entries(wire.endpoints).map(([name, { config }]) => {
    const pool = config["pool"] as Readonly<{ size: number }> | undefined
    return [name, pool?.size === 0 ? { ...config, pool: { ...pool, size: Math.min(inFlight, 10_000) } } : config]
  })
  return {
    ...(endpoints.length === 0 ? {} : { endpoints: slotSecrets(Object.fromEntries(endpoints), slots) }),
    operations: plan.operations.map((operation) => ({ ...operation, ...wire.operations[operation.id] })),
  }
}

/** Секреты в `http` шагов — своими слотами; остальное не трогается: в теле операции `{secret: ...}` — просто данные. */
function withSlots<A>(value: A, slots: Readonly<Record<string, string>>): A {
  if (Array.isArray(value)) return value.map((item) => withSlots(item, slots)) as A
  if (!Predicate.isObject(value)) return value
  const isStep = "stepId" in value && "operationId" in value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isStep ? (key === "http" ? slotSecrets(item, slots) : item) : withSlots(item, slots),
    ]),
  ) as A
}

/** The plan as the service takes it: the same schema and the same admission, so `check` refuses what a run would. */
export function checkedPlan(raw: unknown, engine: EngineId = CLOUD_ENGINE): Result.Result<LoadPlan, string> {
  const decoded = Schema.decodeUnknownResult(LoadPlan, { onExcessProperty: "error" })(raw)
  if (Result.isFailure(decoded)) return Result.fail(`invalid_request: ${String(decoded.failure)}`)
  const plan = declareLabels(decoded.success)
  // Whether the tables fit is for the machine of the run: the service judges its own, an offline engine its own.
  const { dataFiles: _tables, ...withoutTables } = plan
  const admitted = admitPlan(withoutTables, { engine })
  if (Result.isFailure(admitted)) return Result.fail(`${admitted.failure.code}: ${admitted.failure.message}`)
  const network = networkIssue(decoded.success)
  if (network !== undefined) return Result.fail(`invalid_request: ${network}`)
  const requires = [...requirementsOf(plan).keys()]
  return Result.succeed(requires.length === 0 ? plan : { ...plan, requires })
}

/** Whether a refusal is this engine's own, a capability it lacks or what one machine of it holds: another may take it. */
export const isEngineRefusal = (refusal: string): boolean =>
  /^(?:unsupported_capability|engine_rate_over_limit|in_flight_over_limit|sessions_over_limit|ports_over_limit): /u.test(
    refusal,
  )

/** Why this engine cannot run the plan, as the service would refuse it. */
export function engineRefusal(plan: LoadPlan, engine: EngineId): string | undefined {
  const refused = capabilityRefusal(plan, ENGINES[engine])
  return refused === undefined ? undefined : `unsupported_capability: ${refused.message}`
}

/** The folder's profiles as plans, those that compile. */
export const profilePlans = (folder: ParsedLoadFolder, engine?: EngineId): LoadPlan[] =>
  Object.values(folder.profiles ?? {}).flatMap((profile) => {
    const compiled = compileProfile(folder, profile, engine)
    return Result.isFailure(compiled) ? [] : [compiled.success.plan]
  })

/** Any address: what a profile loads the engine with does not depend on the target. */
const ESTIMATE_TARGET = "https://target.invalid"

/** The closed model's population of a profile: stages of users or a number of iterations. */
export const populationKeys = (
  from: Pick<RunProfile, "userStages" | "rampDownGraceSeconds" | "budget" | "maxDurationSeconds">,
) => ({
  ...(from.userStages === undefined ? {} : { userStages: from.userStages }),
  ...(from.rampDownGraceSeconds === undefined ? {} : { rampDownGraceSeconds: from.rampDownGraceSeconds }),
  ...(from.budget === undefined ? {} : { budget: from.budget }),
  ...(from.maxDurationSeconds === undefined ? {} : { maxDurationSeconds: from.maxDurationSeconds }),
})

/** The load of a profile written in requests. */
export const requestKeys = (from: RequestLoad): RequestLoad => ({
  ...(from.requestsPerSecond === undefined ? {} : { requestsPerSecond: from.requestsPerSecond }),
  ...(from.unit === undefined ? {} : { unit: from.unit }),
  ...(from.requestsPerIteration === undefined ? {} : { requestsPerIteration: from.requestsPerIteration }),
})

/** How a run of the profile ends and what a start without a free slot does. */
export const endKeys = (from: Pick<RunProfile, "hardDrainSeconds" | "onBusy" | "schedules">) => ({
  ...(from.schedules === undefined ? {} : { schedules: from.schedules }),
  ...(from.hardDrainSeconds === undefined ? {} : { hardDrainSeconds: from.hardDrainSeconds }),
  ...(from.onBusy === undefined ? {} : { onBusy: from.onBusy }),
})

/** A profile compiled as `run --profile` would, without a target. */
function compileProfile(folder: ParsedLoadFolder, profile: RunProfile, engine: EngineId = CLOUD_ENGINE) {
  const options: CompileSpecOptions =
    profile.search !== undefined
      ? { search: profile.search }
      : {
          ...(profile.rps === undefined ? {} : { rps: profile.rps }),
          ...requestKeys(profile),
          ...(profile.durationSeconds === undefined ? {} : { durationSeconds: profile.durationSeconds }),
          ...(profile.stages === undefined ? {} : { stages: profile.stages }),
          ...(profile.startRps === undefined ? {} : { startRps: profile.startRps }),
          ...(profile.users === undefined ? {} : { users: profile.users }),
          ...(profile.maxRate === undefined ? {} : { maxRate: profile.maxRate }),
          ...(profile.rampUpSeconds === undefined ? {} : { rampUpSeconds: profile.rampUpSeconds }),
          ...(profile.warmupSeconds === undefined ? {} : { warmupSeconds: profile.warmupSeconds }),
          ...populationKeys(profile),
          ...endKeys(profile),
        }
  return compileExecutionSpec(folder, {
    targets: estimateTargets(folder),
    ...options,
    ...(profile.maxVUs === undefined ? {} : { maxVUs: profile.maxVUs }),
    ...(profile.pauseFactor === undefined ? {} : { pauseFactor: profile.pauseFactor }),
    ...(profile.seed === undefined ? {} : { seed: profile.seed }),
    engine,
  })
}

/** Адреса для расчёта без `--target`; у целей не по HTTP адрес свой. */
/** The profile's plan, if it compiles. */
export const profilePlan = (folder: ParsedLoadFolder, profile: RunProfile): LoadPlan | undefined =>
  Result.getOrUndefined(Result.map(compileProfile(folder, profile), ({ plan }) => plan))

export const estimateTargets = (folder: ParsedLoadFolder) =>
  Object.fromEntries(
    folder.sourceNames
      .filter(
        (name) =>
          folder.settings.wire?.endpoints[name] === undefined &&
          folder.settings.targets[name]?.["balance"] === undefined,
      )
      .map((name) => [name, ESTIMATE_TARGET]),
  )

const isPreview = (failure: string) => failure.startsWith("preview_required: ")

/**
 * Why the service would refuse the folder's smoke run or a profile of it: one line per refused plan, and one line for
 * what `engine` cannot do, the same in every plan of the scenario.
 */
export function planRefusals(
  folder: ParsedLoadFolder,
  engine: EngineId = CLOUD_ENGINE,
  regions = folder.regions,
): string[] {
  const plans: { name: string; compiled: ReturnType<typeof compileProfile>; machines?: number | undefined }[] = [
    {
      name: "smoke",
      compiled: compileExecutionSpec(folder, { targets: estimateTargets(folder), smoke: true, engine }),
    },
    ...Object.values(folder.profiles ?? {}).map((profile) => ({
      name: `profile ${profile.name}`,
      compiled: compileProfile(folder, profile, engine),
      machines: profile.machines ?? folder.machines,
    })),
  ]
  const unsupported = plans.flatMap(({ compiled }) =>
    Result.isFailure(compiled) ? [] : (engineRefusal(compiled.success.plan, engine) ?? []),
  )
  return [
    ...plans.flatMap(({ name, compiled, machines }) => {
      if (Result.isFailure(compiled)) return isPreview(compiled.failure) ? [] : [`${name}: ${compiled.failure}`]
      if (regions === undefined) {
        const admitted = admitPlan(compiled.success.plan, {
          engine,
          machines,
          machineSize: folder.machineSize,
          regions: folder.regions !== undefined,
        })
        return Result.isFailure(admitted) ? [`${name}: ${admitted.failure.code}: ${admitted.failure.message}`] : []
      }
      if (compiled.success.smoke) return []
      const empty = emptyPartRefusal(
        compiled.success.plan,
        Object.entries(regions).map(([region, weight]) => ({ region, weight })),
      )
      return empty === undefined ? [] : [`${name}: ${empty}`]
    }),
    // One line for all the plans: the same consent is missing in each.
    ...new Set(
      plans.flatMap(({ compiled }) =>
        Result.isFailure(compiled) && isPreview(compiled.failure) ? [compiled.failure] : [],
      ),
    ),
    ...new Set(unsupported),
    ...new Set(
      plans.flatMap(({ compiled }) =>
        Result.isFailure(compiled) ? [] : protobufColumnRefusals(compiled.success.plan),
      ),
    ),
  ]
}

/**
 * A profile's engine load at its peak, its drain and its machines, as the service computes them for its price
 * (`admitPlan` over the compiled plan). Undefined when the profile does not compile or is refused (check reports why).
 */
export function profileEngineOf(
  folder: ParsedLoadFolder,
  profile: RunProfile,
  engine: EngineId = CLOUD_ENGINE,
  regions = folder.regions,
) {
  const compiled = compileProfile(folder, profile, engine)
  if (Result.isFailure(compiled)) return undefined
  const admitted = admitPlan(compiled.success.plan, {
    engine,
    machines: regions === undefined ? (profile.machines ?? folder.machines) : undefined,
    machineSize: folder.machineSize,
    regions: regions !== undefined,
  })
  if (Result.isFailure(admitted)) return undefined
  const { engine: load, drainS = 0, machines } = admitted.success
  return {
    load: machines?.load ?? load,
    drainS,
    machines: machines?.count ?? 1,
    sizing: { engine, cpus: folder.machineSize },
    estimated: CAPACITY_ESTIMATED[engine],
  }
}

/**
 * Move names are keys of the run's `websocket.moves` (ws-named-moves): one name in two WebSocket steps would add both
 * steps' moves into one row, and more than MOVES_MAX names would make the summary invalid.
 */
export function planMovesRefusal(workflows: LoadPlan["workflows"]): string | undefined {
  // A library step is in the program of every root that carries the library: it stays one step.
  const steps = new Map<string, PlanStep>()
  for (const { id, program } of workflows)
    if (program.program === undefined) for (const step of program.steps) steps.set(`${id}/${step.stepId}`, step)
    else
      for (const [workflowId, { steps: nodes }] of Object.entries(program.program.workflows))
        for (const node of allNodes<ProgramNode>(nodes))
          if (node.kind === "request") steps.set(`${workflowId}/${node.request.stepId}`, node.request)
  const websocket = new Map<string, string>()
  const streaming = new Map<string, string>()
  const calls = new Map<string, string>()
  for (const [at, step] of steps) {
    const socket = step.websocket as MoveLists | undefined
    const stream = step.streamConfig as MoveLists | undefined
    const call = step.grpc as MoveLists | undefined
    const refused =
      movesRefusal(websocket, at, [...(socket?.answers ?? []), ...(socket?.messages ?? [])], "WebSocket", "") ??
      movesRefusal(streaming, at, stream?.commands ?? [], "streaming", "stream ") ??
      movesRefusal(calls, at, [...(call?.answers ?? []), ...(call?.messages ?? [])], "gRPC", "gRPC ")
    if (refused !== undefined) return refused
  }
  return undefined
}

type PlanStep = LoadPlan["workflows"][number]["program"]["steps"][number]
type Moves = ReadonlyArray<{ readonly name?: string }>
type MoveLists = { readonly answers?: Moves; readonly messages?: Moves; readonly commands?: Moves }

function movesRefusal(
  stepOf: Map<string, string>,
  at: string,
  moves: Moves,
  kind: string,
  label: string,
): string | undefined {
  for (const { name } of moves) {
    if (name === undefined) continue
    const other = stepOf.get(name)
    if (other !== undefined && other !== at)
      return `Move name "${name}" is used in ${kind} steps ${other} and ${at}: a move name is unique in the plan`
    stepOf.set(name, at)
  }
  return stepOf.size > MOVES_MAX ? `At most ${MOVES_MAX} ${label}move names in a plan, got more` : undefined
}
