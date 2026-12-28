// Flags of a run, shared by the public CLI (cli.ts) and the private Enterprise CLI (enterprise-cli.ts),
// as effect/cli flags: each one parses and checks its own value, so a bad value is a usage error (exit 2)
// before anything runs. Then the run's compile options and the gate, pure: a usage error or a value.
import { resolve } from "node:path"
import { type HostRules, resolveRule } from "../shared/program/network-settings.js"
import { DEFAULT_PERCENTILES } from "../shared/analysis/percentiles.js"
import {
  parsePercentiles,
  TIME_UNITS,
  type TimesView,
  VIEW_COLUMNS,
} from "../shared/analysis/views/percentile-table.js"
import { parsePauseFactor, parseSeed } from "./pause.js"
import { existsSync, statSync } from "node:fs"
import { Cause, Effect, Exit, Layer, Option, Predicate, Result, Schema } from "effect"
import { Argument, CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli"
import { ChildProcessSpawner } from "effect/process"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunPath from "@effect/platform-bun/BunPath"
import * as BunStdio from "@effect/platform-bun/BunStdio"
import * as BunTerminal from "@effect/platform-bun/BunTerminal"
import {
  CloudRunnerError,
  CompileSpecError,
  FileWriteError,
  LoadFolderError,
  SecretsError,
  UsageError,
} from "./errors.js"
import { EXIT_CODES, exitCodesTable, PASSED, type Ending } from "./exit-codes.js"
import { DEFAULT_GATE, FAIL_ON_SLO_GATE, type GateOptions, type GateResult } from "./gate.js"
import {
  addData,
  type CommandError,
  CSV_FLAG,
  finishOutput,
  JSON_FLAG,
  DOTENV_FLAG,
  JUNIT_FLAG,
  LEGACY_EXIT_CODES_FLAG,
  nameCommand,
  redirectText,
  VERDICT_FLAG,
  warning,
} from "./output.js"
import type { RunProfile } from "./profiles.js"
import { durationMs, isBareDuration } from "./duration.js"
import { ARMED_WAIT_MAX_S, ARMED_WAIT_MIN_S } from "../shared/armed.js"
import { STOP_GRACE_MAX_S } from "../shared/live-control.js"
import { parseSecretSource } from "./secret-sources.js"
import {
  endKeys,
  parseDurationSeconds,
  parseStages,
  parseStopWhen,
  populationKeys,
  requestKeys,
  type CompileSpecOptions,
} from "./spec.js"
import { ambiguousShare, parseShare, stepBoundsHelp } from "./stop.js"
import {
  DEFAULT_ROOM_SEARCH_HOLD,
  DEFAULT_SEARCH_HOLD,
  DEFAULT_SEARCH_PRECISION,
  parseSearchHold,
  parseSearchPrecision,
  parseSearchRange,
  parseSlo,
} from "./search.js"
import { ENGINE_MAX_IN_FLIGHT, MAX_RUN_VUS } from "../shared/load-plan.js"

/** A flag that may be left out: its value, or undefined. */
export const optional = <A>(flag: Flag.Flag<A>): Flag.Flag<A | undefined> =>
  flag.pipe(Flag.optional, Flag.map(Option.getOrUndefined))

/** A switch: on when given. */
export const toggle = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false), Flag.withoutNegation)

/** An optional text flag. */
export const text = (name: string, metavar: string, description: string) =>
  optional(Flag.String(name).pipe(Flag.withMetavar(metavar), Flag.withDescription(description)))

/** A text flag read by one of the CLI's own parsers: its refusal is the usage error (exit 2). */
const parsedBy =
  <A>(name: string, parse: (raw: string) => Result.Result<A, string>) =>
  (flag: Flag.Flag<string>): Flag.Flag<A> =>
    Flag.mapEffect(flag, (raw) =>
      Effect.mapError(
        Effect.fromResult(parse(raw)),
        (expected) => new CliError.InvalidValue({ option: name, value: raw, expected, kind: "flag" }),
      ),
    )

/** An optional flag read by one of the CLI's own parsers: its refusal is the usage error. */
export const parsed = <A>(
  name: string,
  metavar: string,
  description: string,
  parse: (raw: string) => Result.Result<A, string>,
) =>
  optional(Flag.String(name).pipe(Flag.withMetavar(metavar), Flag.withDescription(description), parsedBy(name, parse)))

/** A duration flag (30s, 2m, 3h) in seconds. */
export const duration = (name: string, description: string) =>
  optional(
    Flag.String(name).pipe(
      Flag.withMetavar("<d>"),
      Flag.withDescription(description),
      Flag.mapEffect((raw) =>
        Effect.sync(() => {
          if (isBareDuration(raw))
            console.error(`warning: ${warning("unit_missing", `--${name} ${raw} has no unit and is read as ${raw}s`)}`)
          return raw
        }),
      ),
      parsedBy(name, parseDurationSeconds),
    ),
  )

/** A flag for how long the started iterations may run after a stop: 0s to 120s, in seconds. */
export const graceFlag = (name: string, description: string) =>
  parsed(name, "<d>", description, (raw) => {
    const ms = durationMs(raw)
    return ms === undefined || ms > STOP_GRACE_MAX_S * 1000
      ? Result.fail(`0s to ${STOP_GRACE_MAX_S}s, e.g. 30s`)
      : Result.succeed(ms / 1000)
  })
/** `run --stop-grace` of both CLIs. */
export const stopGraceFlag = graceFlag(
  "stop-grace",
  "How long Ctrl+C lets the iterations already started run, 0s to 120s (default 2s); a second Ctrl+C does not wait",
)

