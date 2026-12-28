import { setupWorkflows } from "../contracts/setup-rows.js"
import { ownValue } from "./arazzo-document.js"
import { insertionsOf } from "../../shared/program/functions.js"
import { jmesPathIssues } from "../../shared/program/jmespath.js"
import { Predicate, Result, Schema } from "effect"
import { decodeStrictResult } from "../contracts/index.js"
import { parsePause } from "../pause.js"
import { backgroundOf, blockPaceOf, errorOf, gatherOf, repetitionOf, turnOf, verdictOf, whenOf } from "./step-flow.js"
import { programPlaces } from "./arazzo-document.js"
import { type BlockLayout, type StepNode, withInner } from "./step-blocks.js"
import {
  isSetStep,
  ARAZZO_FLOW_KEY,
  ARAZZO_LOAD_KEY,
  compileWorkflowSteps,
  workflowInputSchemaHasConstraints,
  parseCondition,
  jsonPathConditionIssues,
  isJsonSelector,
  selectionKind,
  parseStatusCondition,
  parseWorkflowCondition,
  schemaRefusalIssues,
  workflowProgramSchema,
  type ArazzoDocument,
  type ArazzoDocumentAction,
  type ArazzoDocumentStep,
  type RefusalIssue,
  type WorkflowAction,
  type WorkflowCriterion,
} from "../contracts/index.js"

/** How many JSON nodes the selector scan visits before it assumes a selector is present. */
const MAX_SELECTOR_SCAN_NODES = 65_536

type Json = Schema.Json
type Issue = (pointer: string, message: string) => void
type Workflow = ArazzoDocument["workflows"][number]
type Prepared = Readonly<{
  id: string
  name: string
  inputs: Readonly<Record<string, Json>>
  steps: readonly Readonly<Record<string, Json>>[]
  unit?: Json
}>

function containsSelector(value: unknown): boolean {
  const pending = [value]
  let visited = 0
  while (pending.length > 0) {
    const node = pending.pop()
    if (isJsonSelector(node)) return true
    // Force bounded program admission for unusually large data rather than recurse here.
    if (++visited > MAX_SELECTOR_SCAN_NODES) return true
    if (Predicate.isObjectOrArray(node)) for (const child of Object.values(node)) pending.push(child)
  }
  return false
}

/** Закрытая модель: у итераций есть пользователи. */
const isClosed = (model: unknown): boolean => Predicate.isObject(model) && "kind" in model && model.kind === "closed"
/** `$steps.<id>.outcome`, `$steps.<id>.ok` и `$iteration.failed` есть только у интерпретатора. */
const OUTCOME = /\$(?:steps\.[A-Za-z0-9_-]+\.(?:outcome|ok)|iteration\.failed)(?![A-Za-z0-9_.-])/u
const OUTPUT_LIMITS = ["maxOutputBytes", "maxOutputsBytes"]
/** `execution.limits.<workflow>`: пределы интерпретатора и пределы выходов — эти годятся и простому списку шагов. */
export function splitLimits(
  load: ArazzoDocument[typeof ARAZZO_LOAD_KEY],
  workflowId: string,
): Readonly<{ program?: Json; outputs?: Json }> {
  const written = load.execution?.limits[workflowId]
  if (!Predicate.isObject(written)) return written === undefined ? {} : { program: written as Json }
  const part = (outputs: boolean) =>
    Object.fromEntries(Object.entries(written).filter(([key]) => OUTPUT_LIMITS.includes(key) === outputs)) as Readonly<
      Record<string, Json>
    >
  const [outputs, program] = [part(true), part(false)]
  return {
    ...(Object.keys(outputs).length === 0 ? {} : { outputs }),
    ...(Object.keys(program).length === 0 && Object.keys(outputs).length > 0 ? {} : { program }),
  }
}
/** Control flow, compound criteria, JSON selectors, typed inputs or workflow outputs need the interpreter. */
function needsProgram(workflow: Workflow, load: ArazzoDocument[typeof ARAZZO_LOAD_KEY]): boolean {
  return (
    splitLimits(load, workflow.workflowId).program !== undefined ||
    load.execution?.steps[workflow.workflowId] !== undefined ||
    workflowInputSchemaHasConstraints(workflow.inputs) ||
    Object.keys(workflow.outputs).length > 0 ||
    workflow.successActions.length > 0 ||
    workflow.failureActions.length > 0 ||
    OUTCOME.test(JSON.stringify(workflow.steps)) ||
    workflow.steps.some(
      (step) =>
        Object.values(step.outputs).some(
          (output) => isJsonSelector(output) && !["xpath", "regex", "css"].includes(selectionKind(output.type)),
        ) ||
        containsSelector([step.parameters, step.requestBody]) ||
        step.workflowId !== undefined ||
        step[ARAZZO_FLOW_KEY] !== undefined ||
        step.dependsOn !== undefined ||
        step.onSuccess !== undefined ||
        step.onFailure !== undefined ||
        step.successCriteria.some(
          ({ condition, type }) =>
            (type !== undefined && type !== "simple") ||
            (parseStatusCondition(condition) === undefined && Result.isFailure(parseCondition(condition))),
        ),
    )
  )
}

