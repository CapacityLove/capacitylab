/**
 * A table that stays a file (`external: true`, or too large for the plan): the whole file is checked here, before a run,
 * and only its size, digest, columns and row count enter the plan. The engine reads the same bytes by the same rules
 * (`src/workflow/data_file.blood`): a header line, RFC 4180 with `"`, UTF-8, blank lines skipped.
 */
import { createHash } from "node:crypto"
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import zlib from "node:zlib"
import { Result, type Schema } from "effect"
import { DATA_FILE_LIMITS, type PlanDataFile } from "../shared/program/data-file.js"
import {
  cellIssue,
  columnOf,
  compressionOf,
  type DataTableFields,
  jsonCellIssue,
  tableFormat,
  typedCell,
  undeclaredIssue,
} from "./contracts/data-table.js"
import { columnIssue, loadFolderBounds } from "./contracts/load-folder.js"
import { zstdUnpack } from "./zstd.js"

const CHUNK = 4 * 1024 * 1024
const NEWLINE = 10
const QUOTE = 34

/** Reads and checks the file at `file`; `shown` is its path for errors, which start with it. */
export function readExternalTable(
  name: string,
  shown: string,
  file: string,
  fields: DataTableFields,
): Result.Result<PlanDataFile, string> {
  const { size } = statSync(file)
  const large = (what: string) => Result.fail(`data_file_too_large: ${shown} ${what}`)
  if (size === 0) return Result.fail(`${shown} is empty`)
  if (size > DATA_FILE_LIMITS.bytes) return large(`is ${size} bytes; the limit is ${DATA_FILE_LIMITS.bytes}`)
  const compression = compressionOf(shown)
  const format = tableFormat(shown, fields) === "csv" ? "csv" : "jsonl"
  const hash = createHash("sha256")
  const table = tableReader(name, format, fields)
  let unpackedBytes: number | undefined
  if (compression === undefined) {
    const issue = eachChunk(file, (chunk) => {
      hash.update(chunk)
      return table.feed(chunk)
    })
    if (issue !== undefined) return Result.fail(`${shown}:${issue}`)
  } else {
    // Only the whole file at once can be unpacked without waiting, and a folder is read without waiting.
    const packed = readFileSync(file)
    hash.update(packed)
    const unpacked = unpack(packed, compression)
    if (Result.isFailure(unpacked))
      return unpacked.failure === "large"
        ? large(`unpacks to more than ${DATA_FILE_LIMITS.unpackedBytes} bytes`)
        : Result.fail(`${shown} ${unpacked.failure}`)
    if (unpacked.success.length === 0) return Result.fail(`${shown} is empty`)
    unpackedBytes = unpacked.success.length
    const issue = table.feed(unpacked.success)
    if (issue !== undefined) return Result.fail(`${shown}:${issue}`)
  }
  const read = table.end()
  if (Result.isFailure(read)) return Result.fail(`${shown}:${read.failure}`)
  return Result.succeed({
    bytes: size,
    ...(unpackedBytes === undefined ? {} : { unpackedBytes }),
    sha256: `sha256:${hash.digest("hex")}`,
    format,
    ...(compression === undefined ? {} : { compression }),
    ...read.success,
    ...(format === "csv" && fields.delimiter !== undefined ? { delimiter: fields.delimiter } : {}),
  })
}

function eachChunk(file: string, read: (chunk: Buffer) => string | undefined): string | undefined {
  const opened = openSync(file, "r")
  try {
    for (;;) {
      // A new buffer each time: the reader keeps the unfinished end of the last one.
      const chunk = Buffer.allocUnsafe(CHUNK)
      const length = readSync(opened, chunk, 0, CHUNK, null)
      if (length === 0) return undefined
      const issue = read(chunk.subarray(0, length))
      if (issue !== undefined) return issue
    }
  } finally {
    closeSync(opened)
  }
}

