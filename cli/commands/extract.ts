// The extract command: tries a selector on a saved answer with the engine's own code; nothing is sent anywhere.
import { readFileSync, statSync } from "node:fs"
import { Effect, Option, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { engineFile as engineFileOf } from "../engine-file.js"
import { askEngine } from "../engine-process.js"
import { UsageError } from "../errors.js"
import {
  ANSWER_MAX_BYTES,
  decodeFound,
  extractedLines,
  journalAnswer,
  outputOf,
  question,
  sourceOf,
  type Answer,
} from "../extract.js"
import { addData, endWith } from "../output.js"
import { existingFile, text, toggle, usage } from "../run-options.js"

/** A journal holds many answers: its own limit is 64 MiB, and only one answer of it goes to the engine. */
const JOURNAL_MAX_BYTES = 128 * 1024 * 1024

function readAnswer(from: string): Result.Result<Answer, string> {
  const { path, seq } = sourceOf(from)
  const most = seq === undefined ? ANSWER_MAX_BYTES : JOURNAL_MAX_BYTES
  const refused = Result.fail(`${from} is larger than ${most / 2 ** 20} MiB`)
  try {
    if (path !== "-" && statSync(path).size > most) return refused
    const bytes = readFileSync(path === "-" ? 0 : path)
    if (bytes.length > most) return refused
    return seq === undefined
      ? Result.succeed({ body: bytes.toString("utf8"), notes: [] })
      : journalAnswer(bytes.toString("utf8"), seq)
  } catch (cause) {
    return Result.fail(`${from} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
}

export const extract = Command.make(
  "extract",
  {
    from: Flag.String("from").pipe(
      Flag.withMetavar("<file|journal.jsonl:seq|->"),
      Flag.withDescription("The answer: a file up to 10 MiB, request <seq> of a debug journal, or - for stdin"),
    ),
    type: text("type", "<type>", "jsonpath, jsonpointer, xpath, regex, css or value (a plain --context)"),
    selector: text("selector", "<text>", "The selector, as in a step output"),
    context: text("context", "<expression>", "What is searched; $response.body when omitted"),
    group: text("group", "<n|name>", "Regex: the group whose text is the value"),
    flags: text("flags", "<ism>", "Regex: flags"),
    take: text(
      "take",
      "<text|html|xml|value|attribute:name>",
      "CSS and XPath: what is taken from the element; text when omitted",
    ),
    namespaces: text("namespaces", "<json>", 'XPath: the prefixes of the selector, {"s":"http://…"}'),
    parse: text("parse", "<html|xml>", "XPath: how the body is read; by its Content-Type when omitted"),
    match: text("match", "<first|last|n|random|all|count|json>", "Which of the found values"),
    transform: text("transform", "<a,b|json>", 'Transforms in order: trim,lower or a JSON list, [{"slice":[0,3]}]'),
    all: toggle("all", "Also list the first 100 matches; regex matches with their position in bytes"),
    engineFile: existingFile("engine-file", "<path>", "The engine binary instead of the downloaded one"),
    yes: toggle("yes", "Download the engine without asking"),
  },
  Effect.fnUntraced(function* ({ from, all, engineFile, yes, ...selector }) {
    const output = yield* usage(outputOf(selector))
    const answer = yield* usage(readAnswer(from))
    if (
      answer.url === undefined &&
      output.transform?.some((step) => typeof step === "object" && "url" in step && step.url === "absolute")
    )
      return yield* new UsageError({
        message: "url: absolute needs the address of the page: take the answer from a debug journal",
      })
    const engine = yield* Effect.promise(() =>
      engineFileOf({
        path: engineFile,
        confirm: (offer) => yes || (process.stdin.isTTY && confirm(offer)),
      }),
    )
    const { notes, ...sent } = answer
    const reply = yield* usage(askEngine(yield* usage(engine), "extract", question(output, sent)))
    const found = Option.getOrUndefined(decodeFound(reply))
    if (found === undefined)
      return yield* new UsageError({ message: "This engine has no `extract` command: use a newer --engine-file" })
    if ("error" in found) return yield* new UsageError({ message: found.error })
    for (const note of notes) console.error(`note: ${note}`)
    for (const line of extractedLines(found, all)) console.log(line)
    addData(notes.length === 0 ? found : { ...found, notes })
    if (!found.found) yield* endWith({ reason: "no_result" })
  }),
).pipe(
  Command.withDescription(
    "Try a selector on a saved answer with the engine's own code. Exit code 0: found, 1: not found, 2: a wrong selector",
  ),
)