/** The workflows a workflow calls or goes to. */
const destinationsOf = (workflow: Workflow): readonly string[] =>
  [
    ...workflow.steps,
    ...workflow.successActions,
    ...workflow.failureActions,
    ...workflow.steps.flatMap((step) => [...(step.onSuccess ?? []), ...(step.onFailure ?? [])]),
  ].flatMap(({ workflowId }) => (workflowId === undefined ? [] : [workflowId]))

/** Setup, teardown and background workflows. */
export const roleWorkflowIds = (load: ArazzoDocument[typeof ARAZZO_LOAD_KEY]): ReadonlySet<string> =>
  new Set([
    ...setupWorkflows(load.setup),
    ...setupWorkflows(load.teardown),
    ...Object.keys(load.background ?? {}),
    ...Object.values(load.userSteps ?? {}).flatMap((sides) => Object.values(sides)),
  ])

/** The workflows the load schedules itself, in the order of the plan. */
export const rootWorkflowIds = (load: ArazzoDocument[typeof ARAZZO_LOAD_KEY]): readonly string[] => [
  ...new Set([...Object.keys(load.mix), ...roleWorkflowIds(load)]),
]

/**
 * The workflows that run in the structured interpreter: those that need it, those they call, and the libraries no
 * root names. Every other workflow of the document stays an ordinary step list.
 */
export function structuredWorkflowIds(document: ArazzoDocument): ReadonlySet<string> {
  const load = document[ARAZZO_LOAD_KEY]
  const found = new Set(document.workflows.filter((item) => needsProgram(item, load)).map((item) => item.workflowId))
  if (found.size === 0) return found
  const roots = new Set(rootWorkflowIds(load))
  for (const { workflowId } of document.workflows) if (!roots.has(workflowId)) found.add(workflowId)
  return withCalled(document, found)
}

/** These workflows and every one they call or go to, at any depth. */
export function withCalled(document: ArazzoDocument, workflowIds: Iterable<string>): ReadonlySet<string> {
  const found = new Set(workflowIds)
  // A Set visits what is added while it is walked.
  for (const id of found)
    for (const workflow of document.workflows)
      if (workflow.workflowId === id) for (const target of destinationsOf(workflow)) found.add(target)
  return found
}

