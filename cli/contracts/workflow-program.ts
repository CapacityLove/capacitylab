import { Result } from "effect"
import { allNodes, innerLists, innerNodes, nodeExecutions } from "../../shared/workflow-nodes.js"
import { workflowInputSchemaIssues, workflowInputSchemaHasConstraints } from "./workflow-input-schema.js"
import { sha256, stableStringCompare } from "./canonical-json.js"
import { stepIdSchema } from "../../shared/program/ids.js"
import type { BusinessOperationStep, WorkflowNode, WorkflowProgram } from "./business-operations.js"
import { MAX_BACKGROUNDS, type WorkflowAction } from "../../shared/program/workflow-model.js"

/** The same leaf has one metric identity even when invoked through several call sites. */
export function workflowLeafId(workflowId: string, stepId: string): string {
  return `${workflowId.slice(0, 20)}_${stepId.slice(0, 20)}_${sha256([workflowId, stepId]).slice(7)}`
}

export function workflowNodeId(node: WorkflowNode): string {
  return node.kind === "request" ? node.request.stepId : node.stepId
}

function destinations(node: WorkflowNode): readonly WorkflowAction[] {
  return [...node.controls.onSuccess, ...node.controls.onFailure]
}

/** Transitive prerequisites define which outputs exist before a node starts. */
export function workflowPrerequisites(nodes: readonly WorkflowNode[]): ReadonlyMap<string, ReadonlySet<string>> {
  const direct = new Map(
    nodes.map((node, index) => {
      const previous = nodes[index - 1]
      return [
        workflowNodeId(node),
        node.controls.schedule.kind === "dependencies"
          ? node.controls.schedule.steps
          : previous === undefined
            ? []
            : [workflowNodeId(previous)],
      ] as const
    }),
  )
  const result = new Map<string, ReadonlySet<string>>()
  for (const id of direct.keys()) {
    const ancestors = new Set<string>()
    const pending = [...(direct.get(id) ?? [])]
    while (pending.length > 0) {
      const next = pending.pop()
      if (next === undefined || ancestors.has(next)) continue
      ancestors.add(next)
      pending.push(...(direct.get(next) ?? []))
    }
    result.set(id, ancestors)
  }
  return result
}

function dependencyIssues(workflowId: string, nodes: readonly WorkflowNode[]): string[] {
  const ids = new Set(nodes.map(workflowNodeId))
  const issues: string[] = []
  const dependencies = new Map<string, readonly string[]>()
  for (const [index, node] of nodes.entries()) {
    const schedule = node.controls.schedule
    const previous = nodes[index - 1]
    const deps =
      schedule.kind === "dependencies" ? schedule.steps : previous === undefined ? [] : [workflowNodeId(previous)]
    dependencies.set(workflowNodeId(node), deps)
    for (const dependency of deps)
      if (!ids.has(dependency)) issues.push(`${workflowId}.${workflowNodeId(node)}: unknown dependency ${dependency}`)
  }
  const pending = new Set(ids)
  while (pending.size > 0) {
    const ready = [...pending].filter((id) =>
      (dependencies.get(id) ?? []).every((dependency) => !pending.has(dependency)),
    )
    if (ready.length === 0) {
      issues.push(`${workflowId}: cyclic step dependencies`)
      break
    }
    for (const id of ready) pending.delete(id)
  }
  return issues
}

function workflowActionListIssues(workflowId: string, node: WorkflowNode): string[] {
  const issues: string[] = []
  for (const actions of [node.controls.onSuccess, node.controls.onFailure])
    if (new Set(actions.map((action) => action.name)).size !== actions.length)
      issues.push(`${workflowId}.${workflowNodeId(node)}: duplicate action names`)
  if (node.controls.onSuccess.some((action) => action.kind === "retry"))
    issues.push(`${workflowId}.${workflowNodeId(node)}: retry is a failure action`)
  return issues
}

