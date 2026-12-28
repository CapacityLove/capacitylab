// Граф сценария (scenario-funnel, «Модель графа»): вход с суммарной частотой итераций → workflow смеси
// с долями → шаги по порядку с частотой запросов. Чистая функция над планом (`LoadPlan`) и, если есть,
// сводкой smoke или прогона по тому же сценарию.
//
// Программа workflow — по схеме плана (`shared/load-plan.ts`): простая (`steps`) или структурная
// (`program.entry` + `program.workflows`, узлы `request`/`call`/`wait` с `controls`). Сохранённый скелет
// (`skeletonOf`) — та же программа без всего, что граф не читает.
/** Частота: точная (min = max) или диапазон; `unknown` — доля после развилки не известна до smoke. */
export type Rate = { readonly min: number; readonly max: number; readonly unknown?: true }

export type ScenarioStep = {
  readonly stepId: string
  readonly operation: string
  /** Заходов на шаг за итерацию workflow. */
  readonly visits: Rate
  /** Запросов/с на пике плана (или в факте). */
  readonly rate: Rate
  /** Почему диапазон: повтор по списку, повтор при ошибке или возврат, развилка. */
  readonly note?: "foreach" | "retry" | "branch"
  /** Шаг из вызванного workflow: его id. */
  readonly via?: string
}

export type ScenarioWorkflow = {
  readonly id: string
  readonly name: string
  readonly background: boolean
  /** Доля в смеси нагрузочных workflow (у фоновых — 0). */
  readonly share: number
  /** Итераций/с на пике. */
  readonly rate: number
  readonly steps: ReadonlyArray<ScenarioStep>
}

export type ScenarioOperation = { readonly operation: string; readonly rate: Rate; readonly share: number }

export type Scenario = {
  /** Итераций/с на пике по нагрузочным workflow. */
  readonly rate: number
  readonly workflows: ReadonlyArray<ScenarioWorkflow>
  /** Запросы/с по операциям, сложенные по всем workflow; доля — от общего числа запросов. */
  readonly operations: ReadonlyArray<ScenarioOperation>
  readonly setup?: string
  readonly teardown?: string
  /** Есть ли факт: доли развилок настоящие. */
  readonly actual: boolean
}

type PlanPhase = { readonly id?: string; readonly rateMilli: number; readonly startRateMilli: number }

type SkeletonTarget =
  | { readonly kind: "self" }
  | { readonly kind: "step"; readonly stepId: string }
  | { readonly kind: "workflow"; readonly workflowId: string }
type SkeletonAction =
  | { readonly kind: "end"; readonly criteria: ReadonlyArray<unknown> }
  | { readonly kind: "break"; readonly criteria: ReadonlyArray<unknown> }
  | { readonly kind: "continue"; readonly criteria: ReadonlyArray<unknown> }
  | { readonly kind: "stop"; readonly criteria: ReadonlyArray<unknown> }
  | { readonly kind: "goto"; readonly target: SkeletonTarget; readonly criteria: ReadonlyArray<unknown> }
  | {
      readonly kind: "retry"
      readonly target: SkeletonTarget
      readonly retryLimit: number
      readonly criteria: ReadonlyArray<unknown>
    }
export type SkeletonControls = {
  /** Узел с условием: доля заходов не известна до smoke. */
  readonly when?: ReadonlyArray<unknown>
  readonly limit?: unknown
  readonly every?: unknown
  readonly blockRetry?: { readonly times: number }
  readonly maxVisits: number
  readonly repetition:
    | { readonly kind: "once" }
    | { readonly kind: "foreach" | "times" | "while" | "during"; readonly maxItems: number }
  readonly onSuccess: ReadonlyArray<SkeletonAction>
  readonly onFailure: ReadonlyArray<SkeletonAction>
}
type SkeletonNode =
  | {
      readonly kind: "request"
      readonly request: { readonly stepId: string; readonly operationId: string }
      readonly controls: SkeletonControls
    }
  | { readonly kind: "call"; readonly stepId: string; readonly workflowId: string; readonly controls: SkeletonControls }
  | { readonly kind: "wait" | "set" | "gather"; readonly stepId: string; readonly controls: SkeletonControls }
  | {
      readonly kind: "block"
      readonly stepId: string
      readonly steps: ReadonlyArray<SkeletonNode>
      readonly controls: SkeletonControls
    }
  | {
      readonly kind: "background"
      readonly stepId: string
      readonly steps: ReadonlyArray<SkeletonNode>
      readonly maxTimes?: number
      readonly controls: SkeletonControls
    }
  | { readonly kind: "stop-background"; readonly stepId: string; readonly controls: SkeletonControls }
  | {
      readonly kind: "choose"
      readonly stepId: string
      readonly branches: ReadonlyArray<{
        readonly name: string
        readonly weight: number
        readonly steps: ReadonlyArray<SkeletonNode>
      }>
      readonly controls: SkeletonControls
    }