function argumentsOf(
  parameters: ArazzoDocumentStep["parameters"],
  at: string,
  issue: Issue,
): Readonly<Record<string, Json>> {
  const values = new Map<string, Json>()
  for (const [index, parameter] of parameters.entries()) {
    if (parameter.in !== undefined) issue(`${at}/${index}/in`, "A workflow argument has no HTTP location")
    if (values.has(parameter.name)) issue(`${at}/${index}/name`, "Duplicate workflow argument")
    values.set(parameter.name, parameter.value)
  }
  return Object.fromEntries(values)
}
function criteriaOf(
  criteria: ArazzoDocumentAction["criteria"],
  at: string,
  issue: Issue,
  offset = 0,
): readonly WorkflowCriterion[] {
  return criteria.flatMap<WorkflowCriterion>(({ condition, context, type }, index) => {
    if (type !== undefined && type !== "simple") {
      if (context === undefined) {
        issue(
          `${at}/${index + offset}/context`,
          `A ${type === "jmespath" ? "JMESPath" : "JSONPath"} criterion requires a runtime context`,
        )
        return []
      }
      const problems = type === "jmespath" ? jmesPathIssues(condition) : jsonPathConditionIssues(condition)
      if (problems.length > 0) {
        for (const problem of problems) issue(`${at}/${index + offset}/condition`, problem)
        return []
      }
      return [{ kind: type === "jmespath" ? "jmespath" : "jsonpath", context, condition }]
    }
    const parsed = parseWorkflowCondition(condition)
    if (Result.isSuccess(parsed)) return [parsed.success]
    issue(`${at}/${index + offset}/condition`, parsed.failure)
    return []
  })
}
export function actionFieldsIssues(action: ArazzoDocumentAction, at: string, issue: Issue): void {
  for (const [index, parameter] of action.parameters.entries())
    if (parameter.in !== undefined) issue(`${at}/parameters/${index}/in`, "A workflow argument has no HTTP location")
  if (action.workflowId === undefined && action.parameters.length > 0)
    issue(`${at}/parameters`, "Only a workflow target accepts arguments")
  const targets = [action.stepId, action.workflowId].filter(Predicate.isNotUndefined)
  switch (action.type) {
    case "goto":
      if (targets.length !== 1) issue(at, "A goto action requires exactly one target")
      if (action.retryLimit !== undefined || action.retryAfter !== undefined)
        issue(at, "Retry settings require a retry action")
      break
    case "end":
      if (targets.length !== 0) issue(at, "An end action has no target")
      if (action.retryLimit !== undefined || action.retryAfter !== undefined)
        issue(at, "Retry settings require a retry action")
      break
    case "retry":
      if (targets.length > 1) issue(at, "A retry action has at most one recovery target")
      break
  }
}

function actionOf(
  action: ArazzoDocumentAction,
  at: string,
  success: boolean,
  closed: boolean,
  issue: Issue,
): WorkflowAction {
  const criteria = criteriaOf(action.criteria, `${at}/criteria`, issue)
  actionFieldsIssues(action, at, issue)
  const base = { name: action.name, criteria }
  const flow = action[ARAZZO_FLOW_KEY]
  if (flow?.stop !== undefined) {
    const { mode, after, verdict, reason } = flow.stop
    const here = `${at}/${ARAZZO_FLOW_KEY}/stop`
    if (action.type !== "end" || flow.break !== undefined || flow.continue !== undefined)
      issue(at, "`stop` stands alone on an action of type end")
    if (mode === "user" && (after !== undefined || verdict !== undefined))
      issue(here, "`mode: user` sends one user away: it takes no `after` and no `verdict`")
    if (mode === "user" && !closed)
      issue(`${here}/mode`, "`user` needs the closed model (users); in the open model use `end`")
    return {
      ...base,
      kind: "stop",
      stop: { mode, after: after ?? 1, verdict: verdict ?? "fail", reason: reason ?? action.name },
    }
  }
  if (flow !== undefined) {
    const kind = flow.break === undefined ? "continue" : "break"
    const stepId = flow[kind]
    if (stepId === undefined || (flow.break !== undefined && flow.continue !== undefined))
      issue(`${at}/${ARAZZO_FLOW_KEY}`, "An action names one of `break` and `continue`")
    if (action.type !== "end") issue(`${at}/type`, "`break` and `continue` stand on an action of type end")
    if (stepId !== undefined) return { ...base, kind, target: { kind: "step", stepId } }
  }
  const target =
    action.workflowId === undefined
      ? action.stepId === undefined
        ? { kind: "self" as const }
        : { kind: "step" as const, stepId: action.stepId }
      : {
          kind: "workflow" as const,
          workflowId: action.workflowId,
          arguments: argumentsOf(action.parameters, `${at}/parameters`, issue),
        }
  switch (action.type) {
    case "end":
      return { ...base, kind: "end" }
    case "goto":
      return target.kind === "self" ? { ...base, kind: "end" } : { ...base, kind: "goto", target }
    case "retry":
      if (success) issue(at, "A success action cannot retry")
      return {
        ...base,
        kind: "retry",
        target,
        retryLimit: action.retryLimit === undefined ? 1 : action.retryLimit,
        retryAfterSeconds: action.retryAfter === undefined ? 0 : action.retryAfter,
      }
  }
}
function mergedActions(
  inherited: readonly ArazzoDocumentAction[],
  local: readonly ArazzoDocumentAction[],
): readonly ArazzoDocumentAction[] {
  const overrides = new Map(local.map((action) => [action.name, action]))
  return [
    ...inherited.map((action) => overrides.get(action.name) ?? action),
    ...local.filter((action) => !inherited.some((parent) => parent.name === action.name)),
  ]
}
function inputSchemaOf(workflow: Workflow): Json {
  return workflow.inputs ?? { type: "object", properties: {} }
}
const stepReferences = (text: string): readonly string[] =>
  [...text.matchAll(/\$steps\.([A-Za-z0-9_-]+)\.outputs\./gu)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  )
