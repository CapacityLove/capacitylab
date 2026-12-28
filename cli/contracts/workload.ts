import { setupRows, setupSchema, setupWorkflows, teardownSchema, type SetupRow, type SetupValue } from "./setup-rows.js"
import { Result, Schema } from "effect"
import { MAX_RUN_VUS } from "../../shared/load-plan.js"
import { reachableWorkflows } from "../../shared/workflow-nodes.js"
import {
  type AccountSecretName,
  workloadInvalidRefusalSchema,
  type WorkloadInvalidRefusal,
} from "../../shared/program/secrets.js"
import { positiveSafeInteger, trimmedString, withDefault } from "../../shared/program/effect-schema-primitives.js"
import { decodeStrictResult } from "../../shared/program/immutable-schema.js"
import { externalHttpCorrelationProfileSchema } from "../../shared/program/harness-constants.js"
import { resultIdSchema, schemaRefusalIssues, type RefusalIssue } from "../../shared/program/ids.js"
import { positiveRpsSchema } from "./rate.js"
import { ratioSchema } from "./ratio.js"
import { workloadDataSchema, type WorkloadData } from "./load-folder.js"
import {
  businessOperationBounds,
  businessInputGenerators,
  businessRequestDeclarations,
  businessOperationIdSchema,
  businessOperationIssues,
  businessOperationSchema,
  issuesAt,
  parseValueReference,
  type BusinessOperation,
} from "./business-operations.js"
import { groupIssues } from "./step-groups.js"
import { stepOutputNames } from "./business-workflow-issues.js"
import { workloadDataInputIssues } from "./workload-data.js"
import { workloadBounds, workloadOperationSchema, type WorkloadOperation } from "./workload-operation.js"
export {
  httpMethodSchema,
  type HttpMethod,
  businessRefusalSchema,
  maxResponseBytesSchema,
} from "../../shared/program/operation.js"
export {
  workloadBounds,
  operationValueMaxLength,
  operationRequestFields,
  operationNameSchema,
  workloadOperationIssues,
  workloadOperationSchema,
  type WorkloadOperation,
} from "./workload-operation.js"

export { workloadDataInputIssues } from "./workload-data.js"

/** The largest nominal rate a Workload may declare: a data-type bound, not a capacity promise. */
export const MAX_NOMINAL_RATE = 1_000_000
export { MAX_RUN_VUS }

/**
 * `{kind: "open", nominalRate}`: iterations arrive at a set rate whatever the target's latency, so
 * a slow target shows up as queued work and errors.
 */
const openModelSchema = Schema.Struct({
  kind: Schema.Literal("open"),
  /**
   * The nominal rate in business operations per second, in whole milli: «100 заказов/мин», not
   * requests. Each step is sent once per iteration,
   * so a request's rate is its business operations' share of this rate.
   */
  nominalRate: positiveRpsSchema.check(Schema.isLessThanOrEqualTo(MAX_NOMINAL_RATE)),
  /**
   * How iterations are spaced at that rate: `uniform` (default) every 1/rate s, `poisson` at random
   * moments with the same mean rate (exponential gaps, bursts as from independent users), the same
   * moments on a rerun of the same run id.
   */
  arrivals: Schema.optionalKey(Schema.Literals(["uniform", "poisson"])),
})
/** A user's pause after each iteration: `2s`, `500ms` or a uniform range `1s-5s`. */
export const THINK_PATTERN = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+(?:-(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+)?$/u
/**
 * `{kind: "closed", users, maxRate}`: a fixed population (operators of an internal CRM, a worker
 * pool) where each user starts the next iteration after the previous one and a pause. The rate
 * follows the target's latency; `maxRate` is its ceiling: by any moment the generator has started at
 * most `maxRate` iterations per second of the run, each user at most one per `users / maxRate` s, and
 * the key's rate ceiling applies to it. The price does not depend on it: a run pays for its machine's minutes.
 */
const closedModelSchema = Schema.Struct({
  kind: Schema.Literal("closed"),
  users: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_RUN_VUS)),
  maxRate: positiveRpsSchema.check(Schema.isLessThanOrEqualTo(MAX_NOMINAL_RATE)),
  /** The string, or a distribution (cli/pause.ts). */
  think: Schema.optionalKey(
    Schema.Union([
      Schema.String.check(
        Schema.isPattern(THINK_PATTERN, { message: "think is a pause such as 2s, 500ms or a range 1s-5s" }),
      ),
      Schema.Record(Schema.String, Schema.Json),
    ]),
  ),
  /** From the start of a user's iteration to the start of the next: `10s` or a range; with `think` the longer holds. */
  pace: Schema.optionalKey(Schema.String),
  /** Seconds (or `30s`, `2m`) to start all users linearly; 0 starts them at once. */
  rampUp: Schema.optionalKey(Schema.Union([Schema.Int, Schema.String])),
  /** Refused with a reason: users start their next iteration after the previous one and a pause, not at a rate. */
  arrivals: Schema.optionalKey(Schema.Unknown),
}).check(
  Schema.makeFilter(
    (model) =>
      model.arrivals === undefined ||
      "model.arrivals spaces an open model's rate (uniform or poisson); a closed model's users start each iteration after the previous one and a think pause: drop arrivals or use kind: open with nominalRate",
  ),
)
export const workloadModelSchema = Schema.Union([openModelSchema, closedModelSchema])
export type WorkloadModel = typeof workloadModelSchema.Type