type SkeletonWorkflows = Readonly<Record<string, { readonly steps: ReadonlyArray<SkeletonNode> }>>

/** Программа, как её читает граф: программа плана (`PlanProgram`) или её сохранённый скелет. */
export type ProgramSkeleton = {
  readonly name?: string
  readonly steps?: ReadonlyArray<{ readonly stepId: string; readonly operationId: string }>
  readonly program?: {
    readonly entry: string
    readonly workflows: SkeletonWorkflows
    readonly limits: { readonly maxRequests: number }
  }
}

export type ScenarioPlan = {
  readonly workflows: ReadonlyArray<{
    readonly id: string
    readonly role: "load" | "background"
    readonly arrivals: { readonly kind: string; readonly maxRateMilli?: number }
    readonly phases: ReadonlyArray<PlanPhase>
    readonly program: ProgramSkeleton
  }>
  readonly setup?: { readonly program: { readonly name?: string } }
  readonly teardown?: { readonly program: { readonly name?: string } }
  readonly setups?: ReadonlyArray<{ readonly program: { readonly name?: string } }>
  readonly teardowns?: ReadonlyArray<{ readonly program: { readonly name?: string } }>
}

/** Факт из сводки: запросы по операциям и итерации по workflow. */
export type ScenarioActual = {
  readonly operations?: ReadonlyArray<{ readonly operation: string; readonly requests: number }>
  readonly workflows?: ReadonlyArray<{ readonly workflow: string; readonly iterations: number }>
}

/** Глубина раскрытия вызовов workflow — как предел программы по умолчанию. */
const MAX_CALL_DEPTH = 8

const exact = (n: number): Rate => ({ min: n, max: n })
const scale = (rate: Rate, k: number): Rate => ({
  min: rate.min * k,
  max: rate.max * k,
  ...(rate.unknown ? { unknown: true as const } : {}),
})
const times = (a: Rate, b: Rate): Rate => ({
  min: a.min * b.min,
  max: a.max * b.max,
  ...(a.unknown || b.unknown ? { unknown: true as const } : {}),
})
const plus = (a: Rate, b: Rate): Rate => ({
  min: a.min + b.min,
  max: a.max + b.max,
  ...(a.unknown || b.unknown ? { unknown: true as const } : {}),
})

/** Пик частоты итераций workflow: максимум фаз, у закрытой модели — потолок. */
export function peakRate(workflow: ScenarioPlan["workflows"][number]): number {
  if (workflow.arrivals.kind === "closed" && workflow.arrivals.maxRateMilli !== undefined)
    return workflow.arrivals.maxRateMilli / 1000
  if (workflow.arrivals.kind === "once") return 0
  return Math.max(0, ...workflow.phases.flatMap((phase) => [phase.rateMilli, phase.startRateMilli])) / 1000
}

type Walked = { stepId: string; operation: string; visits: Rate; note?: ScenarioStep["note"]; via?: string }

const nodeId = (node: SkeletonNode): string => (node.kind === "request" ? node.request.stepId : node.stepId)

/** Узлы структурной программы по порядку с заходами за итерацию (план, без факта). */
function walkStructured(
  workflows: SkeletonWorkflows,
  workflowId: string,
  depth: number,
  outer: Rate,
  via: string | undefined,
): Walked[] {
  const workflow = Object.hasOwn(workflows, workflowId) ? workflows[workflowId] : undefined
  if (workflow === undefined || depth > MAX_CALL_DEPTH) return []
  return walkList(workflows, workflow.steps, depth, outer, via)
}