function implicitDependencies(
  workflow: Workflow,
  step: ArazzoDocumentStep,
  index: number,
  // type-shape: the native wire may omit this execution tuning block.
  tuning: Json | undefined,
  document: ArazzoDocument,
): readonly string[] {
  const criterionReferences = step.successCriteria.flatMap(({ condition, context }) => {
    if (context !== undefined) return [context, ...insertionsOf(condition).map(({ expression }) => expression)]
    const parsed = parseWorkflowCondition(condition)
    return Result.isSuccess(parsed) && "tokens" in parsed.success
      ? parsed.success.tokens.flatMap((token) => (token.kind === "reference" ? [token.expression] : []))
      : []
  })
  let text = JSON.stringify({
    parameters: step.parameters,
    body: step.requestBody,
    criteria: criterionReferences,
    checks: ownValue(ownValue(document[ARAZZO_LOAD_KEY].checks, workflow.workflowId), step.stepId),
    sessions: [step["x-capacitylab-stream"], step["x-capacitylab-websocket"]],
    tuning,
    flow: { ...step[ARAZZO_FLOW_KEY], set: undefined },
  })
  const bindings = document[ARAZZO_LOAD_KEY].inputs[workflow.workflowId]
  for (const match of text.matchAll(/\$inputs\.([A-Za-z0-9_-]+)/gu)) {
    const binding = match[1] === undefined ? undefined : bindings?.[match[1]]
    if (typeof binding === "object" && binding !== null && "kind" in binding && binding["kind"] === "pick")
      text += JSON.stringify(binding)
  }
  const steps = [
    ...stepReferences(text),
    // Исход соседа, стоящего раньше; у более позднего он честно `not_run`.
    ...[...text.matchAll(/\$steps\.([A-Za-z0-9_-]+)\.(?:outcome|ok)(?![A-Za-z0-9_.-])/gu)].flatMap(([, id]) =>
      workflow.steps.slice(0, index).some(({ stepId }) => stepId === id) ? [id!] : [],
    ),
    // The call starts after its own step's outputs are taken, so it may read them.
    ...stepReferences(JSON.stringify(step["x-capacitylab-voice"] ?? null)).filter((id) => id !== step.stepId),
    // Свои значения шага читают и его выходы, и прежние свои значения.
    ...stepReferences(JSON.stringify(step[ARAZZO_FLOW_KEY]?.set ?? null)).filter((id) => id !== step.stepId),
  ]
  for (const match of text.matchAll(/\$workflows\.([A-Za-z0-9_-]+)\.outputs\./gu)) {
    const candidates = workflow.steps.filter(
      (candidate) => candidate.workflowId === match[1] && candidate.stepId !== step.stepId,
    )
    const previous = workflow.steps
      .slice(0, index)
      .filter((candidate) => candidate.workflowId === match[1])
      .at(-1)
    const source = previous === undefined ? candidates[0] : previous
    if (source !== undefined) steps.push(source.stepId)
  }
  return steps
}

