// What a command ended with and how it is told: the exit code and, with --json or --fail-on-slo, the last line of
// stdout, `capacitylab.cli/1`. A process runs one command, so its ending is kept here until runCli prints it.
import type { Summary } from "../shared/analysis/summary.js"
import { randomUUID } from "node:crypto"
import { Config, Effect, FileSystem, Option, Result, Schema } from "effect"
import {
  failedConditions,
  verdictFile,
  type VerdictFile,
  type VerdictInput,
  WHOLE_RUN,
} from "../shared/analysis/verdict-file.js"
import { exitCodeOfEnding, PASSED, type Ending } from "./exit-codes.js"
import { junitXml } from "./junit.js"
import type { TimesView } from "../shared/analysis/views/percentile-table.js"
import { type Selected, shownPart } from "../shared/analysis/selection.js"
import { runTables } from "../shared/analysis/tables.js"
import { USD_PER_CREDIT } from "../shared/views/units.js"
import type { Issue } from "./errors.js"
import { eventStream, stdoutSink, type EventStream } from "./events.js"
import { jsonText, writeResultFile, writeTables } from "./result-file.js"

export const CLI_SCHEMA = "capacitylab.cli/1"
const WARNINGS_MAX = 200

/** Why a command failed, closer than `reason`: `code` is stable, `message` is not. */
export type CommandError = Issue & Readonly<{ request_id?: string }>

/** A warning; `place` — the workflow or step the advice of `check` is about. */
type Warning = Issue & Readonly<{ place?: string }>

type Outcome = {
  ending: Ending
  runId?: string
  /** Fields of `data`, the command's own. */
  data?: Record<string, unknown>
  /** The command line up to its flags: `keys create`. */
  command?: string
  warnings: Warning[]
  warningsOmitted: number
  /** `run --events`: the stream this command writes. */
  events?: EventStream
  /** `--fail-on-slo`: the envelope is printed after the text for people. */
  envelope: boolean
  /** The command follows a run, so it ends with a verdict; what was judged is known once the run finished. */
  verdict?: Judged
}

export type Judged = Omit<VerdictInput, "ending" | "exitCode" | "message" | "summary"> &
  Readonly<{
    summary?: VerdictInput["summary"]
    reportUrl?: string | null
    startedAt?: string | null | undefined
    view?: TimesView | undefined
    /** The rows of --csv; the verdict is for the whole run. */
    selected?: Selected | undefined
  }>

const encodeLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const outcome: Outcome = { ending: PASSED, envelope: false, warnings: [], warningsOmitted: 0 }

/** The switches every command takes; read from the arguments, so a command line that does not parse obeys them too. */
const given = (flag: string) => {
  const args = process.argv.slice(2)
  const end = args.indexOf("--")
  return (end === -1 ? args : args.slice(0, end)).includes(flag)
}
export const JSON_FLAG = "json"
export const LEGACY_EXIT_CODES_FLAG = "legacy-exit-codes"
export const EVENTS_FLAG = "events"
export const JSON_STREAM_FLAG = "json-stream"
/** The events go to stdout, so nothing else does. */
const eventsOnStdout = () => !jsonOutput() && (given(`--${JSON_STREAM_FLAG}`) || pathGiven(EVENTS_FLAG) === "-")
export const jsonOutput = () => given(`--${JSON_FLAG}`)

/** Ends a command with this reason (passed when a command does not call it). */
export const endWith = (ending: Ending) =>
  Effect.sync(() => {
    outcome.ending = ending
  })

/** The run the command is about. */
export const aboutRun = (runId: string) => {
  outcome.runId = runId
}

type CommandTree = Readonly<{
  name: string
  subcommands: ReadonlyArray<Readonly<{ commands: ReadonlyArray<CommandTree> }>>
}>

/** Finds the command in the arguments, so a command line that does not parse is named too. */
export function nameCommand(root: CommandTree, args = process.argv.slice(2)): string {
  const names: string[] = []
  let at = root
  for (const arg of args) {
    if (arg.startsWith("-")) continue
    const next = at.subcommands.flatMap(({ commands }) => commands).find(({ name }) => name === arg)
    if (next === undefined) break
    names.push(next.name)
    at = next
  }
  outcome.command = names.length === 0 ? root.name : names.join(" ")
  return outcome.command
}

