// The commands on runs that already exist: status, stop and runs.
import { Clock, Effect, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { type CloudRunnerError, UsageError } from "../errors.js"
import type { GateOptions } from "../gate.js"
import { renderRunHtmlReport } from "../report.js"
import { jsonText, writeResultFile } from "../result-file.js"
import { summaryFileOf } from "../saved-run.js"
import { ARMED_STALE_S } from "../../shared/armed.js"
import { PASSED } from "../exit-codes.js"
import { aboutCloudRun, aboutRun, addData, endWith, judged, printEnvelope, warning } from "../output.js"
import { RunOutcome } from "../../shared/analysis/verdict-file.js"
import { instantOf } from "../../shared/requests.js"
import { parseDurationSeconds } from "../duration.js"
import { parseTags } from "../tags.js"
import {
  effectiveGate,
  gateFlags,
  graceFlag,
  gateRequested,
  optional,
  repeated,
  text,
  toggle,
  usage,
  verdictFlags,
  verdictRequested,
  type SummaryMode,
  viewFlags,
  viewOf,
} from "../run-options.js"
import {
  followRetryPolicy,
  getCloudRun,
  getRunJournal,
  getRunLog,
  isTerminal,
  deleteCloudRun,
  describeListedRun,
  listCloudRuns,
  cloudTrends,
  requestCloudSchedule,
  startCloudRun,
  stopCloudRun,
  graceIgnored,
  stopWaitMs,
  transientRetry,
  waitCloudRun,
} from "../cloud-runner.js"
import {
  connectionFlags,
  type ConnectionFlags,
  connect,
  afterRunFlags,
  type AfterRunFlags,
  summaryFlag,
  runIdArgument,
} from "./flags.js"
import { selectedOrAll, selectionFlags, type SelectionFlags } from "./selection.js"
import { parseStageRange, stageSelectionLines } from "../../shared/analysis/stage-selection.js"
import { liveFailureLines } from "../../shared/analysis/progress.js"
import {
  printLiveFailures,
  printSchedule,
  printStatusNextStep,
  printCloudStatus,
  printCloudWarning,
  printCloudRun,
} from "./print.js"
import type { TimesView } from "../../shared/analysis/views/percentile-table.js"
import { afterCloudRun, followProgram, tapeOf } from "./run.js"
import { liveFlags, type LiveFlags, withLive } from "../live-view.js"
import { TrendMetric, trendLines } from "../../shared/analysis/trend.js"

/** How long `status --wait` sleeps between looks at a scheduled run: until its start, within these bounds. */
const SCHEDULE_WAIT_MIN_MS = 5_000
const SCHEDULE_WAIT_MAX_MS = 60_000
/** The most steps `stop` walks along a program's next_schedule_id chain. */
const MAX_PROGRAM_STEPS = 10
/** The most runs `runs --limit` lists. */
const MAX_RUNS_LISTED = 100

/** A cancel of a schedule that already started is answered `schedule_started`: look at it instead. */
const scheduleStarted = (error: CloudRunnerError) => error.code === "schedule_started"

/** How long `status --wait` sleeps before the next look at a scheduled run; an unreadable start_at waits the longest. */
export function scheduleWaitMs(startAt: string, now: number): number {
  const untilStart = Date.parse(startAt) - now
  return Number.isNaN(untilStart)
    ? SCHEDULE_WAIT_MAX_MS
    : Math.min(SCHEDULE_WAIT_MAX_MS, Math.max(SCHEDULE_WAIT_MIN_MS, untilStart))
}

/** status and stop of a run or a scheduled run (sch_...). */
const statusOrStop = Effect.fnUntraced(function* (
  command: "status" | "stop",
  id: string,
  connection: ConnectionFlags,
  graceS?: number,
  follow?: {
    wait: boolean
    summary: string | undefined
    after: AfterRunFlags
    afterRun: boolean
    csv: boolean
    view: TimesView | undefined
    mode: SummaryMode | undefined
    selection: SelectionFlags
    live: LiveFlags
    gate: GateOptions | undefined
    stages: readonly [from: number, to: number] | undefined
    log: boolean
    journal: string | undefined
  },
) {
  const wait = follow?.wait === true
  let runId = id
  // A scheduled run (sch_...): before its start, stop cancels it and status shows when it starts.
  if (id.startsWith("sch_")) {
    const scheduleConnection = { scheduleId: id, ...(yield* connect(connection)) }
    // A schedule that already started cannot be cancelled: stop its run instead. In a program the
    // current step is the last one of the chain (next_schedule_id): stopping it ends the program.
    let schedule = yield* requestCloudSchedule({
      ...scheduleConnection,
      action: command === "stop" ? "cancel" : "get",
    }).pipe(Effect.catchIf(scheduleStarted, () => requestCloudSchedule({ ...scheduleConnection, action: "get" })))
    if (command === "stop") {
      for (let i = 0; i < MAX_PROGRAM_STEPS && schedule.next_schedule_id; i++) {
        schedule = yield* requestCloudSchedule({
          ...scheduleConnection,
          scheduleId: schedule.next_schedule_id,
          action: "get",
        })
      }
      // The current step: a cancel before its start removes it; after its start it drops the steps
      // that would follow (the server answers schedule_started), and the run is stopped below.
      if (
        schedule.id !== id &&
        (schedule.status === "scheduled" || schedule.status === "launching" || schedule.status === "started")
      ) {
        const current = schedule.id
        schedule = yield* requestCloudSchedule({ ...scheduleConnection, scheduleId: current, action: "cancel" }).pipe(
          Effect.catchIf(scheduleStarted, () =>
            requestCloudSchedule({ ...scheduleConnection, scheduleId: current, action: "get" }),
          ),
        )
      }
      if (schedule.status === "launching" && schedule.run_id === null) {
        printSchedule(schedule)
        addData({ schedule })
        // The service took the cancel in the middle of the launch and stops the run itself (#775).
        if (schedule.error?.code === "cancel_requested") return
        console.error(`The run is starting right now: repeat capacitylab-load stop ${id} in a few seconds.`)
        return yield* endWith({ reason: "no_result" })
      }
    }
    if (command === "status" && wait) {
      // A schedule may start up to 7 days ahead: a network drop or a 5xx meanwhile is retried, not the end.
      const retry = transientRetry(followRetryPolicy({ onWarning: printCloudWarning }))
      while (schedule.status === "scheduled" || schedule.status === "launching") {
        printSchedule(schedule)
        yield* Effect.sleep(scheduleWaitMs(schedule.start_at, yield* Clock.currentTimeMillis))
        schedule = yield* requestCloudSchedule({ ...scheduleConnection, action: "get" }).pipe(Effect.retry(retry))
      }
      // A program (search → confirm → soak): follow every step through next_schedule_id and sum it up.
      if (schedule.step !== undefined) {
        if (follow?.afterRun) {
          return yield* new UsageError({
            message:
              "--gate, --pin-baseline, --markdown, --verdict and --junit apply to one run: use them with status <run-id> --wait of the program's step.",
          })
        }
        return yield* endWith(yield* followProgram(schedule, yield* connect(connection), follow?.live))
      }
    }
    printSchedule(schedule)
    addData({ schedule })
    if (schedule.run_id === null) {
      // --wait came for a result: a schedule that ended without a run has none (#774).
      if (command === "status" && wait) console.error("The run never started: there is no result.")
      return yield* endWith(
        (command === "status" && wait) || schedule.status === "failed" ? { reason: "schedule_failed" } : PASSED,
      )
    }
    runId = schedule.run_id
  }
  aboutRun(runId)
  const ref = { runId, ...(yield* connect(connection)) }
  if (command === "stop") {
    if (graceS !== undefined && graceS > 0)
      console.error(`Stopping: no new iterations, up to ${graceS}s for the started ones, then the summary.`)
    const stopped = yield* stopCloudRun({ ...ref, graceS, onWarning: printCloudWarning })
    printCloudStatus(stopped)
    aboutCloudRun(stopped)
    addData({ status: stopped.status })
    if (!isTerminal(stopped.status)) {
      console.error(
        `Stop requested, but the run is still ${stopped.status} after ${stopWaitMs(graceS) / 1000} s; check it later: capacitylab-load status ${stopped.id}`,
      )
      return yield* endWith({ reason: "no_result" })
    }
    const ignored = graceIgnored(stopped, graceS)
    if (ignored !== undefined) printCloudWarning(warning("grace_ignored", ignored))
    printCloudRun(stopped)
    return
  }
  if (follow !== undefined && wait) {
    // Ctrl+C here only stops following; the run keeps going on the server.
    const waited = yield* withLive(follow.live, undefined, ({ update }) =>
      waitCloudRun({
        ...ref,
        ...(follow.live.quiet ? {} : { onStatus: printCloudStatus, onWarning: printCloudWarning }),
        onProgress: update,
      }),
    )
    printCloudRun(waited.run, { view: follow.view, mode: follow.mode })
    if (follow.mode !== "off") printStatusNextStep(waited.run)
    return yield* endWith(
      yield* afterCloudRun(waited.run, {
        after: follow.after,
        connection,
        gate: follow.gate,
        summaryPath: follow.summary,
        view: follow.view,
        selected: selectedOrAll(follow.selection, waited.run.summary),
      }),
    )
  }
  if (follow?.log === true || follow?.journal !== undefined) {
    if (follow.journal !== undefined) {
      const journal = yield* getRunJournal(ref)
      const written = yield* writeResultFile(follow.journal, `${yield* jsonText(journal)}\n`)
      if (written) addData({ journal: follow.journal })
    }
    if (follow.log) {
      const log = yield* getRunLog(ref)
      addData({ log })
      if (log === "") console.log("Nothing is recorded for this run.")
      else process.stdout.write(log)
    }
    return
  }
  const state = yield* getCloudRun(ref)
  aboutCloudRun(state)
  addData({ status: state.status })
  printCloudStatus(state)
  if (follow?.stages !== undefined) {
    if (state.summary === null) {
      console.error(isTerminal(state.status) ? "The run has no summary." : "The run is not over: no summary yet.")
      return yield* endWith({ reason: "no_result" })
    }
    for (const line of stageSelectionLines(state.summary, follow.stages)) console.log(line)
    return
  }
  if (isTerminal(state.status)) {
    printCloudRun(state, { view: follow?.view, mode: follow?.mode })
    if (follow?.mode !== "off") printStatusNextStep(state)
    const selected = follow && selectedOrAll(follow.selection, state.summary)
    if (follow?.csv === true)
      judged({
        summary: state.summary,
        reportUrl: state.report_url,
        startedAt: state.started_at,
        view: follow.view,
        selected,
        ...(state.target?.stop_conditions && { conditions: state.target.stop_conditions.conditions }),
      })
    if (follow?.summary !== undefined && state.summary !== null)
      yield* writeResultFile(follow.summary, `${yield* jsonText(summaryFileOf(state))}\n`)
    const reportPath = follow?.after.report
    if (reportPath)
      yield* writeResultFile(
        reportPath,
        renderRunHtmlReport(state, { view: follow.view, selected, journal: yield* tapeOf(runId, connection) }),
        `HTML report written to ${reportPath}`,
      )
  } else {
    printLiveFailures(liveFailureLines(state.failures))
    if (state.report_url) console.log(`Report: ${state.report_url}`)
  }
})
export const status = Command.make(
  "status",
  {
    id: runIdArgument,
    wait: toggle("wait", "Poll until the run finishes, then print the summary and report"),
    summary: summaryFlag,
    verdict: verdictFlags,
    view: viewFlags,
    selection: selectionFlags,
    live: liveFlags,
    stages: text(
      "stages",
      "<from-to>",
      "Print only the stages of a finished run whose target rate is in this range, added up: 50-100",
    ),
    log: toggle(
      "log",
      "Print what happened to the run, by the second and the machine, with the engines' own log lines",
    ),
    journal: text("journal", "<path.json>", "Write the events of the run to this file, capacitylab.run-events/1"),
    gate: gateFlags,
    after: afterRunFlags,
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({
    id,
    wait,
    summary,
    stages,
    verdict,
    view,
    selection,
    live,
    log,
    journal,
    gate: gateGiven,
    after,
    connection,
  }) {
    if (gateGiven.failOnSlo) printEnvelope()
    if (wait) judged({})
    const afterRun =
      gateRequested(gateGiven) || after.pinBaseline || after.markdown !== undefined || verdictRequested(verdict)
    if (afterRun && !wait) {
      return yield* new UsageError({
        message:
          "--gate, --gate-errors, --gate-p95, --fail-on-slo, --pin-baseline, --markdown, --verdict and --junit work with status only together with --wait.",
      })
    }
    const range = stages === undefined ? undefined : parseStageRange(stages)
    if (stages !== undefined && (range === undefined || wait))
      return yield* new UsageError({
        message: "--stages takes the target rates of a finished run, such as 50-100, and no --wait.",
      })
    if ((log || journal !== undefined) && wait)
      return yield* new UsageError({
        message: "--log and --journal show what is recorded by now: use them without --wait.",
      })
    const gate = yield* usage(effectiveGate(gateGiven))
    return yield* statusOrStop("status", id, connection, undefined, {
      wait,
      summary,
      after,
      afterRun,
      gate,
      csv: verdict.csv !== undefined,
      stages: range,
      view: viewOf(view),
      mode: view.summaryMode,
      selection,
      live,
      log,
      journal,
    })
  }),
).pipe(Command.withDescription("Show a CapacityLab Cloud run; --wait follows it to the end and prints the summary"))
export const stop = Command.make(
  "stop",
  {
    id: runIdArgument,
    grace: graceFlag(
      "grace",
      "How long the iterations already started may run, 0s to 120s (default 2s): no new ones start, the unfinished are cut and are not errors of the target. Repeated with less, it ends sooner; with more, nothing changes",
    ),
    now: toggle("now", "The same as --grace 0s"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ id, grace, now, connection }) {
    if (now && grace !== undefined) return yield* new UsageError({ message: "--now is --grace 0s: give one of them." })
    return yield* statusOrStop("stop", id, connection, now ? 0 : grace)
  }),
).pipe(Command.withDescription("Stop a CapacityLab Cloud run and its generator machine, or cancel a scheduled run"))
/** `run --armed` got the machines ready: start the load on all of them at once. */
export const start = Command.make(
  "start",
  { id: runIdArgument, connection: connectionFlags },
  Effect.fnUntraced(function* ({ id, connection }) {
    const ref = { ...(yield* connect(connection)), runId: id }
    const before = yield* getCloudRun(ref)
    const { starts_at } = yield* startCloudRun(ref)
    addData({ starts_at })
    const waitS = before.target?.armed?.max_wait_s
    // Setup кончился тогда, когда началось ожидание.
    const waited =
      before.armed_until === undefined || waitS === undefined
        ? 0
        : (Date.parse(starts_at) - Date.parse(before.armed_until)) / 1000 + waitS
    if (waited > ARMED_STALE_S)
      printCloudWarning(
        warning(
          "armed_stale",
          `the setup ended ${Math.round(waited / 60)} min before the start: tokens it took may have expired`,
        ),
      )
    console.log(`Run ${id}: the load starts at ${starts_at}`)
  }),
).pipe(Command.withDescription("Start the load of a run launched with --armed: all its machines at one moment"))
/** `7d` ago, or a time as it was given. */
const momentOf = (flag: string, value: string | undefined, now: number): Result.Result<string | undefined, string> => {
  if (value === undefined) return Result.succeed(undefined)
  const days = /^(\d{1,4})d$/u.exec(value)
  const seconds = days === null ? parseDurationSeconds(value) : Result.succeed(Number(days[1]) * 86_400)
  if (Result.isSuccess(seconds)) return Result.succeed(new Date(now - seconds.success * 1000).toISOString())
  return instantOf(value) === undefined
    ? Result.fail(`--${flag} ${value}: how long ago (7d, 12h, 30m) or a time such as 2026-12-20T02:00:00Z.`)
    : Result.succeed(value)
}