/** Паузы шага, которые он держит в каждом заходе, мс. */
function stepPauseMs(workflow: Workflow, index: number, document: ArazzoDocument): number {
  const tuning = document[ARAZZO_LOAD_KEY].execution?.steps[workflow.workflowId]?.[workflow.steps[index]!.stepId]
  if (!Predicate.isObject(tuning)) return 0
  const { beforeSeconds, afterSeconds } = tuning as Readonly<Record<string, Json>>
  return 1000 * ((Number(beforeSeconds) || 0) + (Number(afterSeconds) || 0))
}
/** Проход узла заведомо не короче: самая длинная из его собственных пауз. */
const leastPassMs = (workflow: Workflow, node: StepNode, document: ArazzoDocument): number =>
  stepPauseMs(workflow, node.index, document)
/** Есть ли внутри узла запрос, вызов или пауза. */
const worksOrWaits = (workflow: Workflow, node: StepNode, document: ArazzoDocument): boolean =>
  withInner(node).some(
    (index) => workflow.steps[index]![ARAZZO_FLOW_KEY]?.block !== true || stepPauseMs(workflow, index, document) > 0,
  )

/** Список шагов, в котором стоит узел. */
/** `shuffled` — порядок списка решает жребий. */
type Siblings = Readonly<{ nodes: readonly StepNode[]; inside: boolean; shuffled?: boolean }>
const OWN_LIST = "A step can go to or depend on steps of its own list only"

