/**
 * A `data` entry of `LOAD/README.md` written with fields: how to read the file (format, encoding, delimiter, rows) and
 * what type each column has. The result is JSON rows; a bare path keeps the older, stricter reading of load-folder.ts.
 */
import { Result, Schema } from "effect"
import { SECRET_LOOKING_HEADER } from "./business-operations.js"

/** Bounds of one value; the others are `loadFolderBounds`. */
export const tableBounds = { jsonValueBytes: 4096, jsonDepth: 16 } as const

const columnTypeSchema = Schema.Literals(["string", "integer", "number", "boolean", "json"])
type ColumnType = typeof columnTypeSchema.Type
const columnNameSchema = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,39}$/u))
const oneCharacter = Schema.String.check(Schema.isPattern(/^[^\r\n]$/u, { message: 'is one character, such as ";"' }))
const rowNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))

export const dataTableFields = {
  /**
   * `true`: the table stays a file, and the engine reads its rows from it. Default: only when the file is compressed or
   * too large for the plan.
   */
  external: Schema.optionalKey(Schema.Boolean),
  /** Default: by the extension. */
  format: Schema.optionalKey(Schema.Literals(["csv", "json", "jsonl"])),
  delimiter: Schema.optionalKey(oneCharacter),
  quote: Schema.optionalKey(oneCharacter),
  encoding: Schema.optionalKey(Schema.Literals(["utf-8", "utf-16", "windows-1251"])),
  /** `false`: the first line is data already, and `columnNames` names the columns. */
  header: Schema.optionalKey(Schema.Boolean),
  columnNames: Schema.optionalKey(
    Schema.Array(columnNameSchema).check(Schema.isMinLength(1), Schema.isMaxLength(32), Schema.isUnique()),
  ),
  /** Data rows to take, from 1, both ends included. */
  rows: Schema.optionalKey(
    Schema.Struct({ from: Schema.optionalKey(rowNumber), to: Schema.optionalKey(rowNumber) }).check(
      Schema.makeFilter(({ from, to }) => (from ?? 1) <= (to ?? Infinity) || "`from` is above `to`"),
    ),
  ),
  skipBlank: Schema.optionalKey(Schema.Boolean),
  columns: Schema.optionalKey(
    Schema.Record(
      columnNameSchema,
      Schema.Union([
        columnTypeSchema,
        Schema.Struct({
          type: Schema.optionalKey(columnTypeSchema),
          optional: Schema.optionalKey(Schema.Boolean),
          nullable: Schema.optionalKey(Schema.Boolean),
        }),
      ]),
    ),
  ),
}
const fieldsSchema = Schema.Struct(dataTableFields)
export type DataTableFields = typeof fieldsSchema.Type
export type TableFormat = NonNullable<DataTableFields["format"]>
export type TableRow = Readonly<Record<string, Schema.Json>>

/** The format of a table: named, or the extension of its file. */
export const tableFormat = (path: string, fields: DataTableFields = {}): TableFormat =>
  fields.format ??
  (/\.csv(?:\.gz|\.zst)?$/u.test(path) ? "csv" : /\.jsonl(?:\.gz|\.zst)?$/u.test(path) ? "jsonl" : "json")

/** A compressed table is always read by the engine. */
export const compressionOf = (path: string) =>
  path.endsWith(".gz") ? ("gzip" as const) : path.endsWith(".zst") ? ("zstd" as const) : undefined

/** Why a table with these fields cannot stay a file. */
export function externalIssue(path: string, fields: DataTableFields): string | undefined {
  if (tableFormat(path, fields) === "json") return "is a JSON array: write JSON lines (`.jsonl`), one row a line"
  const inPlan = (["quote", "header", "columnNames", "rows"] as const).find((key) => fields[key] !== undefined)
  if (inPlan !== undefined) return `uses \`${inPlan}\`, which is for tables inside the plan`
  if ((fields.encoding ?? "utf-8") !== "utf-8") return "must be UTF-8"
  if (fields.delimiter !== undefined && !/^[\x01-\x7e]$/u.test(fields.delimiter)) return "takes an ASCII `delimiter`"
  return undefined
}