export const sloPercentileSchema = Schema.Literals(["p50", "p90", "p95", "p99"])
/** One SLO part: `{latency?: {percentile, maxMs}, errorRatio?}`, at least one of them. */
export const sloPartSchema = Schema.Struct({
  latency: Schema.optionalKey(Schema.Struct({ percentile: sloPercentileSchema, maxMs: positiveSafeInteger })),
  errorRatio: Schema.optionalKey(ratioSchema),
}).check(
  Schema.makeFilter(
    (part) =>
      part.latency !== undefined ||
      part.errorRatio !== undefined ||
      "An SLO part declares a latency, an error ratio or both",
  ),
)
/**
 * The Workload SLO: desired quality only, the AND of every declared part, declared per business
 * operation. Only `--stop-when slo` reads it.
 */
export const sloSchema = Schema.Struct({
  default: Schema.optionalKey(sloPartSchema),
  perBusinessOperation: withDefault(Schema.Record(businessOperationIdSchema, sloPartSchema), {}),
  aggregate: Schema.optionalKey(sloPartSchema),
}).check(
  Schema.makeFilter(
    (slo) =>
      slo.default !== undefined ||
      slo.aggregate !== undefined ||
      Object.keys(slo.perBusinessOperation).length > 0 ||
      "An SLO declares at least one part",
  ),
)
export type Slo = typeof sloSchema.Type

/** A Workload's name, within `workloadBounds`. */
export const workloadNameSchema = trimmedString(1, workloadBounds.nameMaxLength)