function controlsOf(
  workflow: Workflow,
  node: StepNode,
  siblings: Siblings,
  document: ArazzoDocument,
  issue: Issue,
  at: string,
): Readonly<Record<string, Json>> {
  const step = workflow.steps[node.index]!
  const idOf = ({ index }: StepNode) => workflow.steps[index]!.stepId
  const own = new Set(siblings.nodes.map(idOf))
  const known = new Set(workflow.steps.map(({ stepId }) => stepId))
  /** Чужой список: шаг есть, но в другом блоке. */
  const elsewhere = (stepId: string | undefined) => stepId !== undefined && !own.has(stepId) && known.has(stepId)
  /** Сосед, в котором лежит шаг: ссылка на шаг внутри блока — зависимость от блока. */
  const ownerOf = (stepId: string): readonly string[] => {
    const owner = siblings.nodes.find((sibling) =>
      withInner(sibling).some((index) => workflow.steps[index]!.stepId === stepId),
    )
    if (owner === undefined) return known.has(stepId) ? [] : [stepId]
    return owner === node && idOf(node) !== stepId ? [] : [idOf(owner)]
  }
  for (const [key, actions] of [
    ["successActions", workflow.successActions],
    ["failureActions", workflow.failureActions],
    ["onSuccess", step.onSuccess === undefined ? [] : step.onSuccess],
    ["onFailure", step.onFailure === undefined ? [] : step.onFailure],
  ] as const)
    if (new Set(actions.map((action) => action.name)).size !== actions.length)
      issue(`${at}/${key}`, "Action names must be unique within a list")
  const extension = document[ARAZZO_LOAD_KEY].execution?.steps[workflow.workflowId]?.[step.stepId]
  const tuning: Record<string, Json> = {}
  if (extension !== undefined) {
    if (typeof extension !== "object" || extension === null || Array.isArray(extension))
      issue(at, "Workflow execution tuning is an object")
    else
      for (const [key, value] of Object.entries(extension)) {
        if (!["maxVisits", "repetition", "beforeSeconds", "afterSeconds"].includes(key))
          issue(at, `Unknown execution tuning ${key}; native Arazzo owns actions and dependencies`)
        else tuning[key] = value
      }
  }
  const flow = step[ARAZZO_FLOW_KEY]
  if (flow !== undefined) {
    Object.assign(
      tuning,
      whenOf(flow, at, issue),
      verdictOf(flow, at, issue),
      turnOf(flow, at, isClosed(document[ARAZZO_LOAD_KEY].model), issue),
      blockPaceOf(flow, at, issue),
      errorOf(flow, at, { insideBlock: siblings.inside, closed: isClosed(document[ARAZZO_LOAD_KEY].model) }, issue),
    )
    const repetition = repetitionOf(flow, at, leastPassMs(workflow, node, document), issue)
    if (repetition !== undefined) {
      if (tuning["repetition"] !== undefined)
        issue(at, "The loop of this step is written twice: here and in x-capacitylab-load.execution")
      if (flow.pace === undefined && !worksOrWaits(workflow, node, document))
        issue(
          `${at}/${ARAZZO_FLOW_KEY}`,
          "A pass of this loop sends no request and waits for nothing: add a step or `pace`",
        )
      tuning["repetition"] = repetition as Json
    }
  }
  const previous = siblings.nodes[siblings.nodes.indexOf(node) - 1]
  const inOrder = step.dependsOn === undefined && siblings.shuffled !== true
  const explicit = inOrder ? (previous === undefined ? [] : [idOf(previous)]) : (step.dependsOn ?? [])
  const implicit = withInner(node)
    .flatMap((index) =>
      implicitDependencies(
        workflow,
        workflow.steps[index]!,
        index,
        document[ARAZZO_LOAD_KEY].execution?.steps[workflow.workflowId]?.[workflow.steps[index]!.stepId],
        document,
      ),
    )
    .flatMap(ownerOf)
  if (siblings.shuffled === true) {
    const others = [...new Set([...explicit, ...implicit])]
    if (others.length > 0)
      issue(
        at,
        `The order of this block is random, and this step needs ${others.join(", ")}: put them in one block inside`,
      )
    if ([...(step.onSuccess ?? []), ...(step.onFailure ?? [])].some(({ stepId }) => stepId !== undefined))
      issue(at, "The order of this block is random: its steps cannot go to one another")
  }
  // Действия workflow достаются блоку, а не каждому шагу внутри: их цели — шаги самого workflow.
  const [allSuccess, allFailure] =
    siblings.inside || step[ARAZZO_FLOW_KEY]?.background !== undefined
      ? [[], []]
      : [workflow.successActions, workflow.failureActions]
  const success = mergedActions(allSuccess, step.onSuccess === undefined ? [] : step.onSuccess)
  const failure = mergedActions(allFailure, step.onFailure === undefined ? [] : step.onFailure)
  for (const [offset, id] of (step.dependsOn ?? []).entries())
    if (elsewhere(id)) issue(`${at}/dependsOn/${offset}`, OWN_LIST)
  for (const [key, actions] of [
    ["onSuccess", step.onSuccess ?? []],
    ["onFailure", step.onFailure ?? []],
  ] as const)
    for (const [offset, action] of actions.entries()) {
      if (elsewhere(action.stepId)) issue(`${at}/${key}/${offset}/stepId`, OWN_LIST)
      if (siblings.inside && action.type !== "end" && action.workflowId !== undefined)
        issue(
          `${at}/${key}/${offset}/workflowId`,
          "A block cannot leave the workflow; move the action to the workflow's own steps",
        )
    }
  const closed = isClosed(document[ARAZZO_LOAD_KEY].model)
  return {
    ...tuning,
    schedule: { kind: "dependencies", steps: [...new Set([...explicit, ...implicit])] },
    onSuccess: success.map((action, offset) =>
      Schema.decodeSync(Schema.Json)(actionOf(action, `${at}/onSuccess/${offset}`, true, closed, issue)),
    ),
    onFailure: failure.map((action, offset) =>
      Schema.decodeSync(Schema.Json)(actionOf(action, `${at}/onFailure/${offset}`, false, closed, issue)),
    ),
  }
}

