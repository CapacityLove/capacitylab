import { jsonSelectorSchema } from "./json-selector-schema"
import { MAX_PAUSE_MS, PauseShape } from "./client.js"
import { jsonPathConditionIssues, type JsonSelector } from "./json-selection"
import { jmesPathIssues } from "./jmespath"
import { Schema } from "effect"
import { withDefault } from "./effect-schema-primitives"
import { ID_PATTERN, NAME_PATTERN } from "./ids"
import { stepValueSchema } from "./business-expressions"
import { workflowConditionSchema } from "./workflow-conditions"
import { allNodes, blockDepth } from "../workflow-nodes"

/** Execution budgets, not an arbitrary short linear workflow profile. */
export const workflowProgramBounds = {
  workflows: 100,
  nodes: 1024,
  requests: 1_000_000,
  transitions: 100_000,
  depth: 32,
  concurrency: 32,
  seconds: 3600,
  arrayItems: 1000,
} as const
/** How deep blocks of steps nest; the engine has the same limit. */
export const MAX_BLOCK_DEPTH = 8
export const MAX_BRANCHES = 32
export const MAX_FOREACH_CONCURRENCY = 32
export const MAX_BRANCH_WEIGHT = 1_000_000
/** A switch of 32 cases checks that all earlier ones were skipped. */
const MAX_WHEN = 40
const id = Schema.String.check(Schema.isPattern(ID_PATTERN))
const expression = Schema.String.check(Schema.isMaxLength(8192))
const name = Schema.String.check(Schema.isPattern(NAME_PATTERN))
const actionName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
const count = (maximum: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(maximum))
const seconds = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(workflowProgramBounds.seconds),
)

