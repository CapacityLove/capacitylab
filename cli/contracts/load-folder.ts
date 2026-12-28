import { Cause, Effect, Exit, Predicate, Result, Schema, Stream } from "effect"
import { PlanDataFile } from "../../shared/program/data-file.js"
import { SECRET_TABLE_LIMITS } from "../../shared/program/secret-table.js"
import { Csv } from "effect/encoding"
import {
  accountSecretNameSchema,
  secretMissingRefusalSchema,
  workloadInvalidRefusalSchema,
} from "../../shared/program/secrets.js"
import { canonicalJson, sha256 } from "./canonical-json.js"
import { durationMs } from "../duration.js"
import { trimmedString } from "../../shared/program/effect-schema-primitives.js"
import { SECRET_LOOKING_HEADER, dataNameSchema } from "./business-operations.js"
import { requestFormBounds } from "../../shared/program/request-forms.js"
import { type WorkloadDigest } from "../../shared/program/ids.js"
import {
  type DataTableFields,
  type TableFormat,
  type TableRow,
  cellIssue,
  csvRecords,
  dataTableFields,
  readTable,
  tableFieldsIssue,
} from "./data-table.js"

/**
 * The `LOAD/` folder of the customer's repository: a strictly parsed `README.md` front matter
 * manifest, one Arazzo file that owns the Workload, and size-bounded row data or binary fixtures
 * under `data/`. This module is the pure file contract (paths, limits, canonical bytes, digest).
 */

export const LOAD_FOLDER_SCHEMA = "load-folder/1"
export const LOAD_FOLDER_DIRECTORY = "LOAD"
export const LOAD_FOLDER_README = "LOAD/README.md"
/** Paths under `LOAD/results/` are run output, never input: the folder reader skips them. */
export const LOAD_FOLDER_RESULTS_PREFIX = "LOAD/results/"

/**
 * The file bounds of a folder; a larger folder is refused with an explained issue. The data bounds
 * match the largest cloud run a key may send (shared/run-limits.ts); `check` warns above a key's
 * default (cli/run-limits.ts).
 */
export const loadFolderBounds = {
  files: 32,
  readmeCharacters: 64 * 1024,
  arazzoCharacters: 1024 * 1024,
  dataFiles: 10,
  /** Files of all the sets of a folder (`{files: "data/photos/*.jpg"}`). */
  setFiles: 1_000,
  dataFileBytes: 8 * 1024 * 1024,
  dataTotalBytes: 8 * 1024 * 1024,
  binaryTotalBytes: requestFormBounds.fileBytes,
  binaryBase64Characters: 4 * Math.ceil(requestFormBounds.fileBytes / 3),
  dataRows: 100_000,
  dataColumns: 32,
  dataValueBytes: 1024,
  filePathCharacters: 512,
} as const
const bounds = loadFolderBounds

/** Binary transport metadata is independent of content/extension validation. */
const binaryMetadata = {
  filename: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(255),
    Schema.makeFilter<string>(
      (value) => encoder.encode(value).length <= 255 || "A filename is at most 255 UTF-8 bytes",
    ),
    Schema.isPattern(/^[^/"\\\p{Surrogate}]+$/u),
    Schema.makeFilter<string>(
      (value) =>
        [...value].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127) ||
        "A filename cannot contain control characters",
    ),
    Schema.makeFilter<string>((value) => ![".", ".."].includes(value) || "A filename is a basename, not a directory"),
  ),
  contentType: Schema.String.check(
    Schema.isMaxLength(255),
    Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/u),
  ),
}
const dataPathSchema = Schema.String.check(
  Schema.isMaxLength(bounds.filePathCharacters),
  Schema.isPattern(/^data\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/u),
)
/** A protobuf schema: a `.proto` file, in folders only under `data/proto/`, or a set of descriptors of protoc and buf. */
const SCHEMA_REFERENCE =
  /^data\/(?:[A-Za-z0-9._-]+\.proto|proto\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.proto|[A-Za-z0-9._-]+\.(?:binpb|desc|protoset))$/u
