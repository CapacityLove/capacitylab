// Что ещё сделать с журналом `--debug`: страница, сохранённые ответы и сверка с ними. Общее для обоих CLI.
import { type Command } from "effect/cli"
import { Result } from "effect"
import type { Ending } from "../shared/analysis/ending.js"
import { journalHtml } from "./debug-html.js"
import { repeated, text, type CompileFlags } from "./run-options.js"
import {
  compareResponses,
  ignoreRules,
  readResponses,
  responsesOf,
  saveRefusal,
  saveResponses,
  type IgnoreRules,
  type Saved,
} from "./snapshot.js"
import { chmodSync, writeFileSync } from "node:fs"

export const debugOutputFlags = {
  html: text("html", "<path.html>", "(--debug) Also write the journal as one page, readable by you alone"),
  saveResponses: text(
    "save-responses",
    "<dir>",
    "(--debug=full) Save each response to a new folder, to compare a later pass with; secrets are hidden, other data of your target is not",
  ),
  compare: text(
    "compare",
    "<dir>",
    "(--debug=full) Compare the responses with those --save-responses wrote; exit 3 when they differ",
  ),
  ignore: repeated(
    "ignore",
    "<pointer>",
    "(--compare) A JSON pointer to leave out, e.g. /items/*/updatedAt (repeatable)",
  ),
  ignoreText: repeated(
    "ignore-text",
    "<regex>",
    "(--compare) Text to leave out of bodies that are not JSON (repeatable)",
  ),
}
type DebugOutputFlags = Command.Command.Config.Infer<typeof debugOutputFlags>

export type DebugOutputs = Readonly<{
  html: string | undefined
  save: string | undefined
  compare: Readonly<{ dir: string; saved: readonly Saved[]; rules: IgnoreRules }> | undefined
}>

/** Проверка до первого запроса: провал папки не должен стоить прохода. */
export function debugOutputsOf(
  flags: DebugOutputFlags,
  debug: CompileFlags["debug"],
): Result.Result<DebugOutputs, string> {
  if (flags.html !== undefined && debug === undefined) return Result.fail("--html belongs to --debug: add it")
  const { saveResponses: save, compare } = flags
  if ((save !== undefined || compare !== undefined) && debug !== "full")
    return Result.fail(`--${save === undefined ? "compare" : "save-responses"} needs the bodies: add --debug=full`)
  if (compare === undefined && flags.ignore.length + flags.ignoreText.length > 0)
    return Result.fail("--ignore and --ignore-text belong to --compare: add it")
  const taken = save === undefined ? undefined : saveRefusal(save)
  if (taken !== undefined) return Result.fail(taken)
  if (compare === undefined) return Result.succeed({ html: flags.html, save, compare: undefined })
  const rules = ignoreRules(flags.ignore, flags.ignoreText)
  if (Result.isFailure(rules)) return Result.fail(rules.failure)
  const saved = readResponses(compare)
  if (Result.isFailure(saved)) return Result.fail(saved.failure)
  return Result.succeed({
    html: flags.html,
    save,
    compare: { dir: compare, saved: saved.success, rules: rules.success },
  })
}

/** Пишет заказанное и печатает итог; `differs` — ответы не те, что сохранены. */
export function writeDebugOutputs(outputs: DebugOutputs, journal: string): Readonly<{ differs: boolean }> {
  if (outputs.html !== undefined) {
    // Прежняя страница могла быть открыта всем: права ставятся и на неё.
    writeFileSync(outputs.html, "", { mode: 0o600 })
    chmodSync(outputs.html, 0o600)
    writeFileSync(outputs.html, journalHtml(journal))
    console.log(`Journal page: ${outputs.html}`)
  }
  if (outputs.save === undefined && outputs.compare === undefined) return { differs: false }
  const responses = responsesOf(journal)
  if (outputs.save !== undefined) {
    saveResponses(outputs.save, responses)
    console.log(`Responses: ${responses.length} saved to ${outputs.save}`)
    console.error(
      "  warning: secrets are hidden, but the responses may hold personal data of your target: do not commit them",
    )
  }
  if (outputs.compare === undefined) return { differs: false }
  const lines = compareResponses(outputs.compare.saved, responses, outputs.compare.rules)
  console.log(
    lines.length === 0
      ? `Compared with ${outputs.compare.dir}: ${responses.length} responses, no differences`
      : `Compared with ${outputs.compare.dir}: ${lines.length} difference${lines.length === 1 ? "" : "s"}`,
  )
  for (const line of lines) console.log(`  ${line}`)
  return { differs: lines.length > 0 }
}

/** Отличия проваливают команду, если её не провалило что-то ещё. */
export const endingWith = (ending: Ending, { differs }: Readonly<{ differs: boolean }>): Ending =>
  differs && ending.reason === "passed" ? { reason: "gate_failed" } : ending
