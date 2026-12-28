// --only-steps, --skip-steps and --stages: which rows the report, the Markdown and the CSV show.
import { warning } from "../output.js"
import { Result } from "effect"
import type { Command } from "effect/cli"
import { isSelection, rowNames, selectRows, type Selected } from "../../shared/analysis/selection.js"
import type { Summary } from "../../shared/analysis/summary.js"
import { text } from "../run-options.js"

const SCOPE =
  "in --report/--html, --markdown and --csv; the totals, the verdict and the gate stay those of the whole run"
export const selectionFlags = {
  onlySteps: text("only-steps", "<names>", `Show only these steps, comma-separated, * is any text, ${SCOPE}`),
  skipSteps: text("skip-steps", "<names>", `Leave these steps out, after --only-steps, ${SCOPE}`),
}
export type SelectionFlags = Command.Command.Config.Infer<typeof selectionFlags>
export const stagesFlag = text("stages", "<names>", `Show only these stages, comma-separated, * is any text, ${SCOPE}`)

const names = (list: string | undefined): string[] =>
  (list ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "")

export const patternsOf = ({ onlySteps, skipSteps }: SelectionFlags, stages?: string) => ({
  only: names(onlySteps),
  skip: names(skipSteps),
  stages: names(stages),
})

/** The chosen rows of this summary; undefined: every row. */
export function selectionOf(
  flags: SelectionFlags,
  stages: string | undefined,
  summary: Summary | null,
): Result.Result<Selected | undefined, string> {
  const patterns = patternsOf(flags, stages)
  return summary === null || !isSelection(patterns)
    ? Result.succeed(undefined)
    : selectRows(patterns, rowNames(summary))
}

/** After a run that was paid for: names that match nothing in it leave every row, with a warning. */
export function selectedOrAll(flags: SelectionFlags, summary: Summary | null) {
  const selected = selectionOf(flags, undefined, summary)
  if (Result.isSuccess(selected)) return selected.success
  console.error(`  warning: ${warning("selection_empty", `${selected.failure}; every row is shown`)}`)
  return undefined
}