/** A program and its arguments; there is no shell. */
const COMMAND_SECONDS = { default: 60, max: 600 } as const
const commandFields = {
  command: Schema.Array(
    Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\0]*$/u, { message: "has a NUL character" })),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
    Schema.makeFilter((words) => words[0] !== "" || "The first word is the program"),
  ),
  timeout: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter<string>((raw) => {
        const ms = durationMs(raw)
        return (ms !== undefined && ms >= 1000 && ms <= COMMAND_SECONDS.max * 1000) || "is from 1s to 10m, such as 60s"
      }),
    ),
  ),
}
const commandTableSchema = Schema.Struct({ ...commandFields, format: Schema.Literals(["csv", "json"]) })
const SITEMAP_ROWS = 10_000
/** The addresses of a sitemap: a table with the columns `path`, `lastmod` and `priority` (cli/sitemap.ts). */
const sitemapTableSchema = Schema.Struct({
  sitemap: Schema.String.check(
    Schema.isMaxLength(2048),
    Schema.isPattern(/^https?:\/\/[^\s@/]+(?:\/\S*)?$/u, { message: "is an http(s) address without a login" }),
  ),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SITEMAP_ROWS }))),
})
/** `runs.<profile>.before` and `.after`: a program before the run and after it. */
export const beforeCommandSchema = Schema.Struct({ ...commandFields, vars: Schema.optionalKey(Schema.Boolean) })
export const afterCommandSchema = Schema.Struct(commandFields)

/** A program the folder asks to start; only cli/prepare-command.ts starts it, and only when allowed. */
export type FolderCommand = Readonly<{
  kind: "data" | "before" | "after"
  /** The table or the profile. */
  name: string
  words: readonly string[]
  timeoutMs: number
  vars?: boolean
  /** Not a program: the CLI reads the sitemap itself, `words` are its address and the limit. */
  sitemap?: number
}>
export const folderCommand = (
  kind: FolderCommand["kind"],
  name: string,
  { command, timeout, vars }: typeof beforeCommandSchema.Type,
): FolderCommand => ({
  kind,
  name,
  words: command,
  timeoutMs: (timeout === undefined ? undefined : durationMs(timeout)) ?? COMMAND_SECONDS.default * 1000,
  ...(vars === undefined ? {} : { vars }),
})

export const sitemapCommand = (name: string, { sitemap, limit = SITEMAP_ROWS }: SitemapTable): FolderCommand => ({
  kind: "data",
  name,
  words: [sitemap, String(limit)],
  timeoutMs: 0,
  sitemap: limit,
})

const dataReferenceSchema = Schema.Union([
  Schema.String.check(
    Schema.isPattern(/^data\/[A-Za-z0-9._-]+\.(?:csv(?:\.gz|\.zst)?|json|jsonl(?:\.gz|\.zst)?)$/u),
    Schema.isMaxLength(bounds.filePathCharacters),
  ),
  Schema.String.check(Schema.isPattern(SCHEMA_REFERENCE), Schema.isMaxLength(bounds.filePathCharacters)),
  /** A GraphQL document a step names. */
  Schema.String.check(
    Schema.isPattern(/^data\/[A-Za-z0-9._-]+\.(?:graphql|gql)$/u),
    Schema.isMaxLength(bounds.filePathCharacters),
  ),
  Schema.Struct({
    /** A set of files: a table with the columns `name`, `size`, `type` and `content`. */
    files: Schema.String.check(
      Schema.isMaxLength(bounds.filePathCharacters),
      Schema.isPattern(
        /^data\/(?!proto\/)(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)?(?=[^/]*\*)[A-Za-z0-9_*-][A-Za-z0-9._*-]*$/u,
        {
          message: "is a mask with * in the file name, in data/ or one folder inside it: data/photos/*.jpg",
        },
      ),
    ),
    contentType: Schema.optionalKey(binaryMetadata.contentType),
  }),
  // Без `filename` имя берётся из пути.
  Schema.Struct({ path: dataPathSchema, ...binaryMetadata, filename: Schema.optionalKey(binaryMetadata.filename) }),
  Schema.Struct({ path: dataPathSchema, ...dataTableFields }).check(
    Schema.makeFilter(({ path, ...fields }) => tableFieldsIssue(path, fields)),
  ),
  /** A table a program prints. */
  commandTableSchema,
  sitemapTableSchema,
])
type DataReference = typeof dataReferenceSchema.Type
/** A table with fields, or a binary fixture: only a fixture has a content type. */
export const isBinaryReference = (
  reference: DataReference,
): reference is Extract<DataReference, { contentType: string }> =>
  typeof reference === "object" && "contentType" in reference && "path" in reference

