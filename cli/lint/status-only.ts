import { isStatusCriterion } from "../contracts/index.js"
import { type LintStep, requestSteps, type Rule } from "./rule.js"

const looksInside = ({ step, operation }: LintStep): boolean =>
  (step.checks ?? []).length > 0 ||
  operation.responseChecks.length > 0 ||
  Object.keys(step.outputs).length > 0 ||
  step.successCriteria.some((criterion) => !("left" in criterion && isStatusCriterion(criterion)))

/** Workflow судит только по статусу: страница ошибки со статусом 200 сойдёт за успех. */
export const statusOnly: Rule = (folder) =>
  [...Map.groupBy(requestSteps(folder), ({ workflow }) => workflow.id)]
    .filter(([, steps]) => !steps.some(looksInside))
    .map(([place]) => ({
      place,
      message:
        "no step looks past the status, so an error page with status 200 passes; check a field of the body or a header",
    }))
