// Сколько раз за итерацию может выполниться узел структурного workflow. Одно правило у компилятора (пределы шагов и
// запросов) и у расчёта нагрузки (паузы, engine-load.ts).
type Action = Readonly<{
  kind: string
  retryLimit?: number
  retryAfterSeconds?: number
  target?: Readonly<{ kind: string; stepId?: string; workflowId?: string }>
}>
export type ExecutedNode = Readonly<{
  kind: string
  stepId?: string
  request?: Readonly<{ stepId: string }>
  /** Шаги блока. */
  steps?: readonly ExecutedNode[]
  /** Ветки choose. */
  branches?: readonly Readonly<{ weight: number; steps: readonly ExecutedNode[] }>[]
  /** Часы спутника. */
  everyMs?: number
  afterMs?: number
  maxTimes?: number
  controls: Readonly<{
    maxVisits: number
    repetition: Readonly<{ kind: string; maxItems?: number }>
    blockRetry?: Readonly<{ times: number; delayMs: number }>
    onSuccess: readonly Action[]
    onFailure: readonly Action[]
  }>
}>

type Nested = Readonly<{ kind: string }>
type NestedList<Node> = Readonly<{ at: readonly (string | number)[]; steps: readonly Node[] }>
/** Вложенные списки узла и их места: у блока — его список, у choose — по списку на ветку. */
export const innerLists = <Node extends Nested>(node: Node): readonly NestedList<Node>[] =>
  "branches" in node && Array.isArray(node.branches)
    ? (node.branches as readonly Readonly<{ steps: readonly Node[] }>[]).map(({ steps }, index) => ({
        at: ["branches", index],
        steps,
      }))
    : "steps" in node && Array.isArray(node.steps)
      ? [{ at: [], steps: node.steps as readonly Node[] }]
      : []
/** Все вложенные шаги узла подряд. */
export const innerNodes = <Node extends Nested>(node: Node): readonly Node[] =>
  innerLists(node).flatMap(({ steps }) => steps)

/** Узлы списка вместе с узлами его блоков: блок, за ним его шаги. */
export const allNodes = <Node extends Nested>(nodes: readonly Node[]): readonly Node[] =>
  nodes.flatMap((node) => [node, ...allNodes(innerNodes(node))])

/** Параллельный foreach: выходы его внутренних шагов видны только внутри прохода. */
export const keepsOutputs = (node: Nested): boolean => {
  const { controls } = node as Partial<
    Readonly<{ controls: Readonly<{ repetition: Readonly<{ concurrency?: number }> }> }>
  >
  return (controls?.repetition.concurrency ?? 1) > 1
}
/** Узлы, чьи выходы видны после списка. */
export const visibleNodes = <Node extends Nested>(nodes: readonly Node[]): readonly Node[] =>
  nodes.flatMap((node) => [node, ...(keepsOutputs(node) ? [] : visibleNodes(innerNodes(node)))])

export const blockDepth = (nodes: readonly Nested[]): number =>
  nodes.reduce((most, node) => {
    const inner = innerNodes(node)
    return inner.length === 0 ? most : Math.max(most, 1 + blockDepth(inner))
  }, 0)

export const nodeId = (node: Pick<ExecutedNode, "request" | "stepId">): string | undefined =>
  node.request?.stepId ?? node.stepId
const actionsOf = ({ controls }: ExecutedNode): readonly Action[] => [...controls.onSuccess, ...controls.onFailure]

/** A return edge bounds all steps it can revisit, not unrelated acyclic requests. */
function revisitedNodes(nodes: readonly ExecutedNode[]): ReadonlySet<number> {
  const repeated = new Set<number>()
  const index = new Map(nodes.map((node, offset) => [nodeId(node), offset]))
  for (const [offset, node] of nodes.entries())
    for (const action of actionsOf(node)) {
      if (action.target?.kind !== "step") continue
      const target = index.get(action.target.stepId)
      // A forward goto skips an interval; retry may execute a forward recovery target.
      if (target === undefined || (action.kind === "goto" && target > offset)) continue
      for (let member = Math.min(target, offset); member <= Math.max(target, offset); member++) repeated.add(member)
    }
  return repeated
}

/** Проходов спутника за итерацию: больше не помещается в её срок. */
export const backgroundPasses = (node: ExecutedNode, seconds: number): number =>
  node.everyMs === undefined
    ? 1
    : Math.min(
        node.maxTimes ?? Infinity,
        Math.floor(Math.max(0, seconds * 1000 - (node.afterMs ?? 0)) / node.everyMs) + 1,
      )

/**
 * The most executions of each node, in the order of the nodes, when its workflow runs once; `seconds` is the longest
 * iteration: a background goes on until it ends.
 */
export function nodeExecutions(nodes: readonly ExecutedNode[], seconds: number): readonly number[] {
  const repeated = revisitedNodes(nodes)
  return nodes.map((node, offset) => {
    const { maxVisits, repetition } = node.controls
    return (
      (repeated.has(offset) ? maxVisits : 1) *
      (repetition.maxItems ?? 1) *
      (1 + nodeRetries(node)) *
      blockTries(node) *
      backgroundPasses(node, seconds)
    )
  })
}