export type FileSetReference = Extract<DataReference, { files: string }>
export const isFileSet = (reference: DataReference): reference is FileSetReference =>
  typeof reference === "object" && "files" in reference
export type CommandTable = typeof commandTableSchema.Type
export const isCommandTable = (reference: DataReference): reference is CommandTable =>
  typeof reference === "object" && "command" in reference
export type SitemapTable = typeof sitemapTableSchema.Type
export const isSitemap = (reference: DataReference): reference is SitemapTable =>
  typeof reference === "object" && "sitemap" in reference
export const decodeSitemap = Schema.decodeUnknownResult(sitemapTableSchema, { onExcessProperty: "error" })
/** The paths of the folder a mask names, in the order of their bytes. */
export function fileSetPaths(mask: string, paths: Iterable<string>): readonly string[] {
  const pattern = new RegExp(`^${mask.replace(/[.]/gu, "\\.").replaceAll("*", "[^/]*")}$`, "u")
  return [...paths]
    .filter((path) => pattern.test(path.slice(LOAD_FOLDER_DIRECTORY.length + 1)))
    .toSorted((left, right) => (left < right ? -1 : 1))
}

/** The name a multipart part gives the file. */
export const binaryFilename = ({ path, filename }: Extract<DataReference, { contentType: string }>): string =>
  filename ?? path.slice(path.lastIndexOf("/") + 1)

/** The manifest owns disk placement; metadata owns the multipart filename and MIME. */
export function loadFolderDataPath(reference: Exclude<DataReference, CommandTable | SitemapTable>): string {
  if (typeof reference === "string") return reference
  return "files" in reference ? reference.files : reference.path
}

/** The OpenAPI may point into the repository: one `..` is allowed, never above the root. */
const repositoryPathSchema = Schema.String.check(
  Schema.isMaxLength(bounds.filePathCharacters),
  Schema.isPattern(/^(?:\.\.\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u, {
    message: "is a repository-relative path such as ../openapi.yaml, not above the repository root",
  }),
)

/** One `{ path, content }` file of a folder: `LOAD/README.md`, `LOAD/shop.arazzo.yaml`, `LOAD/data/…`. */
export const loadFolderFileSchema = Schema.Struct({
  path: Schema.String.check(
    Schema.isMaxLength(bounds.filePathCharacters),
    Schema.isPattern(/^LOAD\/[A-Za-z0-9._/-]+$/u, {
      message: "starts with LOAD/ and is a normalized relative path",
    }),
  ),
  content: Schema.String.check(Schema.isMaxLength(bounds.binaryBase64Characters)),
  /** Binary bytes cross a JSON boundary in canonical padded base64. */
  // type-shape: this file-transfer wire marker is absent for UTF-8 text; it is not domain state.
  encoding: Schema.optionalKey(Schema.Literal("base64")),
})
export type LoadFolderFile = typeof loadFolderFileSchema.Type

/** The manifest's `arazzo`: one file directly inside `LOAD/`, ending `.arazzo.yaml`. */
const arazzoPathSchema = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9._-]+\.arazzo\.yaml$/u, {
    message: "is a file inside LOAD/ ending .arazzo.yaml",
  }),
)