/** Declarative comparisons; no executable expression language reaches the Generator. */
export const workflowCriterionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("jsonpath"),
    context: expression,
    condition: expression.check(
      Schema.makeFilter((text) => {
        const issues = jsonPathConditionIssues(text)
        return issues.length === 0 || issues.join("; ")
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("jmespath"),
    context: expression,
    condition: expression.check(
      Schema.makeFilter((text) => {
        const issues = jmesPathIssues(text)
        return issues.length === 0 || issues.join("; ")
      }),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("expression"), tokens: workflowConditionSchema }),
  Schema.Struct({
    left: expression,
    op: Schema.Literals(["==", "!=", "<", "<=", ">", ">="]),
    right: Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
  }),
  Schema.Struct({ left: expression, op: Schema.Literals(["exists", "not_exists"]) }),
])
export type WorkflowCriterion = typeof workflowCriterionSchema.Type
const argumentsSchema = Schema.Record(name, Schema.Json)
const destination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("step"), stepId: id }),
  Schema.Struct({
    kind: Schema.Literal("workflow"),
    workflowId: id,
    arguments: withDefault(argumentsSchema, {}),
  }),
])
export const workflowActionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("end"),
    name: actionName,
    criteria: withDefault(Schema.Array(workflowCriterionSchema), []),
  }),
  Schema.Struct({
    kind: Schema.Literal("goto"),
    name: actionName,
    target: destination,
    criteria: withDefault(Schema.Array(workflowCriterionSchema), []),
  }),
  Schema.Struct({
    kind: Schema.Literal("retry"),
    name: actionName,
    target: withDefault(Schema.Union([Schema.Struct({ kind: Schema.Literal("self") }), destination]), { kind: "self" }),
    retryLimit: withDefault(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1000)), 1),
    retryAfterSeconds: withDefault(seconds, 0),
    criteria: withDefault(Schema.Array(workflowCriterionSchema), []),
  }),
  /** Leaves the named loop around the step, or its current pass. */
  Schema.Struct({
    kind: Schema.Literals(["break", "continue"]),
    name: actionName,
    target: Schema.Struct({ kind: Schema.Literal("step"), stepId: id }),
    criteria: withDefault(Schema.Array(workflowCriterionSchema), []),
  }),
  /** Ends the iteration, and with it the run (`graceful`, `now`), its verdict (`mark`) or this user (`user`). */
  Schema.Struct({
    kind: Schema.Literal("stop"),
    name: actionName,
    stop: Schema.Struct({
      mode: Schema.Literals(["graceful", "now", "mark", "user"]),
      /** How many times the action fires in the whole run before it takes effect. */
      after: count(1_000_000),
      verdict: Schema.Literals(["fail", "inconclusive"]),
      reason: Schema.String.check(Schema.isMaxLength(1000)),
    }),
    criteria: withDefault(Schema.Array(workflowCriterionSchema), []),
  }),
])
export type WorkflowAction = typeof workflowActionSchema.Type
const loopSeconds = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(workflowProgramBounds.seconds),
)
/** The longest `every` and `after` of a background, and how many of them one iteration has. */
export const MAX_BACKGROUND_MS = 3_600_000
/** `maxTotal` and `atMostEvery` of a step. */
export const MAX_LIMIT_TOTAL = 1_000_000_000
export const MIN_EVERY_MS = 1_000
export const MAX_EVERY_MS = 86_400_000
export const MAX_EVERY_JITTER = 0.5
/** Whose turn it is: iterations of the whole run or passes of one user. */
export const turnScope = Schema.Literals(["run", "user"])
export const MAX_BACKGROUNDS = 4
/** A literal: a value in a name would make a row per value. */
export const groupName = Schema.String.check(
  Schema.isPattern(/^[^/${}\p{Cc}]{1,64}$/u, { message: "A group is 1-64 characters of plain text, without / $ { }" }),
)
const paceMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(3_600_000))
/** What every loop but `foreach` takes. */
const loopFields = {
  maxItems: count(10_000),
  /** Outputs of the steps inside, one value per pass. */
  collect: Schema.optionalKey(Schema.Array(name).check(Schema.isUnique())),
  /** The input that holds the pass number, from 0. */
  indexInput: Schema.optionalKey(name),
  /** Between the starts of two passes. */
  paceMinMs: Schema.optionalKey(paceMs),
  paceMaxMs: Schema.optionalKey(paceMs),
}
export const workflowControlsSchema = Schema.Struct({
  maxVisits: withDefault(count(10_000), 100),
  schedule: withDefault(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("sequence") }),
      Schema.Struct({
        kind: Schema.Literal("dependencies"),
        steps: Schema.Array(id).check(Schema.isUnique()),
      }),
    ]),
    { kind: "sequence" },
  ),
  repetition: withDefault(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("once") }),
      Schema.Struct({
        kind: Schema.Literal("foreach"),
        from: expression,
        input: name,
        maxItems: count(workflowProgramBounds.arrayItems),
        /** Passes at once; more than one keep the outputs of their steps to themselves. */
        concurrency: Schema.optionalKey(count(MAX_FOREACH_CONCURRENCY)),
        /** Items `offset` to `end` of the list, `end` not included. */
        offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        end: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        /** `continue`: a failed item is null in `items`, and the loop goes on. */
        onItemError: Schema.optionalKey(Schema.Literals(["end", "continue"])),
        indexInput: Schema.optionalKey(name),
      }),
      Schema.Struct({
        kind: Schema.Literal("times"),
        times: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        timesFrom: Schema.optionalKey(expression),
        ...loopFields,
      }),
      Schema.Struct({
        kind: Schema.Literal("while"),
        condition: Schema.Array(workflowCriterionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
        /** `before` a pass: the loop goes on while it holds; `after`: until it holds. */
        test: Schema.Literals(["before", "after"]),
        maxSeconds: Schema.optionalKey(loopSeconds),
        onLimit: Schema.optionalKey(Schema.Literals(["fail", "continue"])),
        ...loopFields,
      }),
      Schema.Struct({
        kind: Schema.Literal("during"),
        seconds: loopSeconds,
        cut: Schema.optionalKey(Schema.Boolean),
        ...loopFields,
      }),
    ]),
    { kind: "once" },
  ),
  /** Without these the node is skipped: no request, pause or action. */
  when: Schema.optionalKey(
    Schema.Array(workflowCriterionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_WHEN)),
  ),
  /** On a block: checked before each step inside as well. */
  whenEach: Schema.optionalKey(Schema.Boolean),
  /** A failure that no action took: end the iteration, go on, leave the nearest block, or end the user as well. */
  onError: Schema.optionalKey(Schema.Literals(["end", "continue", "leave", "end-user"])),
  /** `false`: a failure survived by `onError` does not fail the iteration. */
  affectsOutcome: Schema.optionalKey(Schema.Boolean),
  /** On a block: run it whole again after a failure. */
  blockRetry: Schema.optionalKey(
    Schema.Struct({
      times: count(10),
      delayMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(600_000)),
      /** Forget the outputs of the block and the cookies of the attempt. */
      reset: Schema.optionalKey(Schema.Boolean),
      /** Only after these reasons of a failure. */
      on: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(8))),
    }),
  ),
  /** The summary measures each pass of this node under the name; groups inside add theirs after a slash. */
  group: Schema.optionalKey(groupName),
  /** The outcome of the group, decided at its end by one of the two instead of its steps. */
  successWhen: Schema.optionalKey(
    Schema.Array(workflowCriterionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_WHEN)),
  ),
  failWhen: Schema.optionalKey(
    Schema.Array(workflowCriterionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_WHEN)),
  ),
  /** On a block: its steps run one by one in a random order. */
  shuffle: Schema.optionalKey(Schema.Boolean),
  /** Passes of the whole run (or of each user): the first `total` iterations have one each. */
  limit: Schema.optionalKey(
    Schema.Struct({
      total: count(MAX_LIMIT_TOTAL),
      scope: Schema.optionalKey(turnScope),
      onLimit: Schema.optionalKey(Schema.Literals(["skip", "end"])),
    }),
  ),
  /** A pass at most once in `ms`; `jitter` moves the time by up to this share. */
  every: Schema.optionalKey(
    Schema.Struct({
      ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_EVERY_MS), Schema.isLessThanOrEqualTo(MAX_EVERY_MS)),
      scope: Schema.optionalKey(turnScope),
      jitter: Schema.optionalKey(
        Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(MAX_EVERY_JITTER)),
      ),
    }),
  ),
  beforeSeconds: withDefault(seconds, 0),
  afterSeconds: withDefault(seconds, 0),
  /** On a block outside a loop: it lasts at least this long. */
  paceMinMs: Schema.optionalKey(count(86_400_000)),
  paceMaxMs: Schema.optionalKey(count(86_400_000)),
  onSuccess: withDefault(Schema.Array(workflowActionSchema).check(Schema.isMaxLength(100)), []),
  onFailure: withDefault(Schema.Array(workflowActionSchema).check(Schema.isMaxLength(100)), []),
})

