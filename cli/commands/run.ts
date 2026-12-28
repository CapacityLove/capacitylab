// The run command: compile a LOAD/ folder, start it in the cloud and follow it.
import { targetUrls } from "../../shared/target-urls.js"
import { secretDataOf } from "../secret-data.js"
import { DEMO_ORIGIN } from "../../shared/demo.js"
import { noisyDemo } from "../demo.js"
import { resolve } from "node:path"
import { isSelection, type Selected, selectRows } from "../../shared/analysis/selection.js"
import { summaryFileOf } from "../saved-run.js"
import { readNote } from "./note.js"
import { RUN_NAME_MAX, RUN_NOTE_MAX } from "../../shared/analysis/note.js"
import { patternsOf, selectedOrAll, selectionFlags } from "./selection.js"
import { Effect, Option, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.js"
import { compileExecutionSpec, type CompileSpecOptions, isEngineRefusal, searchStopConditions } from "../spec.js"
import type { StopConditions } from "../stop.js"
import { type Ending, PASSED } from "../exit-codes.js"
import { eventStream, fileSink } from "../events.js"
import {
  aboutCloudRun,
  addData,
  endWith,
  events,
  EVENTS_FLAG,
  JSON_STREAM_FLAG,
  jsonOutput,
  judged,
  microsOf,
  printEnvelope,
  streamEvents,
  warning,
} from "../output.js"
import { heldEveryStage, nextStep, rerunCommand } from "../next-step.js"
import { runHeld } from "../../shared/analysis/run-flaw.js"
import { detectSoakDrift, stoppedText } from "../../shared/analysis/stages.js"
import { runEnding } from "../../shared/analysis/ending.js"
import type { TimesView } from "../../shared/analysis/views/percentile-table.js"
import { evaluateGate, printWarned, renderMarkdown, type GateOptions } from "../gate.js"
import { renderRunHtmlReport } from "../report.js"
import { debugOutputFlags, debugOutputsOf, endingWith, writeDebugOutputs } from "../debug-outputs.js"
import { debugView, journalLine } from "../debug-view.js"
import { CLOUD_ENGINE, type EngineId } from "../../shared/requirements.js"
import { jsonText, writePrivateFile, writeResultFile } from "../result-file.js"
import { parseTags } from "../tags.js"
import {
  MACHINES_AND_REGIONS,
  parseMachines,
  parseMachineSize,
  parseRegion,
  parseRegions,
  REGION_MISSING,
} from "../region.js"
import { machinesLine, quoteOf } from "../machines.js"
import { parseAt } from "../schedule.js"
import { parseCredits } from "../price.js"
import { ARMED_WAIT_MAX_S, withArmed } from "../../shared/armed.js"
import { PLAN_DIGEST_PATTERN } from "../../shared/plan-digest.js"
import { telemetryFromEnv } from "../telemetry.js"
import {
  allowCommandsFlag,
  compileFlags,
  dataFlag,
  debugFile,
  debugFileOf,
  setupFlagNames,
  setupFlags,
  maxWaitFlag,
  stopGraceFlag,
  duration,
  durationOr,
  effectiveGate,
  gateFlags,
  gateRequested,
  overridesOf,
  parsed,
  secretDataFlag,
  secretSources,
  printGate,
  repeated,
  text,
  toggle,
  usage,
  verdictFlags,
  verdictRequested,
  viewFlags,
  viewOf,
} from "../run-options.js"
import {
  apiUrlOf,
  cloudMe,
  followRetryPolicy,
  getCloudDebug,
  getRunJournal,
  pinCloudBaseline,
  requestCloudSchedule,
  type CloudSchedule,
  graceIgnored,
  runLoadInCloud,
  startCloudRun,
  transientRetry,
  waitCloudRun,
  type CloudRunState,
  type FetchLike,
} from "../cloud-runner.js"
import {
  connectionFlags,
  type ConnectionFlags,
  connect,
  afterRunFlags,
  type AfterRunFlags,
  summaryFlag,
  loadDir,
} from "./flags.js"
import {
  printProgramSummary,
  printRunHeader,
  printSchedule,
  printStatusNextStep,
  printCloudStatus,
  printCloudWarning,
  printCloudRun,
} from "./print.js"
import { confirmEnvironment } from "../environments.js"
import { compiledPlan, planFlagsRefusal, readPlan, withTelemetry } from "../ready-plan.js"
import { compileFolder, printRunWarnings, readFolder } from "./folder.js"
import { cliEnv } from "../env.js"
import { liveFlags, type LiveFlags, livePlanOf, withLive } from "../live-view.js"
import { buildOf, clientInfoOf, settingsOf } from "../passport.js"

/** How often a followed program asks for its current schedule step. */
const SCHEDULE_POLL_MS = 15_000
/** `--program` defaults: the share of the limit found to confirm at, and how long confirm and soak run. */
const DEFAULT_CONFIRM_RATIO = 0.7
const DEFAULT_CONFIRM_DURATION_SECONDS = 20 * 60
const DEFAULT_SOAK_DURATION_SECONDS = 60 * 60
/** How many polls a finished step gets to hand its rate on to the next one (the server does it within a couple of cron minutes). */
const SCHEDULE_HANDOFF_POLLS = 20

/**
 * After a cloud run finished (run or status --wait): the summary file, the gate, the Markdown summary and pinning
 * the baseline. Returns how the run ended (cli/gate.ts runEnding). Pins only a run that finished and passed the gate.
 * A result file that cannot be written is a warning: it does not change the exit code.
 * `slo` — the document's SLO: --fail-on-slo judges by it when the run has no stop conditions.
 */
export const afterCloudRun = Effect.fnUntraced(function* (
  run: CloudRunState,
  options: Readonly<{
    after: AfterRunFlags
    connection: ConnectionFlags
    gate: GateOptions | undefined
    summaryPath?: string | undefined
    slo?: StopConditions | undefined
    view?: TimesView | undefined
    selected?: Selected | undefined
    incomplete?: boolean
    /** `report --with-bodies`: goes to the HTML file and nowhere else. */
    bodies?: string | undefined
  }>,
) {
  const { after, connection, gate, summaryPath, slo, view, selected, incomplete = false } = options
  if (summaryPath && run.summary !== null) {
    const summaryJson = yield* jsonText(summaryFileOf(run))
    yield* writeResultFile(summaryPath, `${summaryJson}\n`)
  }
  const conditions = run.target?.stop_conditions?.conditions ?? (gate?.sloOnly === true ? slo?.conditions : undefined)
  const result =
    gate !== undefined && run.summary !== null
      ? evaluateGate(run.summary, gate, conditions, run.target?.apdex)
      : undefined
  printWarned(run.summary, conditions, (yield* cliEnv).GITHUB_ACTIONS === "true")
  if (result !== undefined) printGate(result)
  aboutCloudRun(run)
  judged({
    runId: run.id,
    summary: run.summary,
    reportUrl: run.report_url,
    startedAt: run.started_at,
    view,
    selected,
    source: run.target?.stop_conditions === undefined ? "slo" : "stop",
    ...(conditions === undefined ? {} : { conditions }),
    ...(gate === undefined || gate.sloOnly === true ? {} : { errorLimit: false }),
    ...(result === undefined ? {} : { gate: result.rules }),
  })
  const markdownPath = after.markdown
  if (markdownPath)
    yield* writeResultFile(
      markdownPath,
      renderMarkdown(run, result, gate, false, view, selected),
      `Markdown summary written to ${markdownPath}`,
    )
  const reportPath = after.report
  if (reportPath)
    yield* writeResultFile(
      reportPath,
      renderRunHtmlReport(run, {
        view,
        selected,
        incomplete,
        tail: options.bodies,
        journal: yield* tapeOf(run.id, connection),
      }),
      `HTML report written to ${reportPath}`,
    )
  const ended = runEnding(run, result)
  // A gate with nothing to judge is not a pass (#774).
  const ungated = gate !== undefined && run.summary === null && ended.reason === "passed"
  if (ungated) console.error("Gate: the run has no summary, so there is nothing to judge.")
  const ending: Ending = ungated ? { reason: "no_result" } : ended
  if (after.pinBaseline) {
    if (ending.reason === "passed") {
      // A pin that fails does not fail a release that passed: say so and keep the exit code.
      const pinned = yield* Effect.result(pinCloudBaseline({ runId: run.id, ...(yield* connect(connection)) }))
      if (Result.isSuccess(pinned))
        console.log(`Pinned run ${pinned.success.run_id} as the baseline for ${pinned.success.target}`)
      else
        console.error(
          `  warning: ${warning("baseline_not_pinned", `the run passed but was not pinned as the baseline (${pinned.failure.message}); pin it later: capacitylab-load baseline ${run.id}`)}`,
        )
    } else {
      console.log("Baseline not pinned: the run did not finish or failed the gate")
    }
  }
  return ending
})
/** The events for a report: one without them is still a report, and a service older than the journal has none. */
export const tapeOf = (runId: string, connection: ConnectionFlags) =>
  Effect.flatMap(connect(connection), (to) => getRunJournal({ ...to, runId })).pipe(
    Effect.orElseSucceed(() => undefined),
  )
/** The key's rate ceiling for one run from `me`; undefined when `me` does not answer. */
const keyRateCeiling = (connection: ConnectionFlags) =>
  Effect.flatMap(connect(connection), cloudMe).pipe(
    Effect.map((me): number | undefined => me.single_run_max_rps),
    Effect.orElseSucceed(() => undefined),
  )
/** The engine that runs this key's load: the service's default unless the operator chose another for the key. */
const keyEngine = (connection: ConnectionFlags) =>
  Effect.flatMap(connect(connection), cloudMe).pipe(
    Effect.map((me): EngineId => me.engine ?? CLOUD_ENGINE),
    Effect.orElseSucceed((): EngineId => CLOUD_ENGINE),
  )
/** A folder the default engine cannot run is compiled again for the key's own engine, if it has one. */
const compileForKey = Effect.fnUntraced(function* (
  folder: Parameters<typeof compileFolder>[0],
  flags: Parameters<typeof compileFolder>[1],
  connection: ConnectionFlags,
) {
  const compiled = yield* Effect.result(compileFolder(folder, flags))
  // The other engine also reports a load written in requests as it was written.
  if (Result.isSuccess(compiled) && compiled.success.options.requestAverages !== undefined) {
    const engine = yield* keyEngine(connection)
    return engine === CLOUD_ENGINE ? compiled.success : yield* compileFolder(folder, flags, engine)
  }
  if (
    Result.isSuccess(compiled) ||
    compiled.failure._tag !== "CompileSpecError" ||
    !isEngineRefusal(compiled.failure.message)
  )
    return yield* Effect.fromResult(compiled)
  const engine = yield* keyEngine(connection)
  return engine === CLOUD_ENGINE ? yield* Effect.fail(compiled.failure) : yield* compileFolder(folder, flags, engine)
})
/** The default region of a key with static egress from `me`: the region, undefined for any other key, or why `me` did not answer. */
const keyStaticEgressRegion = (connection: ConnectionFlags) =>
  Effect.flatMap(connect(connection), cloudMe).pipe(
    Effect.map((me): string | undefined | { readonly failed: string } =>
      me.static_egress ? me.static_egress_regions?.[0] : undefined,
    ),
    Effect.catch((error) => Effect.succeed({ failed: error.message })),
  )
/**
 * Follow a program (search → confirm → soak) step by step through next_schedule_id. A program runs for hours:
 * a network drop or a 5xx while following it is retried like polling a run (transientRetry).
 */
export const followProgram = Effect.fnUntraced(function* (
  first: CloudSchedule,
  connection: Readonly<{ apiUrl: string | undefined; apiKey: string | undefined; fetchImpl?: FetchLike }>,
  live: LiveFlags = { quiet: false, noColor: false },
) {
  const retry = transientRetry(followRetryPolicy({ onWarning: printCloudWarning }))
  const getSchedule = (scheduleId: string) =>
    requestCloudSchedule({ ...connection, scheduleId, action: "get" }).pipe(Effect.retry(retry))
  const rows: Array<{ schedule: CloudSchedule; run?: CloudRunState }> = []
  let schedule = first
  while (true) {
    while (schedule.status === "scheduled" || schedule.status === "launching") {
      printSchedule(schedule)
      yield* Effect.sleep(SCHEDULE_POLL_MS)
      schedule = yield* getSchedule(schedule.id)
    }
    printSchedule(schedule)
    let run: CloudRunState | undefined
    if (schedule.run_id !== null) {
      const runId = schedule.run_id
      const waited = yield* withLive(live, undefined, ({ update }) =>
        waitCloudRun({
          ...connection,
          runId,
          ...(live.quiet ? {} : { onStatus: printCloudStatus, onWarning: printCloudWarning }),
          onProgress: update,
        }),
      )
      run = waited.run
      printCloudRun(run)
    }
    // The server hands the rate on within a couple of cron minutes: wait for the next step or the stop reason.
    for (
      let i = 0;
      i < SCHEDULE_HANDOFF_POLLS && schedule.next_step && !schedule.next_schedule_id && !schedule.error;
      i++
    ) {
      yield* Effect.sleep(SCHEDULE_POLL_MS)
      schedule = yield* getSchedule(schedule.id)
    }
    rows.push({ schedule, ...(run === undefined ? {} : { run }) })
    if (!schedule.next_schedule_id) break
    schedule = yield* getSchedule(schedule.next_schedule_id)
  }
  printProgramSummary(rows)
  const end = rows.at(-1)
  if (end?.run !== undefined) printStatusNextStep(end.run)
  // The last step of a program is a confirm or a soak: the program succeeded only if the target held
  // it steady (a p95 that drifted up over the soak is a leak, not a pass).
  const summary = end?.run?.summary ?? null
  // The server names a next step and never made it while we waited: the program is not over, and neither is its result (#774).
  if (end?.schedule.next_step && !end.schedule.error) {
    console.error(
      `The next step (${end.schedule.next_step}) has not appeared yet: the program is not finished. Follow it later: capacitylab-load status ${end.schedule.id} --wait`,
    )
    return { reason: "no_result" } satisfies Ending
  }
  if (end?.run === undefined || end.schedule.error) return { reason: "schedule_failed" } satisfies Ending
  const ended = runEnding(end.run)
  if (ended.reason !== "passed") return ended
  if (summary === null) return { reason: "no_result" } satisfies Ending
  return end.schedule.step === "search" || (runHeld(summary) && detectSoakDrift(summary) === undefined)
    ? PASSED
    : ({ reason: "gate_failed", legacy: 1 } satisfies Ending)
})
/** The next line typed in this terminal. */
const enterKey = Effect.callback<void>((resume) => {
  const onLine = () => resume(Effect.void)
  process.stdin.once("data", onLine)
  process.stdin.resume()
  return Effect.sync(() => {
    process.stdin.off("data", onLine)
    process.stdin.pause()
  })
})

export const run = Command.make(
  "run",
  {
    dir: loadDir.pipe(Argument.optional, Argument.map(Option.getOrUndefined)),
    plan: text(
      "plan",
      "<file|->",
      "Run a load plan made by compile --out (- reads it from stdin) instead of a folder; region, tags, gate and secrets are still flags",
    ),
    compile: compileFlags,
    data: dataFlag,
    allowCommands: allowCommandsFlag,
    debugFile,
    debugOutputs: debugOutputFlags,
    setup: setupFlags,
    gate: gateFlags,
    after: afterRunFlags,
    connection: connectionFlags,
    // `quick` зовёт run с временной папкой: в подсказках стоит имя, под которым её сохранят.
    shownAs: text("shown-as", "<LOAD/>", "The folder's name in the printed commands").pipe(Flag.withHidden),
    cloud: toggle("cloud", "Accepted and not needed: every run goes to CapacityLab Cloud").pipe(Flag.withHidden),
    region: parsed(
      "region",
      "<code>",
      "Where the load comes from: the generator's region, e.g. fra, iad, sin (default: x-capacitylab-load.region; there is no other default). The list: https://capacitylab.dev/docs/access.md#regions",
      parseRegion,
    ),
    regions: parsed(
      "regions",
      "<list>",
      "Load from several regions at once, split by weight, e.g. fra:60,iad:30,sin:10 (default: x-capacitylab-load.regions); one summary plus a line per region. Not for a closed model or a room search; --search and --adaptive-hold share decisions via RunCoordinator; a smoke run uses the heaviest region alone",
      parseRegions,
    ),
    machines: parsed(
      "machines",
      "<n>",
      "How many generator machines of the region share the load, 1-8 (default: x-capacitylab-load.machines, else as many as the load needs); each is paid for. Not with --regions",
      parseMachines,
    ),
    machineSize: parsed(
      "machine-size",
      "<1|2|4>",
      "CPUs of a generator machine (default: x-capacitylab-load.machineSize, else the smallest that carries the load); a size too small for the load is refused before the charge",
      parseMachineSize,
    ),
    summary: summaryFlag,
    verdict: verdictFlags,
    view: viewFlags,
    selection: selectionFlags,
    live: liveFlags,
    yes: toggle("yes", "Load an environment with `confirm: true` without asking"),
    events: text(
      EVENTS_FLAG,
      "<path|->",
      "Write the course of the run as JSON Lines (capacitylab.run-events/1) to a new file, or to stdout with -",
    ),
    jsonStream: toggle(JSON_STREAM_FLAG, "The same as --events -"),
    force: toggle("force", "Let --events replace a file"),
    idempotencyKey: text("idempotency-key", "<k>", "Idempotency-Key header (default: a random UUID)"),
    tag: repeated(
      "tag",
      "<t>",
      "Tag the run, e.g. --tag release --tag v1.4.2; repeatable, up to 10, added to the profile's tags. List a series later with: runs --tag release",
    ),
    name: text("name", "<name>", "Name the run, up to 80 characters: runs --q finds it later"),
    note: text("note", "<text>", "A note for people about this run, Markdown, up to 2000 characters"),
    noteFile: text("note-file", "<path>", "Take the note from this file"),
    baseline: text(
      "baseline",
      "<run-id>",
      "Compare with that earlier run (default: the previous run of this key on the same target, preferring the same LOAD/)",
    ),
    detach: toggle(
      "detach",
      "Submit the run and exit; it keeps running on the server. Follow it later with: status <run-id> --wait",
    ),
    armed: toggle(
      "armed",
      "Get the machines and the setup ready and wait: the load starts with `capacitylab-load start <run>` or Enter here. The wait is paid by the minute; without a start there is no load",
    ),
    maxWait: maxWaitFlag,
    stopGrace: stopGraceFlag,
    waitForSlot: duration(
      "wait-for-slot",
      "If a host, slot or RPS budget is busy (409), wait up to <d> (e.g. 30m) for an active run to finish instead of failing",
    ),
    secretSources,
    secretData: secretDataFlag,
    otel: toggle(
      "otel",
      "Export the run live to your OTLP receiver from OTEL_EXPORTER_OTLP_ENDPOINT (https) and OTEL_EXPORTER_OTLP_HEADERS (sent as run secrets); replaces x-capacitylab-load.telemetry. See https://capacitylab.dev/docs/otel.md",
    ),
    allowOverlap: toggle(
      "allow-overlap",
      "Run concurrently against a host that already has an active run (also x-capacitylab-load.allowOverlap: true)",
    ),
    at: parsed(
      "at",
      "<time>",
      "Schedule the run instead of starting it now: ISO time (2026-12-06T02:00+03:00) or HH:MM local time (the next one); up to 7 days ahead. Prints sch_... and exits",
      (raw) =>
        Result.fromNullishOr(
          parseAt(raw, Date.now()),
          () => "HH:MM (local, the next one) or an ISO time with an offset, e.g. 2026-12-06T02:00+03:00",
        ),
    ),
    whenWindowOpens: toggle(
      "when-window-opens",
      "Schedule the run for the opening of the target's test window (now if open)",
    ),
    program: toggle(
      "program",
      "Search the limit, then confirm at --confirm-ratio of it for --confirm-duration, then soak at that rate for --soak-duration; the server runs the steps one after another. Combine with --at / --when-window-opens",
    ),
    confirmRatio: Flag.Finite("confirm-ratio").pipe(
      Flag.withMetavar("<share>"),
      Flag.withDescription(`(--program) Share of the limit found to confirm at (default ${DEFAULT_CONFIRM_RATIO})`),
      Flag.filter(
        (ratio) => ratio > 0 && ratio <= 1,
        () => "a share above 0 and at most 1",
      ),
      Flag.withDefault(DEFAULT_CONFIRM_RATIO),
    ),
    confirmDuration: durationOr(
      "confirm-duration",
      `(--program) How long the confirm step runs (default ${DEFAULT_CONFIRM_DURATION_SECONDS / 60}m)`,
      DEFAULT_CONFIRM_DURATION_SECONDS,
    ),
    soakDuration: durationOr(
      "soak-duration",
      `(--program) How long the soak step runs (default ${DEFAULT_SOAK_DURATION_SECONDS / 3600}h)`,
      DEFAULT_SOAK_DURATION_SECONDS,
    ),
    waitForWindow: duration(
      "wait-for-window",
      "If a target host's test window is closed, wait up to <d> (e.g. 12h) for it to open; otherwise the CLI exits 4 and the run does not start",
    ),
    maxPrice: parsed(
      "max-price",
      "<credits>",
      "Refuse the run, before anything is charged, if it costs more: credits (10) or dollars (0.5usd); a --program counts as the sum of its steps",
      parseCredits,
    ),
    expectDigest: parsed(
      "expect-digest",
      "<sha256:...>",
      "Refuse the run if its plan is not the one agreed on: the digest printed by compile with the same flags",
      (raw) =>
        PLAN_DIGEST_PATTERN.test(raw.trim())
          ? Result.succeed(raw.trim())
          : Result.fail(`"${raw}": use the digest as printed, sha256: and 64 hex digits`),
    ),
    share: toggle(
      "share",
      "Create an unlisted public link for this run right after it starts (live & result, no account needed; incompatible with --at, --when-window-opens and --program)",
    ),
  },
  Effect.fnUntraced(function* (input) {
    const { after, connection } = input
    judged({})
    if ((input.dir === undefined) === (input.plan === undefined))
      return yield* new UsageError({ message: "Give either a LOAD/ folder or --plan <file>" })
    const flagsRefused = input.plan === undefined ? undefined : planFlagsRefusal(input.compile, input.data)
    if (flagsRefused !== undefined) return yield* new UsageError({ message: flagsRefused })
    if (input.plan === "-" && input.secretSources.some(({ kind }) => kind === "stdin"))
      return yield* new UsageError({ message: "--plan - and --secret-source stdin both read stdin: give one a file" })
    if (input.plan !== undefined && input.program)
      return yield* new UsageError({ message: "--program compiles its steps from a folder: drop --plan" })
    if (input.gate.failOnSlo) printEnvelope()
    const eventsPath = input.jsonStream ? "-" : input.events
    if (eventsPath !== undefined) {
      if (input.jsonStream && input.events !== undefined)
        return yield* new UsageError({ message: "Use either --events or --json-stream, not both." })
      if (eventsPath === "-" && jsonOutput())
        return yield* new UsageError({ message: "--json and --events - both take stdout: write the events to a file." })
      if (input.detach || input.at !== undefined || input.whenWindowOpens || input.program)
        return yield* new UsageError({
          message: "--events needs one run that is followed: drop --detach, --at, --when-window-opens and --program.",
        })
    }
    if (input.share) {
      if (input.at !== undefined || input.whenWindowOpens) {
        return yield* new UsageError({
          message:
            "--share cannot be combined with --at or --when-window-opens: a scheduled run has no run_id until it starts. Share it later with: capacitylab-load share <run-id>.",
        })
      }
      if (input.program) {
        return yield* new UsageError({
          message:
            "--share cannot be combined with --program: a program schedules its steps. Share a step once it has a run_id: capacitylab-load share <run-id>.",
        })
      }
    }
    const afterRun =
      gateRequested(input.gate) ||
      after.pinBaseline ||
      after.markdown !== undefined ||
      verdictRequested(input.verdict) ||
      input.verdict.csv !== undefined
    if (after.pinBaseline && input.compile.smoke) {
      return yield* new UsageError({ message: "--pin-baseline cannot pin a smoke run: pin a full run." })
    }
    if (input.compile.debug !== undefined) {
      const extra = [
        input.regions === undefined ? "" : "--regions",
        input.detach ? "--detach" : "",
        input.at === undefined ? "" : "--at",
        input.whenWindowOpens ? "--when-window-opens" : "",
        input.program ? "--program" : "",
        after.pinBaseline ? "--pin-baseline" : "",
      ].filter((flag) => flag !== "")
      if (extra.length > 0)
        return yield* new UsageError({
          message: `--debug follows one pass and prints its journal: drop ${extra.join(", ")}`,
        })
    }
    const offline = setupFlagNames(input.setup)
    if (offline.length > 0)
      return yield* new UsageError({
        message: `${offline.join(", ")}: the cloud keeps no setup outputs; use capacitylab-load local run`,
      })
    // The run's id is not known yet: only a file the user named can be in the way.
    yield* usage(debugFileOf(input.compile, input.debugFile, "run"))
    const debugOutputs = yield* usage(debugOutputsOf(input.debugOutputs, input.compile.debug))
    const ready = input.dir === undefined ? yield* readPlan(input.plan!, keyEngine(input.connection)) : undefined
    const compiledFolder =
      input.dir === undefined
        ? {
            profile: undefined,
            folder: undefined,
            partial: undefined,
            options: { engine: ready!.engine } as CompileSpecOptions,
            compiled: compiledPlan(ready!.plan),
          }
        : yield* compileForKey(
            yield* readFolder(input.dir, input.compile, input.data, {
              allow: input.allowCommands,
              ask: true,
              run: yield* Effect.scope,
              left: input.detach || input.at !== undefined || input.whenWindowOpens || input.program,
            }),
            input.compile,
            input.connection,
          )
    const { profile, folder, partial } = compiledFolder
    const view = viewOf(input.view, profile)
    if (after.pinBaseline && partial !== undefined) {
      return yield* new UsageError({
        message: "--pin-baseline cannot pin a run of a part (--workflow): pin a full run.",
      })
    }
    let { options, compiled } = compiledFolder
    if (folder !== undefined) yield* confirmEnvironment(folder, compiled.plan, input.yes)
    // A misspelt step must not cost a run: its names are known before it.
    if (isSelection(patternsOf(input.selection)))
      yield* usage(
        selectRows(patternsOf(input.selection), {
          steps: compiled.plan.operations.map((operation) => operation.id),
          stages: undefined,
        }),
      )
    // --otel: the receiver and its headers from the standard OTel variables; the header values travel as run secrets.
    let secretEnv: Record<string, string | undefined> | undefined
    let readySecrets: Readonly<Record<string, string>> = {}
    if (input.otel) {
      const fromEnv = yield* usage(telemetryFromEnv(yield* cliEnv, folder?.telemetry))
      options = { ...options, telemetry: fromEnv.telemetry }
      if (folder === undefined) {
        const exported = yield* usage(withTelemetry(compiled.plan, fromEnv.telemetry))
        compiled = compiledPlan(exported.plan, exported.names)
      } else {
        const recompiled = compileExecutionSpec(folder, options)
        if (Result.isFailure(recompiled)) return yield* new UsageError({ message: recompiled.failure })
        compiled = recompiled.success
      }
      secretEnv = { ...process.env, ...fromEnv.secrets }
      readySecrets = fromEnv.secrets
    } else if (folder === undefined) yield* usage(withTelemetry(compiled.plan, undefined))
    const gate = yield* usage(effectiveGate(input.gate, profile))
    if (input.program && options.search !== undefined) {
      return yield* new UsageError({
        message: "--program starts with its own staircase search: drop --search (or run the search alone).",
      })
    }
    // DRAFT --program: confirm and soak are compiled at a constant 10 it/s; the server scales them to the limit found.
    let program:
      | Array<{ kind: "confirm" | "soak"; ratio: number; spec: unknown; mix: Record<string, number>; maxVUs?: number }>
      | undefined
    if (input.program && folder !== undefined) {
      const templateOf = (seconds: number) => {
        const result = compileExecutionSpec(folder, {
          ...options,
          stages: undefined,
          startRps: undefined,
          rps: 10,
          durationSeconds: seconds,
        })
        return Result.isSuccess(result) ? result.success : undefined
      }
      const confirmSpec = templateOf(input.confirmDuration)
      const soakSpec = templateOf(input.soakDuration)
      if (confirmSpec === undefined || soakSpec === undefined) {
        return yield* new UsageError({
          message: "--program: the confirm or soak step does not compile at a constant rate.",
        })
      }
      // The mix weights and --max-vus let the server recompute each step exactly (shared/open-plan.ts).
      const mix = Object.fromEntries(confirmSpec.workflows.map((workflow) => [workflow.id, workflow.weight]))
      const maxVUs = options.maxVUs
      const step = (kind: "confirm" | "soak", stepRatio: number, compiledStep: typeof confirmSpec) => ({
        kind,
        ratio: stepRatio,
        spec: compiledStep.plan,
        mix,
        ...(maxVUs !== undefined ? { maxVUs } : {}),
      })
      program = [step("confirm", input.confirmRatio, confirmSpec), step("soak", 1, soakSpec)]
    }
    if (folder !== undefined) printRunWarnings(folder, compiled)
    const secretData = yield* secretDataOf(compiled.plan, input.secretData)

    const detach = input.detach
    // Where the load comes from. There is no default: the flag, else the document, else a refusal
    // before anything is sent. A flag replaces whatever the document says, region or regions alike.
    if (input.region !== undefined && input.regions !== undefined) {
      return yield* new UsageError({
        message: "--region and --regions cannot be combined: one generator, or several with weights.",
      })
    }
    const flagged = input.region !== undefined || input.regions !== undefined
    let cloudRegion = flagged ? input.region : folder?.region
    const cloudRegions = flagged ? input.regions : folder?.regions
    if (cloudRegion === undefined && cloudRegions === undefined) {
      // A key with static egress has a default: the first region with its static IP (`me` names them).
      const staticRegion = yield* keyStaticEgressRegion(connection)
      if (staticRegion === undefined) return yield* new UsageError({ message: REGION_MISSING })
      if (typeof staticRegion === "object")
        return yield* new UsageError({
          message: `${REGION_MISSING} (the key's static egress region is unknown: ${staticRegion.failed})`,
        })
      cloudRegion = staticRegion
      console.error(`No region given: the run goes from ${staticRegion} (static egress).`)
    }
    if (cloudRegions !== undefined && input.machines !== undefined)
      return yield* new UsageError({ message: MACHINES_AND_REGIONS })
    // `--regions` replaces the document's region together with its machines.
    const machines = cloudRegions !== undefined ? undefined : (input.machines ?? profile?.machines ?? folder?.machines)
    const machineSize = input.machineSize ?? folder?.machineSize
    // The key's engine matters only when more than one machine is asked for or needed; Go never needs one.
    const engine =
      options.engine !== undefined && options.engine !== CLOUD_ENGINE
        ? options.engine
        : machines === undefined || machines === 1 || compiled.smoke
          ? CLOUD_ENGINE
          : yield* keyEngine(connection)
    const armedS = input.armed ? (input.maxWait ?? ARMED_WAIT_MAX_S) : undefined
    // How many machines a run may take is the key's own limit; without the service the default holds.
    const me =
      engine === CLOUD_ENGINE ? Option.none() : yield* Effect.option(Effect.flatMap(connect(connection), cloudMe))
    const quote = yield* usage(
      quoteOf(withArmed(compiled.plan, armedS), {
        engine,
        maxMachines: Option.getOrUndefined(me)?.max_machines,
        machines: compiled.smoke ? undefined : machines,
        machineSize,
        regions: cloudRegions !== undefined,
      }),
    )
    const runTags = yield* usage(
      parseTags([...(profile?.tags ?? []), ...input.tag, ...(partial === undefined ? [] : [partial])]),
    )
    if (input.note !== undefined && input.noteFile !== undefined)
      return yield* new UsageError({ message: "Use either --note or --note-file, not both." })
    if (input.maxWait !== undefined && !input.armed)
      return yield* new UsageError({ message: "--max-wait goes with --armed." })
    if (input.armed && input.program)
      return yield* new UsageError({ message: "--armed starts one run: drop --program." })
    const note = input.noteFile === undefined ? input.note : yield* usage(readNote(input.noteFile))
    if ((input.name?.length ?? 0) > RUN_NAME_MAX || (note?.length ?? 0) > RUN_NOTE_MAX)
      return yield* new UsageError({
        message: `The name of a run is up to ${RUN_NAME_MAX} characters, its note up to ${RUN_NOTE_MAX}.`,
      })
    if (input.at !== undefined && input.whenWindowOpens) {
      return yield* new UsageError({ message: "Use either --at or --when-window-opens, not both." })
    }

    if (eventsPath !== undefined && eventsPath !== "-")
      streamEvents(eventStream(yield* usage(fileSink(resolve(eventsPath), input.force))))
    const livePlan = livePlanOf(compiled.plan, input.compile.profile)
    const stream = events()
    stream?.follow(livePlan)

    const apiUrl = apiUrlOf({ apiUrl: connection.apiUrl, env: yield* cliEnv })
    const { quiet } = input.live
    if (!quiet)
      printRunHeader({
        folder,
        compiled,
        options,
        profile,
        tags: runTags,
        overrides: overridesOf(input.compile, profile),
        apiUrl,
        region: cloudRegion,
        regions: cloudRegions,
        machines: input.machines,
      })
    // Several machines cost several times as much: the price is agreed on before the charge.
    let maxPrice = input.maxPrice
    if (engine !== CLOUD_ENGINE && quote.machines > 1 && maxPrice === undefined) {
      const line = machinesLine(quote, compiled.plan, cloudRegion!, Option.getOrUndefined(me))
      if (!process.stdin.isTTY)
        return yield* new UsageError({
          code: "consent_required",
          message: `${line}\nThere is no terminal to ask in: agree on the price with --max-price ${quote.price}.`,
        })
      if (program !== undefined)
        return yield* new UsageError({
          code: "consent_required",
          message: `${line}\nA --program costs the sum of its steps: agree on it with --max-price <credits>.`,
        })
      console.error(line)
      if (!confirm("Start it?"))
        return yield* new UsageError({ code: "consent_required", message: "Nothing was sent." })
      maxPrice = quote.price
    }

    let hinted = false
    const waitCredits = armedS === undefined ? 0 : Math.ceil(armedS / 60) * quote.creditsPerMinute
    const address = yield* connect(connection)
    const attempt = yield* Effect.result(
      withLive(input.live, livePlan, ({ update }) =>
        runLoadInCloud({
          compiled,
          ...(cloudRegions !== undefined ? { regions: cloudRegions } : { region: cloudRegion! }),
          ...(machines === undefined ? {} : { machines }),
          ...(machineSize === undefined ? {} : { machineSize }),
          ...address,
          idempotencyKey: input.idempotencyKey,
          secretsFile: connection.secretsFile,
          ...(secretEnv === undefined ? {} : { env: secretEnv }),
          secretSources: input.secretSources,
          readySecrets,
          ...(secretData === undefined ? {} : { secretData }),
          ...(folder?.serverMetrics === undefined ? {} : { serverMetrics: folder.serverMetrics }),
          detach,
          ...(armedS === undefined ? {} : { armedS }),
          ...(armedS === undefined || detach || !process.stdin.isTTY
            ? {}
            : {
                whenArmed: (state: CloudRunState) =>
                  enterKey.pipe(
                    Effect.andThen(startCloudRun({ ...address, runId: state.id })),
                    Effect.tap(({ starts_at }) =>
                      Effect.sync(() => console.error(`  The load starts at ${starts_at}`)),
                    ),
                    Effect.catch((error) =>
                      Effect.sync(() =>
                        console.error(
                          `  The run was not started (${error.message}); try: capacitylab-load start ${state.id}`,
                        ),
                      ),
                    ),
                    Effect.asVoid,
                  ),
              }),
          ...(input.stopGrace === undefined
            ? {}
            : {
                stopGraceS: input.stopGrace,
                onStopped: (stopped: CloudRunState) => {
                  const ignored = graceIgnored(stopped, input.stopGrace)
                  if (ignored !== undefined) printCloudWarning(warning("grace_ignored", ignored))
                  console.error(`Run ${stopped.id}: ${stopped.status}.`)
                  if (stopped.summary?.stop !== undefined) console.error(stoppedText(stopped.summary.stop))
                },
              }),
          ...(input.baseline ? { baselineRunId: input.baseline } : {}),
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(note === undefined ? {} : { note }),
          client: clientInfoOf({
            argv: process.argv.slice(2),
            folder,
            secrets: Object.keys(compiled.secretSlots),
            settings:
              folder === undefined
                ? [{ name: "source", value: "ready plan", source: "flag" as const }]
                : settingsOf({
                    flags: input.compile,
                    profile,
                    options,
                    compiled,
                    folder,
                    region: cloudRegion,
                    regions: cloudRegions,
                    regionFlag: flagged,
                    machines: input.machines,
                    machineSize: input.machineSize,
                  }),
            ci: buildOf(process.env, input.dir ?? "."),
          }),
          ...(runTags.length > 0 ? { tags: runTags } : {}),
          ...(input.allowOverlap || folder?.allowOverlap === true ? { allowOverlap: true } : {}),
          ...(input.waitForSlot === undefined ? {} : { waitForSlotMs: input.waitForSlot * 1000 }),
          ...(input.waitForWindow === undefined ? {} : { waitForWindowMs: input.waitForWindow * 1000 }),
          ...(maxPrice === undefined ? {} : { maxPrice }),
          ...(input.expectDigest === undefined ? {} : { expectDigest: input.expectDigest }),
          ...(input.at === undefined ? {} : { startAt: input.at }),
          ...(input.whenWindowOpens ? { whenWindowOpens: true } : {}),
          ...(program !== undefined ? { program } : {}),
          ...(input.share
            ? {
                share: true,
                onShare: (shared) => {
                  addData({ share_url: shared.url })
                  console.log(`Share:  ${shared.url}  (live & result, no account needed)`)
                  console.log(`Report: ${shared.report_url}`)
                },
                onShareWarning: (message) => console.error(`  warning: ${warning("not_shared", message)}`),
              }
            : {}),
          ...(quiet
            ? {}
            : {
                onWaitWindow: (opensAt: string) =>
                  console.error(
                    `  The target's test window is closed; waiting until it opens at ${opensAt} (--wait-for-window)`,
                  ),
                onWaitSlot: (activeRunId: string | undefined) =>
                  console.error(
                    `  The key has no free slot for this run${activeRunId ? ` (${activeRunId} is active)` : ""}; waiting for one (--wait-for-slot)`,
                  ),
                onWarning: printCloudWarning,
              }),
          onStatus: (state: CloudRunState) => {
            aboutCloudRun(state)
            stream?.accepted(state.id, {
              type: "accepted",
              report_url: state.report_url,
              price_micros: microsOf(state.price),
            })
            if (!quiet) printCloudStatus(state)
            if (state.status === "armed") {
              const wait = `  ready: the machines wait for the start until ${state.armed_until}; the wait costs up to ${waitCredits} credits`
              console.error(wait)
              console.error(
                `  Start:  capacitylab-load start ${state.id}${process.stdin.isTTY ? "   (or press Enter here; Ctrl+C cancels the run)" : ""}`,
              )
            }
            if (detach && armedS !== undefined) console.log(`  Start:  capacitylab-load start ${state.id}`)
            if (detach) {
              console.log(`Run ${state.id} accepted; it keeps running on the server.`)
              console.log(`  Follow: capacitylab-load status ${state.id} --wait`)
              console.log(`  Stop:   capacitylab-load stop ${state.id}`)
            } else if (!hinted && !quiet) {
              hinted = true
              console.error(
                `  Ctrl+C stops the run. To leave a long run unattended, start it with --detach and check it with: capacitylab-load status ${state.id} --wait`,
              )
            }
          },
          onSchedule: (schedule) => {
            addData({ schedule })
            console.log(
              `Run scheduled: ${schedule.id}, starts at ${schedule.start_at} (retries while the slot is busy until ${schedule.deadline}).`,
            )
            console.log("  The credit is charged when it starts; nothing needs to stay running here.")
            console.log(`  Status: capacitylab-load status ${schedule.id}   (--wait follows it to the end)`)
            console.log(`  Cancel: capacitylab-load stop ${schedule.id}`)
          },
          onProgress: (state) => {
            stream?.update(state)
            update(state)
          },
        }),
      ),
    )
    if (Result.isFailure(attempt)) {
      const error = attempt.failure
      // A closed test window is not a failure of the target: the run did not start (exit 4), so a
      // pipeline can skip the step during the day.
      if (error._tag === "CloudRunnerError" && error.code === "outside_test_window") {
        console.error(error.message)
        console.error(
          "The run did not start: the target host's test window is closed (exit 4). Wait for it with --wait-for-window <d>.",
        )
        return yield* endWith({ reason: "window_closed" })
      }
      return yield* error
    }
    const cloudResult = attempt.success
    const { run } = cloudResult
    if (cloudResult.schedule !== undefined) return
    aboutCloudRun(run)
    if (cloudResult.detached) {
      if (run.report_url) {
        console.log(`Report: ${run.report_url}`)
      } else {
        console.log("Report: private (not served by the service; pass --report report.html when following)")
      }
      if (gate?.regression !== undefined)
        console.log(
          "  The profile's gate.regression is judged only by a run that is followed: run it without --detach.",
        )
      if (afterRun || gate !== undefined) {
        const gateArgs =
          gate === undefined
            ? ""
            : gate.sloOnly === true
              ? " --fail-on-slo"
              : ` --gate --gate-errors ${+(gate.maxErrorRatio * 100).toFixed(2)}% --gate-p95 ${+(gate.maxP95Regression * 100).toFixed(2)}%`
        console.log(
          `  The gate, --pin-baseline, --markdown, --verdict, --junit and --csv apply when you follow it: capacitylab-load status ${run.id} --wait${gateArgs}${after.pinBaseline ? " --pin-baseline" : ""}${after.markdown ? ` --markdown ${after.markdown}` : ""}${input.verdict.verdict ? ` --verdict ${input.verdict.verdict}` : ""}${input.verdict.junit ? ` --junit ${input.verdict.junit}` : ""}${input.verdict.csv ? ` --csv ${input.verdict.csv}` : ""}`,
        )
      }
      return
    }
    const slo =
      folder === undefined
        ? Result.fromNullishOr(compiled.stopConditions, () => "the plan has no stop conditions")
        : searchStopConditions(folder.workload)
    printCloudRun(run, {
      view,
      mode: input.view.summaryMode,
      ...(gate?.sloOnly === true && Result.isSuccess(slo) ? { slo: slo.success.conditions } : {}),
    })
    if (folder?.serverMetrics !== undefined && input.view.summaryMode !== "off")
      console.log(`Server metrics: ready in about two minutes: capacitylab-load status ${run.id}`)
    let compared = { differs: false }
    if (targetUrls(compiled.plan).includes(DEMO_ORIGIN) && (yield* noisyDemo(run.id)))
      console.log(
        `  ${warning("noisy_stand", "noisy stand: the training shop's own machine was overloaded during this run, so its limit is not the shop's; run it again")}`,
      )
    if (compiled.plan.debug !== undefined) {
      const journal = yield* getCloudDebug({
        ...(yield* connect(connection)),
        runId: run.id,
        kind: "journal",
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            console.error(
              `  warning: ${warning("journal_not_read", `the debug journal was not read (${error.message})`)}`,
            )
          }),
        ),
      )
      const path = input.debugFile ?? `capacitylab-debug-${run.id}.jsonl`
      if (journal !== undefined) {
        for (const line of debugView(journal)) console.log(line)
        if (yield* writePrivateFile(path, journal)) console.log(journalLine(path, journal))
        compared = writeDebugOutputs(debugOutputs, journal)
      }
    }
    const rerun = rerunCommand(input.shownAs ?? input.dir ?? `--plan ${input.plan}`, {
      target: input.compile.target,
      env: input.compile.env,
      apiUrl: connection.apiUrl,
      secretsFile: connection.secretsFile,
      region: input.region,
      regions: input.regions,
      machines: input.machines,
      machineSize: input.machineSize,
      resolve: input.compile.resolve,
      insecure: input.compile.insecure,
      otel: input.otel,
      allowOverlap: input.allowOverlap,
    })
    const model = folder?.workload.model
    // Every stage held: the next search climbs within the key's ceiling for one run, if `me` says it.
    const keyMaxRps =
      run.summary !== null && heldEveryStage(run.summary, compiled.stopConditions?.conditions)
        ? yield* keyRateCeiling(connection)
        : undefined
    const next = nextStep(
      run,
      compiled,
      rerun,
      Object.keys(folder?.profiles ?? {}),
      gate !== undefined,
      model?.kind === "open" ? model.nominalRate : undefined,
      keyMaxRps,
    )
    if (next && input.view.summaryMode !== "off") {
      console.log(`Next step (testing program; tell your user where they are): ${next}`)
      console.log("Program: https://capacitylab.dev/llms.txt (smoke, find the limit, confirm, soak, re-test)")
    }
    return yield* endWith(
      endingWith(
        yield* afterCloudRun(run, {
          after,
          connection,
          gate,
          summaryPath: input.summary,
          slo: Result.isSuccess(slo) ? slo.success : undefined,
          view,
          selected: selectedOrAll(input.selection, run.summary),
        }),
        compared,
      ),
    )
  }, Effect.scoped),
).pipe(
  Command.withDescription(
    "Compile a LOAD/ folder and run it in CapacityLab Cloud (--cloud is accepted and not needed)",
  ),
)