export const loadFolderOpenApiSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("path"),
    path: repositoryPathSchema,
    /** Which of sourceDescriptions the file describes; needed when there are several. */
    source: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u))),
  }),
  Schema.Struct({ kind: Schema.Literal("none") }),
])

const secretColumn = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]{0,39}$/u, { message: "is a column such as login or user_id" }),
)
/**
 * `LOAD/README.md` front matter: strict, unknown key refused. Mix, rate, stages and
 * SLO are not duplicated here; the Arazzo file owns them.
 */
export const loadFolderManifestSchema = Schema.Struct({
  capacitylab: Schema.Literal(LOAD_FOLDER_SCHEMA),
  /** The Application the folder describes; `status` finds a Workload by it. */
  application: trimmedString(1, 253),
  /** One file, or several that make one scenario: the one with `mix` is the main one (cli/arazzo/merge.ts). */
  arazzo: Schema.Union([
    arazzoPathSchema,
    Schema.Array(arazzoPathSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16), Schema.isUnique()),
  ]),
  openapi: loadFolderOpenApiSchema,
  /** Parameters of a run, read as `$vars.name`; decoded by cli/variables.ts before anything else. */
  variables: Schema.optionalKey(Schema.Json),
  data: Schema.Record(dataNameSchema, dataReferenceSchema)
    .check(
      Schema.makeFilter((data) => {
        const paths = Object.values(data).flatMap((one) =>
          isCommandTable(one) || isSitemap(one) ? [] : [loadFolderDataPath(one)],
        )
        return new Set(paths).size === paths.length
          ? undefined
          : "Each data entry names a distinct path; one file cannot have conflicting metadata"
      }),
    )
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  secrets: Schema.Array(accountSecretNameSchema).check(Schema.isUnique()),
  /** Tables of accounts: names and columns only. The rows come with a run, `--secret-data accounts=./accounts.csv`. */
  secretData: Schema.optionalKey(
    Schema.Record(
      dataNameSchema,
      Schema.Struct({
        columns: Schema.Array(
          Schema.Union([
            secretColumn,
            Schema.Struct({ name: secretColumn, public: Schema.optionalKey(Schema.Boolean) }),
          ]),
        ).check(Schema.isMinLength(1), Schema.isMaxLength(SECRET_TABLE_LIMITS.columns)),
      }),
    ).check(Schema.isMaxProperties(SECRET_TABLE_LIMITS.tables)),
  ),
  /** The oldest CLI that reads this folder as written; an older one refuses it. Not a part of the scenario digest. */
  minCli: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u, { message: 'is a version such as "0.39.0"' })),
  ),
  /** The code `generate` wrote this folder from; `check` compares the hash. Not a part of the scenario digest. */
  generatedFrom: Schema.optionalKey(
    Schema.Struct({
      file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
      sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    }),
  ),
})
export type LoadFolderManifest = typeof loadFolderManifestSchema.Type

/** The columns of a secret table, and those a report may show. */
export function secretColumns(table: NonNullable<LoadFolderManifest["secretData"]>[string]) {
  const columns = table.columns.map((column) => (typeof column === "string" ? { name: column } : column))
  const open = columns.flatMap((column) => ("public" in column && column.public === true ? [column.name] : []))
  return { columns: columns.map(({ name }) => name), ...(open.length === 0 ? {} : { public: open }) }
}

/** The canonical folder digest over `(path, sha256(bytes))` sorted by path. */
export function loadFolderDigest(files: ReadonlyArray<LoadFolderFile>): WorkloadDigest {
  return sha256(
    files.map((file) => [file.path, sha256(file.content)] as const).sort(([left], [right]) => (left < right ? -1 : 1)),
  ) as WorkloadDigest
}

/** The data file formats. */
export const loadFolderDataFormatSchema = Schema.Literals(["csv", "json", "rows", "external", "binary"])
export type LoadFolderDataFormat = typeof loadFolderDataFormatSchema.Type