/** `run --armed --max-wait`. */
export const maxWaitFlag = parsed(
  "max-wait",
  "<d>",
  "With --armed: how long the machines wait for the start, 30s to 10m (default 10m)",
  (raw) => {
    const seconds = parseDurationSeconds(raw)
    return Result.isSuccess(seconds) && seconds.success >= ARMED_WAIT_MIN_S && seconds.success <= ARMED_WAIT_MAX_S
      ? seconds
      : Result.fail("30s to 10m")
  },
)

/** A duration flag (30s, 2m, 3h) in seconds, `fallback` seconds when left out. */
export const durationOr = (name: string, description: string, fallback: number) =>
  Flag.String(name).pipe(
    Flag.withMetavar("<d>"),
    Flag.withDescription(description),
    parsedBy(name, parseDurationSeconds),
    Flag.withDefault(fallback),
  )

/** A number flag checked by `valid`; `expected` says what it takes. */
const number = (flag: Flag.Flag<number>, valid: (value: number) => boolean, expected: string, description: string) =>
  optional(
    flag.pipe(
      Flag.withMetavar("<n>"),
      Flag.withDescription(description),
      Flag.filter(valid, () => expected),
    ),
  )

/** A repeatable text flag: every value in order, none when it is not given. */
export const repeated = (name: string, metavar: string, description: string) =>
  Flag.String(name).pipe(Flag.withMetavar(metavar), Flag.withDescription(description), Flag.atLeast(0))

/** A path to a file that must exist: a missing one is a usage error (exit 2) before anything runs. */
export const existingFile = (name: string, metavar: string, description: string) =>
  optional(Flag.File(name, { mustExist: true }).pipe(Flag.withMetavar(metavar), Flag.withDescription(description)))

/** Warns when the secrets file is open to every user of the machine; the command goes on, the modes are its owner's. */
const warnReadableByAll = (path: string) =>
  Effect.sync(() => {
    // Windows has no such mode bits: Node reports every file as readable by all.
    if (process.platform !== "win32" && (statSync(path).mode & 0o004) !== 0)
      console.error(
        `warning: ${warning("secrets_file_open", `every user of this machine can read ${path}: chmod 600 ${path}`)}`,
      )
    return path
  })

export const secretsFile = optional(
  Flag.File("secrets-file", { mustExist: true }).pipe(
    Flag.withMetavar("<path>"),
    Flag.withDescription(".env file with secret values (values never enter the load plan)"),
    Flag.mapEffect(warnReadableByAll),
  ),
)

/** `--secret-source`, в порядке приоритета; вместе с `--secrets-file` спорит о том же. */
export const secretSources = Flag.String("secret-source").pipe(
  Flag.withMetavar("<source>"),
  Flag.withDescription(
    "Where the scenario's secrets come from, repeatable, the first that has a value wins: env, stdin (a JSON object), file:<path>, 'cmd: op read op://load/{name}/value', 'url: https://...{name}' or a name from secretSources of your settings file. Without it: --secrets-file, then the environment",
  ),
  parsedBy("secret-source", (raw: string) => parseSecretSource(raw)),
  Flag.atLeast(0),
)

/** Rows of `secretData` tables, wherever a scenario really runs. */
export const secretDataFlag = repeated(
  "secret-data",
  "<name=file>",
  "Rows of this secretData table of the README: a CSV or JSON file with its columns (repeatable). The rows go beside the secrets and never enter the plan or a report",
)

/** `run` and `compile` only: `check --data` prints the tables instead. */
export const dataFlag = repeated(
  "data",
  "<name=file>",
  "Read this table of the README's data from another file with the same columns (repeatable); a data file of your own is another scenario",
)

export const allowCommandsFlag = toggle(
  "allow-commands",
  "Start the programs the folder names (`command` of README's data, `before` and `after` of a profile) without asking. They run with your rights: read them first",
)