/** Один список шагов: workflow или блока. */
function walkList(
  workflows: SkeletonWorkflows,
  nodes: ReadonlyArray<SkeletonNode>,
  depth: number,
  outer: Rate,
  via: string | undefined,
): Walked[] {
  const order = nodes.map(nodeId)
  const out: Walked[] = []
  // После развилки (goto вперёд или end по условию) доля следующих шагов не известна до smoke.
  let branched = false
  nodes.forEach((node, index) => {
    const { controls } = node
    const actions = [...controls.onSuccess, ...controls.onFailure]
    const foreach = controls.repetition.kind === "once" ? 1 : controls.repetition.maxItems
    const retries = actions.reduce((sum, a) => sum + (a.kind === "retry" ? a.retryLimit : 0), 0)
    const backwards = actions.some(
      (a) => a.kind === "goto" && a.target.kind === "step" && order.indexOf(a.target.stepId) <= index,
    )
    const maxVisits = backwards ? controls.maxVisits : 1
    const tries = 1 + retries + (controls.blockRetry?.times ?? 0)
    const upper = foreach * tries * maxVisits
    const own: Rate = {
      min: 1,
      max: upper,
      ...(branched || maySkip(controls) ? { unknown: true as const, min: 0 } : {}),
    }
    const visits = times(outer, own)
    const note: ScenarioStep["note"] | undefined =
      branched || maySkip(controls) ? "branch" : foreach > 1 ? "foreach" : tries > 1 || backwards ? "retry" : undefined
    if (node.kind === "request") {
      out.push({
        stepId: node.request.stepId,
        operation: node.request.operationId,
        visits,
        ...(note ? { note } : {}),
        ...(via ? { via } : {}),
      })
    } else if (node.kind === "call") {
      out.push(...walkStructured(workflows, node.workflowId, depth + 1, visits, node.workflowId))
    } else if (node.kind === "block") {
      out.push(...walkList(workflows, node.steps, depth, visits, via))
    } else if (node.kind === "background") {
      // Сколько проходов поместится, решает длительность итерации.
      const passes: Rate = { min: 0, max: node.maxTimes ?? 1, unknown: true }
      out.push(...walkList(workflows, node.steps, depth, times(visits, passes), via))
    } else if (node.kind === "choose") {
      const sum = node.branches.reduce((all, { weight }) => all + weight, 0)
      for (const { weight, steps } of node.branches)
        for (const step of walkList(workflows, steps, depth, scale(visits, weight / sum), via))
          out.push({ ...step, note: step.note ?? "branch" })
    }
    for (const action of actions) {
      if ("target" in action && action.target.kind === "workflow")
        out.push(
          ...walkStructured(
            workflows,
            action.target.workflowId,
            depth + 1,
            { ...visits, min: 0, unknown: true },
            action.target.workflowId,
          ),
        )
    }
    const forward = actions.some(
      (a) =>
        (!("target" in a) && a.criteria.length > 0) ||
        (a.kind === "goto" && a.target.kind === "step" && order.indexOf(a.target.stepId) > index + 1),
    )
    if (forward) branched = true
  })
  return out
}

/** Шаги программы workflow плана: структурная — обходом, простая — по порядку по разу. */
export function stepsOf(program: ProgramSkeleton): ReadonlyArray<Walked> {
  const structured = program.program
  if (structured !== undefined) {
    // Бюджет запросов итерации — тот же потолок, что у компилятора (`limits.maxRequests`).
    const cap = structured.limits.maxRequests
    return walkStructured(structured.workflows, structured.entry, 0, exact(1), undefined).map((step) => ({
      ...step,
      visits: { ...step.visits, max: Math.min(cap, step.visits.max) },
    }))
  }
  return (program.steps ?? []).map((step) => ({ stepId: step.stepId, operation: step.operationId, visits: exact(1) }))
}

const nameOf = (program: { readonly name?: string }, fallback: string): string => program.name ?? fallback
/** Имена подготовок или уборок плана через запятую. */
const rolesNamed = (plan: ScenarioPlan, role: "setup" | "teardown") => {
  const names = [plan[role], ...(plan[`${role}s`] ?? [])].flatMap((entry) =>
    entry === undefined ? [] : [nameOf(entry.program, role)],
  )
  return names.length === 0 ? {} : { [role]: names.join(", ") }
}