/** A canonical data file as the Workload content stores it: the parse of it is the generator's. */
export const binaryDataFileSchema = Schema.Struct({
  format: Schema.Literal("binary"),
  ...binaryMetadata,
  content: Schema.String.check(Schema.isMaxLength(bounds.binaryBase64Characters)),
})
export const workloadDataFileSchema = Schema.Union([
  Schema.Struct({
    /** `rows`: JSON rows of any values, read with the fields of a `data` entry or from JSON lines. */
    /** `external`: a table outside the plan, its `dataFiles` entry without a row. */
    format: Schema.Literals(["csv", "json", "rows", "external"]),
    content: Schema.String.check(Schema.isMaxLength(bounds.dataFileBytes)),
  }),
  binaryDataFileSchema,
])
export type WorkloadDataFile = typeof workloadDataFileSchema.Type
export const workloadDataSchema = Schema.Record(dataNameSchema, workloadDataFileSchema).check(
  Schema.makeFilter((data) => {
    const files = Object.values(data)
    if (
      files.filter((file) => file.format !== "binary").length > bounds.dataFiles ||
      files.length > bounds.dataFiles + bounds.setFiles
    )
      return `At most ${bounds.dataFiles} data files`
    if (
      files
        .filter((file) => file.format !== "binary")
        .reduce((total, file) => total + encoder.encode(file.content).length, 0) > bounds.dataTotalBytes
    )
      return `Data files total at most ${bounds.dataTotalBytes} bytes`
    if (
      files
        .filter((file) => file.format === "binary")
        .reduce((total, file) => total + binaryByteLength(file.content), 0) > bounds.binaryTotalBytes
    )
      return "Binary fixtures total at most 20 MiB of decoded bytes"
    return undefined
  }),
)
export type WorkloadData = typeof workloadDataSchema.Type

const COLUMN_NAME = /^[a-z][a-z0-9_]{0,39}$/u
const encoder = new TextEncoder()
const cellTooLong = (value: string) => encoder.encode(value).length > bounds.dataValueBytes

/**
 * RFC 4180 rows (effect/encoding Csv). CRLF becomes LF first, inside quoted values too, so a
 * file saved on Windows keeps the same rows and the same digest.
 */
export function parseCsv(text: string, delimiter = ","): Result.Result<readonly (readonly string[])[], string> {
  const body = text.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n")
  if (body === "") return Result.fail("is empty: name a header row and at least one data row")
  const exit = Effect.runSyncExit(
    Stream.make(body).pipe(Stream.pipeThroughChannel(Csv.decodeString({ delimiter })), Stream.runCollect),
  )
  if (Exit.isSuccess(exit)) return exit.value.length === 0 ? Result.fail("is empty") : Result.succeed(exit.value)
  const error = Cause.squash(exit.cause)
  return Result.fail(
    Csv.isCsvError(error)
      ? `is not valid CSV at line ${error.line}: ${error.message}`
      : `is not valid CSV: ${String(error)}`,
  )
}