/** Fields that contradict each other or the format. */
export function tableFieldsIssue(path: string, fields: DataTableFields): string | undefined {
  if (fields.format === undefined && !/\.(?:csv(?:\.gz|\.zst)?|json|jsonl(?:\.gz|\.zst)?)$/u.test(path))
    return "name `format: csv`, `json` or `jsonl`: the extension does not say it"
  if (compressionOf(path) !== undefined && fields.external === false)
    return "a compressed table is always read by the engine: drop `external: false`"
  if (compressionOf(path) !== undefined || fields.external === true) {
    const issue = externalIssue(path, fields)
    if (issue !== undefined) return `a table outside the plan ${issue}`
  }
  if (tableFormat(path, fields) !== "csv") {
    const csvOnly = (["delimiter", "quote", "header", "columnNames"] as const).find((key) => fields[key] !== undefined)
    if (csvOnly !== undefined) return `\`${csvOnly}\` is for CSV only`
  }
  if (fields.header === false && fields.columnNames === undefined) return "`header: false` needs `columnNames`"
  if (fields.header !== false && fields.columnNames !== undefined) return "`columnNames` goes with `header: false`"
  if (fields.delimiter !== undefined && fields.delimiter === (fields.quote ?? '"'))
    return "`delimiter` and `quote` are the same character"
  return undefined
}

/** File bytes as text; a byte that the encoding does not have is an error, not a replacement character. */
export function decodeTable(bytes: Uint8Array, encoding: DataTableFields["encoding"]): Result.Result<string, string> {
  const bigEndian = encoding === "utf-16" && bytes[0] === 0xfe && bytes[1] === 0xff
  const label = encoding === "utf-16" ? (bigEndian ? "utf-16be" : "utf-16le") : (encoding ?? "utf-8")
  return Result.mapError(
    Result.try(() => new TextDecoder(label, { fatal: true, ignoreBOM: false }).decode(bytes)),
    () => `is not ${encoding ?? "utf-8"} text: name its \`encoding\``,
  )
}

/** One record of a file and the line it starts on, from 1. */
type Record_<Value> = Readonly<{ line: number; value: Value }>

/** RFC 4180 with any delimiter and quote. Quoted line breaks move the line numbers, as in an editor. */
export function csvRecords(
  text: string,
  delimiter = ",",
  quote = '"',
): Result.Result<Record_<readonly string[]>[], string> {
  const body = text.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n")
  const records: Record_<readonly string[]>[] = []
  let [at, line] = [0, 1]
  while (at < body.length) {
    const start = line
    const cells: string[] = []
    for (;;) {
      let cell = ""
      if (body[at] === quote) {
        at++
        for (;;) {
          const end = body.indexOf(quote, at)
          if (end === -1) return Result.fail(`${start}: a quoted value is not closed`)
          cell += body.slice(at, end)
          at = end + 1
          if (body[at] !== quote) break
          cell += quote
          at++
        }
        line += cell.split("\n").length - 1
        if (at < body.length && body[at] !== delimiter && body[at] !== "\n")
          return Result.fail(`${line}: a quoted value is followed by ${JSON.stringify(body[at])}`)
      } else {
        const from = at
        while (at < body.length && body[at] !== delimiter && body[at] !== "\n") at++
        cell = body.slice(from, at)
      }
      cells.push(cell)
      if (body[at] !== delimiter) break
      at++
    }
    at++
    line++
    records.push({ line: start, value: cells })
  }
  return Result.succeed(records)
}

/** The line of each element of a JSON array of the text: strings and depth are enough to find them. */
function elementLines(text: string): number[] {
  const lines: number[] = []
  let [depth, line, inString, waiting] = [0, 1, false, false]
  for (let at = 0; at < text.length; at++) {
    const character = text[at]!
    if (character === "\n") line++
    if (inString) {
      if (character === "\\") at++
      else if (character === '"') inString = false
      continue
    }
    if (/\s/u.test(character)) continue
    if (waiting && character !== "]") {
      lines.push(line)
      waiting = false
    }
    if (character === '"') inString = true
    else if (character === "[" || character === "{") {
      depth++
      if (depth === 1) waiting = true
    } else if (character === "]" || character === "}") depth--
    else if (character === "," && depth === 1) waiting = true
  }
  return lines
}

const parsedJson = (text: string): Result.Result<Schema.Json, string> =>
  Result.mapError(
    // union-literal: customer JSON, checked cell by cell afterwards
    Result.try(() => JSON.parse(text) as Schema.Json),
    (error) => `is not JSON: ${String(error).slice(0, 200)}`,
  )