const workloadContentFields = {
  name: workloadNameSchema,
  model: workloadModelSchema,
  /** The catalog of request shapes the steps of the business operations send. */
  operations: Schema.NonEmptyArray(workloadOperationSchema).check(Schema.isMaxLength(workloadBounds.operations)),
  /** The customer actions the Workload loads; every operation is a step of one. */
  businessOperations: Schema.NonEmptyArray(businessOperationSchema).check(
    Schema.isMaxLength(businessOperationBounds.businessOperations),
  ),
  /** A positive integer weight per business operation; its share is the weight over the sum. */
  mix: Schema.Record(
    businessOperationIdSchema,
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(workloadBounds.mixWeight.minimum),
      Schema.isLessThanOrEqualTo(workloadBounds.mixWeight.maximum),
    ),
  ),
  slo: Schema.optionalKey(sloSchema),
  /** A business operation run once before the load; its step outputs feed `{kind: setup}` inputs. */
  setup: Schema.optionalKey(setupSchema),
  /** A business operation run once after the load. */
  teardown: Schema.optionalKey(teardownSchema),
  /** Business operations outside the mix, each at its own rate for the whole run, reported apart. */
  background: Schema.optionalKey(
    Schema.Record(
      businessOperationIdSchema,
      Schema.Struct({ rate: positiveRpsSchema.check(Schema.isLessThanOrEqualTo(MAX_NOMINAL_RATE)) }),
    ).check(Schema.isMaxProperties(8)),
  ),
  /** The steps of a user of each business operation before its first and after its last iteration. */
  userSteps: Schema.optionalKey(
    Schema.Record(
      businessOperationIdSchema,
      Schema.Struct({
        userSetup: Schema.optionalKey(businessOperationIdSchema),
        userTeardown: Schema.optionalKey(businessOperationIdSchema),
      }),
    ),
  ),
  /** Mix business operations whose every iteration is a room of `size` members (load-rooms). */
  rooms: Schema.optionalKey(
    Schema.Record(
      businessOperationIdSchema,
      Schema.Struct({ size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2), Schema.isLessThanOrEqualTo(64)) }),
    ).check(Schema.isMaxProperties(8)),
  ),
  /** Accepted for compatibility with older documents and ignored: which result proposed the SLO. */
  sloSuggestion: Schema.optionalKey(Schema.Struct({ resultId: resultIdSchema })),
  /** Today's fixed correlation profile: Load Run id header and W3C trace context. */
  correlation: externalHttpCorrelationProfileSchema,
  /**
   * `LOAD/data` files of the folder, canonical bytes by data name: part of the generator's
   * execution spec, never of a log or report.
   */
  data: Schema.optionalKey(workloadDataSchema),
  /** Refused with an explanation: flows are Arazzo workflows, not hardcoded journey scripts. */
  journey: Schema.optionalKey(
    Schema.Never.annotate({
      message: "Hardcoded journey scripts are not supported; describe flows in Arazzo workflows",
    }),
  ),
} as const
type WorkloadContentCheckable = Readonly<{
  operations: readonly WorkloadOperation[]
  businessOperations: readonly BusinessOperation[]
  mix: Readonly<Record<string, number>>
  slo?: Slo
  data?: WorkloadData
  setup?: SetupValue
  teardown?: SetupValue
  background?: Readonly<Record<string, unknown>>
  userSteps?: Readonly<Record<string, { readonly userSetup?: string; readonly userTeardown?: string }>>
  rooms?: Readonly<Record<string, { readonly size: number }>>
}>
/**
 * Cross-field rules of a Workload's content: unique operation and business operation ids and
 * names, the rules of each business operation (`businessOperationIssues`), no operation outside
 * every business operation, a mix weight for exactly the business operations, SLO parts only for
 * declared ones, and row data that exists.
 */
function workloadContentIssues(value: WorkloadContentCheckable): ReadonlyArray<Schema.FilterIssue> {
  const operations = new Map(value.operations.map((operation) => [operation.id as string, operation]))
  const declared = new Set(value.businessOperations.map(({ id }) => id as string))
  return [
    ...uniquenessIssues(value),
    ...value.businessOperations.flatMap((businessOperation, index) =>
      issuesAt(
        ["businessOperations", index],
        businessOperationIssues(businessOperation, operations, value.rooms?.[businessOperation.id]?.size),
      ),
    ),
    ...coverageIssues(value, declared),
    ...roleIssues(value, declared),
    ...workloadDataInputIssues(value),
    ...groupIssues(value.businessOperations.filter(({ id }) => !roleWorkflows(value).has(id))).map((issue) => ({
      path: ["businessOperations"],
      issue,
    })),
  ]
}

/** The workflows outside the mix: setup, teardown and background ones. */
export function roleWorkflows(
  value: Pick<WorkloadContentCheckable, "setup" | "teardown" | "background" | "userSteps">,
): ReadonlySet<string> {
  return new Set([
    ...setupWorkflows(value.setup),
    ...setupWorkflows(value.teardown),
    ...Object.keys(value.background ?? {}),
    ...Object.values(value.userSteps ?? {}).flatMap((sides) => Object.values(sides)),
  ])
}

/**
 * Setup, teardown and background workflows: declared, distinct and outside the mix; a `{kind: setup}` input reads a step output the setup workflow declares.
 */