export function scenarioGraphOf(plan: ScenarioPlan, actual?: ScenarioActual): Scenario {
  const loadTotal = plan.workflows.filter((w) => w.role === "load").reduce((sum, w) => sum + peakRate(w), 0)
  const iterationsOf = new Map((actual?.workflows ?? []).map((w) => [w.workflow, w.iterations] as const))
  const requestsOf = new Map<string, number>()
  for (const op of actual?.operations ?? [])
    requestsOf.set(op.operation, (requestsOf.get(op.operation) ?? 0) + op.requests)
  // Операция в нескольких workflow: факт не делится между ними — у шага остаются границы плана.
  const owners = new Map<string, Set<string>>()
  for (const w of plan.workflows)
    for (const step of stepsOf(w.program))
      owners.set(step.operation, (owners.get(step.operation) ?? new Set()).add(w.id))
  const hasActual = actual !== undefined && (actual.operations ?? []).length > 0

  const workflows: ScenarioWorkflow[] = plan.workflows.map((w) => {
    const rate = peakRate(w)
    const iterations =
      iterationsOf.get(w.id) ?? (plan.workflows.length === 1 ? Math.max(0, ...[...iterationsOf.values()]) : 0)
    const steps = stepsOf(w.program).map((step): ScenarioStep => {
      const requests = requestsOf.get(step.operation)
      const solo = owners.get(step.operation)?.size === 1
      const visits =
        hasActual && solo && requests !== undefined && iterations > 0 ? exact(requests / iterations) : step.visits
      const { note: _note, ...rest } = step
      const note = visits === step.visits ? step.note : undefined
      return { ...rest, visits, rate: scale(visits, rate), ...(note ? { note } : {}) }
    })
    return {
      id: w.id,
      name: nameOf(w.program, w.id),
      background: w.role === "background",
      share: w.role === "load" && loadTotal > 0 ? rate / loadTotal : 0,
      rate,
      steps,
    }
  })

  const byOperation = new Map<string, Rate>()
  for (const w of workflows)
    for (const step of w.steps)
      byOperation.set(step.operation, plus(byOperation.get(step.operation) ?? exact(0), step.rate))
  const total = [...byOperation.values()].reduce((sum, r) => sum + (r.min + r.max) / 2, 0)
  const operations = [...byOperation].map(([operation, rate]) => ({
    operation,
    rate,
    share: total > 0 ? (rate.min + rate.max) / 2 / total : 0,
  }))

  return {
    rate: loadTotal,
    workflows,
    operations,
    ...rolesNamed(plan, "setup"),
    ...rolesNamed(plan, "teardown"),
    actual: hasActual,
  }
}

/** Столбец нагрузки по плану: ступень (фаза) с запросами/с по операциям и итерациями/с по workflow. */
export type PlanLoadStage = {
  readonly id: string
  readonly operations: ReadonlyArray<{ readonly operation: string; readonly rate: number; readonly unknown: boolean }>
  readonly workflows: ReadonlyArray<{ readonly id: string; readonly rate: number }>
}

/**
 * Нагрузка по плану ступенями: фазы с одним id у всех workflow складываются. Запросы/с операции —
 * частота итераций × заходы (середина диапазона; неизвестная доля помечена — рисуется бледнее).
 */
export function planLoadOf(plan: ScenarioPlan, scenario: Scenario): ReadonlyArray<PlanLoadStage> {
  const ids: string[] = []
  for (const w of plan.workflows)
    for (const [i, phase] of w.phases.entries())
      if (!ids.includes(phase.id ?? `s${i + 1}`)) ids.push(phase.id ?? `s${i + 1}`)
  return ids.map((id) => {
    const ops = new Map<string, { rate: number; unknown: boolean }>()
    const workflows = plan.workflows.map((w, wi) => {
      const phase = w.phases.find((p, i) => (p.id ?? `s${i + 1}`) === id)
      const rate = phase === undefined || w.arrivals.kind === "once" ? 0 : phase.rateMilli / 1000
      for (const step of scenario.workflows[wi]?.steps ?? []) {
        const prev = ops.get(step.operation) ?? { rate: 0, unknown: false }
        ops.set(step.operation, {
          rate: prev.rate + (rate * (step.visits.min + step.visits.max)) / 2,
          unknown: prev.unknown || step.visits.unknown === true || step.visits.min !== step.visits.max,
        })
      }
      return { id: w.id, rate }
    })
    return { id, operations: [...ops].map(([operation, v]) => ({ operation, ...v })), workflows }
  })
}

const targetSkeleton = (target: SkeletonTarget): SkeletonTarget =>
  target.kind === "step"
    ? { kind: "step", stepId: target.stepId }
    : target.kind === "workflow"
      ? { kind: "workflow", workflowId: target.workflowId }
      : { kind: "self" }

const actionSkeleton = (action: SkeletonAction): SkeletonAction => {
  // Условия — выражения: в скелете остаётся только факт, что они есть (развилка по условию).
  const criteria = action.criteria.length > 0 ? [{}] : []
  if (!("target" in action)) return { kind: action.kind, criteria }
  const target = targetSkeleton(action.target)
  return action.kind === "goto"
    ? { kind: "goto", criteria, target }
    : { kind: "retry", criteria, target, retryLimit: action.retryLimit }
}

/** Проход узла решает условие, право (`maxTotal`) или срок (`atMostEvery`). */
const maySkip = ({ when, limit, every }: SkeletonControls): boolean =>
  when !== undefined || limit !== undefined || every !== undefined