function unpack(packed: Buffer, compression: "gzip" | "zstd"): Result.Result<Buffer, string> {
  const options = { maxOutputLength: DATA_FILE_LIMITS.unpackedBytes }
  // Node.js has zstd since 22.15.
  if (compression === "zstd" && typeof zlib.zstdDecompressSync !== "function")
    return Result.fail("is zstd, and this Node.js cannot read it: update to 22.15 or newer, or use gzip")
  return Result.try({
    try: () =>
      compression === "gzip" ? zlib.gunzipSync(packed, options) : zstdUnpack(packed, options.maxOutputLength),
    catch: (error) =>
      error instanceof RangeError || (error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE"
        ? "large"
        : `is not ${compression}: ${String(error).slice(0, 200)}`,
  })
}

/** Takes the text in pieces; an issue starts with `<line>: ` or `<line>, column <name>: `. */
function tableReader(name: string, format: "csv" | "jsonl", fields: DataTableFields) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  const delimiter = fields.delimiter ?? ","
  let rest: Buffer = Buffer.alloc(0)
  let line = 1
  let rows = 0
  let header: readonly (Readonly<{ name: string }> & ReturnType<typeof columnOf>)[] | undefined
  const seen = new Set<string>()

  const headerIssue = (columns: readonly string[]) => {
    if (new Set(columns).size !== columns.length) return "1: a column is named twice"
    if (columns.length > loadFolderBounds.dataColumns)
      return `1: ${columns.length} columns; the limit is ${loadFolderBounds.dataColumns}`
    const issue = columns.map((column) => columnIssue(name, column)).find((found) => found !== undefined)
    return issue === undefined ? undeclaredIssue(fields, columns) : `1: ${issue}`
  }
  const csvRow = (text: string): string | undefined => {
    const cells = csvCells(text, delimiter)
    if (typeof cells === "string") return `${line}: ${cells}`
    if (header === undefined) {
      header = cells.map((column) => ({ name: column, ...columnOf(fields, column) }))
      return headerIssue(cells)
    }
    rows++
    if (cells.length !== header.length) return `${line}: ${cells.length} values for ${header.length} columns`
    for (const [index, column] of header.entries()) {
      const cell = typedCell(cells[index]!, column.type ?? "string", column.nullable === true)
      const issue = Result.isFailure(cell) ? cell.failure : cellIssue(cell.success, DATA_FILE_LIMITS.rowBytes)
      if (issue !== undefined) return `${line}, column ${column.name}: ${issue}`
    }
    return undefined
  }
  const jsonRow = (text: string): string | undefined => {
    const parsed = Result.try(() => JSON.parse(text) as Schema.Json)
    if (Result.isFailure(parsed)) return `${line}: is not JSON`
    const row = parsed.success
    if (typeof row !== "object" || row === null || Array.isArray(row)) return `${line}: the row is not an object`
    rows++
    for (const [column, value] of Object.entries(row)) {
      if (!seen.has(column)) {
        const issue = columnIssue(name, column)
        if (issue !== undefined) return `${line}: ${issue}`
        // A column that comes up later is missing from the rows above.
        if (rows > 1 && columnOf(fields, column).optional !== true)
          return `${line}, column ${column}: the rows above lack it: declare it \`optional: true\``
        seen.add(column)
        if (seen.size > loadFolderBounds.dataColumns)
          return `${line}: more than ${loadFolderBounds.dataColumns} columns`
      }
      const { type, nullable } = columnOf(fields, column)
      const issue = jsonCellIssue(value, type, nullable === true) ?? cellIssue(value, DATA_FILE_LIMITS.rowBytes)
      if (issue !== undefined) return `${line}, column ${column}: ${issue}`
    }
    const absent = [...seen].find((column) => !Object.hasOwn(row, column) && columnOf(fields, column).optional !== true)
    return absent === undefined
      ? undefined
      : `${line}, column ${absent}: is absent; write \`optional: true\` when rows may lack it`
  }
  const record = (bytes: Buffer): string | undefined => {
    if (bytes.length > DATA_FILE_LIMITS.rowBytes)
      return `${line}: a row of ${bytes.length} bytes; the limit is ${DATA_FILE_LIMITS.rowBytes}`
    let text: string
    try {
      text = decoder.decode(bytes)
    } catch {
      return `${line}: is not utf-8 text: a file outside the plan is UTF-8`
    }
    if (text.endsWith("\r")) text = text.slice(0, -1)
    if (text === "") return undefined
    if (rows === DATA_FILE_LIMITS.rows) return `${line}: more than ${DATA_FILE_LIMITS.rows} rows`
    return format === "csv" ? csvRow(text) : jsonRow(text)
  }

  let started = false
  /** The first quote at or after the record, -1 — none to the end: searched again only once passed. */
  let quote = -2
  /** The line break that ends the CSV record: not the one inside quotes. */
  const recordEnd = (bytes: Buffer, start: number): number => {
    if (quote === -2 || (quote !== -1 && quote < start)) quote = bytes.indexOf(QUOTE, start)
    let open = false
    for (let end = bytes.indexOf(NEWLINE, start); end !== -1; end = bytes.indexOf(NEWLINE, end + 1)) {
      for (; quote !== -1 && quote < end; quote = bytes.indexOf(QUOTE, quote + 1)) open = !open
      if (!open) return end
    }
    return -1
  }
  const feed = (chunk: Buffer): string | undefined => {
    let bytes = rest.length === 0 ? chunk : Buffer.concat([rest, chunk])
    if (!started && bytes.length >= 3) {
      started = true
      if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3)
    }
    let start = 0
    quote = -2
    for (;;) {
      const end = format === "csv" ? recordEnd(bytes, start) : bytes.indexOf(NEWLINE, start)
      if (end === -1) break
      const row = bytes.subarray(start, end)
      const issue = record(row)
      if (issue !== undefined) return issue
      line += format === "csv" ? 1 + newlines(row) : 1
      start = end + 1
    }
    rest = bytes.subarray(start)
    return rest.length > DATA_FILE_LIMITS.rowBytes
      ? `${line}: a row above ${DATA_FILE_LIMITS.rowBytes} bytes, or a quote that is not closed`
      : undefined
  }
  return {
    feed,
    end: (): Result.Result<Pick<PlanDataFile, "rows" | "columns">, string> => {
      const issue = rest.length === 0 ? undefined : record(rest)
      if (issue !== undefined) return Result.fail(issue)
      if (rows === 0) return Result.fail("1: no rows")
      const undeclared = undeclaredIssue(fields, header?.map((column) => column.name) ?? [...seen])
      if (undeclared !== undefined) return Result.fail(undeclared)
      const columns = header ?? [...seen].map((column) => ({ name: column, ...columnOf(fields, column) }))
      return Result.succeed({
        rows,
        columns: columns.map((column) => ({
          name: column.name,
          ...(column.type === undefined ? {} : { type: column.type }),
          ...(column.nullable === true ? { nullable: true as const } : {}),
        })),
      })
    },
  }
}