function roleIssues(value: WorkloadContentCheckable, declared: ReadonlySet<string>): Schema.FilterIssue[] {
  const issues: Schema.FilterIssue[] = []
  const roles: Array<[string, string]> = [
    ...setupWorkflows(value.setup).map((id) => ["setup", id] as [string, string]),
    ...setupWorkflows(value.teardown).map((id) => ["teardown", id] as [string, string]),
    ...Object.keys(value.background ?? {}).map((id) => ["background", id] as [string, string]),
  ]
  const seen = new Set<string>()
  for (const [role, id] of roles) {
    const path = role === "background" ? ["background", id] : [role]
    if (!declared.has(id))
      issues.push({ path, issue: `The ${role} workflow \`${id}\` is not a workflow of the document` })
    if (seen.has(id))
      issues.push({
        path,
        issue: `Workflow \`${id}\` has two roles; setup, teardown and background workflows are distinct`,
      })
    seen.add(id)
    if (Object.hasOwn(value.mix, id))
      issues.push({
        path: ["mix", id],
        issue: `The ${role} workflow \`${id}\` runs outside the mix; remove its weight`,
      })
  }
  return [...issues, ...setupRowIssues(value, declared), ...setupInputIssues(value)]
}

type Businesses = Pick<WorkloadContentCheckable, "businessOperations" | "setup">
type SetupInput = Extract<BusinessOperation["inputs"][string], { kind: "setup" }>

/** Подготовки, которые могли дать вход: названная им или все, где есть такой выход. */
export function setupSources({ businessOperations, setup }: Businesses, generator: SetupInput): readonly string[] {
  const from = Result.getOrUndefined(parseValueReference(generator.from))
  if (from?.kind !== "step_output") return []
  return setupWorkflows(setup).filter((id) => {
    const business = businessOperations.find((candidate) => candidate.id === id)
    return (
      business !== undefined &&
      (generator.workflow ?? id) === id &&
      stepOutputNames(business, from.stepId).includes(from.output)
    )
  })
}

/** Подготовки, чьи выходы читает workflow вместе с теми, что он вызывает. */
function setupsRead(value: Businesses, business: BusinessOperation): readonly string[] {
  const inputs =
    business.program === undefined
      ? [business.inputs]
      : [...reachableWorkflows(business.program)].map((id) => business.program?.workflows[id]?.inputs ?? {})
  return inputs
    .flatMap((own) => Object.values(own))
    .flatMap((generator) => (generator.kind === "setup" ? setupSources(value, generator).slice(0, 1) : []))
}

/** Строки `setup` или `teardown`; чтение чужих выходов — тоже ожидание. */
export function orderedSetups(value: Businesses, rows: SetupValue | undefined): readonly SetupRow[] {
  return setupRows(rows).map((row) => {
    const business = value.businessOperations.find(({ id }) => id === row.workflow)
    return business === undefined
      ? row
      : { ...row, dependsOn: [...new Set([...row.dependsOn, ...setupsRead(value, business)])] }
  })
}

