/** The cross-field rules of a structured Arazzo workflow program: calls, secrets, outputs and criteria. */
import { outputNames } from "./step-effects.js"
import { insertionsOf } from "../../shared/program/functions.js"
import { pauseShapesOf } from "../../shared/program/client.js"
import {
  keepsOutputs,
  visibleNodes,
  allNodes,
  innerLists,
  innerNodes,
  reachableWorkflows,
} from "../../shared/workflow-nodes.js"
import { isJsonSelector, jsonSelectorIssues, outputContext } from "../../shared/program/json-selection.js"
import { Option, Result, Schema } from "effect"
import { compileWorkflowSteps, workflowNodeId, workflowPrerequisites } from "./workflow-program.js"
import { canonicalJson } from "./canonical-json.js"
import { workflowInputNames } from "./workflow-input-schema.js"
import { NAME } from "../../shared/program/ids.js"
import type { WorkflowCriterion } from "../../shared/program/workflow-model.js"
import {
  type ValueReference,
  stepValueReferences,
  parseStepValue,
  responseReferences,
  parseResponseSelector,
  parseSessionOutputSelector,
  parseStreamOutputSelector,
} from "../../shared/program/business-expressions.js"
import {
  unknownCookieOperation,
  type StepOperationShape,
  type Issue,
  type Path,
  type StepContext,
  isSecretInput,
  referenceIssues,
  secretInput,
  replacementIssues,
  requestBodyPrivacyIssues,
  responseIssues,
  checkIssues,
  inputIssues,
} from "./business-step-issues.js"
import { effectIssues, messageIssues } from "./step-effects.js"
import { observationIssues } from "./step-observations.js"
import { parameterIssues } from "./business-parameter-issues.js"
import { stepHttpIssues } from "./step-http-issues.js"
import {
  type DataGenerator,
  type WorkflowProgram,
  type WorkflowDefinition,
  type WorkflowNode,
} from "./business-operations.js"

function workflowArguments(
  node: WorkflowNode,
): readonly Readonly<{ workflowId: string; arguments: Readonly<Record<string, Schema.Json>> }>[] {
  const calls = node.kind === "call" ? [{ workflowId: node.workflowId, arguments: node.arguments }] : []
  // union-literal: only workflow transfers carry reusable invocation arguments.
  for (const action of [...node.controls.onSuccess, ...node.controls.onFailure])
    if ("target" in action && action.target.kind === "workflow") calls.push(action.target)
  return calls
}

function workflowValueReferences(value: Schema.Json): readonly ValueReference[] {
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(workflowValueReferences)
  const parsed = Result.getOrUndefined(parseStepValue(value))
  return parsed === undefined ? [] : stepValueReferences(parsed)
}

type WorkflowCall = ReturnType<typeof workflowArguments>[number]
function propagatedSecret(
  value: Schema.Json,
  source: ReadonlyMap<string, DataGenerator>,
): Option.Option<DataGenerator> {
  for (const reference of workflowValueReferences(value)) {
    if (reference.kind !== "input") continue
    const generator = source.get(reference.name)
    if (generator !== undefined && isSecretInput(generator)) return Option.some(generator)
  }
  return Option.none()
}
function propagateCallSecrets(
  call: WorkflowCall,
  source: Option.Option<ReadonlyMap<string, DataGenerator>>,
  destination: Option.Option<Map<string, DataGenerator>>,
): boolean {
  if (Option.isNone(source) || Option.isNone(destination)) return false
  let changed = false
  for (const [name, value] of Object.entries(call.arguments)) {
    const generator = propagatedSecret(value, source.value)
    if (Option.isNone(generator) || isSecretInput(destination.value.get(name))) continue
    destination.value.set(name, generator.value)
    changed = true
  }
  return changed
}
/** AccountSecret taint follows renamed formal parameters through every reusable call. */
function workflowSecretInputs(program: WorkflowProgram): ReadonlyMap<string, ReadonlyMap<string, DataGenerator>> {
  const inputs = new Map(
    Object.entries(program.workflows).map(([id, workflow]) => [id, new Map(Object.entries(workflow.inputs))]),
  )
  const calls = Object.entries(program.workflows).flatMap(([source, workflow]) =>
    allNodes<WorkflowNode>(workflow.steps).flatMap((node) => workflowArguments(node).map((call) => ({ source, call }))),
  )
  let changed = true
  while (changed) {
    changed = false
    for (const { source, call } of calls)
      if (
        propagateCallSecrets(
          call,
          Option.fromNullishOr(inputs.get(source)),
          Option.fromNullishOr(inputs.get(call.workflowId)),
        )
      )
        changed = true
  }
  return inputs
}