/** Attempts of a repeated block. */
const blockTries = ({ controls }: ExecutedNode): number => 1 + (controls.blockRetry?.times ?? 0)

/** The longest waits of a node's retry actions (`retryAfter`) in one visit, in seconds. */
export const nodeRetryWaits = (node: ExecutedNode): number =>
  actionsOf(node).reduce(
    (sum, action) => sum + (action.retryLimit ?? 0) * (action.retryAfterSeconds ?? 0),
    // Между попытками блока пауз на одну меньше, а множитель считает по попытке.
    ((node.controls.blockRetry?.delayMs ?? 0) / 1000) * (1 - 1 / blockTries(node)),
  )

export const nodeRetries = (node: ExecutedNode): number =>
  actionsOf(node).reduce((sum, action) => sum + (action.retryLimit ?? 0), 0)

/** The workflows a node runs besides itself: a call and the workflow targets of its actions. */
export const calledWorkflows = (node: ExecutedNode & Readonly<{ workflowId?: string }>): readonly string[] =>
  [node.workflowId, ...actionsOf(node).map((action) => action.target?.workflowId)].filter((id) => id !== undefined)

/** The entry workflow and all it calls or goes to, at any depth. */
export function reachableWorkflows(program: {
  readonly entry: string
  readonly workflows: Readonly<Record<string, Readonly<{ steps: readonly ExecutedNode[] }>>>
}): ReadonlySet<string> {
  const found = new Set([program.entry])
  // A Set visits what is added while it is walked.
  for (const id of found)
    for (const node of allNodes(program.workflows[id]?.steps ?? []))
      for (const called of calledWorkflows(node)) found.add(called)
  return found
}

type AverageNode = ExecutedNode &
  Readonly<{
    request?: Readonly<{ operationId?: string; http?: Readonly<{ resources?: unknown }> }>
    workflowId?: string
    controls: Readonly<{
      when?: unknown
      limit?: unknown
      every?: unknown
      repetition: Readonly<{ times?: number; timesFrom?: string }>
    }>
  }>
type AverageProgram = Readonly<{
  steps: readonly NonNullable<AverageNode["request"]>[]
  program?: Readonly<{
    entry: string
    workflows: Readonly<Record<string, Readonly<{ steps: readonly ExecutedNode[] }>>>
  }>
}>

/** Почему среднее не выводится: сколько раз выполнится узел, решают ответы цели или данные. */
function unpredictable(node: AverageNode): string | undefined {
  const { when, limit, every, repetition, onSuccess, onFailure } = node.controls
  if (when !== undefined) return "when"
  if (limit !== undefined) return "maxTotal"
  if (every !== undefined) return "atMostEvery"
  if (node.kind === "background") return "background"
  if (repetition.kind === "foreach" || repetition.kind === "while" || repetition.kind === "during")
    return repetition.kind
  if (repetition.timesFrom !== undefined) return "repeat from a value"
  if (node.request?.http?.resources !== undefined) return "resources of a page"
  const action = [...onSuccess, ...onFailure.filter(({ kind }) => kind !== "end" && kind !== "stop")].find(
    ({ kind }) => kind !== "retry",
  )
  return action?.kind
}

/**
 * Сколько запросов каждой операции в среднем шлёт итерация — в отличие от `nodeExecutions`, которая даёт верхнюю
 * границу. Повторы и переходы не в счёт. Строка — шаг, из-за которого среднего нет.
 */
export function averageRequests({ steps, program }: AverageProgram): ReadonlyMap<string, number> | string {
  const found = new Map<string, number>()
  const add = (request: AverageProgram["steps"][number], times: number) =>
    found.set(request.operationId ?? "", (found.get(request.operationId ?? "") ?? 0) + times)
  const walk = (nodes: readonly ExecutedNode[], times: number): string | undefined => {
    for (const raw of nodes) {
      const node = raw as AverageNode
      const why = unpredictable(node)
      if (why !== undefined) return `${nodeId(node) ?? node.kind} (${why})`
      const passes =
        times * Math.min(node.controls.repetition.times ?? 1, node.controls.repetition.maxItems ?? Infinity)
      if (node.request !== undefined) add(node.request, passes)
      const called = node.workflowId === undefined ? undefined : program?.workflows[node.workflowId]
      const total = (node.branches ?? []).reduce((sum, { weight }) => sum + weight, 0)
      const inner =
        walk(called?.steps ?? node.steps ?? [], passes) ??
        (node.branches ?? []).reduce<string | undefined>(
          (failed, branch) => failed ?? walk(branch.steps, (passes * branch.weight) / total),
          undefined,
        )
      if (inner !== undefined) return inner
    }
    return undefined
  }
  if (program === undefined) {
    if (steps.some(({ http }) => http?.resources !== undefined)) return "resources of a page"
    for (const step of steps) add(step, 1)
    return found
  }
  return walk(program.workflows[program.entry]?.steps ?? [], 1) ?? found
}
