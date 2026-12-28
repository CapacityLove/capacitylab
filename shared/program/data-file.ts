/** A table outside the plan: the plan has its size, digest and columns, the engine reads the rows from the file itself. */
import { Schema } from "effect"

export const DATA_FILE_LIMITS = {
  tables: 10,
  bytes: 2 ** 30,
  unpackedBytes: 2 ** 31,
  rows: 50_000_000,
  rowBytes: 64 * 1024,
} as const

const positive = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }))

export const PlanDataFile = Schema.Struct({
  /** Size of the file as it lies, compressed or not. */
  bytes: positive(DATA_FILE_LIMITS.bytes),
  /** Only with `compression`. */
  unpackedBytes: Schema.optionalKey(positive(DATA_FILE_LIMITS.unpackedBytes)),
  /** Of the file as it lies. */
  sha256: Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u)),
  format: Schema.Literals(["csv", "jsonl"]),
  compression: Schema.optionalKey(Schema.Literals(["gzip", "zstd"])),
  rows: positive(DATA_FILE_LIMITS.rows),
  columns: Schema.Array(
    Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,39}$/u)),
      type: Schema.optionalKey(Schema.Literals(["string", "integer", "number", "boolean", "json"])),
      nullable: Schema.optionalKey(Schema.Literal(true)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  delimiter: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\x01-\x09\x0b\x0c\x0e-\x21\x23-\x7e]$/u))),
})
export type PlanDataFile = typeof PlanDataFile.Type