const MAX_STOP_ACTIONS = 16
/** Срабатывания считаются по имени действия, поэтому под одним именем в workflow — одно действие. */
function stopActionIssues(program: WorkflowProgram): Issue[] {
  const known = new Map<string, string>()
  const issues: Issue[] = []
  for (const [id, workflow] of Object.entries(program.workflows))
    for (const { controls } of allNodes<WorkflowNode>(workflow.steps))
      for (const action of [...controls.onSuccess, ...controls.onFailure]) {
        if (action.kind !== "stop") continue
        const [key, text] = [JSON.stringify([id, action.name]), canonicalJson(action.stop)]
        if ((known.get(key) ?? text) !== text)
          issues.push({ path: ["program"], issue: `Two different \`stop\` actions of ${id} are called ${action.name}` })
        known.set(key, text)
      }
  if (known.size > MAX_STOP_ACTIONS)
    issues.push({ path: ["program"], issue: `At most ${MAX_STOP_ACTIONS} \`stop\` actions, here ${known.size}` })
  return issues
}

export function workflowBusinessIssues(
  business: StepContext["businessOperation"],
  operations: ReadonlyMap<string, StepOperationShape>,
): Issue[] {
  const program = business.program
  if (program === undefined) return []
  const compiled = compileWorkflowSteps(program)
  if (Result.isFailure(compiled)) return compiled.failure.map((issue) => ({ path: ["program"], issue }))
  const issues: Issue[] = stopActionIssues(program)
  if (canonicalJson(compiled.success) !== canonicalJson(business.steps))
    issues.push({
      path: ["steps"],
      issue: "Workflow HTTP summaries and visit bounds must equal the deterministic program compilation",
    })
  const entry = program.workflows[program.entry]
  if (entry !== undefined && canonicalJson(entry.inputs) !== canonicalJson(business.inputs))
    issues.push({
      path: ["inputs"],
      issue: "Root inputs must equal the entry workflow's generator bindings",
    })
  const tainted = workflowSecretInputs(program)
  for (const [id, workflow] of Object.entries(program.workflows))
    issues.push(...workflowDefinitionIssues(id, workflow, business, Option.fromNullishOr(tainted.get(id)), operations))
  // A root carries the whole library, and only what it runs is under its deadline.
  for (const id of reachableWorkflows(program)) {
    const workflow = program.workflows[id]
    if (workflow !== undefined) issues.push(...longSessionIssues(id, workflow, program.limits.maxDurationSeconds))
  }
  return issues
}

/** A session is not cut at the workflow deadline, but the iteration fails right after it. */
function longSessionIssues(id: string, workflow: WorkflowDefinition, limitSeconds: number): Issue[] {
  return nodePlaces(workflow.steps).flatMap(({ node, at }) => {
    if (node.kind !== "request") return []
    const { websocket, voice, streamConfig } = node.request
    const held = [
      ...(websocket?.messages ?? []).map((message) => ("holdMs" in message ? message.holdMs : 0)),
      ...(voice?.turns ?? []).map((turn) => (turn.kind === "hold" ? turn.ms : 0)),
      ...(streamConfig?.commands ?? []).map((command) => ("holdMs" in command ? command.holdMs : command.timeoutMs)),
    ].reduce((sum, ms) => sum + ms / 1000, 0)
    if (held < limitSeconds) return []
    return [
      {
        path: ["program", "workflows", id, ...at],
        issue: `The step holds its session for ${held} s, and the workflow may run for ${limitSeconds} s: raise execution.limits maxDurationSeconds (at most 3600) or shorten the hold`,
      },
    ]
  })
}

/** Узлы workflow с местом в программе; шаги блока — сразу за ним. */
const nodePlaces = (
  nodes: readonly WorkflowNode[],
  at: Path = [],
): readonly Readonly<{ node: WorkflowNode; at: Path }>[] =>
  nodes.flatMap((node, index) => {
    const here = [...at, "steps", index]
    return [{ node, at: here }, ...innerLists(node).flatMap((list) => nodePlaces(list.steps, [...here, ...list.at]))]
  })

