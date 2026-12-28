/** `x-capacitylab-load.preview`: the author agrees to capabilities whose format may still change. */
import { Result, Schema } from "effect"
import type { LoadPlan } from "../shared/load-plan.js"
import { type Feature, FEATURES, graduated, PREVIEW_MAX, previewIssues, previewMissing } from "../shared/features.js"
import { REQUIREMENTS } from "../shared/requirements.js"
import { decodeStrictResult, schemaRefusalIssues } from "./contracts/index.js"
import { nearestNames } from "../shared/analysis/suggest.js"

const previewSchema = Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(
  Schema.isMaxLength(PREVIEW_MAX),
  Schema.makeFilter((names) => (new Set(names).size === names.length ? undefined : "A name stands in the list once")),
)

/** The nearest ids; a short word such as `grcp` is looked for among the words of the ids. */
function near(name: string, ids: readonly string[]): string {
  const whole = nearestNames(name, ids).slice(0, 1)
  const words = nearestNames(
    name,
    ids.flatMap((id) => id.split(".")),
  )
  const found = whole.length > 0 ? whole : ids.filter((id) => id.split(".").some((word) => words.includes(word)))
  return found.length === 0 ? "" : `; did you mean ${found.slice(0, 3).join(", ")}?`
}

type Issue = Readonly<{ pointer: string; message: string }>

export function parsePreview(raw: unknown, table = FEATURES): Result.Result<readonly string[], readonly Issue[]> {
  const decoded = decodeStrictResult(previewSchema, raw)
  if (Result.isFailure(decoded)) return Result.fail(schemaRefusalIssues(decoded.failure))
  const names = decoded.success
  const issues = previewIssues(names, table).map(({ code, name }) => {
    const { removedIn, replacement } = table.find(({ id }) => id === name) ?? {}
    return {
      pointer: `/${names.indexOf(name)}`,
      message:
        code === "preview_removed"
          ? `preview_removed: ${name} was removed${removedIn === undefined ? "" : ` in ${removedIn}`}; ${replacement === undefined ? "nothing replaces it" : `use ${replacement} instead`}`
          : `preview_unknown: no capability "${name}"${near(name, [...Object.keys(REQUIREMENTS), ...table.map(({ id }) => id)])}; \`capacitylab-load features\` lists them`,
    }
  })
  return issues.length > 0 ? Result.fail(issues) : Result.succeed(names)
}

/** What the scenario uses in preview without saying so; the last line is ready to paste. */
export function previewRefusal(plan: LoadPlan, names: readonly string[], table = FEATURES): string | undefined {
  const missing = previewMissing(plan, names, table)
  if (missing.length === 0) return undefined
  const used = missing.map(([id, steps]) => (steps.length === 0 ? id : `${id} (${steps.join(", ")})`)).join(", ")
  return `preview_required: the format of ${used} may still change. To use it, write under x-capacitylab-load:\n  preview: [${[...names, ...missing.map(([id]) => id)].join(", ")}]`
}

export const graduatedWarning = (names: readonly string[], table = FEATURES): string | undefined => {
  const done = graduated(names, table)
  return done.length === 0
    ? undefined
    : `${done.join(", ")}: no longer in preview, the name can leave x-capacitylab-load.preview`
}

export const featureLine = ({ id, stage, since, removedIn, replacement, summary }: Feature): string =>
  `${id.padEnd(26)}${stage.padEnd(9)}since ${since}${removedIn === undefined ? "" : `, removed in ${removedIn}`}${replacement === undefined ? "" : `, use ${replacement}`}  ${summary}`