const newlines = (bytes: Buffer) => {
  let count = 0
  for (let at = bytes.indexOf(NEWLINE); at !== -1; at = bytes.indexOf(NEWLINE, at + 1)) count++
  return count
}

/** The cells of one record; a text says what is wrong with it. */
export function csvCells(text: string, delimiter: string): string[] | string {
  if (!text.includes('"')) return text.split(delimiter)
  const cells: string[] = []
  let at = 0
  for (;;) {
    if (text[at] !== '"') {
      const found = text.indexOf(delimiter, at)
      const end = found === -1 ? text.length : found
      const cell = text.slice(at, end)
      if (cell.includes('"')) return 'a quote inside a value: quote the whole value and double the quote, `"a ""b"""`'
      cells.push(cell)
      at = end
    } else {
      let cell = ""
      at++
      for (;;) {
        const end = text.indexOf('"', at)
        if (end === -1) return "a quoted value is not closed"
        cell += text.slice(at, end)
        at = end + 1
        if (text[at] !== '"') break
        cell += '"'
        at++
      }
      cells.push(cell.replaceAll("\r\n", "\n"))
      if (at < text.length && text[at] !== delimiter) return `a quoted value is followed by ${JSON.stringify(text[at])}`
    }
    if (at === text.length) return cells
    at++
  }
}