/** Records a warning for `--json` and returns its text for the caller to print. */
export function warning(code: string, message: string, place?: string): string {
  outcome.events?.emit({ type: "notice", level: "warning", code, message: message.trim() })
  if (outcome.warnings.length < WARNINGS_MAX)
    outcome.warnings.push({ code, message: message.trim(), ...(place === undefined ? {} : { place }) })
  else outcome.warningsOmitted += 1
  return message
}

export const microsOf = (credits: number) => Math.round(credits * USD_PER_CREDIT * 1_000_000)
type RunFacts = Readonly<{
  id: string
  price: number
  refunded?: number | undefined
  report_url: string | null
  finished_at?: string | null | undefined
}>
/** The run and what it cost; a run that is not over has no charge yet. */
export const aboutCloudRun = (run: RunFacts) => {
  aboutRun(run.id)
  addData({
    report_url: run.report_url,
    ...(run.finished_at
      ? {
          charged_micros: microsOf(run.price - (run.refunded ?? 0)),
          currency: "USD",
        }
      : {}),
  })
}

/** Adds fields to `data`. */
export const addData = (fields: Record<string, unknown>) => {
  outcome.data = { ...outcome.data, ...fields }
}

export const printEnvelope = () => {
  outcome.envelope = true
}

/** What the verdict of the followed run is built from (3.1); `{}` while there is no result yet. */
export const judged = (verdict: Judged) => {
  outcome.verdict = verdict
}

export const VERDICT_FLAG = "verdict"
export const JUNIT_FLAG = "junit"
export const CSV_FLAG = "csv"
export const DOTENV_FLAG = "dotenv"
const SUMMARY_FLAG = "summary"
/** The value of `--verdict`, `--junit` or `--csv` from the arguments: a command line that does not parse writes the file too. */
function pathGiven(flag: string): string | undefined {
  const args = process.argv.slice(2)
  const at = args.findIndex((arg) => arg === `--${flag}` || arg.startsWith(`--${flag}=`))
  if (at === -1) return undefined
  const path = args[at]!.includes("=") ? args[at]!.slice(args[at]!.indexOf("=") + 1) : args[at + 1]
  return path === undefined || path === "" || path.startsWith("--") ? undefined : path
}

/** What the next steps of a CI job read about the run. */
const jobOutputs = (
  verdict: VerdictFile,
  summary: Summary | null | undefined,
  reportUrl: string | null | undefined,
) => ({
  outcome: verdict.outcome,
  exit_code: String(verdict.exit_code),
  reason: verdict.reason,
  run_id: verdict.run_id ?? "",
  report_url: reportUrl ?? "",
  failed_conditions: failedConditions(verdict).join("\n"),
  p95_ms: summary ? String(summary.latency_ms.p95) : "",
  error_ratio: summary ? String(summary.failed_rate) : "",
  summary_path: (summary && pathGiven(SUMMARY_FLAG)) || "",
})

/** GitLab's dotenv: a value is one line, so a line break in a condition's name becomes a space. */
const dotenvText = (outputs: Readonly<Record<string, string>>): string =>
  Object.entries(outputs)
    .map(([name, value]) => `LOAD_${name.toUpperCase()}=${value.replaceAll("\n", "; ").replaceAll("\r", " ")}\n`)
    .join("")

/** The outputs of a GitHub Actions step. The delimiter is random: a name with line breaks cannot add an output. */
const githubOutputs = (outputs: Readonly<Record<string, string>>): string =>
  Object.entries(outputs)
    .map(([name, value]) => {
      const delimiter = `capacitylab_${randomUUID()}`
      return `${name}<<${delimiter}\n${value}\n${delimiter}\n`
    })
    .join("")