const setValuesOf = (node: WorkflowNode) => ("set" in node && node.set !== undefined ? node.set : {})
const workflowNodeOutputNames = (node: WorkflowNode): readonly string[] => [
  ...new Set([...ownOutputNames(node), ...Object.keys(setValuesOf(node))]),
]
function ownOutputNames(node: WorkflowNode): readonly string[] {
  switch (node.kind) {
    case "request":
      return outputNames(node.request)
    case "call":
      return Object.keys(node.outputs)
    case "wait":
      return Object.keys(node.outputs ?? {})
    case "block":
    case "background":
    case "stop-background":
    case "gather":
    case "choose":
    case "set":
      return []
  }
}
function workflowStepOutputNames(node: WorkflowNode): readonly string[] {
  switch (node.controls.repetition.kind) {
    case "once":
      return workflowNodeOutputNames(node)
    case "foreach":
      return ["items"]
    default:
      return [...new Set([...workflowNodeOutputNames(node), ...(node.controls.repetition.collect ?? [])])]
  }
}
/** The outputs a step of the business operation leaves: of its list, or of its program's entry workflow. */
export function stepOutputNames(business: StepContext["businessOperation"], stepId: string): readonly string[] {
  const { program } = business
  if (program === undefined)
    return outputNames(business.steps.find((candidate) => candidate.stepId === stepId) ?? { outputs: {} })
  const node = allNodes<WorkflowNode>(program.workflows[program.entry]?.steps ?? []).find(
    (candidate) => workflowNodeId(candidate) === stepId,
  )
  return node === undefined ? [] : workflowStepOutputNames(node)
}
/** Внутри цикла видны ещё его элемент и номер прохода. */
function withLoopInputs(
  business: StepContext["businessOperation"],
  { controls: { repetition } }: WorkflowNode,
): StepContext["businessOperation"] {
  if (repetition.kind === "once") return business
  const names = [repetition.kind === "foreach" ? repetition.input : undefined, repetition.indexInput]
  const own = names.flatMap((name) => (name === undefined ? [] : [[name, { kind: "iteration" as const }] as const]))
  return own.length === 0 ? business : { ...business, inputs: { ...business.inputs, ...Object.fromEntries(own) } }
}

function workflowDefinitionIssues(
  id: string,
  workflow: WorkflowDefinition,
  business: StepContext["businessOperation"],
  tainted: Option.Option<ReadonlyMap<string, DataGenerator>>,
  operations: ReadonlyMap<string, StepOperationShape>,
): Issue[] {
  const inputs = new Map(Option.getOrElse(tainted, () => new Map<string, DataGenerator>()))
  for (const name of workflowInputNames(workflow.inputSchema))
    if (!inputs.has(name)) inputs.set(name, { kind: "iteration" })
  const scoped = { ...business, inputs: Object.fromEntries(inputs) }
  const all = allNodes<WorkflowNode>(workflow.steps)
  const declaredOutputs = new Map(all.map((node) => [workflowNodeId(node), workflowStepOutputNames(node)]))
  const issues = issuesAt(["program", "workflows", id], inputIssues(scoped, declaredOutputs))
  /** Шаг внутри параллельного foreach — и сам foreach. */
  const hidden = new Map(
    all
      .filter(keepsOutputs)
      .flatMap((node) =>
        allNodes<WorkflowNode>(innerNodes(node)).map((inner) => [workflowNodeId(inner), workflowNodeId(node)] as const),
      ),
  )
  const positions = new Map(all.map((node, index) => [workflowNodeId(node), index]))
  /** Что шаг видит: сделанное до его списка и своими предшественниками вместе с шагами внутри их блоков. */
  const listIssues = (
    nodes: readonly WorkflowNode[],
    before: readonly WorkflowNode[],
    at: Path,
    business: StepContext["businessOperation"],
  ): readonly Issue[] => {
    const prerequisites = workflowPrerequisites(nodes)
    return nodes.flatMap((node, index) => {
      const stepId = workflowNodeId(node)
      const ready = prerequisites.get(stepId)
      const done = [...before, ...visibleNodes(nodes.filter((candidate) => ready?.has(workflowNodeId(candidate))))]
      const context: StepContext = {
        businessOperation: business,
        earlier: new Map(done.map((candidate) => [workflowNodeId(candidate), workflowStepOutputNames(candidate)])),
        invokedWorkflows: new Set(
          done.flatMap((candidate) => workflowArguments(candidate).map((call) => call.workflowId)),
        ),
        positions,
        hidden,
        index: positions.get(stepId) ?? index,
        stepId,
      }
      const here = [...at, "steps", index]
      return [
        ...workflowNodeIssues(node, context, operations, here),
        ...innerLists(node).flatMap((list) =>
          listIssues(list.steps, done, [...here, ...list.at], withLoopInputs(business, node)),
        ),
      ]
    })
  }
  issues.push(...listIssues(workflow.steps, [], ["program", "workflows", id], scoped))
  const final: StepContext = {
    businessOperation: scoped,
    earlier: new Map(visibleNodes(workflow.steps).map((node) => [workflowNodeId(node), workflowStepOutputNames(node)])),
    hidden,
    invokedWorkflows: new Set(all.flatMap((node) => workflowArguments(node).map((call) => call.workflowId))),
    positions,
    index: all.length,
    stepId: id,
  }
  for (const [name, expression] of Object.entries(workflow.outputs))
    issues.push(...workflowExpressionIssues(expression, final, ["program", "workflows", id, "outputs", name], false))
  return issues
}