const controlsSkeleton = (controls: SkeletonControls): SkeletonControls => ({
  maxVisits: controls.maxVisits,
  ...(!maySkip(controls) ? {} : { when: [{}] }),
  ...(controls.blockRetry === undefined ? {} : { blockRetry: { times: controls.blockRetry.times } }),
  repetition:
    controls.repetition.kind === "once"
      ? { kind: "once" }
      : { kind: controls.repetition.kind, maxItems: controls.repetition.maxItems },
  onSuccess: controls.onSuccess.map(actionSkeleton),
  onFailure: controls.onFailure.map(actionSkeleton),
})

const nodeSkeleton = (node: SkeletonNode): SkeletonNode => {
  const controls = controlsSkeleton(node.controls)
  if (node.kind === "request")
    return {
      kind: "request",
      request: { stepId: node.request.stepId, operationId: node.request.operationId },
      controls,
    }
  if (node.kind === "call") return { kind: "call", stepId: node.stepId, workflowId: node.workflowId, controls }
  if (node.kind === "block")
    return { kind: "block", stepId: node.stepId, steps: node.steps.map(nodeSkeleton), controls }
  if (node.kind === "background")
    return {
      kind: "background",
      stepId: node.stepId,
      steps: node.steps.map(nodeSkeleton),
      ...(node.maxTimes === undefined ? {} : { maxTimes: node.maxTimes }),
      controls,
    }
  if (node.kind === "stop-background") return { kind: "stop-background", stepId: node.stepId, controls }
  if (node.kind === "choose")
    return {
      kind: "choose",
      stepId: node.stepId,
      branches: node.branches.map(({ name, weight, steps }) => ({ name, weight, steps: steps.map(nodeSkeleton) })),
      controls,
    }
  return { kind: node.kind, stepId: node.stepId, controls }
}

/**
 * Скелет программы для графа: шаги, операции, вызовы, повторы и переходы — без параметров, подстановок,
 * тел, заголовков и выражений. Его хранят модель предпросмотра и `runs.spec`, страницы строят по нему граф.
 */
export function skeletonOf(program: ProgramSkeleton): ProgramSkeleton {
  const { name, program: structured } = program
  if (structured === undefined) {
    return {
      ...(name === undefined ? {} : { name }),
      steps: (program.steps ?? []).map((step) => ({ stepId: step.stepId, operationId: step.operationId })),
    }
  }
  const workflows = Object.fromEntries(
    Object.entries(structured.workflows).map(([id, workflow]) => [id, { steps: workflow.steps.map(nodeSkeleton) }]),
  )
  return {
    ...(name === undefined ? {} : { name }),
    program: { entry: structured.entry, workflows, limits: { maxRequests: structured.limits.maxRequests } },
  }
}

/** Скелет плана для графа: workflow с расписанием и скелетом программы. */
export function scenarioPlanOf(plan: ScenarioPlan): ScenarioPlan {
  return {
    workflows: plan.workflows.map((w) => ({
      id: w.id,
      role: w.role,
      arrivals:
        w.arrivals.kind === "closed" && w.arrivals.maxRateMilli !== undefined
          ? { kind: "closed", maxRateMilli: w.arrivals.maxRateMilli }
          : { kind: w.arrivals.kind },
      phases: w.phases.map((p) => ({
        ...(p.id === undefined ? {} : { id: p.id }),
        startRateMilli: p.startRateMilli,
        rateMilli: p.rateMilli,
      })),
      program: skeletonOf(w.program),
    })),
    ...(plan.setup ? { setup: { program: { name: nameOf(plan.setup.program, "setup") } } } : {}),
    ...(plan.setups
      ? { setups: plan.setups.map(({ program }) => ({ program: { name: nameOf(program, "setup") } })) }
      : {}),
    ...(plan.teardown ? { teardown: { program: { name: nameOf(plan.teardown.program, "teardown") } } } : {}),
    ...(plan.teardowns
      ? { teardowns: plan.teardowns.map(({ program }) => ({ program: { name: nameOf(program, "teardown") } })) }
      : {}),
  }
}

/**
 * Доля транзакций через операцию: сумма долей (`share`, по пиковым частотам) нагрузочных workflow, в шагах
 * которых есть операция. Фоновые workflow не транзакции — их доля 0.
 */
export function transactionSharesOf(scenario: Pick<Scenario, "workflows">): Map<string, number> {
  const out = new Map<string, number>()
  for (const w of scenario.workflows) {
    if (w.background || w.share <= 0) continue
    for (const operation of new Set(w.steps.map((step) => step.operation)))
      out.set(operation, (out.get(operation) ?? 0) + w.share)
  }
  return out
}
