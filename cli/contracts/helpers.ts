// Помощники сценария: к ним ходят обычными запросами HTTP, и каждый кому-то нужен.
import type { LoadPlan } from "../../shared/load-plan.js"
import { isSessionStep } from "../../shared/engine-load.js"

/** Почему помощники этого плана не заработают; `undefined` — всё сходится. */
export function helperRefusal(plan: LoadPlan): string | undefined {
  const names = Object.keys(plan.helpers ?? {})
  const helped = new Map(
    plan.operations.flatMap(({ id, deploymentId }) =>
      deploymentId !== undefined && names.includes(deploymentId) ? [[id, deploymentId]] : [],
    ),
  )
  const unused = names.find((name) => ![...helped.values()].includes(name))
  if (unused !== undefined) return `No step asks the helper \`${unused}\`: remove it from \`helpers\``
  for (const { id, program } of plan.workflows)
    for (const step of program.steps)
      if (helped.has(step.operationId) && isSessionStep(step))
        return `Step \`${step.stepId}\` of workflow "${id}": a helper answers plain HTTP requests, and this step opens a session`
  return undefined
}
