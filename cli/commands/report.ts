// `report`: the outputs of a run that already ended, from its saved summary (no network, no key) or by its id.
import { existsSync, readFileSync, statSync } from "node:fs"
import { Effect, Result } from "effect"
import { Argument, Command } from "effect/cli"
import { apdexFlag } from "../apdex.js"
import { failuresHtml } from "../debug-html.js"
import { getCloudDebug, getCloudRun } from "../cloud-runner.js"
import { UsageError } from "../errors.js"
import { aboutRun, endWith, printEnvelope } from "../output.js"
import { loadOfflineBaseline } from "../report.js"
import { effectiveGate, gateFlags, text, toggle, usage, verdictFlags, viewFlags, viewOf } from "../run-options.js"
import { readSavedFile, type SavedRun } from "../saved-run.js"
import { connect, connectionFlags, type ConnectionFlags } from "./flags.js"
import { printResult } from "./print.js"
import { afterCloudRun } from "./run.js"
import { selectionFlags, selectionOf, stagesFlag } from "./selection.js"

/** Buckets this wide or wider are named: a limit inside one is judged with that error. */
const NARROW_SCALE = 7

const savedRun = Effect.fnUntraced(function* (source: string, connection: ConnectionFlags) {
  if (existsSync(source)) return yield* usage(readSavedFile(readFileSync(source), source, statSync(source).mtimeMs))
  // A run id has no dots and slashes: a mistyped path must not become a question to the service.
  if (/[./\\]/u.test(source)) return yield* new UsageError({ message: `There is no file ${source}.` })
  const run = yield* getCloudRun({ runId: source, ...(yield* connect(connection)) })
  return { run, incomplete: run.summary === null || run.finished_at === null } satisfies SavedRun
})

/** The failures kept by `capture`: beside the summary of a local run, in the service for a run id. */
const capturedFailures = Effect.fnUntraced(function* (source: string, connection: ConnectionFlags) {
  const file = `${source}.failures.jsonl`
  if (existsSync(file)) return readFileSync(file, "utf8")
  const samples = existsSync(source)
    ? undefined
    : yield* getCloudDebug({ runId: source, kind: "failures", ...(yield* connect(connection)) })
  if (samples !== undefined) return samples
  return yield* new UsageError({
    message: `${source} has no captured failures${existsSync(source) ? ` (${file})` : ""}: they are kept when a step has \`capture\` in the LOAD/ folder.`,
  })
})

const withBaseline = (run: SavedRun["run"], path: string) => {
  const { summary, target } = run
  if (summary === null) return Result.succeed(run)
  const origins = target?.origins ?? (target?.origin === undefined ? [] : [target.origin])
  return Result.map(
    loadOfflineBaseline(path, {
      ...(target?.digest === undefined ? {} : { digest: target.digest }),
      rps: target?.rps ?? summary.rps_actual,
      duration_s: target?.duration_s ?? summary.duration_s,
      smoke: target?.smoke === true,
      origins,
      tags: run.tags ?? [],
      conditions: target?.stop_conditions?.conditions,
      createdAt: Date.parse(run.created_at ?? ""),
    }),
    (previous) => ({ ...run, summary: { ...summary, previous } }),
  )
}

export const report = Command.make(
  "report",
  {
    source: Argument.String("file-or-run-id").pipe(
      Argument.withDescription("What run --summary wrote (read without the network and a key), or a run id"),
    ),
    html: text("html", "<path>", "Write a standalone HTML report"),
    withBodies: toggle(
      "with-bodies",
      "Add the failed requests kept by `capture`, with their masked bodies, to the --html file",
    ),
    apdex: text(
      "apdex",
      "<500ms,2s>",
      "Count Apdex with these bounds: satisfied and tolerated (default 4 times as long)",
    ),
    markdown: text("markdown", "<path>", "Write the Markdown summary"),
    baseline: text("baseline", "<summary.json>", "Compare with this saved summary instead of the run's own baseline"),
    gate: gateFlags,
    verdict: verdictFlags,
    view: viewFlags,
    selection: selectionFlags,
    stages: stagesFlag,
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* (flags) {
    if (flags.gate.failOnSlo) printEnvelope()
    const gate = yield* usage(effectiveGate(flags.gate))
    const saved = yield* savedRun(flags.source, flags.connection)
    if (flags.withBodies && flags.html === undefined)
      return yield* new UsageError({ message: "--with-bodies goes with --html <path>." })
    const compared = flags.baseline === undefined ? saved.run : yield* usage(withBaseline(saved.run, flags.baseline))
    const run =
      flags.apdex === undefined
        ? compared
        : {
            ...compared,
            target: { ...compared.target, apdex: yield* usage(apdexFlag(flags.apdex, compared.target?.apdex)) },
          }
    const bodies = flags.withBodies ? failuresHtml(yield* capturedFailures(flags.source, flags.connection)) : undefined
    const selected = yield* usage(selectionOf(flags.selection, flags.stages, run.summary))
    const view = viewOf(flags.view)
    aboutRun(run.id)
    if (saved.incomplete)
      console.error(`Incomplete: ${flags.source} has no result of the run${run.error ? `: ${run.error}` : ""}.`)
    printResult(run, { view, mode: flags.view.summaryMode })
    const scale = run.summary?.latency_hist?.scale ?? NARROW_SCALE
    if (gate !== undefined && scale < NARROW_SCALE)
      console.log(
        `The histograms of this summary have buckets of ${((2 ** (2 ** -scale) - 1) * 100).toFixed(1)}%: a limit inside a bucket is judged with that error.`,
      )
    const ending = yield* afterCloudRun(run, {
      after: { pinBaseline: false, markdown: flags.markdown, report: flags.html },
      connection: flags.connection,
      gate,
      view,
      selected,
      incomplete: saved.incomplete,
      bodies,
    })
    if (!saved.incomplete) return yield* endWith(ending)
    return yield* endWith({ reason: gate === undefined ? "passed" : "not_measured" })
  }),
).pipe(
  Command.withDescription(
    "Write the outputs of a finished run again: another gate, other percentiles, a few steps of it; no new run",
  ),
)
