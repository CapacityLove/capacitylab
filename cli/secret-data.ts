/** `--secret-data accounts=./accounts.csv`: the rows of a secret table, read right before a run and never printed. */
import { readFileSync, statSync } from "node:fs"
import { Effect, Result } from "effect"
import type { LoadPlan } from "../shared/load-plan.js"
import {
  secretRowsIssue,
  SECRET_TABLE_LIMITS,
  secretTableSlots,
  type SecretRows,
} from "../shared/program/secret-table.js"
import { readTable, tableFormat } from "./contracts/data-table.js"
import { UsageError } from "./errors.js"
import { warning } from "./output.js"
import { pairs } from "./variables.js"

/** The engine and the service search the output for a value only from this length on. */
const SEARCHED_BYTES = 6

export function readSecretData(
  plan: LoadPlan,
  flags: readonly string[],
  limit: number = SECRET_TABLE_LIMITS.bytes,
): Result.Result<SecretRows, string> {
  return Result.gen(function* () {
    const files = yield* pairs("--secret-data", flags)
    const tables = plan.secretData ?? {}
    const unknown = Object.keys(files).find((name) => !Object.hasOwn(tables, name))
    if (unknown !== undefined) return yield* Result.fail(`--secret-data ${unknown}: README.md has no such secretData`)
    const out: Record<string, readonly (readonly string[])[]> = {}
    for (const [name, table] of Object.entries(tables)) {
      const path = files[name]
      if (path === undefined)
        return yield* Result.fail(`The secret table ${name} needs its rows: --secret-data ${name}=<file.csv>`)
      const text = yield* Result.try({
        try: () => readFileSync(path, "utf8").replace(/^\uFEFF/u, ""),
        catch: () => `--secret-data ${name}: ${path} cannot be read`,
      })
      const format = tableFormat(path)
      const read = readTable(text, format, format === "csv" ? { skipBlank: true } : {}, {
        rows: SECRET_TABLE_LIMITS.rows,
        columns: SECRET_TABLE_LIMITS.columns,
        valueBytes: SECRET_TABLE_LIMITS.valueBytes,
      })
      // The reader's words may quote a cell: only the place goes out.
      if (Result.isFailure(read))
        return yield* Result.fail(
          `--secret-data ${name}: ${path} cannot be read as ${format} of at most ${SECRET_TABLE_LIMITS.rows} rows, line ${/^\d+/u.exec(read.failure)?.[0] ?? "?"}`,
        )
      const missing = table.columns.filter((column) => !read.success.columns.includes(column))
      if (missing.length > 0 || read.success.columns.length !== table.columns.length)
        return yield* Result.fail(
          `--secret-data ${name}: the columns of ${path} must be ${table.columns.join(", ")}${missing.length > 0 ? `; there is no ${missing.join(", ")}` : `, and it has ${read.success.columns.length}`}`,
        )
      const cells: string[][] = []
      for (const [index, row] of read.success.rows.entries()) {
        const values = table.columns.map((column) => row[column])
        if (values.some((value) => typeof value === "object" || value === undefined))
          return yield* Result.fail(
            `--secret-data ${name}: row ${index + 1} has a value that is not a text or a number`,
          )
        cells.push(values.map(String))
      }
      out[name] = cells
    }
    const issue = secretRowsIssue(tables, out, limit)
    return issue === undefined ? out : yield* Result.fail(issue)
  })
}

/** The rows for a run with their warnings; `undefined` — the plan has no secret table. */
export const secretDataOf = Effect.fnUntraced(function* (plan: LoadPlan, flags: readonly string[], limit?: number) {
  const read = yield* Effect.mapError(
    Effect.fromResult(readSecretData(plan, flags, limit)),
    (message) => new UsageError({ message }),
  )
  for (const flag of flags) {
    const path = flag.slice(flag.indexOf("=") + 1)
    if (process.platform !== "win32" && (statSync(path).mode & 0o004) !== 0)
      console.error(
        `warning: ${warning("secrets_file_open", `every user of this machine can read ${path}: chmod 600 ${path}`)}`,
      )
  }
  for (const [name, table] of Object.entries(plan.secretData ?? {}))
    for (const [index, column] of table.columns.entries()) {
      const short = (read[name] ?? []).filter((row) => Buffer.byteLength(row[index]!) < SEARCHED_BYTES).length
      if (short > 0 && table.public?.includes(column) !== true)
        console.error(
          `warning: ${warning("secret_value_short", `${short} values of ${name}.${column} are shorter than ${SEARCHED_BYTES} bytes: an answer that repeats one is not masked in the report`)}`,
        )
    }
  return Object.keys(read).length === 0 ? undefined : read
})

export const secretDataSlots = (plan: LoadPlan, rows: SecretRows | undefined): Record<string, string> =>
  rows === undefined ? {} : secretTableSlots(plan.secretData ?? {}, rows)
