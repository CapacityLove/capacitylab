import { Schema } from "effect"

/** How much of a long error text (an API answer, a parser message) a message quotes. */
export const ERROR_SNIPPET_CHARS = 300

/** One thing wrong with a scenario: `code` is stable, the pointer leads into the file. */
export const Issue = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  file: Schema.optionalKey(Schema.String),
  pointer: Schema.optionalKey(Schema.String),
  /** The guide and its section, as `docs` takes them. */
  docs: Schema.optionalKey(Schema.String),
})
export type Issue = typeof Issue.Type

/** The section about a code of `check`. */
export const CODE_DOCS = {
  workload_invalid: "load-format 8",
  load_folder_file_missing: "load-format 1",
  load_folder_ambiguous: "load-format 1",
  folder_exists: "load-format 1",
  data_secret_like_column: "load-format 5",
  secret_missing: "load-format 6",
  commands_not_allowed: "load-format 5",
  plan_refused: "load-format 1",
} as const

/** The section about a place of the folder; the first match wins. */
const PLACE_DOCS: ReadonlyArray<readonly [place: RegExp, docs: string]> = [
  [/README\.md/u, "load-format 2"],
  [/\/data\//u, "load-format 5"],
  [/\/x-capacitylab-load\/stop/u, "load-format 7.1"],
  [/\/x-capacitylab-load\/runs/u, "load-format 7.2"],
  [/\/x-capacitylab-load\/environments/u, "load-format 7.9"],
  [/\/x-capacitylab-load\/preview/u, "load-format 7.10"],
  [/\/x-capacitylab-load\/(setup|teardown|background)/u, "load-format 7.4"],
  [/\/x-capacitylab-load\/inputs/u, "load-format 4.1"],
  [/\/x-capacitylab-load\/checks/u, "load-format 4.2"],
  [/\/steps\/.*\/stream/u, "load-format 3.12"],
  [/\/steps\/.*\/websocket/u, "load-format 3.13"],
  [/\/steps\/.*\/parameters/u, "load-format 3.4"],
  [/\/steps\/.*\/requestBody/u, "load-format 3.5"],
  [/\/steps\/.*\/outputs/u, "load-format 3.6"],
  [/\/steps\/.*\/successCriteria/u, "load-format 3.7"],
  [/\/workflows\/[^/]*\/inputs/u, "load-format 3.8"],
  [/\/workflows/u, "load-format 3.2"],
  [/\/x-capacitylab-load/u, "load-format 4"],
  [/\/(arazzo|info|sourceDescriptions)/u, "load-format 3.1"],
]
export const PLACE_SECTIONS = PLACE_DOCS.map(([, docs]) => docs)
export const docsOf = (code: string, place = ""): string | undefined =>
  (code === "workload_invalid" ? PLACE_DOCS.find(([pattern]) => pattern.test(place))?.[1] : undefined) ??
  (Object.hasOwn(CODE_DOCS, code) ? CODE_DOCS[code as keyof typeof CODE_DOCS] : undefined)

export class LoadFolderError extends Schema.TaggedError<LoadFolderError>()("LoadFolderError", {
  message: Schema.String,
  issues: Schema.Array(Issue),
}) {}

export class CompileSpecError extends Schema.TaggedError<CompileSpecError>()("CompileSpecError", {
  message: Schema.String,
  issues: Schema.optionalKey(Schema.Array(Issue)),
}) {}

export class SecretsError extends Schema.TaggedError<SecretsError>()("SecretsError", {
  message: Schema.String,
}) {}

export class CloudRunnerError extends Schema.TaggedError<CloudRunnerError>()("CloudRunnerError", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Finite),
  code: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(Schema.String),
}) {}

/** A refusal of the command line (exit 2): a missing or conflicting flag the parser cannot see. */
export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
}) {}

/** The offline run could not start (Enterprise CLI): no result, with the reason. */
export class LocalRunError extends Schema.TaggedError<LocalRunError>()("LocalRunError", {
  message: Schema.String,
}) {}

/** A file the CLI must write (the saved login, a compiled plan) could not be written. */
export class FileWriteError extends Schema.TaggedError<FileWriteError>()("FileWriteError", {
  message: Schema.String,
}) {}