type Controls = typeof workflowControlsSchema.Type
type EncodedControls = typeof workflowControlsSchema.Encoded
type Arguments = Readonly<Record<string, Schema.Json>>
type Outputs = Readonly<Record<string, string | JsonSelector>>
/** Values the step computes itself: they join its outputs in the written order. */
type SetValues = Readonly<Record<string, Schema.Json>>
export type ProgramNode<Request> =
  | Readonly<{
      kind: "request"
      request: Request
      set?: SetValues
      successCriteria: readonly WorkflowCriterion[]
      controls: Controls
    }>
  | Readonly<{
      kind: "call"
      stepId: string
      workflowId: string
      set?: SetValues
      arguments: Arguments
      outputs: Outputs
      successCriteria: readonly WorkflowCriterion[]
      controls: Controls
    }>
  | (Wait & Readonly<{ set?: SetValues; controls: Controls }>)
  | Readonly<{
      kind: "block"
      stepId: string
      steps: readonly [ProgramNode<Request>, ...ProgramNode<Request>[]]
      successCriteria: readonly WorkflowCriterion[]
      controls: Controls
    }>
  | Readonly<{
      kind: "choose"
      stepId: string
      pick: "random" | "rotate" | "cycle"
      scope?: "run" | "user"
      branches: readonly Readonly<{ name: string; weight: number; steps: readonly ProgramNode<Request>[] }>[]
      controls: Controls
    }>
  | Readonly<
      { kind: "background"; steps: readonly [ProgramNode<Request>, ...ProgramNode<Request>[]] } & BackgroundClock & {
          controls: Controls
        }
    >
  | Readonly<{ kind: "stop-background"; stepId: string; target: string; controls: Controls }>
  | Readonly<{ kind: "set"; stepId: string; set: SetValues; controls: Controls }>
  | (Gather & Readonly<{ controls: Controls }>)
