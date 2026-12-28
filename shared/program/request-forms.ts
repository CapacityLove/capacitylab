import { Schema } from "effect"
import { NAME_PATTERN } from "./ids"

/** Binary bytes live in pinned LOAD data, never in an operation. */
export const requestFormBounds = { parts: 64, files: 5, fileBytes: 20 * 1024 * 1024 } as const
const name = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.makeFilter<string>((value) => !value.includes("\0") || "A form name cannot contain NUL"),
  Schema.isPattern(/^[^\r\n"\\]+$/u),
)
const scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])
const field = Schema.Struct({ name, value: scalar })
const file = Schema.Struct({
  name,
  file: Schema.String.check(Schema.isPattern(NAME_PATTERN)),
})
export const requestFormBodySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("urlencoded"),
    value: Schema.Array(field).check(Schema.isMaxLength(requestFormBounds.parts)),
  }),
  Schema.Struct({
    kind: Schema.Literal("multipart"),
    value: Schema.Array(Schema.Union([field, file])).check(
      Schema.isMaxLength(requestFormBounds.parts),
      Schema.makeFilter((parts) =>
        parts.filter((part) => "file" in part).length <= requestFormBounds.files
          ? undefined
          : "A multipart request has at most five files",
      ),
    ),
  }),
])
/** Тело, которое движок порождает сам: `s3.put.bytes`. */
export const MAX_GENERATED_BYTES = 100 * 1024 * 1024
/** Any other body: a file of LOAD data, or bytes an expression gives as base64. */
export const requestBinaryBodySchema = Schema.Struct({
  kind: Schema.Literal("binary"),
  value: Schema.Union([
    Schema.Struct({ file: Schema.String.check(Schema.isPattern(NAME_PATTERN)) }),
    Schema.Struct({ base64: Schema.String }),
    Schema.Struct({
      generated: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_GENERATED_BYTES })),
    }),
  ]),
})
export type RequestBinaryBody = typeof requestBinaryBodySchema.Type
/** Multipart types a body may have; the engine adds the boundary. */
export const MULTIPART_TYPES: readonly string[] = ["multipart/form-data", "multipart/related", "multipart/mixed"]
export type RequestFormBody = typeof requestFormBodySchema.Type

/** The declaration owns wire encoding and the multipart boundary. */
export const isFormContentType = (kind: RequestFormBody["kind"], declared: string): boolean =>
  kind === "urlencoded" ? declared === "application/x-www-form-urlencoded" : MULTIPART_TYPES.includes(declared)
