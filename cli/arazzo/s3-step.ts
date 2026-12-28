// Шаг `s3`: список, чтение, запись, копия и удаление объекта обычными запросами.
import { Result, Schema } from "effect"
import { NAME_PATTERN } from "../../shared/program/ids.js"
import { MAX_GENERATED_BYTES } from "../../shared/program/request-forms.js"
import { insertionsOf } from "../../shared/program/functions.js"
import type { Json } from "./arazzo-document.js"
import type { Writer, Written } from "./cloud-text.js"
import { authoredUploadSchema, uploadBlock, uploadIssue } from "./s3-upload.js"
import { parseBytes } from "./step-checks.js"

const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))
const key = text(1024)
const objectBytes = Schema.Union([Schema.String, Schema.Int]).check(
  Schema.makeFilter((value) => {
    const bytes = parseBytes(value)
    return (
      (bytes !== undefined && bytes >= 1 && bytes <= MAX_GENERATED_BYTES) || "`bytes` is a size up to 100MiB, e.g. 5MiB"
    )
  }),
)
const calls = {
  list: Schema.Struct({
    prefix: Schema.optionalKey(Schema.String),
    delimiter: Schema.optionalKey(text(16)),
    maxKeys: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
    continuationToken: Schema.optionalKey(text(2048)),
  }),
  get: Schema.Struct({ key, range: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?:\d+-\d*|-\d+)$/u))) }),
  put: Schema.Struct({
    key,
    file: Schema.optionalKey(Schema.String.check(Schema.isPattern(NAME_PATTERN))),
    bytes: Schema.optionalKey(objectBytes),
    contentType: Schema.optionalKey(text(200)),
  }).check(
    Schema.makeFilter(
      ({ file, bytes }) =>
        (file === undefined) !== (bytes === undefined) ||
        "Give the object one of `file` (a binary data name) and `bytes`",
    ),
  ),
  copy: Schema.Struct({ key, from: text(2048) }),
  delete: Schema.Struct({ key }),
  upload: authoredUploadSchema,
}
const CALLS = Object.keys(calls) as readonly (keyof typeof calls)[]
export const authoredS3Schema = Schema.Struct({
  target: Schema.optionalKey(text(128)),
  bucket: Schema.optionalKey(text(63)),
  list: Schema.optionalKey(calls.list),
  get: Schema.optionalKey(calls.get),
  put: Schema.optionalKey(calls.put),
  copy: Schema.optionalKey(calls.copy),
  delete: Schema.optionalKey(calls.delete),
  upload: Schema.optionalKey(calls.upload),
}).check(
  Schema.makeFilter(
    (value) =>
      CALLS.filter((name) => value[name] !== undefined).length === 1 || `Name one operation: ${CALLS.join(", ")}`,
  ),
)

/** `x-amz-copy-source` несёт путь уже закодированным: и свой текст, и подставленные значения. */
function copySource(from: string): string {
  const encoded = (part: string) => part.split("/").map(encodeURIComponent).join("/")
  if (/^\$[a-z]/iu.test(from)) return `$fn.urlencode($fn.string(${from}))`
  let out = ""
  let at = 0
  for (const { index, length, expression } of insertionsOf(from)) {
    out += `${encoded(from.slice(at, index))}{$fn.urlencode($fn.string(${expression}))}`
    at = index + length
  }
  return out + encoded(from.slice(at))
}

const decode = Schema.decodeUnknownResult(authoredS3Schema, { onExcessProperty: "error" })
export const s3Step: Writer = (value) => {
  const decoded = decode(value)
  if (Result.isFailure(decoded)) return undefined
  const call = decoded.success
  const bucket = call.bucket === undefined ? [] : [{ name: "bucket", in: "path" as const, value: call.bucket as Json }]
  const root = call.bucket === undefined ? "" : "/{bucket}"
  const object = (name: string) => ({
    path: `${root}/{key}`,
    parameters: [...bucket, { name: "key", in: "path" as const, value: name as Json }],
  })
  if (call.upload !== undefined) {
    const message = uploadIssue(call.upload)
    return message === undefined ? uploadBlock(call.upload, object) : { at: ["upload"], message }
  }
  if (call.list !== undefined) {
    const { prefix, delimiter, maxKeys, continuationToken } = call.list
    const query = { "list-type": "2", prefix, delimiter, "max-keys": maxKeys, "continuation-token": continuationToken }
    return {
      method: "get",
      path: root === "" ? "/" : root,
      parameters: [
        ...bucket,
        ...Object.entries(query).flatMap(([name, item]) =>
          item === undefined ? [] : [{ name, in: "query" as const, value: item }],
        ),
      ],
      status: 200,
    }
  }
  if (call.get !== undefined) {
    const { path, parameters } = object(call.get.key)
    const { range } = call.get
    return {
      method: "get",
      path,
      parameters: [
        ...parameters,
        ...(range === undefined ? [] : [{ name: "Range", in: "header" as const, value: `bytes=${range}` }]),
      ],
      status: range === undefined ? 200 : 206,
    } satisfies Written
  }
  if (call.copy !== undefined) {
    const { path, parameters } = object(call.copy.key)
    return {
      method: "put",
      path,
      parameters: [...parameters, { name: "x-amz-copy-source", in: "header", value: copySource(call.copy.from) }],
      status: 200,
    }
  }
  if (call.delete !== undefined) return { method: "delete", ...object(call.delete.key), status: 204 }
  const { key: name, file, bytes, contentType = "application/octet-stream" } = call.put!
  const payload: Json = file === undefined ? { generated: parseBytes(bytes!)! } : { file }
  return {
    method: "put",
    ...object(name),
    body: { contentType, payload },
    status: 200,
  }
}
