// Файлы прогона: каждый объявлен и кем-то пишется, столбцы годятся таблице следующего прогона.
import type { LoadPlan } from "../../shared/load-plan.js"
import { roleEntries } from "../../shared/plan-roles.js"
import { userSides } from "../../shared/program/user-care.js"
import { savesOf } from "../../shared/store-uses.js"
import { columnIssue } from "./load-folder.js"

/** Почему файлы этого плана не напишутся; `undefined` — всё сходится. */
export function captureRefusal(plan: LoadPlan): string | undefined {
  const files = plan.captures ?? {}
  for (const { id, program } of roleEntries(plan))
    if (savesOf(program).length > 0)
      return `Workflow "${id}" runs before or after the load: \`save\` belongs to the workflows of the load`
  const saves = [...plan.workflows, ...userSides(plan)].flatMap(({ id, program }) =>
    savesOf(program).map((save) => ({ id, ...save })),
  )
  const columns = new Map<string, string>()
  for (const { id, stepId, save } of saves) {
    const refuse = (why: string) => `Step \`${stepId}\` of workflow "${id}": ${why}`
    const file = files[save.file]
    if (file === undefined)
      return refuse(`no file \`${save.file}\` in \`captures\`: ${Object.keys(files).join(", ") || "none"}`)
    const names = Object.keys(save.fields)
    const wrong = names.map((name) => columnIssue(save.file, name)).find((issue) => issue !== undefined)
    if (wrong !== undefined) return refuse(wrong)
    if (file.format !== "csv") continue
    const own = names.join(",")
    const known = columns.get(save.file) ?? own
    if (known !== own)
      return refuse(`every step gives the CSV file \`${save.file}\` the same fields in the same order: ${known}`)
    columns.set(save.file, own)
  }
  const unused = Object.keys(files).find((name) => saves.every(({ save }) => save.file !== name))
  return unused === undefined
    ? undefined
    : `Nothing writes the file \`${unused}\`: add \`save: {file: ${unused}, fields: {...}}\` to a step`
}