const quoteCsv = (value: string) => (/[",\n\r]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value)

type CanonicalData = Readonly<{
  content: string
  columns: readonly string[]
  rows: readonly TableRow[]
}>

/** A data column name and its secret-likeness, refused with the spec's own code. */
export function columnIssue(name: string, column: string): string | undefined {
  if (!COLUMN_NAME.test(column)) return `\`${name}\` column \`${column}\` is not ^[a-z][a-z0-9_]{0,39}$`
  if (SECRET_LOOKING_HEADER.test(column))
    return `data_secret_like_column: \`${name}\` column \`${column}\` looks like a secret; use a secret by name, or a table of accounts in \`secretData\`: its rows never enter LOAD/`
  return undefined
}

const decodeExternal = (text: string) =>
  Result.mapError(
    Schema.decodeUnknownResult(Schema.fromJsonString(PlanDataFile))(text),
    () => "is not a description of a table outside the plan",
  )

/** Row parsing/normalization for tables; format-independent base64 validation for binary. */
export function canonicalLoadFolderData(
  name: string,
  format: LoadFolderDataFormat,
  text: string,
): Result.Result<CanonicalData, string> {
  if (format === "binary") {
    const checked = checkBinaryFixture(text)
    return Result.isSuccess(checked)
      ? Result.succeed({ content: text, columns: [], rows: [] })
      : Result.fail(`\`${name}\` ${checked.failure}`)
  }
  if (encoder.encode(text).length > bounds.dataFileBytes)
    return Result.fail(`\`${name}\` is larger than ${bounds.dataFileBytes} bytes`)
  if (format === "external")
    return Result.map(decodeExternal(text), ({ columns }) => ({
      content: text,
      columns: columns.map((column) => column.name),
      rows: [],
    }))
  if (format === "rows") return canonicalRows(name, text)
  return format === "csv" ? canonicalCsvData(name, text) : canonicalJsonData(name, text)
}

/** A table read with its fields: JSON rows after the types are applied. Errors name the file, its line and the column. */
export function canonicalTable(
  name: string,
  path: string,
  format: TableFormat,
  text: string,
  fields: DataTableFields,
): Result.Result<CanonicalData, string> {
  if (encoder.encode(text).length > bounds.dataFileBytes)
    return Result.fail(`\`${name}\` is larger than ${bounds.dataFileBytes} bytes`)
  const read = readTable(text, format, fields, {
    rows: bounds.dataRows,
    columns: bounds.dataColumns,
    valueBytes: bounds.dataValueBytes,
  })
  if (Result.isFailure(read)) return Result.fail(`${path}:${read.failure}`)
  const { columns, rows } = read.success
  const issue = columns.map((column) => columnIssue(name, column)).find((found) => found !== undefined)
  return issue === undefined ? Result.succeed({ content: canonicalJson(rows), columns, rows }) : Result.fail(issue)
}

/** `rows` content again, wherever a workload arrives: any JSON values within the bounds, no types to check. */
function canonicalRows(name: string, text: string): Result.Result<CanonicalData, string> {
  const parsed = parseDataJson(name, text)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  if (!Array.isArray(parsed.success) || !parsed.success.every(Predicate.isObject))
    return Result.fail(`\`${name}\` is not an array of row objects`)
  const rows = parsed.success as TableRow[]
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))]
  const checked = firstFailure([
    () => failWhen(rows.length === 0, () => `\`${name}\` has no rows`),
    () =>
      failWhen(
        rows.length > bounds.dataRows,
        () => `\`${name}\` has ${rows.length} rows; the limit is ${bounds.dataRows}`,
      ),
    () =>
      failWhen(
        columns.length > bounds.dataColumns,
        () => `\`${name}\` has ${columns.length} columns; the limit is ${bounds.dataColumns}`,
      ),
    ...columns.map((column) => () => columnCheck(name, column)),
    () => {
      for (const [index, row] of rows.entries())
        for (const cell of Object.values(row)) {
          const issue = cellIssue(cell, bounds.dataValueBytes)
          if (issue !== undefined) return Result.fail(`\`${name}\` row ${index + 1} has ${issue}`)
        }
      return Result.void
    },
  ])
  return Result.isFailure(checked)
    ? Result.fail(checked.failure)
    : Result.succeed({ content: canonicalJson(rows), columns, rows })
}

/** Decoded size without allocating the payload; canonicality is checked separately. */
export function binaryByteLength(content: string): number {
  return (content.length / 4) * 3 - (content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0)
}

/** Canonical bounded base64 only; content-format validation belongs outside transport. */
function checkBinaryFixture(content: string): Result.Result<void, string> {
  if (
    content.length > bounds.binaryBase64Characters ||
    content.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(content)
  )
    return Result.fail("is not bounded canonical base64 data")
  if (content !== "" && btoa(atob(content.slice(-4))) !== content.slice(-4))
    return Result.fail("has non-canonical base64 padding")
  if (binaryByteLength(content) > bounds.binaryTotalBytes) return Result.fail("exceeds 20 MiB of binary bytes")
  return Result.succeed(undefined)
}