function workflowExpressionIssues(value: Schema.Json, context: StepContext, path: Path, allowSecret: boolean): Issue[] {
  if (isJsonSelector(value)) {
    const issues = jsonSelectorIssues(value)
    return issues.length === 0
      ? workflowExpressionIssues(value.context, context, [...path, "context"], false)
      : issues.map((issue) => ({ path, issue }))
  }
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([key, item]) =>
      workflowExpressionIssues(item, context, [...path, key], allowSecret),
    )
  const parsed = parseStepValue(value)
  if (Result.isFailure(parsed)) return [{ path, issue: parsed.failure }]
  if (parsed.success.kind === "literal") return []
  const references = stepValueReferences(parsed.success)
  const issues = references.flatMap((reference) => referenceIssues(reference, context, path))
  if (
    (!allowSecret || parsed.success.kind === "interpolated" || parsed.success.kind === "call") &&
    references.some((reference) => secretInput(reference, context))
  )
    issues.push({
      path,
      issue: "An AccountSecret cannot be interpolated into arguments, used in control flow or exported from a workflow",
    })
  return issues
}

function workflowNodeIssues(
  node: WorkflowNode,
  context: StepContext,
  operations: ReadonlyMap<string, StepOperationShape>,
  at: Path,
): Issue[] {
  const issues: Issue[] = []
  for (const [index, criterion] of (node.controls.when ?? []).entries())
    issues.push(...workflowCriterionIssues(criterion, context, [...at, "controls", "when", index]))
  if (node.controls.repetition.kind === "foreach") {
    issues.push(
      ...workflowExpressionIssues(
        node.controls.repetition.from,
        context,
        [...at, "controls", "repetition", "from"],
        false,
      ),
    )
  }
  const pauses =
    node.kind === "wait"
      ? [[["pause", "shape", "from"], node.pause?.shape] as const]
      : node.kind === "request"
        ? pauseShapesOf(node.request).map(
            ([side, shape]) => [["request", "client", "pause", side, "from"], shape] as const,
          )
        : []
  for (const [path, shape] of pauses)
    if (shape?.kind === "value") issues.push(...workflowExpressionIssues(shape.from, context, [...at, ...path], false))
  if (node.controls.repetition.kind === "times" && node.controls.repetition.timesFrom !== undefined)
    issues.push(
      ...workflowExpressionIssues(
        node.controls.repetition.timesFrom,
        context,
        [...at, "controls", "repetition", "timesFrom"],
        false,
      ),
    )
  context = { ...context, businessOperation: withLoopInputs(context.businessOperation, node) }
  let after: StepContext = {
    ...context,
    earlier: new Map([...context.earlier, [context.stepId, workflowNodeOutputNames(node)]]),
  }
  switch (node.kind) {
    case "request":
      issues.push(...workflowRequestIssues(node, context, operations, at))
      for (const [index, criterion] of node.successCriteria.entries())
        issues.push(...workflowCriterionIssues(criterion, context, [...at, "successCriteria", index]))
      break
    case "call":
      issues.push(...workflowCallIssues(node, context, after, at))
      break
    case "background":
    case "choose":
    case "block": {
      // Условия и действия блока видят всё, что сделано внутри.
      const inside = keepsOutputs(node) ? [] : visibleNodes<WorkflowNode>(innerNodes(node))
      after = {
        ...after,
        earlier: new Map([
          ...after.earlier,
          ...inside.map((inner) => [workflowNodeId(inner), workflowStepOutputNames(inner)] as const),
        ]),
        invokedWorkflows: new Set([
          ...after.invokedWorkflows,
          ...inside.flatMap((inner) => workflowArguments(inner).map((call) => call.workflowId)),
        ]),
      }
      if (node.kind === "block")
        for (const [index, criterion] of node.successCriteria.entries())
          issues.push(...workflowCriterionIssues(criterion, after, [...at, "successCriteria", index]))
      break
    }
    case "wait":
      for (const [name, value] of Object.entries(node.outputs ?? {}))
        issues.push(...workflowExpressionIssues(value, context, [...at, "outputs", name], false))
      break
    case "stop-background":
    case "gather":
    case "set":
      break
  }
  for (const key of ["successWhen", "failWhen"] as const)
    for (const [index, criterion] of (node.controls[key] ?? []).entries())
      issues.push(...workflowCriterionIssues(criterion, after, [...at, "controls", key, index]))
  issues.push(...setIssues(node, after, at))
  issues.push(...workflowActionArgumentIssues(node, after, at))
  if (node.controls.repetition.kind === "while")
    for (const [index, criterion] of node.controls.repetition.condition.entries())
      issues.push(...workflowCriterionIssues(criterion, after, [...at, "controls", "repetition", "condition", index]))
  for (const [actionIndex, action] of [...node.controls.onSuccess, ...node.controls.onFailure].entries())
    for (const [criterionIndex, criterion] of action.criteria.entries())
      issues.push(
        ...workflowCriterionIssues(criterion, after, [
          ...at,
          "controls",
          "actions",
          actionIndex,
          "criteria",
          criterionIndex,
        ]),
      )
  return issues
}

