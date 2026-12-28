import { requestSteps, type Rule, sourceKinds } from "./rule.js"

/** Все пользователи входят одной учётной записью. */
export const singleLogin: Rule = (folder) =>
  folder.workload.model.kind === "closed" && folder.workload.model.users === 1
    ? []
    : requestSteps(folder).flatMap(({ place, workflow, step, operation }) => {
        const kinds = step.replacements.flatMap(({ value }) => sourceKinds(value, workflow.inputs))
        const secret =
          kinds.includes("secret") || operation.secrets.some(({ placement }) => placement.kind !== "header")
        return secret && !kinds.includes("row")
          ? [
              {
                place,
                message:
                  "every user signs in to one account; take the login from a LOAD/data row, or sign in once in the setup workflow",
              },
            ]
          : []
      })