function programIssueOwner(document: ArazzoDocument, layout: BlockLayout, root: string, pointer: string): string {
  if (pointer.startsWith("/limits")) return `/${ARAZZO_LOAD_KEY}/execution/limits/${root}`
  const match = /^\/workflows\/([^/]+)((?:\/steps\/\d+)*)/u.exec(pointer)
  if (match === null) return "/workflows"
  const index = document.workflows.findIndex((workflow) => workflow.workflowId === match[1])
  if (index < 0) return "/workflows"
  const input = /^\/workflows\/[^/]+\/inputs(?=\/|$)/u.exec(pointer)
  if (input !== null) return `/${ARAZZO_LOAD_KEY}/inputs/${match[1]}${pointer.slice(input[0].length)}`
  const places = programPlaces(layout.tree(index, document.workflows[index]!.steps.length))
  const step = places.find(([path]) => `/${path.join("/")}` === match[2])
  return step === undefined ? `/workflows/${index}` : `/workflows/${index}/steps/${step[1]}`
}

/** The scheduled workflows: ordinary step lists as they are, the rest as programs over one reusable library. */
export function importWorkflowBusinesses(
  document: ArazzoDocument,
  prepared: readonly Prepared[],
  structured: ReadonlySet<string>,
  layout: BlockLayout,
): Result.Result<readonly Json[], readonly RefusalIssue[]> {
  const issues: RefusalIssue[] = []
  const issue: Issue = (pointer, message) => issues.push({ pointer, message })
  const definitions = Object.fromEntries(
    [...document.workflows.entries()].flatMap(([index, workflow]) => {
      if (!structured.has(workflow.workflowId)) return []
      const source = prepared.find((business) => business.id === workflow.workflowId)
      const nodesOf = (siblings: Siblings): readonly Json[] => siblings.nodes.flatMap((node) => nodeOf(node, siblings))
      const nodeOf = (node: StepNode, siblings: Siblings): readonly Json[] => {
        const step = workflow.steps[node.index]!
        const at = `/workflows/${index}/steps/${node.index}`
        const controls = controlsOf(workflow, node, siblings, document, issue, at)
        const pick = step[ARAZZO_FLOW_KEY]?.pick
        if (pick !== undefined) {
          if ((step.successCriteria ?? []).length > 0)
            issue(`${at}/successCriteria`, "A choice has no criteria of its own: write them on the steps of a branch")
          return [
            {
              kind: "choose",
              stepId: step.stepId,
              pick,
              ...(pick === "cycle" && step[ARAZZO_FLOW_KEY]?.scope === "user" ? { scope: "user" } : {}),
              branches: node.steps.map((child) => ({
                ...workflow.steps[child.index]![ARAZZO_FLOW_KEY]!.branch!,
                steps: nodesOf({ nodes: child.steps, inside: true }),
              })),
              controls,
            },
          ]
        }
        const clock = step[ARAZZO_FLOW_KEY]?.background
        if (clock !== undefined) {
          if ((step.successCriteria ?? []).length > 0)
            issue(`${at}/successCriteria`, "A background has no criteria of its own: write them on the steps inside")
          return [
            {
              kind: "background",
              stepId: step.stepId,
              steps: nodesOf({ nodes: node.steps, inside: true }),
              ...backgroundOf(clock, at, issue),
              controls,
            },
          ]
        }
        const target = step[ARAZZO_FLOW_KEY]?.stopBackground
        if (target !== undefined) return [{ kind: "stop-background", stepId: step.stepId, target, controls }]
        const gather = step[ARAZZO_FLOW_KEY]?.gather
        if (gather !== undefined)
          return [{ kind: "gather", stepId: step.stepId, ...gatherOf(gather, at, issue), controls }]
        if (step[ARAZZO_FLOW_KEY]?.block === true)
          return [
            {
              kind: "block",
              stepId: step.stepId,
              steps: nodesOf({
                nodes: node.steps,
                inside: true,
                shuffled: step[ARAZZO_FLOW_KEY].order === "random",
              }),
              successCriteria: criteriaOf(step.successCriteria, `${at}/successCriteria`, issue),
              controls,
            },
          ]
        const values = step[ARAZZO_FLOW_KEY]?.set
        const set: Readonly<Record<string, Json>> = values === undefined ? {} : { set: values }
        const simulate = step[ARAZZO_FLOW_KEY]?.simulate
        const written = simulate?.duration ?? step[ARAZZO_FLOW_KEY]?.pause
        if (written !== undefined) {
          const pause = parsePause(written, simulate === undefined)
          if (Result.isFailure(pause)) {
            const key = simulate === undefined ? "pause" : "simulate/duration"
            issue(`${at}/${ARAZZO_FLOW_KEY}/${key}`, `${key.split("/").at(-1)} ${pause.failure}`)
            return []
          }
          return [
            {
              kind: "wait",
              stepId: step.stepId,
              pause: Schema.decodeUnknownSync(Schema.Json)(pause.success),
              ...(simulate === undefined
                ? {}
                : {
                    simulate: { fail: simulate.outcome?.fail ?? 0 },
                    ...(simulate.outputs === undefined ? {} : { outputs: simulate.outputs }),
                  }),
              ...set,
              controls,
            },
          ]
        }
        if (isSetStep(step)) return [{ kind: "set", stepId: step.stepId, ...set, controls }]
        if (step.workflowId !== undefined) {
          if (step.timeout !== undefined)
            issue(
              `${at}/timeout`,
              "A native timeout currently applies to an HTTP step; called workflows keep the finite workflow deadline",
            )
          if (step.requestBody !== undefined)
            issue(`${at}/requestBody`, "A workflow call has arguments instead of an HTTP request body")
          return [
            {
              kind: "call",
              stepId: step.stepId,
              workflowId: step.workflowId,
              arguments: argumentsOf(step.parameters, `${at}/parameters`, issue),
              outputs: step.outputs,
              ...set,
              successCriteria: criteriaOf(step.successCriteria, `${at}/successCriteria`, issue),
              controls,
            },
          ]
        }
        const request = source?.steps.find((request) => request["stepId"] === step.stepId)
        const extended = step.successCriteria.flatMap((criterion, criterionIndex) => {
          if (
            (criterion.type === undefined || criterion.type === "simple") &&
            (parseStatusCondition(criterion.condition) !== undefined ||
              Result.isSuccess(parseCondition(criterion.condition)))
          )
            return []
          return criteriaOf([criterion], `${at}/successCriteria`, issue, criterionIndex)
        })
        return request === undefined ? [] : [{ kind: "request", request, ...set, successCriteria: extended, controls }]
      }
      const definition = {
        inputs: source === undefined ? {} : source.inputs,
        inputSchema: inputSchemaOf(workflow),
        steps: nodesOf({ nodes: layout.tree(index, workflow.steps.length), inside: false }),
        outputs: workflow.outputs,
      }
      return [[workflow.workflowId, definition]]
    }),
  )
  const businesses: Json[] = []
  const { mix } = document[ARAZZO_LOAD_KEY]
  for (const root of rootWorkflowIds(document[ARAZZO_LOAD_KEY])) {
    const source = prepared.find((business) => business.id === root)
    if (source === undefined) {
      // An unknown setup, teardown or background workflow is the Workload's own issue.
      if (Object.hasOwn(mix, root)) issue(`/${ARAZZO_LOAD_KEY}/mix/${root}`, "Unknown root workflow")
      continue
    }
    const { program: limits } = splitLimits(document[ARAZZO_LOAD_KEY], root)
    if (!structured.has(root)) {
      businesses.push(Schema.decodeUnknownSync(Schema.Json)(source))
      continue
    }
    const decoded = decodeStrictResult(workflowProgramSchema, {
      entry: root,
      workflows: definitions,
      ...(limits === undefined ? {} : { limits }),
    })
    if (Result.isFailure(decoded)) {
      issues.push(
        ...schemaRefusalIssues(decoded.failure).map((failure) => ({
          ...failure,
          pointer: programIssueOwner(document, layout, root, failure.pointer),
        })),
      )
      continue
    }
    const compiled = compileWorkflowSteps(decoded.success)
    if (Result.isFailure(compiled)) {
      for (const message of compiled.failure) issue("/workflows", message)
      continue
    }
    businesses.push(
      Schema.decodeUnknownSync(Schema.Json)({
        ...source,
        steps: compiled.success,
        program: decoded.success,
      }),
    )
  }
  return issues.length > 0 ? Result.fail(issues) : Result.succeed(businesses)
}