function jsonRecords(text: string, format: "json" | "jsonl", skipBlank: boolean) {
  const body = text.replace(/^\uFEFF/u, "")
  if (format === "json") {
    const parsed = parsedJson(body)
    if (Result.isFailure(parsed)) return Result.fail(`1: ${parsed.failure}`)
    if (!Array.isArray(parsed.success)) return Result.fail("1: is not an array of row objects")
    const lines = elementLines(body)
    return Result.succeed(parsed.success.map((value: Schema.Json, index) => ({ line: lines[index] ?? 1, value })))
  }
  const records: Record_<Schema.Json>[] = []
  const lines = body.split("\n")
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") {
      if (skipBlank || index === lines.length - 1) continue
      return Result.fail(`${index + 1}: a blank line; write \`skipBlank: true\` to skip such lines`)
    }
    const parsed = parsedJson(line)
    if (Result.isFailure(parsed)) return Result.fail(`${index + 1}: ${parsed.failure}`)
    records.push({ line: index + 1, value: parsed.success })
  }
  return Result.succeed(records)
}

const NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/u
const quoted = (value: Schema.Json) => JSON.stringify(value).slice(0, 80)
const UNSAFE = "is an integer above 2^53 and loses its last digits: keep the column a string"

/** A CSV cell as its column's type. */
export function typedCell(cell: string, type: ColumnType, nullable: boolean): Result.Result<Schema.Json, string> {
  if (cell === "" && nullable) return Result.succeed(null)
  if (type === "string") return Result.succeed(cell)
  if (cell === "") return Result.fail(`is empty, and the column is ${type}: write \`nullable: true\` to send null`)
  switch (type) {
    case "boolean":
      return cell === "true" || cell === "false"
        ? Result.succeed(cell === "true")
        : Result.fail(`${quoted(cell)} is not true or false`)
    case "json":
      return Result.mapError(parsedJson(cell), () => `${quoted(cell)} is not JSON`)
    case "integer":
    case "number": {
      const value = Number(cell)
      if (!NUMBER.test(cell) || !Number.isFinite(value)) return Result.fail(`${quoted(cell)} is not a number`)
      if (Number.isInteger(value) && !Number.isSafeInteger(value) && /^-?[0-9]+$/u.test(cell))
        return Result.fail(`${quoted(cell)} ${UNSAFE}`)
      return type === "integer" && !Number.isSafeInteger(value)
        ? Result.fail(`${quoted(cell)} is not an integer`)
        : Result.succeed(value)
    }
  }
}

/** A JSON value against its column's declared type; without one any JSON value stays as it is. */
export function jsonCellIssue(value: Schema.Json, type: ColumnType | undefined, nullable: boolean): string | undefined {
  if (type === undefined || type === "json" || (value === null && nullable)) return undefined
  if (value === null) return "is null: write `nullable: true` to send null"
  if (type === "integer" && typeof value === "number") {
    if (!Number.isInteger(value)) return `${quoted(value)} is not an integer`
    return Number.isSafeInteger(value) ? undefined : `${quoted(value)} ${UNSAFE}`
  }
  return typeof value === type ? undefined : `${quoted(value)} is not a ${type}`
}

const encoder = new TextEncoder()
/** Size and depth of one value, and object keys that look like secrets. */
export function cellIssue(value: Schema.Json, stringBytes: number): string | undefined {
  if (typeof value !== "object" || value === null)
    return typeof value === "string" && encoder.encode(value).length > stringBytes
      ? `a value above ${stringBytes} bytes`
      : undefined
  if (encoder.encode(JSON.stringify(value)).length > tableBounds.jsonValueBytes)
    return `a JSON value above ${tableBounds.jsonValueBytes} bytes`
  let level: Schema.Json[] = [value]
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > tableBounds.jsonDepth) return `a JSON value deeper than ${tableBounds.jsonDepth} levels`
    const secret = level
      .flatMap((item) => (Array.isArray(item) ? [] : Object.keys(item as object)))
      .find((key) => SECRET_LOOKING_HEADER.test(key))
    if (secret !== undefined) return `a key \`${secret}\` that looks like a secret; use a secret by name`
    level = level
      .flatMap((item) => Object.values(item as object) as Schema.Json[])
      .filter((item) => typeof item === "object" && item !== null)
  }
  return undefined
}

type Limits = Readonly<{ rows: number; columns: number; valueBytes: number }>

