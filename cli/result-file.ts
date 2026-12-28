// Result files of a run (--summary, --report, --markdown) through FileSystem: a temp file beside the target and a
// rename, so a reader never sees half of one. A file that cannot be written is a warning: the run and its gate keep
// their exit code, and the result can be fetched again (status/baseline <run-id>).
import { warning } from "./output.js"
import { basename, dirname, join, resolve } from "node:path"
import { runTables, TABLE_NAMES } from "../shared/analysis/tables.js"
import { Effect, FileSystem, Result, Schema } from "effect"

const PrettyJson = Schema.fromJsonString(Schema.Unknown, { space: 2 })

/** A value as JSON with a two-space indent, as `JSON.stringify(value, null, 2)`: API answers and summaries always serialize, so a failure is a defect. */
export const jsonText = (value: unknown): Effect.Effect<string> =>
  Schema.encodeEffect(PrettyJson)(value).pipe(Effect.orDie)

/** The tables of a run as CSV files in `folder`; an old file of ours that this run does not have is removed. */
export const writeTables = Effect.fnUntraced(function* (
  folder: string,
  { files, missing }: ReturnType<typeof runTables>,
) {
  const fs = yield* FileSystem.FileSystem
  const made = yield* Effect.result(fs.makeDirectory(resolve(folder), { recursive: true }))
  if (Result.isFailure(made)) {
    console.error(`  warning: ${warning("file_not_written", `could not write ${folder} (${made.failure.message})`)}`)
    return
  }
  for (const name of TABLE_NAMES.filter((name) => !files.some((file) => file.name === name)))
    yield* Effect.ignore(fs.remove(join(folder, name), { force: true }))
  const wrote: string[] = []
  for (const file of files) if (yield* writeResultFile(join(folder, file.name), file.text)) wrote.push(file.name)
  if (wrote.length > 0)
    console.error(
      `Tables written to ${folder}: ${wrote.join(", ")}. Do not average percentiles of several rows; add up counts only.`,
    )
  for (const line of missing) console.error(`  ${line}`)
})

/** Writes a file with the target's data: readable by its owner alone, and never over an existing file. */
export const writePrivateFile = Effect.fnUntraced(function* (path: string, content: string) {
  const fs = yield* FileSystem.FileSystem
  const wrote = yield* Effect.result(fs.writeFileString(resolve(path), content, { flag: "wx", mode: 0o600 }))
  if (Result.isSuccess(wrote)) return true
  console.error(`  warning: ${warning("file_not_written", `could not write ${path} (${wrote.failure.message})`)}`)
  return false
})

/** Writes `content` to `path`; `written` is printed once it is there. False when it could not be written. */
export const writeResultFile = Effect.fnUntraced(function* (path: string, content: string, written?: string) {
  const fs = yield* FileSystem.FileSystem
  const target = resolve(path)
  const temporary = join(dirname(target), `.${basename(target)}.${process.pid}.tmp`)
  const wrote = yield* Effect.result(
    fs.writeFileString(temporary, content).pipe(
      Effect.andThen(fs.rename(temporary, target)),
      Effect.tapError(() => Effect.ignore(fs.remove(temporary, { force: true }))),
    ),
  )
  if (Result.isFailure(wrote)) {
    console.error(`  warning: ${warning("file_not_written", `could not write ${path} (${wrote.failure.message})`)}`)
    return false
  }
  if (written !== undefined) console.error(written)
  return true
})
