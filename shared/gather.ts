// Точка сбора (`gather`): кто может ждать партию. Одни и те же отказы у `check` и у Worker.
import type { LoadPlan, PlanWorkflow, ProgramNode } from "./load-plan"
import { roleEntries } from "./plan-roles"
import { userSides } from "./program/user-care"
import { allNodes, innerNodes } from "./workflow-nodes"

export const MAX_GATHERS = 8
type Gather = Extract<ProgramNode, { kind: "gather" }>
type Entry = Pick<PlanWorkflow, "id" | "program">

const nodesOf = ({ program }: Pick<Entry, "program">): readonly ProgramNode[] =>
  Object.values(program.program?.workflows ?? {}).flatMap(({ steps }) => allNodes<ProgramNode>(steps))
const gathersOf = (entry: Pick<Entry, "program">): readonly Gather[] =>
  nodesOf(entry).filter((node): node is Gather => node.kind === "gather")

export const hasGathers = (plan: { readonly workflows: ReadonlyArray<Entry> }): boolean =>
  plan.workflows.some((workflow) => gathersOf(workflow).length > 0)

/** Итерация приходит в точку одна: параллельные проходы одной итерации набрали бы партию за других. */
const insideParallel = (entry: Entry): boolean =>
  nodesOf(entry).some(
    (node) =>
      node.controls.repetition.kind === "foreach" &&
      (node.controls.repetition.concurrency ?? 1) > 1 &&
      allNodes<ProgramNode>([node, ...innerNodes(node)]).some(({ kind }) => kind === "gather"),
  )

/** Почему план с точкой сбора не пойдёт. */
export function gatherRefusal(plan: LoadPlan): string | undefined {
  if ([...roleEntries(plan), ...userSides(plan)].some((entry) => gathersOf(entry).length > 0))
    return "gather: a setup or a teardown runs once and has nobody to wait for"
  const count = plan.workflows.reduce((sum, workflow) => sum + gathersOf(workflow).length, 0)
  if (count > MAX_GATHERS) return `gather: ${count} points in one run, at most ${MAX_GATHERS}`
  for (const workflow of plan.workflows) {
    const { id, role, arrivals, maxInFlight, room } = workflow
    const points = gathersOf(workflow)
    if (points.length === 0) continue
    if (role === "background" || room !== undefined)
      return `Workflow "${id}": gather does not go into a background workflow or a room`
    if (insideParallel(workflow)) return `Workflow "${id}": gather does not go into a parallel foreach`
    // Проба и отладка — одна итерация: она никого не ждёт.
    if (arrivals.kind === "once") continue
    const limit = (workflow.program.program?.limits.maxDurationSeconds ?? 0) * 1000
    for (const { stepId, users, timeoutMs } of points) {
      if (users === "all" && arrivals.kind !== "closed")
        return `Workflow "${id}", ${stepId}: \`users: all\` needs the closed model (users)`
      if (users !== "all" && users > maxInFlight)
        return `Workflow "${id}", ${stepId}: gather waits for ${users}, and the run has at most ${maxInFlight} ${arrivals.kind === "closed" ? "users" : "iterations at once"}: the batch would never be full`
      if (timeoutMs >= limit)
        return `Workflow "${id}", ${stepId}: gather waits up to ${timeoutMs / 1000} s, and one iteration may last ${limit / 1000} s (execution.limits.${id}.maxDurationSeconds)`
    }
  }
  return undefined
}