/** Writes the verdict where it was asked for; a file that cannot be written is a warning. */
const deliverVerdict = Effect.fnUntraced(function* (verdict: VerdictFile) {
  const path = pathGiven(VERDICT_FLAG)
  const junit = pathGiven(JUNIT_FLAG)
  const { summary, startedAt, view, selected } = outcome.verdict ?? {}
  if (junit !== undefined) {
    const seconds = new Map((summary?.stages ?? []).map((stage) => [stage.id, stage.duration_s]))
    if (summary) seconds.set(WHOLE_RUN, summary.duration_s)
    yield* writeResultFile(junit, junitXml(verdict, seconds))
  }
  const csv = pathGiven(CSV_FLAG)
  if (csv !== undefined) {
    if (summary)
      yield* writeTables(
        csv,
        runTables(shownPart(summary, selected), verdict, {
          ...(startedAt ? { startedAt: Date.parse(startedAt) } : {}),
          ...(view === undefined ? {} : { percentiles: view.percentiles }),
        }),
      )
    else console.error(`  no tables in ${csv}: the run has no summary`)
  }
  if (path !== undefined) yield* writeResultFile(path, `${yield* jsonText(verdict)}\n`)
  const outputs = jobOutputs(verdict, summary, outcome.verdict?.reportUrl)
  const dotenv = pathGiven(DOTENV_FLAG)
  if (dotenv !== undefined) yield* writeResultFile(dotenv, dotenvText(outputs))
  const output = yield* Config.String("GITHUB_OUTPUT").pipe(Config.option, Effect.orElseSucceed(Option.none))
  if (Option.isNone(output) || output.value === "") return
  const fs = yield* FileSystem.FileSystem
  const wrote = yield* Effect.result(fs.writeFileString(output.value, githubOutputs(outputs), { flag: "a" }))
  if (Result.isFailure(wrote))
    console.error(
      `  warning: ${warning("file_not_written", `could not write GITHUB_OUTPUT (${wrote.failure.message})`)}`,
    )
})

/** With --json or --events - stdout holds JSON alone: what a command prints for people goes to stderr. */
export function redirectText(): void {
  if (eventsOnStdout()) outcome.events = eventStream(stdoutSink())
  if (jsonOutput() || eventsOnStdout()) console.log = console.error
}

/** The stream of this command: on stdout since the start, or in the file a command opened. */
export const events = () => outcome.events
export const streamEvents = (stream: EventStream) => {
  outcome.events = stream
}

/**
 * Writes to stdout and waits for it: the CLI ends with process.exit, which drops what a pipe has not taken yet (#778).
 * A reader that closed the pipe early (`| head`) is not an error of the CLI.
 */
export const writeStdout = (text: string) =>
  Effect.callback<void>((resume) => {
    const done = () => resume(Effect.void)
    process.stdout.once("error", done)
    process.stdout.write(text, done)
  })

export const processExitCode = (ending: Ending) => exitCodeOfEnding(ending, given(`--${LEGACY_EXIT_CODES_FLAG}`))

/**
 * The end of the process: `failure` replaces what the command set. Writes the verdict and prints the envelope when
 * they are asked for; the code, the file and the envelope come from one ending.
 */
export const finishOutput = (
  failure: Readonly<{ ending: Ending; message?: string; error?: CommandError }> | undefined,
): Effect.Effect<number, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const ending = failure?.ending ?? outcome.ending
    const code = processExitCode(ending)
    if (
      [VERDICT_FLAG, JUNIT_FLAG, CSV_FLAG, DOTENV_FLAG].some((flag) => pathGiven(flag) !== undefined) ||
      outcome.verdict !== undefined
    ) {
      const {
        reportUrl: _url,
        startedAt: _start,
        view: _view,
        selected: _selected,
        summary,
        ...input
      } = outcome.verdict ?? {}
      const verdict = verdictFile({
        ...(outcome.runId === undefined ? {} : { runId: outcome.runId }),
        ...input,
        summary: summary ?? null,
        ending,
        exitCode: code,
        ...(failure?.message === undefined ? {} : { message: failure.message }),
      })
      yield* deliverVerdict(verdict)
      addData({ verdict })
    }
    const { events: stream } = outcome
    if (stream === undefined && !outcome.envelope && !jsonOutput()) return code
    const envelope = {
      schema: CLI_SCHEMA,
      command: outcome.command,
      ...(outcome.runId === undefined ? {} : { run_id: outcome.runId }),
      reason: ending.reason,
      exit_code: code,
      ...(failure?.error === undefined ? {} : { error: failure.error }),
      warnings: outcome.warnings,
      ...(outcome.warningsOmitted === 0 ? {} : { warnings_omitted: outcome.warningsOmitted }),
      ...(outcome.data === undefined ? {} : { data: outcome.data }),
    }
    if (stream !== undefined)
      yield* Effect.promise(() =>
        stream.finish(
          envelope,
          outcome.verdict?.summary ?? undefined,
          outcome.data?.["verdict"] as VerdictFile | undefined,
        ),
      )
    if (eventsOnStdout() || (!outcome.envelope && !jsonOutput())) return code
    yield* writeStdout(`${yield* encodeLine(envelope).pipe(Effect.orDie)}\n`)
    return code
  })
