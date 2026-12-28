// `extract`: one selector on one answer, read by the engine itself. This module finds the answer (a file or a request of
// a debug journal), builds the output a step would have and prints what the engine found.
import { Option, Result, Schema } from "effect"
import { outputSelectorSchema } from "../shared/program/json-selector-schema.js"

/** The most of an answer a step reads. */
export const ANSWER_MAX_BYTES = 10 * 1024 * 1024
const VALUE_CHARS = 1000

export type Answer = Readonly<{
  body: string
  url?: string
  status?: number
  headers?: ReadonlyArray<readonly string[]>
  /** What the reader of the result has to know about this answer. */
  notes: readonly string[]
}>

const JournalRequest = Schema.Struct({
  type: Schema.Literal("request"),
  seq: Schema.Finite,
  url: Schema.String,
  status: Schema.optionalKey(Schema.Finite),
  received: Schema.optionalKey(
    Schema.Struct({
      headers: Schema.Array(Schema.Array(Schema.String)),
      body: Schema.Struct({
        bytes: Schema.Finite,
        text: Schema.optionalKey(Schema.String),
        truncated: Schema.optionalKey(Schema.Boolean),
        omitted: Schema.optionalKey(Schema.String),
      }),
    }),
  ),
})
const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(JournalRequest))

/** `--from`: a path, `-`, or `<journal.jsonl>:<seq>`. */
export function sourceOf(from: string): Readonly<{ path: string; seq: number | undefined }> {
  const journal = /^(.+\.jsonl):(\d+)$/u.exec(from)
  return journal === null ? { path: from, seq: undefined } : { path: journal[1]!, seq: Number(journal[2]) }
}

/** The answer of the journal's request `seq`. */
export function journalAnswer(journal: string, seq: number): Result.Result<Answer, string> {
  const request = journal
    .split("\n")
    .flatMap((line) => Option.toArray(decodeRequest(line)))
    .find((entry) => entry.seq === seq)
  if (request === undefined) return Result.fail(`The journal has no request with seq ${seq}`)
  if (request.received === undefined) return Result.fail(`Request ${seq} got no answer`)
  const { body, headers } = request.received
  if (body.text === undefined && body.bytes > 0)
    return Result.fail(
      body.omitted === "mode"
        ? `The journal kept no body of request ${seq}: write it with --debug full`
        : `The journal kept no body of request ${seq} (${body.omitted ?? "not kept"})`,
    )
  const text = body.text ?? ""
  return Result.succeed({
    body: text,
    url: request.url,
    headers,
    ...(request.status === undefined ? {} : { status: request.status }),
    notes: [
      "The journal is masked: a selector of a secret finds [redacted:N], not its value",
      ...(body.truncated === true
        ? [
            `The journal has the first ${Math.ceil(Buffer.byteLength(text) / 1024)} KiB of ${body.bytes} bytes: only they were searched`,
          ]
        : []),
    ],
  })
}

type SelectorFlags = Readonly<{
  context: string | undefined
  type: string | undefined
  selector: string | undefined
  group: string | undefined
  flags: string | undefined
  take: string | undefined
  namespaces: string | undefined
  parse: string | undefined
  match: string | undefined
  transform: string | undefined
}>
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const decodeOutput = Schema.decodeUnknownResult(outputSelectorSchema)
/** A number or an object is JSON, any other text is itself. */
const jsonOr = (raw: string): Schema.Json =>
  /^(?:\d+$|[[{])/u.test(raw) ? Option.getOrElse(decodeJson(raw), () => raw) : raw

/** The output the flags describe, by the same schema as an output in LOAD/. */
export function outputOf(flags: SelectorFlags): Result.Result<typeof outputSelectorSchema.Type, string> {
  const { context, type, selector, group, flags: regexFlags, take, namespaces, parse, match, transform } = flags
  if (type !== undefined && type !== "value" && selector === undefined)
    return Result.fail(`--type ${type} needs --selector`)
  if (selector !== undefined && (type === undefined || type === "value"))
    return Result.fail("--selector needs --type: jsonpath, jsonpointer, xpath, regex or css")
  const steps = transform === undefined ? undefined : jsonOr(transform)
  return Result.mapError(
    decodeOutput({
      context: context ?? "$response.body",
      type: type ?? "value",
      ...(selector === undefined ? {} : { selector }),
      ...(group === undefined ? {} : { group: jsonOr(group) }),
      ...(regexFlags === undefined ? {} : { flags: regexFlags }),
      ...(take === undefined ? {} : { take }),
      ...(namespaces === undefined ? {} : { namespaces: jsonOr(namespaces) }),
      ...(parse === undefined ? {} : { parse }),
      ...(match === undefined ? {} : { match: jsonOr(match) }),
      ...(steps === undefined
        ? {}
        : { transform: typeof steps === "string" ? steps.split(",").map((step) => step.trim()) : steps }),
    }),
    (error) => error.message,
  )
}

/** What `loadgen extract` reads. */
export const question = (output: typeof outputSelectorSchema.Type, answer: Omit<Answer, "notes">): string =>
  JSON.stringify({ output, ...answer })

const Match = Schema.Struct({ at: Schema.optionalKey(Schema.Finite), type: Schema.String, value: Schema.Json })
/** What `loadgen extract` prints. */
export const extractedFields = {
  found: Schema.Boolean,
  count: Schema.optionalKey(Schema.Finite),
  picked: Schema.optionalKey(Schema.Finite),
  type: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Json),
  reason: Schema.optionalKey(Schema.String),
  matches: Schema.optionalKey(Schema.Array(Match)),
}
const Found = Schema.Union([Schema.Struct({ error: Schema.String }), Schema.Struct(extractedFields)])
export const decodeFound = Schema.decodeUnknownOption(Schema.fromJsonString(Found))
export type Extracted = Exclude<typeof Found.Type, { error: string }>

/** A value of the target on one line of a terminal: control characters are escaped, a long one is cut. */
function shownValue(value: Schema.Json): string {
  const text = JSON.stringify(value).replace(
    /[\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )
  return text.length > VALUE_CHARS ? `${text.slice(0, VALUE_CHARS)}… (${text.length} characters)` : text
}

export function extractedLines(found: Extracted, all: boolean): readonly string[] {
  const { count, picked, type, value, reason, matches = [] } = found
  return [
    ...(count === undefined ? [] : [`matches: ${count}${picked === undefined ? "" : `, taken: ${picked} (from 0)`}`]),
    ...(found.found && value !== undefined
      ? [`type: ${type}`, `value: ${shownValue(value)}`]
      : [reason === "transform" ? "found, but the transform refused it" : "not found"]),
    ...(all
      ? [
          ...matches.map(
            (match, i) =>
              `  ${i}${match.at === undefined ? "" : ` at byte ${match.at}`}: ${match.type} ${shownValue(match.value)}`,
          ),
          ...(count !== undefined && count > matches.length ? [`  … the first ${matches.length} of ${count}`] : []),
        ]
      : []),
  ]
}