/** The rows of a table file. An error starts with `<line>: ` or `<line>, column <name>: `. */
export function readTable(
  text: string,
  format: TableFormat,
  fields: DataTableFields,
  limits: Limits,
): Result.Result<{ columns: string[]; rows: TableRow[] }, string> {
  const table = format === "csv" ? csvTable(text, fields, limits) : objectTable(text, format, fields, limits)
  if (Result.isFailure(table)) return table
  const { columns, rows } = table.success
  if (rows.length === 0) return Result.fail("1: no rows")
  if (rows.length > limits.rows) return Result.fail(`1: ${rows.length} rows; the limit is ${limits.rows}`)
  if (columns.length === 0 || columns.length > limits.columns)
    return Result.fail(`1: ${columns.length} columns; the limit is ${limits.columns}`)
  return table
}

export const columnOf = (fields: DataTableFields, name: string) => {
  const column = fields.columns?.[name]
  return typeof column === "string" ? { type: column } : (column ?? {})
}
const picked = <Item>(items: readonly Item[], { rows }: DataTableFields) =>
  items.slice((rows?.from ?? 1) - 1, rows?.to ?? items.length)
/** Declared columns that the file does not have. */
export const undeclaredIssue = (fields: DataTableFields, columns: readonly string[]) => {
  const missing = Object.keys(fields.columns ?? {}).find(
    (name) => !columns.includes(name) && columnOf(fields, name).optional !== true,
  )
  return missing === undefined
    ? undefined
    : `1, column ${missing}: \`columns\` names it, and the file has no such column`
}

function csvTable(text: string, fields: DataTableFields, limits: Limits) {
  const parsed = csvRecords(text, fields.delimiter, fields.quote)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const blank = ({ value }: Record_<readonly string[]>) => value.length === 1 && value[0] === ""
  const records = fields.skipBlank === true ? parsed.success.filter((record) => !blank(record)) : parsed.success
  const columns = [...(fields.columnNames ?? records[0]?.value ?? [])]
  if (new Set(columns).size !== columns.length) return Result.fail("1: a column is named twice")
  const undeclared = undeclaredIssue(fields, columns)
  if (undeclared !== undefined) return Result.fail(undeclared)
  const typed = columns.map((name) => ({ name, ...columnOf(fields, name) }))
  const rows: TableRow[] = []
  for (const { line, value: cells } of picked(fields.header === false ? records : records.slice(1), fields)) {
    if (cells.length !== columns.length)
      return Result.fail(`${line}: ${cells.length} values for ${columns.length} columns`)
    const row: Record<string, Schema.Json> = {}
    for (const [index, { name, type, nullable }] of typed.entries()) {
      const cell = typedCell(cells[index]!, type ?? "string", nullable === true)
      const issue = Result.isFailure(cell) ? cell.failure : cellIssue(cell.success, limits.valueBytes)
      if (issue !== undefined) return Result.fail(`${line}, column ${name}: ${issue}`)
      row[name] = Result.getOrThrow(cell)
    }
    rows.push(row)
  }
  return Result.succeed({ columns, rows })
}

function objectTable(text: string, format: "json" | "jsonl", fields: DataTableFields, limits: Limits) {
  const parsed = jsonRecords(text, format, fields.skipBlank === true)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const records = picked(parsed.success, fields)
  const columns = new Set<string>()
  for (const { line, value } of records) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return Result.fail(`${line}: the row is not an object`)
    for (const name of Object.keys(value)) columns.add(name)
  }
  const undeclared = undeclaredIssue(fields, [...columns])
  if (undeclared !== undefined) return Result.fail(undeclared)
  const typed = [...columns].map((name) => ({ name, ...columnOf(fields, name) }))
  const rows: TableRow[] = []
  for (const { line, value } of records) {
    const row = value as TableRow
    for (const { name, type, optional, nullable } of typed) {
      const cell = Object.hasOwn(row, name) ? row[name] : undefined
      const issue =
        cell === undefined
          ? optional === true
            ? undefined
            : "is missing here and present in other rows: declare it `{optional: true}`"
          : (jsonCellIssue(cell, type, nullable === true) ?? cellIssue(cell, limits.valueBytes))
      if (issue !== undefined) return Result.fail(`${line}, column ${name}: ${issue}`)
    }
    rows.push(row)
  }
  return Result.succeed({ columns: [...columns], rows })
}