/** Passes of a background start every `everyMs`, the first after `afterMs`; one that comes due during another is missed. */
type BackgroundClock = Readonly<{ stepId: string; everyMs: number; afterMs: number; maxTimes?: number }>
export const setValuesSchema = Schema.Record(name, stepValueSchema).check(
  Schema.isMinProperties(1),
  Schema.isMaxProperties(32),
)
const pauseMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(MAX_PAUSE_MS))
/** A pause step: its bounds and the shape between them. */
const nodePauseSchema = Schema.Struct({ minMs: pauseMs, maxMs: pauseMs, shape: Schema.optionalKey(PauseShape) })
type NodePause = typeof nodePauseSchema.Type
/** `simulate`: the pause stands for a request, a share `fail` of which fails; `outputs` are what it returns. */
const simulateSchema = Schema.Struct({
  fail: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
})
/** Iterations wait here until `users` have come or the first has waited `timeoutMs`, and go on at one moment. */
type Gather = Readonly<{ kind: "gather"; stepId: string; users: GatherUsers; timeoutMs: number }>
export const GATHER_MAX_USERS = 25_000
export const gatherUsersSchema = Schema.Union([
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(2), Schema.isLessThanOrEqualTo(GATHER_MAX_USERS)),
  Schema.Literal("all"),
])
type GatherUsers = typeof gatherUsersSchema.Type
export const GATHER_TIMEOUT_MS = { min: 1000, max: 600_000 } as const
type Wait = Readonly<{
  kind: "wait"
  stepId: string
  seconds?: number
  pause?: NodePause
  simulate?: typeof simulateSchema.Type
  outputs?: Arguments
}>
type EncodedProgramNode<Request> =
  | Readonly<{
      kind: "request"
      request: Request
      set?: SetValues
      successCriteria?: readonly WorkflowCriterion[]
      controls?: EncodedControls
    }>
  | Readonly<{
      kind: "call"
      stepId: string
      workflowId: string
      set?: SetValues
      arguments?: Arguments
      outputs?: Outputs
      successCriteria?: readonly WorkflowCriterion[]
      controls?: EncodedControls
    }>
  | (Wait & Readonly<{ set?: SetValues; controls?: EncodedControls }>)
  | Readonly<{
      kind: "block"
      stepId: string
      steps: readonly [EncodedProgramNode<Request>, ...EncodedProgramNode<Request>[]]
      successCriteria?: readonly WorkflowCriterion[]
      controls?: EncodedControls
    }>
  | Readonly<{
      kind: "choose"
      stepId: string
      pick: "random" | "rotate" | "cycle"
      scope?: "run" | "user"
      branches: readonly Readonly<{ name: string; weight: number; steps: readonly EncodedProgramNode<Request>[] }>[]
      controls?: EncodedControls
    }>
  | Readonly<
      {
        kind: "background"
        steps: readonly [EncodedProgramNode<Request>, ...EncodedProgramNode<Request>[]]
      } & BackgroundClock & { controls?: EncodedControls }
    >
  | Readonly<{ kind: "stop-background"; stepId: string; target: string; controls?: EncodedControls }>
  | Readonly<{ kind: "set"; stepId: string; set: SetValues; controls?: EncodedControls }>
  | (Gather & Readonly<{ controls?: EncodedControls }>)
export interface ProgramDefinition<Request, Inputs> {
  readonly inputs: Inputs
  readonly inputSchema: Schema.Json
  readonly steps: readonly [ProgramNode<Request>, ...ProgramNode<Request>[]]
  readonly outputs: Outputs
}
export interface EncodedProgramDefinition<Request, Inputs> {
  readonly inputs?: Inputs
  readonly inputSchema?: Schema.Json
  readonly steps: readonly [EncodedProgramNode<Request>, ...EncodedProgramNode<Request>[]]
  readonly outputs?: Outputs
}
export interface ProgramLimits {
  readonly maxRequests: number
  readonly maxTransitions: number
  readonly maxDepth: number
  readonly maxConcurrency: number
  readonly maxDurationSeconds: number
  readonly maxValueBytes: number
  readonly maxDataBytes: number
}
export interface Program<Request, Inputs> {
  readonly entry: string
  readonly workflows: Readonly<Record<string, ProgramDefinition<Request, Inputs>>>
  readonly limits: ProgramLimits
}
export interface EncodedProgram<Request, Inputs> {
  readonly entry: string
  readonly workflows: Readonly<Record<string, EncodedProgramDefinition<Request, Inputs>>>
  readonly limits?: Partial<ProgramLimits>
}

/** The request schema is owned by business-operations; this builder avoids a schema cycle. */
export function makeWorkflowProgramSchema<Request, EncodedRequest, Generator, EncodedGenerator>(
  request: Schema.Codec<Request, EncodedRequest>,
  generator: Schema.Codec<Generator, EncodedGenerator>,
): Schema.Codec<
  Program<Request, Readonly<Record<string, Generator>>>,
  EncodedProgram<EncodedRequest, Readonly<Record<string, EncodedGenerator>>>