const MAX_FLAG_ITERATIONS = 10_000_000
/** What a LOAD/ folder compiles with: the target, the schedule (or a profile), the model and the stop. */
export const compileFlags = {
  target: repeated(
    "target",
    "<url|name=url>",
    "Target origin, e.g. https://shop.example.com; repeat it as <name>=<url> for several Arazzo sourceDescriptions",
  ),
  profile: text(
    "profile",
    "<name>",
    "Run a profile of x-capacitylab-load.runs (schedule, VUs, stop, gate, tags). Flags override it: --rps/--duration change a constant profile's field, --stages replaces the schedule, --start-rps changes a staircase's start",
  ),
  env: text(
    "env",
    "<name>",
    "Run against an environment of x-capacitylab-load.environments: its targets, region, profile, data, variables and secret names. A profile and flags override it",
  ),
  var: repeated(
    "var",
    "<name=value>",
    "Value of a variable the README declares (repeatable); wins over --vars, the profile, CAPACITYLAB_VAR_<NAME> and its default",
  ),
  vars: existingFile("vars", "<path>", "Values of the README's variables from a .yaml, .json or .env file"),
  workflow: repeated(
    "workflow",
    "<id>",
    "Run only this workflow of the mix or background (repeatable), each at its own rate of the full run; setup and teardown still run, and --rps/--stages/--users are the load of the chosen part",
  ),
  smoke: toggle("smoke", "Run 1 iteration of every workflow in x-capacitylab-load.mix"),
  debug: optional(
    Flag.Literals("debug", ["headers", "full"]).pipe(
      Flag.withOptionalValue("headers"),
      Flag.withDescription(
        "Run 1 iteration of every workflow and keep a journal of each request, wait and step: its headers, or with =full its bodies too (up to 64 KiB each). Secrets are hidden. Takes no rate flags; a profile gives its pauses and tags, not its schedule or gate",
      ),
    ),
  ),
  rps: number(
    Flag.Finite("rps"),
    (n) => n > 0,
    "a rate above 0",
    "Total rate across workflows, split by the mix weights (default: x-capacitylab-load.model.nominalRate)",
  ),
  requestsPerSecond: number(
    Flag.Finite("requests-per-second"),
    (n) => n > 0,
    "a rate above 0",
    "Total rate in requests instead of iterations (--rps): divided by the requests an iteration sends on average. A scenario with conditions or loops needs requestsPerIteration in its profile",
  ),
  duration: duration("duration", "Constant-rate duration, e.g. 30s, 2m, 3h (default: 30s)"),
  iterations: number(
    Flag.Int("iterations"),
    (n) => n >= 1 && n <= MAX_FLAG_ITERATIONS,
    `a whole number from 1 to ${MAX_FLAG_ITERATIONS}`,
    "Run exactly this many iterations, divided by the mix weights: at the run's rate, or by the users of a closed model. --duration is then the longest it may take; what did not start by then is reported as not started",
  ),
  stages: parsed(
    "stages",
    "<rps:d,...>",
    "Stepped schedule; each stage ramps linearly from the previous target to its own, repeat a target to hold it, `=` jumps to it at once, e.g. 10:10s,10:60s,=400:2m,=0:30s (overrides --rps/--duration)",
    parseStages,
  ),
  startRps: number(
    Flag.Finite("start-rps"),
    (n) => n >= 0,
    "a rate of 0 or more",
    "Initial rate for --stages (default: the first stage's target)",
  ),
  maxVus: number(
    Flag.Int("max-vus"),
    (n) => n >= 1,
    "a whole number of 1 or more",
    `Maximum total VUs across workflows (default: each workflow gets what its rate, pauses and holds need; at most ${ENGINE_MAX_IN_FLIGHT})`,
  ),
  users: number(
    Flag.Int("users"),
    (n) => n >= 1 && n <= MAX_RUN_VUS,
    `a whole number from 1 to ${MAX_RUN_VUS}`,
    "(closed model) Concurrent users, split by mix weight (default: x-capacitylab-load.model.users)",
  ),
  maxRate: number(
    Flag.Finite("max-rate"),
    (n) => n > 0,
    "a rate above 0 iterations/s",
    "(closed model) Iterations/s ceiling across all users",
  ),
  rampUp: duration(
    "ramp-up",
    "(closed model) Start the users linearly over <d>, e.g. 1m (default: model.rampUp, else 0)",
  ),
  warmup: duration(
    "warmup",
    "Warm the target up for <d> before the schedule, at its starting rate: paid like the rest, outside the totals, the SLO and the gate. A closed model warms up from its ramp-up on",
  ),
  pauses: parsed(
    "pauses",
    "<factor>",
    "Multiply every pause of the scenario: off, x0.5, x2 or as-written (default); a pause with force: true stays. Not comparable with a run at other pauses",
    parsePauseFactor,
  ),
  seed: parsed(
    "seed",
    "<text>",
    "What the random pauses, branches, arrivals, values and rows come from: a run with the same seed repeats them (default: the run id). uuid and idempotency keys stay new",
    parseSeed,
  ),
  stopWhen: parsed(
    "stop-when",
    "<spec>",
    `Stop when the target breaks an SLO: p50|p90|p95|p99>Nms|Ns, errors>N%, p99.9|avg|max>300ms, errors_count>10, requests_rate<1000/s, checks>N% (failed checks) and/or ${stepBoundsHelp(">")}, e.g. "p95>800ms,errors>5%"; "slo" uses x-capacitylab-load.slo, "none" disables. Replaces the document's stop; judged per stage`,
    parseStopWhen,
  ),
  stopWindow: duration("stop-window", "How long a stage runs before it is judged (default: the document's, else 20s)"),
  resolve: repeated(
    "resolve",
    "<host:port:address>",
    "Connect to this address instead of asking DNS, e.g. shop.example.com:443:203.0.113.7 (repeatable, several addresses with commas); Host, SNI and the certificate check stay by the name",
  ),
  insecure: toggle("insecure", "Skip TLS certificate verification (staging self-signed certs)"),
  adaptiveHold: toggle(
    "adaptive-hold",
    "Close each hold of the schedule as soon as its verdict is clear: a fail at once, a stable pass after 20s; otherwise the hold runs its full duration (the price is for the full one)",
  ),
  search: parsed(
    "search",
    "<from..to>",
    "Find the capacity between from and to iterations/s (a scenario with rooms: games in play at once, whole numbers): double from the first stage, then halve the gap until --precision; each stage ends once its verdict against the SLO is clear. Replaces --rps/--stages; rate search and --adaptive-hold share decisions across regions, room search stays in one region",
    parseSearchRange,
  ),
  precision: parsed(
    "precision",
    "<pct>",
    `(--search) Stop once the gap between the last pass and the first fail is at most this share of the last pass (default ${DEFAULT_SEARCH_PRECISION * 100}%, 1%..50%)`,
    parseSearchPrecision,
  ),
  hold: parsed(
    "hold",
    "<min..max>",
    `(--search) A stage passes no earlier than min and runs at most max (default ${DEFAULT_SEARCH_HOLD.minSeconds}s..${DEFAULT_SEARCH_HOLD.maxSeconds}s; rooms ${DEFAULT_ROOM_SEARCH_HOLD.minSeconds}s..${DEFAULT_ROOM_SEARCH_HOLD.maxSeconds}s after seating); the price is for every stage at max`,
    parseSearchHold,
  ),
  slo: parsed(
    "slo",
    "<spec>",
    `(--search) The SLO each stage is judged by: p50|p90|p95|p99<Nms|Ns, errors<N%, p99.9|avg|max<300ms, checks<N% (failed checks) and/or ${stepBoundsHelp("<")}, e.g. "p95<800ms,errors<1%" (default: x-capacitylab-load.slo aggregate, else default)`,
    parseSlo,
  ),
}
export type CompileFlags = Command.Command.Config.Infer<typeof compileFlags>

