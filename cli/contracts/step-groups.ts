// Группы шагов (`group`): сколько разных путей даст прогон, считая вызванные workflow.
import { innerNodes } from "../../shared/workflow-nodes.js"
import type { BusinessOperation, WorkflowNode, WorkflowProgram } from "./index.js"

/** Разных пар «workflow, путь» на прогон и групп одна в другой. */
export const MAX_GROUPS = 64
export const MAX_GROUP_DEPTH = 8

/** Пути групп программы; у вызванного workflow — под группой, из которой его вызвали. */
export function groupPaths(program: WorkflowProgram): ReadonlySet<string> {
  const paths = new Set<string>()
  const seen = new Set<string>()
  const list = (nodes: readonly WorkflowNode[], up: readonly string[]) => {
    for (const node of nodes) {
      const { group, onSuccess, onFailure } = node.controls
      const own = group === undefined ? up : [...up, group]
      if (group !== undefined) paths.add(own.join("/"))
      if (own.length > MAX_GROUP_DEPTH) continue
      list(innerNodes(node), own)
      if (node.kind === "call") workflow(node.workflowId, own)
      for (const action of [...onSuccess, ...onFailure])
        if ("target" in action && action.target.kind === "workflow") workflow(action.target.workflowId, own)
    }
  }
  const workflow = (id: string, up: readonly string[]) => {
    const key = JSON.stringify([id, up])
    if (seen.has(key)) return
    seen.add(key)
    list(program.workflows[id]?.steps ?? [], up)
  }
  workflow(program.entry, [])
  return paths
}

/** Отказ с тем, что не поместилось. */
export function groupIssues(businesses: readonly Pick<BusinessOperation, "id" | "program">[]): readonly string[] {
  const rows = businesses.flatMap(({ id, program }) =>
    program === undefined ? [] : [...groupPaths(program)].map((path) => ({ id, path })),
  )
  const deep = rows.filter(({ path }) => path.split("/").length > MAX_GROUP_DEPTH)
  const extra = rows.slice(MAX_GROUPS).map(({ id, path }) => `${id}: ${path}`)
  return [
    ...deep.map(({ id, path }) => `Groups nest at most ${MAX_GROUP_DEPTH} levels: ${id}: ${path}`),
    ...(extra.length === 0
      ? []
      : [`A run measures at most ${MAX_GROUPS} groups, here ${rows.length}; over the limit: ${extra.join(", ")}`]),
  ]
}