function generatorExpressions(binding: WorkflowProgram["workflows"][string]["inputs"][string]): readonly string[] {
  switch (binding.kind) {
    case "pick":
      return [binding.from]
    case "template":
      return binding.parts
    case "totp":
      return [binding.secret, ...(typeof binding.counter === "string" ? [binding.counter] : [])]
    case "choice":
      return typeof binding.values === "string" ? [binding.values] : []
    case "get":
      return binding.key === undefined ? [] : [binding.key]
    case "take":
    case "peek":
    case "size":
    case "counter":
    case "pkce":
    case "string":
    case "bytes":
    case "fake":
    case "iteration":
    case "user":
    case "userIteration":
    case "naughty":
    case "uuid":
    case "random":
    case "date":
    case "row":
    case "setup":
    case "secret":
      return []
  }
}
function hasDeferredInputs(inputs: WorkflowProgram["workflows"][string]["inputs"]): boolean {
  const deferred = new Set<string>()
  for (let pass = 0; pass <= Object.keys(inputs).length; pass++)
    for (const [name, binding] of Object.entries(inputs)) {
      const expressions = generatorExpressions(binding)
      if (
        expressions.some(
          (expression) =>
            expression.startsWith("$steps.") ||
            [...deferred].some(
              (input) => expression === `$inputs.${input}` || expression.startsWith(`$inputs.${input}#`),
            ),
        )
      )
        deferred.add(name)
    }
  return deferred.size > 0
}

/** Admission checks run before deriving a reservation or sending any traffic. */
export function workflowProgramIssues(program: WorkflowProgram): readonly string[] {
  const issues: string[] = []
  if (!Object.hasOwn(program.workflows, program.entry)) issues.push(`Unknown entry workflow ${program.entry}`)
  for (const [workflowId, workflow] of Object.entries(program.workflows)) {
    for (const issue of workflowInputSchemaIssues(workflow.inputSchema))
      issues.push(`${workflowId}: input schema ${issue.pointer}: ${issue.message}`)
    if (workflowInputSchemaHasConstraints(workflow.inputSchema) && hasDeferredInputs(workflow.inputs))
      issues.push(
        `${workflowId}: constrained native inputs must be available at workflow entry; pass response-derived values as called workflow arguments`,
      )
    const all = allNodes<WorkflowNode>(workflow.steps)
    if (new Set(all.map(workflowNodeId)).size !== all.length) issues.push(`${workflowId}: duplicate step ids`)
    issues.push(...nodeListIssues(program, workflowId, workflow.steps))
    const longest = program.limits.maxDurationSeconds
    for (const node of all)
      if (node.controls.repetition.kind !== "once" && leastSeconds(node) >= longest)
        issues.push(
          `${workflowId}.${workflowNodeId(node)}: this loop lasts at least ${leastSeconds(node)} s, and one iteration at most ${longest} s (execution.limits.${program.entry}.maxDurationSeconds)`,
        )
  }
  issues.push(...backgroundIssues(program))
  return issues
}

/** Спутников за итерацию, считая вызовы и параллельные проходы; спутник в спутнике — отказ. */
function backgroundIssues(program: WorkflowProgram): readonly string[] {
  const issues = new Set<string>()
  const path: string[] = []
  const list = (nodes: readonly WorkflowNode[], where: string, beside: boolean): number =>
    nodes.reduce((sum, node) => {
      const { onSuccess, onFailure, repetition } = node.controls
      const background = node.kind === "background"
      if (background && beside) issues.add(`${where}.${node.stepId}: a background has no background inside`)
      if (node.kind === "gather" && beside) issues.add(`${where}.${node.stepId}: a background has no gather inside`)
      const inside = beside || background
      const called = [
        ...(node.kind === "call" ? [node.workflowId] : []),
        ...[...onSuccess, ...onFailure].flatMap((action) =>
          "target" in action && action.target.kind === "workflow" ? [action.target.workflowId] : [],
        ),
      ].reduce((all, id) => all + workflow(id, inside), 0)
      const own = (background ? 1 : 0) + called + list(innerNodes(node), where, inside)
      return sum + own * (repetition.kind === "foreach" ? (repetition.concurrency ?? 1) : 1)
    }, 0)
  const workflow = (id: string, beside: boolean): number => {
    if (path.includes(id)) return 0
    path.push(id)
    const count = list(program.workflows[id]?.steps ?? [], id, beside)
    path.pop()
    return count
  }
  const count = workflow(program.entry, false)
  if (count > MAX_BACKGROUNDS)
    issues.add(`${program.entry}: ${count} backgrounds in one iteration, at most ${MAX_BACKGROUNDS}`)
  return [...issues]
}

