// `--debug --branch checkout=paypal` и `--all-branches`: какие ветки `choose` и `probability` взять проходам отладки.
// Принуждение — ключи движка: в план оно не входит.
import { Result } from "effect"
import type { Summary } from "../shared/analysis/summary.js"
import type { LoadPlan, ProgramNode } from "../shared/load-plan.js"
import { allNodes, innerNodes, reachableWorkflows } from "../shared/workflow-nodes.js"
import { journalEntries } from "./debug-view.js"

type Workflows = Pick<LoadPlan, "workflows">
export type BranchFlags = Readonly<{ branch: readonly string[]; allBranches: boolean }>

/** Списки шагов сценария: начальный — без имени, вызванные workflow — со своим. */
const listsOf = ({ program: { program } }: LoadPlan["workflows"][number]) =>
  program === undefined
    ? []
    : [...reachableWorkflows(program)].map((id) => ({
        prefix: id === program.entry ? "" : `${id}/`,
        steps: (program.workflows[id]?.steps ?? []) as readonly ProgramNode[],
      }))
/** Занятое имя компилятор продлевает знаками `_`. */
const CHANCE = /_chance_*$/u
/** `checkout=paypal`; у `probability` — имя самого шага и yes или no. */
const nameOf = (stepId: string, branch: string) => `${stepId.replace(CHANCE, "")}=${branch}`

/** Имя флага → имя ветки у движка. */
function branchesOf(plan: Workflows): ReadonlyMap<string, string> {
  return new Map(
    plan.workflows.flatMap((workflow) =>
      listsOf(workflow).flatMap(({ steps }) =>
        allNodes<ProgramNode>(steps).flatMap((node) =>
          node.kind === "choose"
            ? node.branches.map(({ name }) => [nameOf(node.stepId, name), `${node.stepId}/${name}`] as const)
            : [],
        ),
      ),
    ),
  )
}

/** Ключи движка; незнакомая ветка — отказ со списком имён. */
export function branchArgs(
  flags: BranchFlags & Readonly<{ debug: boolean }>,
  plan: Workflows,
): Result.Result<readonly string[], string> {
  if (flags.branch.length === 0 && !flags.allBranches) return Result.succeed([])
  if (!flags.debug) return Result.fail("--branch and --all-branches go with --debug")
  if (flags.branch.length > 0 && flags.allBranches)
    return Result.fail("--all-branches takes every branch: drop --branch")
  const known = branchesOf(plan)
  if (known.size === 0)
    return Result.fail("The scenario has no `choose` and no `probability`: there is no branch to take")
  const unknown = flags.branch.filter((name) => !known.has(name))
  if (unknown.length > 0)
    return Result.fail(`No branch ${unknown.join(", ")}. The scenario has: ${[...known.keys()].join(", ")}`)
  const steps = flags.branch.map((name) => name.slice(0, name.indexOf("=")))
  const twice = steps.find((step, index) => steps.indexOf(step) !== index)
  if (twice !== undefined) return Result.fail(`--branch names two branches of ${twice}: one pass takes one`)
  return Result.succeed([
    ...flags.branch.flatMap((name) => ["--branch", known.get(name)!]),
    ...(flags.allBranches ? ["--all-branches"] : []),
  ])
}

/** Ветки и шаги, до которых отладка не дошла: условие на ответ заставить нельзя. */
export function unreached(plan: Workflows, summary: Pick<Summary, "flow_nodes">, journal: string): readonly string[] {
  const taken = new Set(
    (summary.flow_nodes ?? []).flatMap(({ workflow, step, passes = 0 }) => (passes > 0 ? [`${workflow} ${step}`] : [])),
  )
  const workflowOf = new Map<number, string>()
  const sent = new Set<string>()
  for (const entry of journalEntries(journal)) {
    if (entry.type === "iteration_start") workflowOf.set(entry.iter, entry.workflow)
    if (entry.type === "request" || (entry.type === "step_end" && entry.outcome !== "skipped"))
      sent.add(`${workflowOf.get(entry.iter)} ${entry.step}`)
  }
  return plan.workflows.flatMap((workflow) => {
    const walk = (nodes: readonly ProgramNode[], prefix: string): readonly string[] =>
      nodes.flatMap((node) => {
        if (node.kind === "choose")
          return node.branches.flatMap(({ name, steps }) =>
            taken.has(`${workflow.id} ${node.stepId}/${name}`)
              ? walk(steps, prefix)
              : [`${workflow.id}: branch ${nameOf(node.stepId, name)}`],
          )
        if (node.kind === "request")
          return sent.has(`${workflow.id} ${prefix}${node.request.stepId}`)
            ? []
            : [`${workflow.id}: step ${prefix}${node.request.stepId}`]
        return walk(innerNodes<ProgramNode>(node), prefix)
      })
    return listsOf(workflow).flatMap(({ prefix, steps }) => walk(steps, prefix))
  })
}

/** Строки в конце `--all-branches`. */
export function branchLines(plan: Workflows, summary: Pick<Summary, "flow_nodes">, journal: string): readonly string[] {
  const left = unreached(plan, summary, journal)
  return left.length === 0
    ? ["Branches: every one was taken"]
    : ["Not reached (a branch that a response decides cannot be forced):", ...left.map((line) => `  ${line}`)]
}