/** Строки списков: имена есть, круга нет, чужая подготовка не читается. */
function setupRowIssues(value: WorkloadContentCheckable, declared: ReadonlySet<string>): Schema.FilterIssue[] {
  const issues: Schema.FilterIssue[] = []
  const roles = roleWorkflows(value)
  const setups = orderedSetups(value, value.setup)
  const names = new Set(setups.map(({ workflow }) => workflow))
  const servedBy = new Map(setups.map((row) => [row.workflow, row.for]))
  setups.forEach((row, index) => {
    for (const id of row.for)
      if (!declared.has(id) || (roles.has(id) && !Object.hasOwn(value.background ?? {}, id)))
        issues.push({ path: ["setup", index, "for"], issue: `\`${id}\` is not a workflow of the mix or background` })
    for (const id of row.dependsOn) {
      const given = servedBy.get(id) ?? []
      if (given.length > 0 && (row.for.length === 0 || !row.for.every((name) => given.includes(name))))
        issues.push({
          path: ["setup", index],
          issue: `Setup \`${row.workflow}\` needs setup \`${id}\`, which is not \`for\` all of its workflows`,
        })
    }
  })
  for (const [role, rows] of [
    ["setup", setups],
    ["teardown", orderedSetups(value, value.teardown)],
  ] as const)
    rows.forEach((row, index) => {
      for (const id of row.dependsOn)
        if (!names.has(id))
          issues.push({ path: [role, index, "dependsOn"], issue: `\`${id}\` is not a workflow of \`setup\`` })
    })
  const ready = new Set<string>()
  for (const _ of setups)
    for (const row of setups) if (row.dependsOn.every((id) => ready.has(id) || !names.has(id))) ready.add(row.workflow)
  const stuck = setups.filter(({ workflow }) => !ready.has(workflow))
  if (stuck.length > 0)
    issues.push({
      path: ["setup"],
      issue: `Setups wait for each other in a circle: ${stuck.map(({ workflow }) => workflow).join(", ")}`,
    })
  for (const business of value.businessOperations.filter(
    ({ id }) => !roles.has(id) || Object.hasOwn(value.background ?? {}, id),
  ))
    for (const id of new Set(setupsRead(value, business))) {
      const given = servedBy.get(id) ?? []
      if (given.length > 0 && !given.includes(business.id))
        issues.push({
          path: ["setup"],
          issue: `Workflow \`${business.id}\` reads setup \`${id}\`, which is not \`for\` it`,
        })
    }
  return issues
}

/** Каждый вход `{kind: setup}` берёт выход одной известной подготовки, и не своей. */
function setupInputIssues(value: WorkloadContentCheckable): Schema.FilterIssue[] {
  const setups = setupWorkflows(value.setup)
  const owners = new Map(
    setups.flatMap((id) => {
      const business = value.businessOperations.find((candidate) => candidate.id === id)
      if (business === undefined) return []
      return [[id, new Set(business.program === undefined ? [id] : reachableWorkflows(business.program))] as const]
    }),
  )
  return inputGenerators(value.businessOperations).flatMap(({ workflowId, generator, path }) => {
    if (generator.kind !== "setup") return []
    const refuse = (issue: string) => [{ path, issue }]
    if (setups.length === 0)
      return refuse("A setup input needs x-capacitylab-load.setup: the workflow that produces it")
    if (generator.workflow !== undefined && !setups.includes(generator.workflow))
      return refuse(`\`${generator.workflow}\` is not a workflow of \`setup\``)
    const sources = setupSources(value, generator)
    if (
      setups.length === 1 || sources.length === 1
        ? owners.get(sources[0] ?? setups[0]!)?.has(workflowId)
        : generator.workflow === workflowId
    )
      return refuse("The setup workflow cannot read its own outputs as a setup input; use $steps there")
    if (sources.length === 0)
      return refuse(
        `\`${generator.from}\` is not an output the setup workflow \`${generator.workflow ?? setups.join("`, `")}\` declares`,
      )
    return sources.length === 1
      ? []
      : refuse(`\`${generator.from}\` is an output of ${sources.join(" and ")}: name one with \`workflow\``)
  })
}

/** The declared inputs of every workflow; the library that several structured roots carry counts once. */
function inputGenerators(businesses: readonly BusinessOperation[]) {
  const library = new Set<string>()
  return businesses.flatMap(({ id, inputs, program }, index) => {
    const at: PropertyKey[] = ["businessOperations", index]
    const own =
      program === undefined
        ? [{ workflowId: id as string, inputs, path: at }]
        : Object.entries(program.workflows).flatMap(([workflowId, workflow]) => {
            if (library.has(workflowId)) return []
            library.add(workflowId)
            return [{ workflowId, inputs: workflow.inputs, path: [...at, "program", "workflows", workflowId] }]
          })
    return own.flatMap(({ workflowId, inputs: declared, path }) =>
      Object.entries(declared).map(([name, generator]) => ({
        workflowId,
        generator,
        path: [...path, "inputs", name],
      })),
    )
  })
}

const duplicated = (values: readonly string[]) => new Set(values).size !== values.length