/** `1%` or a share such as 0.01, as in a profile's gate. A bare 1 or more is ambiguous (1 % or 100 %?) and refused. */
const gateShare = (name: string, max: number, example: string, description: string) =>
  parsed(name, "<pct>", description, (raw) => {
    if (ambiguousShare(raw))
      return Result.fail(`write it with % (e.g. ${raw.trim()}%) or as a share such as ${example}`)
    const share = parseShare(raw, max)
    return share === undefined
      ? Result.fail(`a share from 0% to ${max * 100}%, e.g. ${example}`)
      : Result.succeed(share)
  })

/** The verdict as files; cli/output.ts reads their paths from the arguments and writes them when the command ends. */
export const verdictFlags = {
  verdict: text(
    VERDICT_FLAG,
    "<path>",
    "Write the verdict as JSON (capacitylab.verdict/1): every condition with its value, limit and outcome, and the gate; written also when the run did not start",
  ),
  junit: text(
    JUNIT_FLAG,
    "<path>",
    "Write the verdict as JUnit XML, a test case per condition and gate rule: GitLab, Jenkins and Azure show it by themselves",
  ),
  dotenv: text(
    DOTENV_FLAG,
    "<path>",
    "Write the outcome as LOAD_* variables, one per line: GitLab passes such a file to the next jobs (artifacts: reports: dotenv)",
  ),
  csv: text(
    CSV_FLAG,
    "<folder>",
    "Write the tables of the run (steps, stages, workflows, errors, timeline, verdict) as CSV files into this folder. Do not average percentiles of several rows",
  ),
}
/** The percentiles a person wants to see (3.16); the run and its summary do not change. */
export const SUMMARY_MODES = ["compact", "full", "off"] as const
export type SummaryMode = (typeof SUMMARY_MODES)[number]
export const viewFlags = {
  percentiles: parsed(
    "percentiles",
    "<list>",
    "Show these percentiles of the run, its stages, steps and workflows, from the histograms of the summary: up to 8, e.g. 50,95,99.9,max. Applies to the text, --markdown, --report and --csv",
    (raw) => parsePercentiles(raw.split(",")),
  ),
  timeUnit: optional(
    Flag.Literals("time-unit", TIME_UNITS).pipe(
      Flag.withDescription("Unit of the times shown by --percentiles (default: auto); a CSV always has ms"),
    ),
  ),
  summaryMode: optional(
    Flag.Literals("summary-mode", SUMMARY_MODES).pipe(
      Flag.withDescription(
        "What is printed about a finished run: compact (default) has the verdict, limits, stages and up to 20 steps; full adds the phases of a request, workflows and the steps of every stage; off leaves the verdict and the link. Files, the gate and the exit code are the same",
      ),
    ),
  ),
}
/** The table asked for by the flags or the profile; undefined: the output as it always was. */
export const viewOf = (
  { percentiles, timeUnit }: Command.Command.Config.Infer<typeof viewFlags>,
  profile?: Readonly<{ view?: TimesView }>,
): TimesView | undefined =>
  percentiles === undefined && timeUnit === undefined
    ? profile?.view
    : {
        percentiles: percentiles ?? profile?.view?.percentiles ?? DEFAULT_PERCENTILES,
        unit: timeUnit ?? profile?.view?.unit ?? "auto",
        columns: profile?.view?.columns ?? VIEW_COLUMNS,
      }

export const verdictRequested = (flags: Command.Command.Config.Infer<typeof verdictFlags>) =>
  flags.verdict !== undefined || flags.junit !== undefined

/** Подготовка отдельно от нагрузки: файл с выходами остаётся у пользователя, поэтому только в прогоне на своей машине. */
export const setupFlags = {
  saveSetupOutputs: text(
    "save-setup-outputs",
    "<file.json>",
    "(offline) Keep the setup's outputs in this file (mode 0600) and leave the teardown for --only-teardown",
  ),
  noSetup: toggle("no-setup", "(offline) Run the load alone, without setup and teardown"),
  onlyTeardown: toggle("only-teardown", "(offline) Run the teardown alone, no load"),
  setupOutputs: text(
    "setup-outputs",
    "<file.json>",
    "(--no-setup, --only-teardown) The file --save-setup-outputs wrote; one of another scenario is refused",
  ),
}
type SetupFlags = Command.Command.Config.Infer<typeof setupFlags>

export const setupFlagNames = (flags: SetupFlags): readonly string[] => [
  ...(flags.saveSetupOutputs === undefined ? [] : ["--save-setup-outputs"]),
  ...(flags.noSetup ? ["--no-setup"] : []),
  ...(flags.onlyTeardown ? ["--only-teardown"] : []),
  ...(flags.setupOutputs === undefined ? [] : ["--setup-outputs"]),
]

/** Ключи движка; чего он не сочетает — отказ до запуска. */
export function setupArgs(flags: SetupFlags): Result.Result<readonly string[], string> {
  const { saveSetupOutputs: save, setupOutputs: from, noSetup, onlyTeardown } = flags
  if (noSetup && onlyTeardown) return Result.fail("--no-setup and --only-teardown do not go together")
  if (save !== undefined && (noSetup || onlyTeardown)) return Result.fail("--save-setup-outputs needs the setup to run")
  if (from !== undefined && !noSetup && !onlyTeardown)
    return Result.fail("--setup-outputs goes with --no-setup or --only-teardown")
  if (from !== undefined && !existsSync(from)) return Result.fail(`--setup-outputs: ${from} does not exist`)
  return Result.succeed([
    ...(save === undefined ? [] : ["--save-setup-outputs", resolve(save)]),
    ...(noSetup ? ["--no-setup"] : []),
    ...(onlyTeardown ? ["--only-teardown"] : []),
    ...(from === undefined ? [] : ["--setup-outputs", resolve(from)]),
  ])
}

