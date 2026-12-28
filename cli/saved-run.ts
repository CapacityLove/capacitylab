// A finished run in a file: what --summary writes, and how `report` reads it back.
import { Option, Result, Schema } from "effect"
import { basename } from "node:path"
import { gunzipSync, constants } from "node:zlib"
import { Run } from "../shared/api.js"
import { parseDetail, summaryOfDetail } from "../shared/analysis/detail.js"
import { Summary, SUMMARY_SCHEMA } from "../shared/analysis/summary.js"
import { type CloudRunState, isTerminal } from "./cloud-runner.js"

/** What a report needs besides the numbers. It stands beside them as `run`, and whoever reads only the summary skips it. */
const RunFacts = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  created_at: Run.fields.created_at,
  started_at: Run.fields.started_at,
  tags: Run.fields.tags,
  target: Run.fields.target,
  client: Run.fields.client,
  name: Run.fields.name,
  note: Run.fields.note,
  marks: Run.fields.marks,
  load_started_at: Run.fields.load_started_at,
  server_metrics: Run.fields.server_metrics,
  error: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The run of the offline CLI. */
  local: Schema.optionalKey(Schema.Boolean),
})

/** The content of --summary: `capacitylab.summary/2` and `run`. */
export function summaryFileOf(run: CloudRunState) {
  const {
    id,
    status,
    created_at,
    started_at,
    tags,
    target,
    client,
    name,
    note,
    marks,
    load_started_at,
    server_metrics,
  } = run
  return {
    ...run.summary,
    run: {
      id,
      status,
      created_at,
      started_at,
      tags,
      target,
      client,
      name,
      note,
      marks,
      load_started_at,
      server_metrics,
      ...(target?.local ? { local: true } : {}),
    },
  }
}

export type SavedRun = Readonly<{
  run: CloudRunState
  /** The file was written before the run ended: its numbers are not a result. */
  incomplete: boolean
}>

const Whole = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const describe = (error: Schema.SchemaError) => error.message.split("\n").slice(0, 3).join(" ").slice(0, 300)

/** Reads what a run left on the disk: a summary, or the file of details (`--detail`) when the summary was never written. */
export function readSavedFile(bytes: Buffer, path: string, at: number): Result.Result<SavedRun, string> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return readSavedRun(bytes.toString("utf8"), path, at)
  // The file grows by whole blocks, but a copy may be cut anywhere: what unpacks is read.
  const detail = parseDetail(gunzipSync(bytes, { finishFlush: constants.Z_SYNC_FLUSH }).toString("utf8"))
  if (detail === undefined) return Result.fail(`${path} is neither a summary nor a file of details.`)
  return Result.succeed({
    // Without the summary there is no verdict: stages, iterations and the health of the generator are not in the file.
    incomplete: true,
    run: {
      id: detail.head.run_id,
      status: "failed",
      error: detail.complete
        ? "read from the file of details: the summary has more"
        : `the run ended before its summary was written; the file of details is incomplete and ends at second ${detail.rows.reduce((last, { s }) => Math.max(last, s), 0)}`,
      price: 0,
      created_at: detail.head.started_at,
      summary: summaryOfDetail(detail, bytes.length),
      status_url: "",
      report_url: null,
    },
  })
}

/** Reads a summary, bare or with `run`, or a run as the API answers it (`summary` inside). `at` — when the file was written, ms. */
export function readSavedRun(text: string, path: string, at: number): Result.Result<SavedRun, string> {
  const whole = Schema.decodeUnknownOption(Whole)(text)
  if (Option.isNone(whole)) return Result.fail(`${path} is not a JSON object: report reads what --summary wrote.`)
  const isRun = "summary" in whole.value
  const found = isRun ? whole.value["summary"] : whole.value
  const schema =
    typeof found === "object" && found !== null ? Reflect.get(found, "schema") : isRun ? SUMMARY_SCHEMA : undefined
  if (schema !== SUMMARY_SCHEMA)
    return Result.fail(
      `${path} has the schema ${typeof schema === "string" ? schema.slice(0, 80) : "(none)"}: this CLI reads ${SUMMARY_SCHEMA}.`,
    )
  const summary = found === null ? Result.succeed(null) : Schema.decodeUnknownResult(Summary)(found)
  if (Result.isFailure(summary))
    return Result.fail(`${path} is not a valid ${SUMMARY_SCHEMA}: ${describe(summary.failure)}`)
  const facts = Schema.decodeUnknownResult(RunFacts)((isRun ? whole.value : whole.value["run"]) ?? {})
  if (Result.isFailure(facts)) return Result.fail(`${path} describes its run wrongly: ${describe(facts.failure)}`)
  const { local, target, id, status = "done", error = null, ...rest } = facts.success
  return Result.succeed({
    incomplete: summary.success === null || !isTerminal(status),
    run: {
      created_at: summary.success?.started_at ?? new Date(at).toISOString(),
      ...rest,
      id: id ?? basename(path),
      status,
      error,
      price: 0,
      summary: summary.success,
      status_url: "",
      report_url: null,
      ...(target === undefined ? {} : { target: { ...target, ...(local === true ? { local: true as const } : {}) } }),
    },
  })
}
