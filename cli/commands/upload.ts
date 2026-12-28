// The upload command: a run of this computer beside the cloud ones. It says what goes before anything does.
import { existsSync, readFileSync, statSync } from "node:fs"
import { Effect } from "effect"
import { Argument, Command } from "effect/cli"
import { SUMMARY_MAX_BYTES } from "../../shared/analysis/summary.js"
import { type LocalRun, localRunOf, type NameKind, namesIn } from "../../shared/local-run.js"
import { uploadLocalRun } from "../cloud-runner.js"
import { UsageError } from "../errors.js"
import { aboutRun, addData } from "../output.js"
import { text, toggle, usage } from "../run-options.js"
import { readSavedRun } from "../saved-run.js"
import { connect, connectionFlags } from "./flags.js"

const TITLES: Readonly<Record<NameKind, string>> = {
  target: "addresses",
  path: "paths",
  scenario: "scenarios",
  step: "steps",
  stage: "stages",
  name: "other names",
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

/** Everything of the body but its numbers and codes, a line for each kind. */
function leaving(body: LocalRun, bytes: number, host: string, flags: { withErrors: boolean; noSource: boolean }) {
  const names = Object.entries(namesIn(body)).map(
    ([kind, values]) => `  ${TITLES[kind as NameKind]}: ${values.map((value) => JSON.stringify(value)).join(", ")}`,
  )
  const stays = [
    "the plan",
    "data and variables",
    "secrets",
    ...(flags.withErrors ? ["examples of requests that passed"] : ["examples of errors and requests"]),
    ...(flags.noSource ? ["addresses and names of the scenario"] : []),
  ]
  return [
    `Goes to ${host}: the summary, ${Math.ceil(bytes / 1024)} KB: numbers, codes and these names`,
    ...names,
    `Stays here: ${stays.join(", ")}.`,
  ].join("\n")
}

export const upload = Command.make(
  "upload",
  {
    file: Argument.String("summary.json").pipe(Argument.withDescription("What run --summary wrote on this computer")),
    name: text("name", "<name>", "Name the run, up to 80 characters"),
    yes: toggle("yes", "Send without the question, for CI"),
    noSource: toggle(
      "no-source",
      "Replace addresses and names with target-1, step-3; the same in every run of a scenario",
    ),
    withErrors: toggle(
      "with-errors",
      "Send the examples of errors too: texts, addresses and values of failed requests",
    ),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ file, name, yes, noSource, withErrors, connection }) {
    if (!existsSync(file)) return yield* new UsageError({ message: `There is no file ${file}.` })
    const { run, incomplete } = yield* usage(readSavedRun(readFileSync(file, "utf8"), file, statSync(file).mtimeMs))
    if (incomplete || run.summary === null)
      return yield* new UsageError({ message: `${file} has no result of the run: it was written before the end.` })
    if (run.target !== undefined && run.target.local !== true)
      return yield* new UsageError({ message: `${file} is a run of the service: it is in the history already.` })
    const body = localRunOf({ ...run, summary: run.summary }, { name, source: !noSource, errors: withErrors })
    const bytes = bytesOf(body)
    if (bytesOf(body.summary) > SUMMARY_MAX_BYTES)
      return yield* new UsageError({
        message: `The summary is over ${SUMMARY_MAX_BYTES} bytes, the most the service takes.`,
      })
    const { apiUrl, apiKey } = yield* connect(connection)
    console.log(leaving(body, bytes, new URL(apiUrl).host, { withErrors, noSource }))
    if (!yes && !process.stdin.isTTY)
      return yield* new UsageError({ message: "Nothing was sent: without a terminal add --yes." })
    if (!yes && !confirm("Send it?")) return console.log("Nothing was sent.")
    const sent = yield* uploadLocalRun({ apiUrl, ...(apiKey === undefined ? {} : { apiKey }), body })
    aboutRun(sent.id)
    addData({ names: namesIn(body), bytes, status_url: sent.status_url, report_url: sent.report_url })
    console.log(`Sent as ${sent.id}${sent.report_url === null ? "" : `: ${sent.report_url}`}`)
  }),
).pipe(
  Command.withDescription(
    "Put a finished run of this computer beside the cloud runs: free, marked as your own machine",
  ),
)