/** Where the debug journal goes. */
export const debugFile = text(
  "debug-file",
  "<path.jsonl>",
  "(--debug) The journal's file, one JSON record a line (default: capacitylab-debug-<run>.jsonl); an existing file is refused",
)

/** The journal's file of this run, refused before anything is sent when it exists. `run` may still be unknown. */
export function debugFileOf(
  flags: CompileFlags,
  file: string | undefined,
  run: string,
): Result.Result<string | undefined, string> {
  if (flags.debug === undefined)
    return file === undefined ? Result.succeed(undefined) : Result.fail("--debug-file belongs to --debug: add it")
  const path = file ?? `capacitylab-debug-${run}.jsonl`
  return existsSync(path)
    ? Result.fail(`${path} already exists: the journal is not written over a file, choose another --debug-file`)
    : Result.succeed(path)
}

/** The release gate: `--gate`, `--no-gate` (a profile's gate off), and either limit, which implies `--gate`. */
export const gateFlags = {
  gate: optional(
    Flag.Boolean("gate").pipe(
      Flag.withDescription(
        "Exit 3 (or 5 to 10, see help exit-codes) when the run stopped on an SLO breach, had errors at or above --gate-errors, or its p95 is worse than a comparable baseline by more than --gate-p95; --no-gate runs a profile that declares gate without it",
      ),
    ),
  ),
  gateErrors: gateShare("gate-errors", 1, "0.01", "Error share that fails the gate (default 1%); implies --gate"),
  gateP95: gateShare(
    "gate-p95",
    10,
    "0.2",
    "Allowed p95 regression against the baseline (default 20%); implies --gate",
  ),
  failOnSlo: toggle(
    "fail-on-slo",
    `The short gate: exit 3 when the run breaks a condition of its stop, else of x-capacitylab-load.slo, or, when none of them limits errors, has ${FAIL_ON_SLO_GATE.maxErrorRatio * 100}% errors or more; no baseline is compared. The last line of stdout is capacitylab.cli/1. A --gate flag or a profile's gate keeps its own limits`,
  ),
}
export type GateFlags = Command.Command.Config.Infer<typeof gateFlags>

/** Whether the flags ask for the gate. */
export const gateRequested = (flags: GateFlags) =>
  flags.gate === true || flags.gateErrors !== undefined || flags.gateP95 !== undefined || flags.failOnSlo

/** The gate a run uses: a profile's `gate`, with the `--gate*` limits overriding it; `--no-gate` turns it off. */
export function effectiveGate(flags: GateFlags, profile?: RunProfile): Result.Result<GateOptions | undefined, string> {
  if (flags.gate === false && gateRequested(flags))
    return Result.fail("--no-gate cannot be combined with --gate-errors, --gate-p95 or --fail-on-slo.")
  if (flags.gate === false) return Result.succeed(undefined)
  const limits = flags.gate === true || flags.gateErrors !== undefined || flags.gateP95 !== undefined
  if (!limits && profile?.gate === undefined) return Result.succeed(flags.failOnSlo ? FAIL_ON_SLO_GATE : undefined)
  const base = profile?.gate ?? DEFAULT_GATE
  return Result.succeed({
    maxErrorRatio: flags.gateErrors ?? base.maxErrorRatio,
    maxP95Regression: flags.gateP95 ?? base.maxP95Regression,
    ...(base.regression === undefined ? {} : { regression: base.regression }),
  })
}

/** What every command of both CLIs takes (cli/output.ts reads them from the arguments). */
export const outputFlags = [
  GlobalFlag.Setting(JSON_FLAG)({
    flag: toggle(
      JSON_FLAG,
      "Print one line of JSON (capacitylab.cli/1) to stdout: the reason, the exit code and the data; text for people goes to stderr",
    ),
  }),
  GlobalFlag.Setting(LEGACY_EXIT_CODES_FLAG)({
    flag: toggle(
      LEGACY_EXIT_CODES_FLAG,
      "Return the exit codes used before `help exit-codes` (1 for every failure without a code of its own); for two releases",
    ),
  }),
] as const

/** `help exit-codes`. */
export const help = Command.make("help", { topic: Argument.Literals("topic", ["exit-codes"]) }, () =>
  Effect.sync(() => {
    addData({ exit_codes: EXIT_CODES })
    console.log(exitCodesTable())
  }),
).pipe(Command.withDescription("Print a reference table: help exit-codes"))

/** The gate's verdict as both CLIs print it. */
export function printGate(result: GateResult): void {
  console.log(`Gate: ${result.passed ? "passed" : "FAILED"}`)
  for (const failure of result.failures) console.log(`  - ${failure}`)
  for (const note of result.notes) console.log(`  note: ${note}`)
}

/**
 * The capacity search of a run: `--search` (with `--precision` and `--hold`) or a search profile; the flags replace
 * the profile's range, precision and hold. `--precision`, `--hold` and `--slo` belong to a search.
 */
function searchOf(flags: CompileFlags, profile?: RunProfile): Result.Result<CompileSpecOptions["search"], string> {
  const base =
    flags.search !== undefined
      ? {
          precision: DEFAULT_SEARCH_PRECISION,
          holdMinSeconds: DEFAULT_SEARCH_HOLD.minSeconds,
          holdMaxSeconds: DEFAULT_SEARCH_HOLD.maxSeconds,
          ...profile?.search,
          ...flags.search,
        }
      : profile?.search
  if (base === undefined) {
    const stray = [
      flags.precision !== undefined ? "--precision" : "",
      flags.hold !== undefined ? "--hold" : "",
      flags.slo !== undefined ? "--slo" : "",
    ].filter(Boolean)
    return stray.length > 0
      ? Result.fail(
          `${stray.join(", ")} belong${stray.length === 1 ? "s" : ""} to a capacity search: add --search <from..to> (for another run, --stop-when sets the SLO stop)`,
        )
      : Result.succeed(undefined)
  }
  // Neither --hold nor the profile's hold: a search of rooms replaces the default (roomSearchOf).
  const holdDefaulted =
    flags.hold === undefined && (profile?.search === undefined || profile.search.holdDefaulted === true)
  return Result.succeed({
    ...base,
    ...(flags.precision === undefined ? {} : { precision: flags.precision }),
    ...(flags.hold ?? {}),
    ...(holdDefaulted ? { holdDefaulted: true } : {}),
  })
}