type Check = Result.Result<void, string>
/** The first failing check, or success. */
const firstFailure = (checks: Iterable<() => Check>): Check => {
  for (const check of checks) {
    const checked = check()
    if (Result.isFailure(checked)) return checked
  }
  return Result.void
}
const failWhen = (failed: boolean, issue: () => string): Check => (failed ? Result.fail(issue()) : Result.void)
const columnCheck = (name: string, column: string): Check => {
  const issue = columnIssue(name, column)
  return issue === undefined ? Result.void : Result.fail(issue)
}

/** The CSV header: within the column limit, no repeated name, every name a valid column. */
function csvHeaderCheck(name: string, header: readonly string[]): Check {
  return firstFailure([
    () =>
      failWhen(
        header.length === 0 || header.length > bounds.dataColumns,
        () => `\`${name}\` has ${header.length} columns; the limit is ${bounds.dataColumns}`,
      ),
    () => failWhen(new Set(header).size !== header.length, () => `\`${name}\` names a column twice`),
    ...header.map((column) => () => columnCheck(name, column)),
  ])
}

/** The CSV data rows: present, within the row limit, each as wide as the header and bounded. */
function csvRowsCheck(
  name: string,
  header: readonly string[],
  rows: readonly (readonly string[])[],
  text: string,
): Check {
  // The line in the file, not the number of the record: quoted values may hold line breaks.
  const at = (index: number) => {
    const line = Result.getOrElse(csvRecords(text), () => [])[index + 1]?.line
    return `row ${index + 1}${line === undefined ? "" : ` (line ${line} of the file)`}`
  }
  return firstFailure([
    () => failWhen(rows.length === 0, () => `\`${name}\` has no rows`),
    () =>
      failWhen(
        rows.length > bounds.dataRows,
        () => `\`${name}\` has ${rows.length} rows; the limit is ${bounds.dataRows}`,
      ),
    ...rows.flatMap((row, index) => [
      () =>
        failWhen(
          row.length !== header.length,
          () => `\`${name}\` ${at(index)} has ${row.length} values for ${header.length} columns`,
        ),
      () =>
        failWhen(
          row.some(cellTooLong),
          () =>
            `\`${name}\` ${at(index)} column \`${header[row.findIndex(cellTooLong)]}\` has a value above ${bounds.dataValueBytes} bytes`,
        ),
    ]),
  ])
}

function canonicalCsvData(name: string, text: string): Result.Result<CanonicalData, string> {
  const parsed = parseCsv(text)
  if (Result.isFailure(parsed)) return Result.fail(`\`${name}\` ${parsed.failure}`)
  const [header, ...rows] = parsed.success
  if (header === undefined) return Result.fail(`\`${name}\` is empty`)
  const checked = firstFailure([() => csvHeaderCheck(name, header), () => csvRowsCheck(name, header, rows, text)])
  if (Result.isFailure(checked)) return Result.fail(checked.failure)
  const content = `${[header, ...rows].map((row) => row.map(quoteCsv).join(",")).join("\n")}\n`
  return Result.succeed({
    content,
    columns: header,
    rows: rows.map((row) => Object.fromEntries(header.map((column, index) => [column, row[index] as string]))),
  })
}

/** One JSON data cell: a string within the value bound or a finite number. */
function jsonCellCheck(name: string, index: number, key: string, cell: unknown): Check {
  return firstFailure([
    () =>
      failWhen(
        typeof cell !== "string" && (typeof cell !== "number" || !Number.isFinite(cell)),
        () => `\`${name}\` row ${index} column \`${key}\` is not a string or number`,
      ),
    () =>
      failWhen(
        typeof cell === "string" && cellTooLong(cell),
        () => `\`${name}\` row ${index} has a value above ${bounds.dataValueBytes} bytes`,
      ),
  ])
}