/** Seconds the node takes for certain, by its own pauses, paces and durations; answers and conditions add to it. */
function leastSeconds(node: WorkflowNode): number {
  const { repetition, beforeSeconds, afterSeconds, limit, every } = node.controls
  if (node.kind === "background" || limit !== undefined || every !== undefined) return 0
  const inside =
    node.kind === "wait"
      ? (node.seconds ?? node.pause!.minMs / 1000)
      : node.kind === "choose"
        ? Math.min(...node.branches.map(({ steps }) => Math.max(0, ...steps.map(leastSeconds))))
        : Math.max(0, ...innerNodes(node).map(leastSeconds))
  const pass = Math.max(beforeSeconds + inside + afterSeconds, (node.controls.paceMinMs ?? 0) / 1000)
  switch (repetition.kind) {
    case "during":
      return repetition.seconds
    case "times": {
      const times = repetition.times ?? 0
      return times === 0 ? 0 : Math.max(pass, (repetition.paceMinMs ?? 0) / 1000) * (times - 1) + pass
    }
    case "once":
      return pass
    default:
      return 0
  }
}

/** One list of steps, then the lists of its blocks. */
function nodeListIssues(
  program: WorkflowProgram,
  workflowId: string,
  nodes: readonly WorkflowNode[],
  loops: readonly string[] = [],
): string[] {
  const ids = nodes.map(workflowNodeId)
  const issues = dependencyIssues(workflowId, nodes)
  for (const node of nodes) {
    issues.push(...workflowActionListIssues(workflowId, node))
    if (node.controls.blockRetry !== undefined && node.kind !== "block")
      issues.push(`${workflowId}.${workflowNodeId(node)}: blockRetry belongs to a block`)
    if (node.controls.whenEach === true && (node.kind !== "block" || node.controls.when === undefined))
      issues.push(`${workflowId}.${workflowNodeId(node)}: whenEach belongs to a block with when`)
    // union-literal: call targets must name a declared workflow.
    if (node.kind === "call" && !Object.hasOwn(program.workflows, node.workflowId))
      issues.push(`${workflowId}.${node.stepId}: unknown called workflow ${node.workflowId}`)
    // union-literal: only HTTP requests carry derived maxExecutions summaries.
    if (node.kind === "request" && node.request.maxExecutions !== undefined)
      issues.push(`${workflowId}.${node.request.stepId}: maxExecutions is derived, never authored`)
    for (const action of destinations(node)) {
      if (!("target" in action) || action.target.kind === "self") continue
      // `break` и `continue` ведут к циклу вокруг: его проверяет nodeListIssues по `loops`.
      if (action.kind === "break" || action.kind === "continue") {
        if (!loops.includes(action.target.stepId))
          issues.push(`${workflowId}.${workflowNodeId(node)}: ${action.target.stepId} is not a loop around this step`)
        continue
      }
      const target = action.target
      if (target.kind === "step" && !ids.includes(target.stepId))
        issues.push(`${workflowId}.${workflowNodeId(node)}: unknown action step ${target.stepId}`)
      if (target.kind === "workflow" && !Object.hasOwn(program.workflows, target.workflowId))
        issues.push(`${workflowId}.${workflowNodeId(node)}: unknown action workflow ${target.workflowId}`)
    }
    if (node.kind === "stop-background") {
      const all = allNodes<WorkflowNode>(program.workflows[workflowId]!.steps)
      const at = all.findIndex((other) => other.kind === "background" && other.stepId === node.target)
      if (at < 0 || at > all.indexOf(node))
        issues.push(`${workflowId}.${node.stepId}: no background ${node.target} before this step`)
    }
    if (node.kind === "background") {
      const { repetition, blockRetry, group, onError } = node.controls
      if (repetition.kind !== "once" || blockRetry !== undefined || group !== undefined)
        issues.push(`${workflowId}.${node.stepId}: a background takes no loop, retry or group`)
      if (onError === "leave" || onError === "end-user")
        issues.push(`${workflowId}.${node.stepId}: a background takes onError end or continue`)
      issues.push(...nodeListIssues(program, workflowId, node.steps))
      continue
    }
    const around = node.controls.repetition.kind === "once" ? loops : [...loops, workflowNodeId(node)]
    for (const { steps } of innerLists(node)) issues.push(...nodeListIssues(program, workflowId, steps, around))
  }
  return issues
}