/** Flags of a schedule: a debug run has none. */
const SCHEDULE_FLAGS = {
  rps: "--rps",
  requestsPerSecond: "--requests-per-second",
  duration: "--duration",
  iterations: "--iterations",
  stages: "--stages",
  startRps: "--start-rps",
  maxVus: "--max-vus",
  users: "--users",
  maxRate: "--max-rate",
  rampUp: "--ramp-up",
  warmup: "--warmup",
  search: "--search",
  precision: "--precision",
  hold: "--hold",
  slo: "--slo",
} as const satisfies Partial<Record<keyof CompileFlags, string>>

/** Whether the flags name a load of their own. */
export const hasSchedule = (flags: CompileFlags): boolean =>
  Object.keys(SCHEDULE_FLAGS).some((flag) => flags[flag as keyof typeof SCHEDULE_FLAGS] !== undefined)

/** What a debug run takes from a profile: nothing of its load. */
const debugProfile = ({ name, pauseFactor, seed, tags, view }: RunProfile): RunProfile => ({
  name,
  ...(view === undefined ? {} : { view }),
  ...(pauseFactor === undefined ? {} : { pauseFactor }),
  ...(seed === undefined ? {} : { seed }),
  ...(tags === undefined ? {} : { tags }),
})

/** The profile a run uses: with `--debug` without its schedule, stop and gate. */
export const profileOf = (flags: CompileFlags, profile: RunProfile | undefined): RunProfile | undefined =>
  flags.debug === undefined || profile === undefined ? profile : debugProfile(profile)

/** What of the profile a flag replaced: `run` says it before the start. */
export function overridesOf(flags: CompileFlags, profile: RunProfile | undefined): string[] {
  if (profile === undefined || flags.debug !== undefined) return []
  const steady = profile.stages === undefined
  const rows: ReadonlyArray<readonly [flag: string, given: unknown, ...replaced: (string | false | 0 | undefined)[]]> =
    [
      [
        "--iterations",
        flags.iterations,
        profile.durationSeconds && "duration",
        !steady && "stages",
        profile.budget && "iterations",
        profile.userStages && "stages",
      ],
      ["--rps", flags.rps, profile.rps && "rps", profile.requestsPerSecond && "requestsPerSecond", !steady && "stages"],
      [
        "--requests-per-second",
        flags.requestsPerSecond,
        profile.requestsPerSecond && "requestsPerSecond",
        profile.rps && "rps",
        !steady && "stages",
      ],
      ["--duration", flags.duration, profile.durationSeconds && "duration", !steady && "stages"],
      [
        "--stages",
        flags.stages,
        profile.stages && "stages",
        profile.rps && "rps",
        profile.durationSeconds && "duration",
      ],
      ["--start-rps", flags.startRps, profile.startRps !== undefined && "start"],
      [
        "--search",
        flags.search,
        profile.stages && "stages",
        profile.rps && "rps",
        profile.durationSeconds && "duration",
      ],
      ["--users", flags.users, profile.users && "users", profile.userStages && "stages"],
      ["--max-rate", flags.maxRate, profile.maxRate && "maxRate"],
      ["--ramp-up", flags.rampUp, profile.rampUpSeconds !== undefined && "rampUp"],
      ["--warmup", flags.warmup, profile.warmupSeconds !== undefined && "warmup"],
      ["--max-vus", flags.maxVus, profile.maxVUs && "maxVUs"],
      ["--pauses", flags.pauses, profile.pauseFactor !== undefined && "pauses"],
      ["--stop-when", flags.stopWhen, profile.stop && "stop"],
    ]
  return rows.flatMap(([flag, given, ...names]) => {
    const replaced = [...new Set(names.filter((name) => typeof name === "string"))]
    return given === undefined || replaced.length === 0
      ? []
      : [`${flag} replaced ${replaced.join(", ")} of profile ${profile.name}`]
  })
}