/** One JSON data row as an object. */
function jsonRowRecord(
  name: string,
  index: number,
  row: unknown,
): Result.Result<Readonly<Record<string, unknown>>, string> {
  return Predicate.isObject(row) ? Result.succeed(row) : Result.fail(`\`${name}\` row ${index} is not an object`)
}

/**
 * One JSON data row against `known`, the columns of row 0: within the column limit, exactly those
 * columns, each a valid column holding a valid cell.
 */
function jsonRowCheck(
  name: string,
  index: number,
  record: Readonly<Record<string, unknown>>,
  known: readonly string[],
): Check {
  const keys = Object.keys(record)
  return firstFailure([
    () =>
      failWhen(
        keys.length === 0 || keys.length > bounds.dataColumns,
        () => `\`${name}\` row ${index} has ${keys.length} columns; the limit is ${bounds.dataColumns}`,
      ),
    () =>
      failWhen(
        keys.length !== known.length || keys.some((key) => !known.includes(key)),
        () => `\`${name}\` row ${index} has different columns from row 0`,
      ),
    ...keys.flatMap((key) => [() => columnCheck(name, key), () => jsonCellCheck(name, index, key, record[key])]),
  ])
}

/** Data JSON parsed once: customer content, validated row by row afterwards. */
function parseDataJson(name: string, text: string): Result.Result<unknown, string> {
  try {
    // union-literal: data JSON is customer content parsed once, then validated row by row
    return Result.succeed(JSON.parse(text))
  } catch (error) {
    return Result.fail(`\`${name}\` is not JSON: ${String(error).slice(0, 200)}`)
  }
}

function canonicalJsonData(name: string, text: string): Result.Result<CanonicalData, string> {
  const parsed = parseDataJson(name, text)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const value = parsed.success
  if (!Array.isArray(value)) return Result.fail(`\`${name}\` is not an array of row objects`)
  if (value.length === 0) return Result.fail(`\`${name}\` has no rows`)
  if (value.length > bounds.dataRows)
    return Result.fail(`\`${name}\` has ${value.length} rows; the limit is ${bounds.dataRows}`)
  let columns: readonly string[] | undefined
  for (const [index, row] of value.entries()) {
    const record = jsonRowRecord(name, index, row)
    if (Result.isFailure(record)) return Result.fail(record.failure)
    columns ??= Object.keys(record.success)
    const checked = jsonRowCheck(name, index, record.success, columns)
    if (Result.isFailure(checked)) return Result.fail(checked.failure)
  }
  return Result.succeed({
    content: canonicalJson(value),
    columns: columns ?? [],
    rows: value as Readonly<Record<string, string | number>>[],
  })
}

/** Refusals of reading a `LOAD/` folder. */
export const loadFolderRefusalSchema = Schema.Union([
  workloadInvalidRefusalSchema,
  secretMissingRefusalSchema,
  Schema.Struct({
    code: Schema.Literal("load_folder_file_missing"),
    issues: Schema.Array(Schema.Struct({ pointer: Schema.String, message: Schema.String })).check(
      Schema.isMinLength(1),
    ),
  }),
  Schema.Struct({
    code: Schema.Literal("data_secret_like_column"),
    issues: Schema.Array(Schema.Struct({ pointer: Schema.String, message: Schema.String })).check(
      Schema.isMinLength(1),
    ),
  }),
  Schema.Struct({
    code: Schema.Literal("load_folder_ambiguous"),
    issues: Schema.Array(Schema.Struct({ pointer: Schema.String, message: Schema.String })).check(
      Schema.isMinLength(1),
    ),
  }),
])
/** Programs make a part of the folder: the rest of it is right, but nothing is started here. */
type CommandsNotAllowed = Readonly<{
  code: "commands_not_allowed"
  issues: ReadonlyArray<Readonly<{ pointer: string; message: string }>>
  application: string
  commands: readonly FolderCommand[]
  secrets: readonly string[]
}>
export type LoadFolderRefusal = typeof loadFolderRefusalSchema.Type | CommandsNotAllowed