type Counts = ReadonlyMap<string, number>

/**
 * Conservative finite per-leaf visit bounds. Alternatives reserve all possible leaves; the
 * shared runtime request budget additionally caps their combined traffic. No guessed average
 * branch frequency is used for target permission or financial authority.
 */
export function compileWorkflowSteps(
  program: WorkflowProgram,
): Result.Result<readonly BusinessOperationStep[], readonly string[]> {
  const issues = workflowProgramIssues(program)
  if (issues.length > 0) return Result.fail(issues)
  const declarations = new Map<string, BusinessOperationStep>()
  const memo = new Map<string, Counts>()
  const cap = program.limits.maxRequests
  function add(into: Map<string, number>, counts: Counts, multiplier: number): void {
    for (const [leaf, value] of counts) into.set(leaf, Math.min(cap, (into.get(leaf) ?? 0) + value * multiplier))
  }
  function visit(workflowId: string, depth: number): Counts {
    if (depth >= program.limits.maxDepth) return new Map()
    const key = `${workflowId}:${depth}`
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    const workflow = program.workflows[workflowId]
    if (workflow === undefined) return new Map()
    const counts = listCounts(workflowId, workflow.steps, depth)
    memo.set(key, counts)
    return counts
  }
  function listCounts(workflowId: string, nodes: readonly WorkflowNode[], depth: number): Counts {
    if (depth >= program.limits.maxDepth) return new Map()
    const counts = new Map<string, number>()
    const executions = nodeExecutions(nodes, program.limits.maxDurationSeconds)
    for (const [offset, node] of nodes.entries()) {
      const multiplier = executions[offset] ?? 1
      switch (node.kind) {
        case "request": {
          const leaf = workflowLeafId(workflowId, node.request.stepId)
          declarations.set(leaf, node.request)
          add(counts, new Map([[leaf, 1]]), multiplier)
          break
        }
        case "call":
          add(counts, visit(node.workflowId, depth + 1), multiplier)
          break
        case "background":
        case "block":
          add(counts, listCounts(workflowId, node.steps, depth + 1), multiplier)
          break
        case "choose":
          for (const { steps } of node.branches) add(counts, listCounts(workflowId, steps, depth + 1), multiplier)
          break
        case "stop-background":
        case "gather":
        case "set":
        case "wait":
          break
      }
      for (const action of destinations(node)) {
        // union-literal: only workflow transfers contribute another workflow's request budget.
        if (!("target" in action) || action.target.kind !== "workflow") continue
        add(counts, visit(action.target.workflowId, depth + 1), multiplier)
      }
    }
    return counts
  }
  const counts = visit(program.entry, 0)
  return Result.succeed(
    [...counts]
      .sort(([left], [right]) => stableStringCompare(left, right))
      .flatMap(([leaf, maxExecutions]) => {
        const declaration = declarations.get(leaf)
        return declaration === undefined ? [] : [{ ...declaration, stepId: stepIdSchema.make(leaf), maxExecutions }]
      }),
  )
}