export function buildCompileOptions(
  flags: CompileFlags,
  profile?: RunProfile,
): Result.Result<CompileSpecOptions, string> {
  if (flags.debug !== undefined) {
    const extra = Object.entries(SCHEDULE_FLAGS).flatMap(([flag, name]) =>
      flags[flag as keyof typeof SCHEDULE_FLAGS] === undefined ? [] : [name],
    )
    if (extra.length > 0) return Result.fail(`--debug runs every workflow once: drop ${extra.join(", ")}`)
    if (flags.adaptiveHold) return Result.fail("--debug runs every workflow once: drop --adaptive-hold")
  }
  let target: string | undefined
  const targets: Record<string, string> = {}
  for (const raw of flags.target) {
    const named = /^([A-Za-z0-9_-]+)=([a-z][a-z0-9+.-]*:\/\/.+)$/u.exec(raw)
    if (named) {
      targets[named[1]!] = named[2]!
    } else if (target === undefined) {
      target = raw
    } else {
      return Result.fail(`Multiple unnamed --target values ("${raw}"); name each source as --target <name>=<url>`)
    }
  }
  const hosts: HostRules[number][] = []
  for (const text of flags.resolve) {
    const rule = resolveRule(text)
    if (typeof rule === "string") return Result.fail(rule)
    if (hosts.some(({ match }) => match === rule.match))
      return Result.fail(`--resolve names ${rule.match} twice: list its addresses with commas`)
    hosts.push(rule)
  }
  if (flags.iterations !== undefined) {
    const extra = [flags.smoke && "--smoke", flags.search && "--search", flags.stages && "--stages"].filter(Boolean)
    if (extra.length > 0) return Result.fail(`--iterations gives the length of the run: drop ${extra.join(", ")}`)
  }
  if (flags.requestsPerSecond !== undefined) {
    const other = (["rps", "stages", "startRps", "iterations", "search", "users", "maxRate"] as const).find(
      (flag) => flags[flag] !== undefined,
    )
    if (other !== undefined)
      return Result.fail(`--requests-per-second is the load by itself: drop ${SCHEDULE_FLAGS[other]}`)
  }
  /** A flag with another load leaves the profile's behind; the averages of its workflows stay true. */
  const requests =
    flags.requestsPerSecond !== undefined
      ? {
          requestsPerSecond: flags.requestsPerSecond,
          ...(profile?.requestsPerIteration === undefined
            ? {}
            : { requestsPerIteration: profile.requestsPerIteration }),
        }
      : profile === undefined || [flags.rps, flags.stages, flags.iterations, flags.search].some((x) => x !== undefined)
        ? {}
        : profile.unit !== undefined && flags.duration !== undefined
          ? {}
          : requestKeys(profile)
  let { rps, stages, startRps, maxVus: maxVUs, users, maxRate } = flags
  const searchResult = searchOf(flags, profile)
  if (Result.isFailure(searchResult)) return Result.fail(searchResult.failure)
  const search = searchResult.success
  let durationSeconds = flags.duration
  let rampUpSeconds = flags.rampUp
  let warmupSeconds = flags.warmup

  // A profile fills what the flags leave out:
  // - no schedule flags: the profile's schedule;
  // - --stages: a new staircase (with --start-rps if given), the profile's schedule is dropped;
  // - --start-rps alone: the profile's staircase with that start (a constant profile refuses it);
  // - --rps / --duration: on a constant profile they replace that field and keep the other; on a
  //   staircase profile they make a constant run from the flags alone.
  // A search (from --search or the profile) replaces the schedule: it has none of its own to fill.
  if (profile !== undefined && search === undefined) {
    const staircaseProfile = profile.stages !== undefined
    if (stages !== undefined) {
      // A new staircase from the flags.
    } else if (flags.requestsPerSecond !== undefined) {
      if (!staircaseProfile) durationSeconds ??= profile.durationSeconds
    } else if (rps !== undefined || durationSeconds !== undefined || flags.iterations !== undefined) {
      if (!staircaseProfile) {
        rps ??= profile.rps
        if (flags.iterations === undefined) durationSeconds ??= profile.durationSeconds
      }
    } else if (startRps !== undefined) {
      if (!staircaseProfile) {
        return Result.fail(
          `--start-rps needs a staircase: profile "${profile.name}" is a constant rate; give --stages too`,
        )
      }
      stages = profile.stages
    } else {
      rps = profile.rps
      durationSeconds = profile.durationSeconds
      stages = profile.stages
      startRps = profile.startRps
    }
  }
  if (profile !== undefined) {
    maxVUs ??= profile.maxVUs
    users ??= profile.users
    maxRate ??= profile.maxRate
    rampUpSeconds ??= profile.rampUpSeconds
    // --search replaces the profile's schedule, and a search has no warm-up.
    if (search === undefined) warmupSeconds ??= profile.warmupSeconds
  }

  return Result.succeed({
    ...(target === undefined ? {} : { target }),
    ...(Object.keys(targets).length > 0 ? { targets } : {}),
    smoke: flags.smoke || flags.debug !== undefined,
    ...(flags.debug === undefined ? {} : { debug: flags.debug }),
    ...(rps === undefined ? {} : { rps }),
    ...requests,
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
    ...(stages === undefined ? {} : { stages }),
    ...(startRps === undefined ? {} : { startRps }),
    ...(maxVUs === undefined ? {} : { maxVUs }),
    ...(users === undefined ? {} : { users }),
    ...(maxRate === undefined ? {} : { maxRate }),
    ...(rampUpSeconds === undefined ? {} : { rampUpSeconds }),
    ...(warmupSeconds === undefined ? {} : { warmupSeconds }),
    ...(profile === undefined || search !== undefined ? {} : endKeys(profile)),
    // --users is a fixed population: the profile's stages of users go away with it.
    ...(flags.iterations !== undefined
      ? { iterations: flags.iterations }
      : profile === undefined || search !== undefined
        ? {}
        : populationKeys(
            flags.users === undefined
              ? profile
              : {
                  ...(profile.budget && { budget: profile.budget }),
                  ...(profile.maxDurationSeconds && { maxDurationSeconds: profile.maxDurationSeconds }),
                },
          )),
    ...((flags.pauses ?? profile?.pauseFactor) === undefined
      ? {}
      : { pauseFactor: (flags.pauses ?? profile?.pauseFactor)! }),
    ...((flags.seed ?? profile?.seed) === undefined ? {} : { seed: (flags.seed ?? profile?.seed)! }),
    ...(hosts.length === 0 ? {} : { hosts }),
    ...(flags.insecure ? { insecureSkipTLSVerify: true } : {}),
    ...(flags.adaptiveHold ? { adaptiveHold: true } : {}),
    ...(search === undefined ? {} : { search }),
    ...(flags.slo === undefined ? {} : { slo: flags.slo }),
    ...(flags.stopWhen === undefined ? {} : { stopWhen: flags.stopWhen }),
    ...(flags.stopWindow === undefined ? {} : { stopWindowSeconds: flags.stopWindow }),
    ...(profile?.stop === undefined ? {} : { profileStop: profile.stop }),
  })
}