const removeRun = Command.make(
  "delete",
  { id: runIdArgument, connection: connectionFlags },
  Effect.fnUntraced(function* ({ id, connection }) {
    yield* deleteCloudRun({ ...(yield* connect(connection)), runId: id })
    addData({ deleted: id })
    console.log(`Run ${id} is deleted with its results and its public link; its charge stays in the journal`)
  }),
).pipe(Command.withDescription("Delete a finished run for good: its summary, note, marks and public link"))

export const runs = Command.make(
  "runs",
  {
    since: text("since", "<time>", "Created since then: 7d, 12h, or a time with a time zone"),
    until: text("until", "<time>", "Created before then"),
    host: text("host", "<host>", "Runs against this host"),
    profile: text("profile", "<name>", "Runs of this profile"),
    outcome: text("outcome", "<outcome>", `One of ${RunOutcome.literals.join(", ")}`),
    key: text("key", "<label|id>", "Runs started with this access key"),
    q: text("q", "<text>", "Runs whose name or title has this text"),
    cursor: text("cursor", "<cursor>", "The next page, as the previous one printed it"),
    tag: repeated("tag", "<t>", "Keep the runs carrying every given tag; repeatable"),
    limit: optional(
      Flag.Int("limit").pipe(
        Flag.withMetavar("<n>"),
        Flag.withDescription(`How many runs (default 20, up to ${MAX_RUNS_LISTED})`),
        Flag.filter(
          (limit) => limit >= 1 && limit <= MAX_RUNS_LISTED,
          () => `a whole number from 1 to ${MAX_RUNS_LISTED}`,
        ),
      ),
    ),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ tag, limit, connection, since, until, ...given }) {
    const tags = yield* usage(parseTags(tag))
    const now = yield* Clock.currentTimeMillis
    const times = {
      since: yield* usage(momentOf("since", since, now)),
      until: yield* usage(momentOf("until", until, now)),
    }
    const filters = Object.fromEntries(
      Object.entries({ ...given, ...times }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    )
    const { runs: listed, next } = yield* listCloudRuns({
      ...(yield* connect(connection)),
      tags,
      ...(limit === undefined ? {} : { limit }),
      filters,
    })
    addData({ runs: listed, next_cursor: next })
    if (listed.length === 0) {
      console.log(
        Object.keys(filters).length > 0
          ? "No runs match."
          : tags.length > 0
            ? `No runs carry ${tags.join(" + ")}.`
            : "No runs yet.",
      )
      return
    }
    for (const item of listed) console.log(describeListedRun(item))
    if (next !== null) console.log(`More: the same command with --cursor ${next}`)
  }),
).pipe(Command.withDescription("List this key's cloud runs, newest first"), Command.withSubcommands([removeRun]))

export const trends = Command.make(
  "trends",
  {
    tag: repeated("tag", "<t>", "Keep the runs carrying every given tag; repeatable"),
    host: text("host", "<host>", "Runs against this host"),
    profile: text("profile", "<name>", "Runs of this profile (default: that of the latest run)"),
    metric: optional(
      Flag.Literals("metric", TrendMetric.literals).pipe(
        Flag.withDescription("The figure (default p95); limit is the largest load the target held"),
      ),
    ),
    step: text("step", "<name>", "The figure of one step instead of the whole run"),
    limit: optional(
      Flag.Int("limit").pipe(Flag.withMetavar("<n>"), Flag.withDescription("The last n runs, 1 to 100 (default 100)")),
    ),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ tag, limit, connection, ...given }) {
    const tags = yield* usage(parseTags(tag))
    const filters = Object.fromEntries(
      Object.entries({ ...given, limit: limit === undefined ? undefined : String(limit) }).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
    const trend = yield* cloudTrends({ ...(yield* connect(connection)), tags, filters })
    addData(trend)
    for (const line of trendLines(trend)) console.log(line)
  }),
).pipe(
  Command.withDescription(
    "Show one figure over the runs of the same host, scenario and profile, and since which run it is different",
  ),
)
