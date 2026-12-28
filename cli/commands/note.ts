// The note command: what a person says about a run (openspec run-outcome): its name, its note and marks on its time axis.
import { readFileSync } from "node:fs"
import { Effect, Option, Result } from "effect"
import { Argument, Command } from "effect/cli"
import { markTime } from "../../shared/analysis/note.js"
import { instantOf } from "../../shared/requests.js"
import { getCloudRun, markCloudRun, patchCloudRun, unmarkCloudRun } from "../cloud-runner.js"
import { UsageError } from "../errors.js"
import { aboutRun, addData } from "../output.js"
import { text, toggle, usage } from "../run-options.js"
import { connect, connectionFlags } from "./flags.js"

/** `+mm:ss` or `+h:mm:ss` from the start of the load, ms. */
export function parseOffset(value: string): number | undefined {
  const match = /^\+(?:(\d{1,3}):([0-5]\d)|(\d{1,3})):([0-5]\d)$/u.exec(value)
  if (match === null) return undefined
  const [, hours = "0", minutes, onlyMinutes, seconds] = match
  return ((Number(hours) * 60 + Number(minutes ?? onlyMinutes)) * 60 + Number(seconds)) * 1000
}

/** The text of a note file, byte for byte. */
export const readNote = (path: string): Result.Result<string, string> =>
  Result.try({ try: () => readFileSync(path, "utf8"), catch: () => `Cannot read the note file ${path}.` })

export const note = Command.make(
  "note",
  {
    id: Argument.String("run-id").pipe(Argument.withDescription("A run id")),
    text: Argument.String("text").pipe(
      Argument.optional,
      Argument.withDescription("The note, Markdown (headings, lists, https links, code); with --at the text of a mark"),
    ),
    at: text("at", "<time>", "Put a mark there instead: +mm:ss from the start of the load, or a time with a time zone"),
    file: text("file", "<path>", "Take the note from this file"),
    name: text("name", "<name>", "Name the run, up to 80 characters"),
    clear: toggle("clear", "Remove the note"),
    unmark: text("unmark", "<mark-id>", "Remove a mark"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* (flags) {
    aboutRun(flags.id)
    const { id, at, file, name, clear, unmark } = flags
    const said = Option.getOrUndefined(flags.text)
    const wrong = (message: string) => new UsageError({ message })
    const address = { ...(yield* connect(flags.connection)), runId: id }
    if (unmark !== undefined) {
      if (said !== undefined || at !== undefined || file !== undefined || name !== undefined || clear)
        return yield* wrong("--unmark stands alone.")
      yield* unmarkCloudRun({ ...address, mark: unmark })
      addData({ removed_mark: unmark })
      console.log(`Mark ${unmark} removed`)
      return
    }
    if (at !== undefined) {
      if (said === undefined || file !== undefined || name !== undefined || clear)
        return yield* wrong(
          'A mark is a text and --at: capacitylab-load note <run-id> "restarted the database" --at +06:30',
        )
      const offset = parseOffset(at)
      const moment = offset === undefined ? instantOf(at) : undefined
      if (offset === undefined && moment === undefined)
        return yield* wrong(`--at ${at}: +mm:ss from the start of the load, or a time such as 2026-12-20T02:06:30Z.`)
      let atMs = offset
      if (atMs === undefined) {
        const run = yield* getCloudRun(address)
        const start = Date.parse(run.load_started_at ?? run.started_at ?? "")
        if (Number.isNaN(start)) return yield* wrong("The load of this run has not started: there is nothing to mark.")
        atMs = moment! - start
      }
      if (atMs < 0) return yield* wrong(`--at ${at} is before the start of the load.`)
      const mark = yield* markCloudRun({ ...address, atMs, text: said })
      addData({ mark })
      console.log(`${markTime(mark.at_ms)}  ${mark.text}  (${mark.id})`)
      return
    }
    if ([said !== undefined, file !== undefined, clear].filter(Boolean).length > 1)
      return yield* wrong("Give the note once: as text, with --file, or --clear.")
    const body = file === undefined ? said : yield* usage(readNote(file))
    if (body === undefined && !clear && name === undefined)
      return yield* wrong("Nothing to write: give a text, --file, --name, --clear, or a text with --at.")
    const run = yield* patchCloudRun({
      ...address,
      ...(name === undefined ? {} : { name }),
      ...(clear ? { note: null } : body === undefined ? {} : { note: body }),
    })
    addData({ run: { id: run.id, name: run.name ?? null, note: run.note ?? null } })
    console.log(`Run ${run.id}${run.name === undefined ? "" : ` "${run.name}"`}: saved`)
  }),
).pipe(Command.withDescription("Name a run, write its note, or put a mark on its time axis"))