/** Operation and business operation ids and names are unique. */
function uniquenessIssues(value: WorkloadContentCheckable): Schema.FilterIssue[] {
  const issues: Schema.FilterIssue[] = []
  if (duplicated(value.operations.map((operation) => operation.id)))
    issues.push({ path: ["operations"], issue: "Operation ids must be unique" })
  if (duplicated(value.operations.map((operation) => operation.name)))
    issues.push({ path: ["operations"], issue: "Operation names must be unique" })
  if (duplicated(value.businessOperations.map(({ id }) => id)))
    issues.push({ path: ["businessOperations"], issue: "Business operation ids must be unique" })
  if (duplicated(value.businessOperations.map(({ name }) => name)))
    issues.push({ path: ["businessOperations"], issue: "Business operation names must be unique" })
  return issues
}

/**
 * Every operation is a step of a business operation; the mix weighs exactly the business
 * operations; SLO parts name only declared ones.
 */
function coverageIssues(value: WorkloadContentCheckable, declared: ReadonlySet<string>): Schema.FilterIssue[] {
  const stepped = new Set(
    value.businessOperations.flatMap((business) =>
      businessRequestDeclarations(business).map(({ operationId }) => operationId),
    ),
  )
  return [
    ...value.operations.flatMap((operation, index) =>
      stepped.has(operation.id)
        ? []
        : [
            {
              path: ["operations", index],
              issue: `Operation \`${operation.id}\` is a step of no business operation; add it as a step of one, or a business operation of its own, or remove it`,
            },
          ],
    ),
    ...[...declared].flatMap((id) =>
      Object.hasOwn(value.mix, id) || roleWorkflows(value).has(id)
        ? []
        : [{ path: ["mix"], issue: `Business operation ${id} needs a mix weight` }],
    ),
    ...Object.keys(value.mix).flatMap((id) =>
      declared.has(id) ? [] : [{ path: ["mix", id], issue: "Mix names an unknown business operation" }],
    ),
    ...Object.keys(value.slo?.perBusinessOperation ?? {}).flatMap((id) =>
      declared.has(id)
        ? []
        : [
            {
              path: ["slo", "perBusinessOperation", id],
              issue: "SLO names an unknown business operation",
            },
          ],
    ),
  ]
}

/** The Workload input the Arazzo import produces: its content under a schema tag. */
export const workloadInputSchema = Schema.Struct({
  schema: Schema.Literal("capacitylab.workload"),
  ...workloadContentFields,
}).check(Schema.makeFilter(workloadContentIssues))
export type WorkloadInput = typeof workloadInputSchema.Type

/**
 * The secret names used by HTTP placements and business-operation inputs, each once, sorted.
 */
export function workloadSecretNames(
  content: Readonly<{
    operations: readonly Pick<WorkloadOperation, "secrets">[]
    businessOperations: readonly Pick<BusinessOperation, "inputs" | "program">[]
  }>,
): AccountSecretName[] {
  return [
    ...new Set([
      ...content.operations.flatMap((operation) => operation.secrets.map((reference) => reference.name)),
      ...content.businessOperations.flatMap((business) =>
        businessInputGenerators(business).flatMap(({ input }) => (input.kind === "secret" ? [input.name] : [])),
      ),
    ]),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** The refusals of Workload schema validation. */
export const workloadRefusalSchema = workloadInvalidRefusalSchema
export type WorkloadRefusal = typeof workloadRefusalSchema.Type

/**
 * Decodes a Workload input strictly: every schema and placement issue is one `workload_invalid`
 * with JSON Pointers into the input. Secret existence (`secret_missing`) is the caller's next
 * check.
 */
export function decodeWorkloadInput(input: unknown): Result.Result<WorkloadInput, WorkloadRefusal> {
  const decoded = decodeStrictResult(workloadInputSchema, input)
  if (Result.isFailure(decoded)) {
    const [first, ...rest] = schemaRefusalIssues(decoded.failure)
    const issues: readonly [RefusalIssue, ...RefusalIssue[]] = first
      ? [first, ...rest]
      : [{ pointer: "", message: "The Workload is invalid" }]
    return Result.fail({ code: "workload_invalid", issues } satisfies WorkloadInvalidRefusal)
  }
  return Result.succeed(decoded.success)
}