/** Свои значения шага видят его выходы и написанные выше: имя ниже — ещё не посчитано. */
function setIssues(node: WorkflowNode, context: StepContext, at: Path): Issue[] {
  const visible = [...ownOutputNames(node)]
  return Object.entries(setValuesOf(node)).flatMap(([name, value]) => {
    const path = [...at, "set", name]
    const seen = { ...context, earlier: new Map([...context.earlier, [context.stepId, [...visible]]]) }
    visible.push(name)
    const parsed = parseStepValue(value)
    if (Result.isSuccess(parsed) && responseReferences(parsed.success).length > 0)
      return [
        { path, issue: "`set` reads the outputs of its step, not the response: take the value in `outputs` first" },
      ]
    return workflowExpressionIssues(value, seen, path, false)
  })
}

function workflowCallIssues(
  node: Extract<WorkflowNode, { kind: "call" }>,
  before: StepContext,
  after: StepContext,
  at: Path,
): Issue[] {
  const issues = workflowCallOutputIssues(node, before, at)
  for (const [name, value] of Object.entries(node.arguments))
    issues.push(...workflowExpressionIssues(value, before, [...at, "arguments", name], true))
  const completed = {
    ...after,
    invokedWorkflows: new Set([...after.invokedWorkflows, node.workflowId]),
  }
  for (const [index, criterion] of node.successCriteria.entries())
    issues.push(...workflowCriterionIssues(criterion, completed, [...at, "successCriteria", index]))
  return issues
}

/** Причина читает и ответ шага: его вставки уже проверены здесь, остальное — обычное выражение. */
const withoutAnswer = (reason: string): string =>
  reason.replace(/\{(\$[^{}]+)\}/gu, (all, expression: string) =>
    expression === "$statusCode" || Result.isSuccess(parseResponseSelector(expression)) ? "" : all,
  )

function workflowActionArgumentIssues(node: WorkflowNode, after: StepContext, at: Path): Issue[] {
  const issues: Issue[] = []
  // union-literal: only workflow transfers carry reusable invocation arguments.
  for (const action of [...node.controls.onSuccess, ...node.controls.onFailure])
    if (action.kind === "stop")
      issues.push(
        ...workflowActionValueIssues(withoutAnswer(action.stop.reason), after, [...at, "controls", "stop", "reason"]),
      )
    else if ("target" in action && action.target.kind === "workflow")
      for (const [name, value] of Object.entries(action.target.arguments))
        issues.push(...workflowActionValueIssues(value, after, [...at, "controls", "arguments", name]))
  return issues
}

