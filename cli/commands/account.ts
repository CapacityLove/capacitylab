// The commands on the key and the account: me, window, baseline, compare, feedback and version.
import { serverChangeLines } from "../../shared/analysis/views/server-metrics.js"
import { Effect, Option, Result } from "effect"
import { aboutRun, addData, jsonOutput, warning } from "../output.js"
import { Argument, Command } from "effect/cli"
import { UsageError } from "../errors.js"
import { parsed, text, toggle } from "../run-options.js"
import { formatBytes } from "../../shared/run-limits.js"
import { CLI_COMMIT, systemOf } from "../release.js"
import { CLI_VERSION, compareVersions, UPDATE_COMMAND } from "../version.js"
import {
  getCloudFeedback,
  sendCloudFeedback,
  cloudCliInfo,
  clearCloudWindows,
  cloudMe,
  listCloudWindows,
  pinCloudBaseline,
  compareCloudRuns,
  setCloudWindows,
} from "../cloud-runner.js"
import { cliEnv } from "../env.js"
import { connectionFlags, connect, runIdArgument } from "./flags.js"
import { scenarioLines } from "../../shared/analysis/scenario.js"
import { printWindows, printFeedback, printDiff } from "./print.js"
import { DEFAULT_WINDOW_TZ } from "../../shared/requests.js"

