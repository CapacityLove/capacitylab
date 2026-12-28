// suite.yaml (cli.suite): several LOAD/ folders in one order, under one price. An unknown field is an error.
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { Result, Schema } from "effect"
import { parse } from "yaml"
import { MAX_SUITE_RUNS } from "../shared/requests.js"

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))
const SuiteFile = Schema.Struct({
  suite: Name,
  order: Schema.optionalKey(Schema.Literals(["sequential", "parallel"])),
  onFail: Schema.optionalKey(Schema.Literals(["stop", "continue"])),
  allowOverlap: Schema.optionalKey(Schema.Boolean),
  runs: Schema.Array(
    Schema.Struct({
      name: Name,
      folder: Schema.String.check(Schema.isMinLength(1)),
      profile: Schema.optionalKey(Schema.String),
      target: Schema.optionalKey(Schema.String),
      region: Schema.optionalKey(Schema.String),
      tags: Schema.optionalKey(Schema.Array(Schema.String)),
      gate: Schema.optionalKey(Schema.Boolean),
    }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_SUITE_RUNS),
    Schema.makeFilter(
      (rows) => new Set(rows.map((row) => row.name)).size === rows.length || "the names of the runs must differ",
    ),
  ),
})
export type SuiteFile = typeof SuiteFile.Type

/** The folders are named from the place of the file. */
export function readSuiteFile(path: string): Result.Result<SuiteFile, string> {
  if (!existsSync(path)) return Result.fail(`No suite file ${path}`)
  return Result.try({
    try: () => {
      const file = Schema.decodeUnknownSync(SuiteFile, { onExcessProperty: "error" })(
        parse(readFileSync(path, "utf8"), { schema: "core", uniqueKeys: true, maxAliasCount: 0 }),
      )
      return { ...file, runs: file.runs.map((run) => ({ ...run, folder: resolve(dirname(path), run.folder) })) }
    },
    catch: (error) => `${path}: ${error instanceof Error ? error.message : String(error)}`,
  })
}