function workflowActionValueIssues(value: Schema.Json, context: StepContext, at: Path): Issue[] {
  if (isJsonSelector(value)) {
    const issues = jsonSelectorIssues(value)
    if (issues.length > 0) return issues.map((issue) => ({ path: at, issue }))
    return Result.isSuccess(parseResponseSelector(value.context))
      ? []
      : workflowExpressionIssues(value.context, context, [...at, "context"], false)
  }
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([name, item]) => workflowActionValueIssues(item, context, [...at, name]))
  if (typeof value === "string" && Result.isSuccess(parseResponseSelector(value))) return []
  return workflowExpressionIssues(value, context, at, true)
}

function workflowRequestIssues(
  node: Extract<WorkflowNode, { kind: "request" }>,
  context: StepContext,
  operations: ReadonlyMap<string, StepOperationShape>,
  at: Path,
): Issue[] {
  const operation = operations.get(node.request.operationId)
  if (operation === undefined)
    return [{ path: [...at, "request", "operationId"], issue: "Unknown workflow HTTP operation" }]
  const path = [...at, "request"]
  return [
    ...parameterIssues(node.request, operation, context, path),
    ...stepHttpIssues(node.request, operation, context, path),
    ...replacementIssues(node.request, operation, context, path),
    ...responseIssues(node.request, operation, path),
    ...checkIssues(node.request, context, path),
    ...effectIssues(node.request, context, path),
    ...messageIssues(node.request, context, path),
    ...observationIssues(node.request, context, path),
    ...requestBodyPrivacyIssues(node, operation, context, path),
    ...Object.entries(node.request.outputs).flatMap(([name, value]) => {
      const expression = outputContext(value)
      if (typeof value !== "string" && value.operation !== undefined && !operations.has(value.operation))
        return [unknownCookieOperation(value.operation, [...path, "outputs", name, "operation"])]
      if (expression.startsWith("$stream.") || expression.startsWith("$session.")) {
        const parsed: Result.Result<unknown, string> = expression.startsWith("$stream.")
          ? parseStreamOutputSelector(expression)
          : parseSessionOutputSelector(expression)
        return Result.isSuccess(parsed) ? [] : [{ path: [...path, "outputs", name], issue: parsed.failure }]
      }
      return Result.isSuccess(parseResponseSelector(expression))
        ? []
        : workflowExpressionIssues(expression, context, [...path, "outputs", name], false)
    }),
  ]
}
const CALL_OUTPUT = new RegExp(`^\\$outputs\\.(${NAME})(?:#.*)?$`, "u")
function workflowCallOutputIssues(
  node: Extract<WorkflowNode, { kind: "call" }>,
  context: StepContext,
  at: Path,
): Issue[] {
  const after = {
    ...context,
    invokedWorkflows: new Set([...context.invokedWorkflows, node.workflowId]),
  }
  return Object.entries(node.outputs).flatMap(([name, expression]) => {
    const selected = isJsonSelector(expression) ? expression.context : expression
    const output = CALL_OUTPUT.exec(selected)
    if (output === null) return workflowExpressionIssues(expression, after, [...at, "outputs", name], false)
    const child = context.businessOperation.program?.workflows[node.workflowId]
    return child !== undefined && Object.hasOwn(child.outputs, output[1] ?? "")
      ? []
      : [{ path: [...at, "outputs", name], issue: "Unknown called workflow output" }]
  })
}

function workflowCriterionIssues(criterion: WorkflowCriterion, context: StepContext, at: Path): Issue[] {
  const expressions =
    "kind" in criterion && criterion.kind === "jmespath"
      ? [criterion.context]
      : "kind" in criterion && criterion.kind === "jsonpath"
        ? [criterion.context, ...insertionsOf(criterion.condition).map(({ expression }) => expression)]
        : "tokens" in criterion
          ? criterion.tokens.flatMap((token) => (token.kind === "reference" ? [token.expression] : []))
          : [criterion.left]
  return expressions.flatMap((expression) =>
    Result.isSuccess(parseResponseSelector(expression)) ? [] : workflowExpressionIssues(expression, context, at, false),
  )
}

/** Prefixes each issue path with `prefix`. */
export function issuesAt(prefix: readonly PropertyKey[], issues: readonly Issue[]): Issue[] {
  return issues.map((issue) => ({ path: [...prefix, ...issue.path], issue: issue.issue }))
}