/** `--allow "mon-fri 01:00-05:00; sat,sun 00:00-24:00"` → windows for `PUT /me/windows/:host`. */
function parseAllow(raw: string): Result.Result<Array<{ days: string; from: string; to: string }>, string> {
  const windows: Array<{ days: string; from: string; to: string }> = []
  for (const part of raw
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean)) {
    const match = /^(.+?)\s+(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})$/u.exec(part)
    if (!match) return Result.fail(`Invalid window "${part}": use e.g. "mon-fri 01:00-05:00"`)
    windows.push({ days: match[1]!.trim(), from: match[2]!, to: match[3]! })
  }
  return windows.length > 0
    ? Result.succeed(windows)
    : Result.fail('--allow needs at least one window, e.g. "mon-fri 01:00-05:00"')
}
/** This CLI's version and the latest one the API names. */
export const printVersion = Effect.fnUntraced(function* (apiUrlFlag: string | undefined) {
  console.log(`capacitylab-load ${CLI_VERSION}`)
  addData({ version: CLI_VERSION, commit: CLI_COMMIT, ...systemOf() })
  // A script asks what is installed: no network.
  if (jsonOutput()) return
  // No answer (offline, an old service): the version line alone.
  const latest = yield* cloudCliInfo({ apiUrl: apiUrlFlag, env: yield* cliEnv }).pipe(
    Effect.orElseSucceed((): { latest?: string } => ({})),
  )
  if (typeof latest.latest === "string") {
    const order = compareVersions(CLI_VERSION, latest.latest)
    console.log(
      order !== undefined && order < 0
        ? `Latest: ${latest.latest}. Update: ${UPDATE_COMMAND}`
        : `Latest: ${latest.latest} (up to date)`,
    )
  }
})
export const me = Command.make(
  "me",
  { connection: connectionFlags },
  Effect.fnUntraced(function* ({ connection }) {
    const me = yield* cloudMe(yield* connect(connection))
    addData({ me })
    console.log(`Key ${me.key_id} (${me.label}): ${me.balance} credits`)
    if (me.access_key)
      console.log(
        `  this key: ${me.access_key.id} (${me.access_key.label}${me.access_key.main ? ", main" : ""}), scopes ${me.access_key.scopes.join(",")}, ${me.access_key.expires_at === null ? "no expiry" : `expires ${me.access_key.expires_at}`}`,
      )
    if (me.access_key?.expires_soon)
      console.error(
        `Warning: ${warning("key_expires", `this key expires ${me.access_key.expires_at}: issue a new one (capacitylab-load keys create) and update your CI secret.`)}`,
      )
    console.log(`  ceilings: up to ${me.max_rps} iterations/s, ${me.max_duration_s}s per run`)
    if (me.max_request_bytes !== undefined && me.max_workflows !== undefined && me.max_secrets !== undefined)
      console.log(
        `  run size: up to ${formatBytes(me.max_request_bytes)} sent (the data files take most), ${me.max_workflows} workflows, ${me.max_secrets} secrets${me.max_machines === undefined ? "" : `, ${me.max_machines} machines`}`,
      )
    // Hosts a run proved are not stored on the key: every run checks the line again when it starts.
    // So "none" here does not mean a host is not proven; the key's recent runs show which ones were.
    console.log(
      `  pre-approved hosts: ${me.allowed_hosts.length > 0 ? me.allowed_hosts.join(", ") : "none"}` +
        (me.host_proof?.line ? " (any other host works once it publishes the proof line below)" : ""),
    )
    const proved = new Map<string, string>()
    for (const item of me.runs ?? [])
      for (const [host, method] of Object.entries(item.target?.host_proofs ?? {}))
        if (!proved.has(host)) proved.set(host, `${method}, run ${item.id}`)
    if (proved.size > 0)
      console.log(
        `  hosts recent runs proved with the line: ${[...proved].map(([host, how]) => `${host} (${how})`).join(", ")}`,
      )
    if (me.host_proof?.line) {
      console.log(`  host proof line: ${me.host_proof.line}`)
      console.log(
        "    publish it as a line of https://<host>/.well-known/capacitylab-verify.txt or as TXT _capacitylab-verify.<host>",
      )
      console.log("    a host that publishes it is never listed above: every run checks the line when it starts.")
      console.log(
        "    Published already (or not sure)? Just start with the smoke: capacitylab-load run ./LOAD --target https://<host> --smoke --cloud" +
          " (if the line is missing, the run does not start, costs nothing and says what to fix)",
      )
    }
    for (const entry of me.windows ?? []) printWindows(entry, "  test window ")
    for (const baseline of me.baselines ?? []) console.log(`  baseline for ${baseline.target}: run ${baseline.run_id}`)
    for (const item of (me.runs ?? []).slice(0, 3))
      console.log(`  run ${item.id}: ${item.status}${item.report_url ? ` ${item.report_url}` : ""}`)
  }),
).pipe(Command.withDescription("Show this key: balance, ceilings, the host proof line, test windows, baselines"))
export const window = Command.make(
  "window",
  {
    host: Argument.String("host").pipe(
      Argument.withDescription("The target host"),
      Argument.optional,
      Argument.map(Option.getOrUndefined),
    ),
    allow: parsed(
      "allow",
      '"<days> HH:MM-HH:MM; ..."',
      'Set the windows of <host>, e.g. "mon-fri 01:00-05:00; sat,sun 00:00-24:00"; days: mon..sun, ranges, commas or daily; 22:00-06:00 crosses midnight and belongs to its start day',
      parseAllow,
    ),
    tz: text("tz", "<IANA zone>", `Time zone of the windows (default ${DEFAULT_WINDOW_TZ}), e.g. Europe/Moscow`),
    clear: toggle("clear", "Remove the windows of <host>"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ host, allow, tz, clear, connection }) {
    if ((allow !== undefined || clear) && host === undefined)
      return yield* new UsageError({ message: "Missing <host>: window <host> --allow ... or --clear." })
    if (allow !== undefined && clear) return yield* new UsageError({ message: "Use either --allow or --clear." })
    if (tz !== undefined && allow === undefined)
      return yield* new UsageError({ message: "--tz goes with --allow: give the windows too." })
    if (clear) {
      const cleared = yield* clearCloudWindows({ ...(yield* connect(connection)), host: host! })
      addData(cleared)
      console.log(
        cleared.removed
          ? `Removed the test windows of ${cleared.host}: runs may start any time`
          : `${cleared.host} had no test windows`,
      )
      return
    }
    if (allow !== undefined) {
      const set = yield* setCloudWindows({
        ...(yield* connect(connection)),
        host: host!,
        windows: allow,
        ...(tz ? { tz } : {}),
      })
      addData({ windows: [set] })
      printWindows(set)
      return
    }
    const all = yield* listCloudWindows(yield* connect(connection))
    const shown = host ? all.filter((entry) => entry.host === host.toLowerCase()) : all
    addData({ windows: shown })
    if (shown.length === 0)
      console.log(
        host ? `${host} has no test windows: runs may start any time` : "No test windows: runs may start any time",
      )
    for (const entry of shown) printWindows(entry)
  }),
).pipe(
  Command.withDescription(
    "Show the test windows of your hosts; with --allow set them for <host>, with --clear remove them. Cloud runs on that host start only inside a window (smoke runs always)",
  ),
)
export const baseline = Command.make(
  "baseline",
  { id: runIdArgument, connection: connectionFlags },
  Effect.fnUntraced(function* ({ id, connection }) {
    const pinned = yield* pinCloudBaseline({ runId: id, ...(yield* connect(connection)) })
    addData({ baseline: pinned })
    console.log(`Pinned run ${pinned.run_id} as the baseline for ${pinned.target} (${pinned.pinned_at})`)
  }),
).pipe(
  Command.withDescription(
    "Pin that finished run as the baseline: later runs of this key on its target compare with it instead of the previous run (re-pin to replace it)",
  ),
)
export const compare = Command.make(
  "compare",
  {
    base: Argument.String("base-run-id").pipe(Argument.withDescription("The run to compare with (the baseline)")),
    id: Argument.String("run-id").pipe(Argument.withDescription("The run to compare")),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ base, id, connection }) {
    const out = yield* compareCloudRuns({ baseId: base, runId: id, ...(yield* connect(connection)) })
    aboutRun(out.run_id)
    addData(out)
    console.log(`Run ${out.run_id.slice(0, 8)} against run ${out.base_run_id.slice(0, 8)}:`)
    const { factors, findings } = out
    if (out.scenario_diff !== undefined) for (const line of scenarioLines(out.scenario_diff)) console.log(line)
    printDiff({ factors, findings, unchanged: out.unchanged }, { all: true })
    // "Nothing changed" only when something was compared: a blocking factor means no comparison at all.
    if (findings.length === 0 && !factors.some((f) => f.effect === "blocks"))
      console.log("  nothing changed beyond the allowed regression")
    for (const line of serverChangeLines(out.server_metrics ?? [])) console.log(line)
  }),
).pipe(
  Command.withDescription(
    "Compare two finished runs: what changed in <run-id> against <base-run-id> (limit, p95 by step and held rate, new error reasons, cache, LLM and voice) and which differences between them explain it",
  ),
)
export const feedback = Command.make(
  "feedback",
  {
    message: Argument.String("text").pipe(Argument.withDescription("What went wrong or where you got stuck")),
    run: text("run", "<run-id>", "The run it is about"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ message, run: runId, connection }) {
    const item = yield* sendCloudFeedback({ ...(yield* connect(connection)), message, runId })
    addData({ feedback: item })
    printFeedback(item)
    console.log(`Check for a reply later: capacitylab-load feedback-status ${item.id}`)
  }),
).pipe(Command.withDescription("Tell CapacityLab what went wrong or where you got stuck; prints an id (fb_...)"))
export const feedbackStatus = Command.make(
  "feedback-status",
  { id: Argument.String("id").pipe(Argument.withDescription("The feedback id (fb_...)")), connection: connectionFlags },
  Effect.fnUntraced(function* ({ id, connection }) {
    const item = yield* getCloudFeedback({ ...(yield* connect(connection)), feedbackId: id })
    addData({ feedback: item })
    printFeedback(item)
  }),
).pipe(Command.withDescription("Show the status of that feedback and any reply"))
export const version = Command.make("version", { apiUrl: connectionFlags.apiUrl }, ({ apiUrl }) =>
  printVersion(apiUrl),
).pipe(Command.withDescription("Print this CLI's version and whether a newer one is available"))