> {
  const controls = withDefault(workflowControlsSchema, {})
  type Nodes = Schema.Codec<
    readonly [ProgramNode<Request>, ...ProgramNode<Request>[]],
    readonly [EncodedProgramNode<EncodedRequest>, ...EncodedProgramNode<EncodedRequest>[]]
  >
  const inner = Schema.suspend((): Nodes => Schema.NonEmptyArray(node))
  const maybeEmpty = Schema.suspend(
    (): Schema.Codec<readonly ProgramNode<Request>[], readonly EncodedProgramNode<EncodedRequest>[]> =>
      Schema.Array(node),
  )
  const node = Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("request"),
      request,
      set: Schema.optionalKey(setValuesSchema),
      successCriteria: withDefault(Schema.Array(workflowCriterionSchema).check(Schema.isMaxLength(100)), []),
      controls,
    }),
    Schema.Struct({
      kind: Schema.Literal("call"),
      stepId: id,
      workflowId: id,
      set: Schema.optionalKey(setValuesSchema),
      arguments: withDefault(argumentsSchema, {}),
      outputs: withDefault(Schema.Record(name, Schema.Union([expression, jsonSelectorSchema])), {}),
      successCriteria: withDefault(Schema.Array(workflowCriterionSchema), []),
      controls,
    }),
    Schema.Struct({
      kind: Schema.Literal("wait"),
      stepId: id,
      seconds: Schema.optionalKey(seconds),
      pause: Schema.optionalKey(nodePauseSchema),
      simulate: Schema.optionalKey(simulateSchema),
      outputs: Schema.optionalKey(argumentsSchema),
      set: Schema.optionalKey(setValuesSchema),
      controls,
    }).check(
      Schema.makeFilter(
        (node) => (node.seconds === undefined) !== (node.pause === undefined) || "A wait has either seconds or a pause",
      ),
    ),
    Schema.Struct({
      kind: Schema.Literal("block"),
      stepId: id,
      steps: inner,
      successCriteria: withDefault(Schema.Array(workflowCriterionSchema), []),
      controls,
    }),
    Schema.Struct({
      kind: Schema.Literal("choose"),
      stepId: id,
      pick: Schema.Literals(["random", "rotate", "cycle"]),
      scope: Schema.optionalKey(turnScope),
      branches: Schema.Array(
        Schema.Struct({
          name: id,
          weight: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(MAX_BRANCH_WEIGHT)),
          steps: maybeEmpty,
        }),
      ).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(MAX_BRANCHES),
        Schema.makeFilter((branches) => branches.some(({ weight }) => weight > 0) || "The weights add up to nothing"),
      ),
      controls,
    }),
    Schema.Struct({
      kind: Schema.Literal("background"),
      stepId: id,
      steps: inner,
      everyMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(MAX_BACKGROUND_MS)),
      afterMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(MAX_BACKGROUND_MS)),
      maxTimes: Schema.optionalKey(count(10_000)),
      controls,
    }),
    Schema.Struct({ kind: Schema.Literal("stop-background"), stepId: id, target: id, controls }),
    Schema.Struct({ kind: Schema.Literal("set"), stepId: id, set: setValuesSchema, controls }),
    Schema.Struct({
      kind: Schema.Literal("gather"),
      stepId: id,
      users: gatherUsersSchema,
      timeoutMs: Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(GATHER_TIMEOUT_MS.min),
        Schema.isLessThanOrEqualTo(GATHER_TIMEOUT_MS.max),
      ),
      controls,
    }),
  ])
  const workflow = Schema.Struct({
    inputs: withDefault(Schema.Record(name, generator), {}),
    inputSchema: withDefault(Schema.Json, { type: "object", properties: {} }),
    steps: Schema.NonEmptyArray(node).check(
      Schema.isMaxLength(workflowProgramBounds.nodes),
      Schema.makeFilter(
        (nodes) => blockDepth(nodes) <= MAX_BLOCK_DEPTH || `Blocks nest at most ${MAX_BLOCK_DEPTH} levels`,
      ),
      Schema.makeFilter(
        (nodes) => allNodes(nodes).length <= workflowProgramBounds.nodes || "Too many steps in one workflow",
      ),
    ),
    outputs: withDefault(Schema.Record(name, Schema.Union([expression, jsonSelectorSchema])), {}),
  })
  return Schema.Struct({
    entry: id,
    workflows: Schema.Record(id, workflow).check(
      Schema.makeFilter(
        (value) => Object.keys(value).length <= workflowProgramBounds.workflows || "Too many workflow definitions",
      ),
    ),
    limits: withDefault(
      Schema.Struct({
        maxRequests: withDefault(count(workflowProgramBounds.requests), 10_000),
        maxTransitions: withDefault(count(workflowProgramBounds.transitions), 10_000),
        maxDepth: withDefault(count(workflowProgramBounds.depth), 16),
        maxConcurrency: withDefault(count(workflowProgramBounds.concurrency), 8),
        maxDurationSeconds: withDefault(count(workflowProgramBounds.seconds), 300),
        maxValueBytes: withDefault(count(1_048_576), 65_536),
        maxDataBytes: withDefault(count(16_777_216), 1_048_576),
      }),
      {},
    ),
  })
}
