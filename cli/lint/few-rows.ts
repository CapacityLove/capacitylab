import { loadedWorkflows } from "../repeats.js"
import type { Rule } from "./rule.js"

/** Строк меньше, чем пользователей: несколько пользователей берут одну строку одновременно. */
export const fewRows: Rule = (folder) => {
  const { workload, parsedData, externalData } = folder
  const weights: Readonly<Record<string, number>> = workload.mix
  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0)
  const model = workload.model.kind === "closed" ? workload.model.users : 0
  const users = Math.max(
    model,
    ...Object.values(folder.profiles ?? {}).map((profile) => profile.users ?? profile.maxVUs ?? 0),
  )
  return loadedWorkflows(workload).flatMap(({ id, root, inputs }) => {
    const own = Math.ceil((users * (weights[root] ?? 0)) / total)
    return Object.entries(inputs).flatMap(([name, generator]) => {
      if (generator.kind !== "row" || generator.secretTable !== undefined) return []
      const rows = externalData[generator.data]?.plan.rows ?? parsedData[generator.data]?.length ?? 0
      return rows >= own
        ? []
        : [
            {
              place: `${id}.${name}`,
              message: `${generator.data} has ${rows} ${rows === 1 ? "row" : "rows"} for up to ${own} users at once, so they share rows; add rows`,
            },
          ]
    })
  })
}