/**
 * What effect/cli needs to run either CLI under Bun. Only `--help`/`-h` of its built-in flags: each
 * CLI prints its own version. A parse error prints the error and where to find help, not the whole
 * help. Neither CLI starts a child process through effect: a spawner that refuses keeps
 * `node:child_process` out of the public bundle (cli/build-cli.mjs checks it).
 */
export const cliLayer = Layer.mergeAll(
  BunFileSystem.layer,
  BunPath.layer,
  BunStdio.layer,
  BunTerminal.layer,
  CliConfig.layer({ builtIns: [GlobalFlag.Help] }),
  CliOutput.layerPresenter({
    present: (event) =>
      event._tag === "InvalidInvocation"
        ? Effect.sync(() =>
            console.error(
              `${event.errors.map((error) => error.message).join("\n")}\nSee ${event.commandPath.join(" ")} --help.`,
            ),
          )
        : CliOutput.defaultPresenter.present(event),
  }),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("no child processes")),
  ),
)

/** A refusal of the command line (exit 2), or the value. */
export const usage = <A>(result: Result.Result<A, string>) =>
  Effect.mapError(Effect.fromResult(result), (message) => new UsageError({ message }))

/**
 * How a failed command ended: a wrong command line, LOAD/ folder, plan or secret is `usage`; the service's refusal is
 * `refused`; a network that is down or a service that breaks is `generator_failed`; anything else is `no_result`.
 * Help asked for is not a failure.
 */
export function endingOf(cause: Cause.Cause<unknown>): Ending {
  if (Cause.hasInterruptsOnly(cause)) return { reason: "interrupted" }
  const error = Cause.squash(cause)
  if (CliError.isCliError(error))
    return error._tag === "ShowHelp" && error.errors.length === 0 ? PASSED : { reason: "usage" }
  if (Schema.is(UsageError)(error)) return { reason: "usage" }
  // Before 1.57 these were 1.
  if (isInputError(error)) return { reason: "usage", legacy: 1 }
  if (!Schema.is(CloudRunnerError)(error)) return { reason: "no_result" }
  if (error.code === "outside_test_window") return { reason: "window_closed" }
  if (error.code === "missing_api_key") return { reason: "refused" }
  return {
    reason: error.status !== undefined && error.status >= 400 && error.status < 500 ? "refused" : "generator_failed",
  }
}

/** The failure as `error` of the envelope. A message quotes neither the key nor a secret: errors never carry them. */
export function commandErrorOf(cause: Cause.Cause<unknown>, message: string): CommandError {
  const error = Cause.squash(cause)
  if (CliError.isCliError(error)) return { code: "usage", message }
  if (Schema.is(UsageError)(error)) return { code: error.code ?? "usage", message }
  if (Schema.is(LoadFolderError)(error)) return error.issues[0] ?? { code: "workload_invalid", message }
  if (Schema.is(CompileSpecError)(error)) return error.issues?.[0] ?? { code: "plan_refused", message }
  if (Schema.is(SecretsError)(error)) return { code: "secret_missing", message }
  if (Schema.is(CloudRunnerError)(error))
    return {
      code: error.code ?? (error.status === undefined ? "failed" : `http_${error.status}`),
      message,
      ...(error.requestId === undefined ? {} : { request_id: error.requestId }),
    }
  if (Schema.is(FileWriteError)(error)) return { code: "file_not_written", message }
  return { code: "failed", message }
}

const isInputError = Schema.is(Schema.Union([LoadFolderError, CompileSpecError, SecretsError]))

/** The reason of a failed command for people. */
function failureText(cause: Cause.Cause<unknown>): string | undefined {
  if (Cause.hasInterruptsOnly(cause)) return undefined
  const error = Cause.squash(cause)
  // ShowHelp carries the errors of a command line that did not parse.
  if (CliError.isCliError(error) && error._tag === "ShowHelp")
    return error.errors.map((one) => one.message).join("; ") || undefined
  return Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
    ? error.message
    : Cause.pretty(cause)
}

/**
 * Runs a CLI to its end and exits (BunRuntime.runMain): Ctrl+C or SIGTERM interrupts it, and a cloud run
 * being followed is stopped by its finalizer. A second Ctrl+C does not force an exit; it waits for that stop
 * like the first (#568). The exit code and the last line of stdout come from one value (cli/output.ts).
 */
export function runCli<E>(
  root: Parameters<typeof nameCommand>[0],
  program: Effect.Effect<void, E>,
  afterRun: () => void = () => {},
): void {
  redirectText()
  nameCommand(root)
  let code: number = EXIT_CODES.no_result
  const finish = Effect.fnUntraced(function* (exit: Exit.Exit<void, E>) {
    const message = Exit.isFailure(exit) ? failureText(exit.cause) : undefined
    // The parser prints its own errors (cliLayer).
    if (Exit.isFailure(exit) && message !== undefined && !CliError.isCliError(Cause.squash(exit.cause)))
      console.error(message)
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause)
      if (Schema.is(Schema.Union([LoadFolderError, CompileSpecError]))(error) && error.issues !== undefined)
        addData({ issues: error.issues })
    }
    afterRun()
    code = yield* finishOutput(
      Exit.isFailure(exit)
        ? {
            ending: endingOf(exit.cause),
            ...(message === undefined ? {} : { message, error: commandErrorOf(exit.cause, message) }),
          }
        : undefined,
    ).pipe(Effect.provide(BunFileSystem.layer))
  })
  BunRuntime.runMain(Effect.onExit(program, finish), {
    disableErrorReporting: true,
    teardown: (_exit, onExit) => {
      onExit(code)
      process.exit(code)
    },
  })
}
