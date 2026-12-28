// Потолок запросов (`requestCap`): кого он не считает и на кого указывает. Одни и те же отказы у `check` и у Worker.
import type { LoadPlan } from "./load-plan"

/** Почему план с потолком запросов не пойдёт. */
export function requestCapRefusal(plan: LoadPlan): string | undefined {
  if (plan.requestCaps === undefined) return undefined
  const known = plan.workflows.map(({ id }) => id)
  for (const { scope } of plan.requestCaps)
    if (scope.kind === "workflow" && !known.includes(scope.id))
      return `requestCap: there is no workflow "${scope.id}" in this run (${known.join(", ")})`
  const voice = plan.workflows.find(({ program }) => program.steps.some((step) => step.voice !== undefined))
  return voice === undefined
    ? undefined
    : `requestCap: voice calls of "${voice.id}" are not requests and are not capped`
}
