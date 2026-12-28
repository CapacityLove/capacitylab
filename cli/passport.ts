/**
 * What a run says about where it came from (`client` of the request): the command, the settings with their sources and
 * the CI build. Secret values never enter it: only known flags are printed, secret ones as `***`, and any value of the
 * run's secrets found in a line is replaced too.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import {
  CLIENT_LINE_MAX,
  CLIENT_SECRETS_MAX,
  CLIENT_SETTINGS_MAX,
  type ClientInfo,
} from "../shared/analysis/client-info.js"
import type { CompileFlags } from "./run-options.js"
import type { ParsedLoadFolder } from "./folder.js"
import type { ReportLinks } from "../shared/analysis/links.js"
import type { LintOff } from "./lint/codes.js"
import type { RunProfile } from "./profiles.js"
import { DEFAULT_DURATION_SECONDS, type CompiledExecutionSpec, type CompileSpecOptions } from "./spec.js"
import { stageLabel } from "./schedule-forms.js"
import { CLI_VERSION } from "./version.js"

type Setting = ClientInfo["settings"][number]
type Source = Setting["source"]
type Environment = Readonly<Record<string, string | undefined>>

const HIDDEN = "***"

/** Flags of `run` a passport may name. A flag missing here is not printed at all, so a new one is private by default. */
const FLAGS: Readonly<Record<string, "toggle" | "value" | "url">> = {
  cloud: "toggle",
  smoke: "toggle",
  debug: "toggle",
  insecure: "toggle",
  "adaptive-hold": "toggle",
  "allow-overlap": "toggle",
  armed: "toggle",
  detach: "toggle",
  "when-window-opens": "toggle",
  program: "toggle",
  share: "toggle",
  otel: "toggle",
  gate: "toggle",
  "no-gate": "toggle",
  "pin-baseline": "toggle",
  target: "url",
  "api-url": "url",
  profile: "value",
  dotenv: "value",
  "max-wait": "value",
  env: "value",
  rps: "value",
  duration: "value",
  stages: "value",
  "start-rps": "value",
  "requests-per-second": "value",
  "max-vus": "value",
  users: "value",
  "max-rate": "value",
  "ramp-up": "value",
  warmup: "value",
  search: "value",
  precision: "value",
  hold: "value",
  slo: "value",
  "stop-when": "value",
  "stop-window": "value",
  "gate-errors": "value",
  "gate-p95": "value",
  region: "value",
  regions: "value",
  machines: "value",
  "machine-size": "value",
  baseline: "value",
  tag: "value",
  at: "value",
  "wait-for-slot": "value",
  "wait-for-window": "value",
  "confirm-ratio": "value",
  "confirm-duration": "value",
  "soak-duration": "value",
}
export const PASSPORT_FLAGS = Object.keys(FLAGS)
/** Named like a secret: the flag shows that it was given, never with what. */
const SECRET_FLAG = /secret|key|token|password|header|auth/u

/** A URL without its login, query and fragment; not a URL — hidden. */
function plainUrl(raw: string): string {
  const named = /^([A-Za-z0-9_-]+=)(?=https?:)/u.exec(raw)?.[1] ?? ""
  const url = URL.parse(raw.slice(named.length))
  if (url === null) return HIDDEN
  return `${named}${url.origin}${url.pathname === "/" ? "" : url.pathname}`
}

/** The command as typed, reduced to the known flags: `capacitylab-load run --profile release --rps 100`. */
export function commandLine(argv: readonly string[]): string {
  // `local run` is one command of two words.
  const words = argv[0] === "local" ? 2 : 1
  const rest = argv.slice(words)
  const parts = ["capacitylab-load", ...argv.slice(0, words).filter((word) => /^[a-z-]+$/u.test(word))]
  for (let i = 0; i < rest.length; i++) {
    const match = /^--([a-z0-9-]+)(?:=(.*))?$/su.exec(rest[i]!)
    if (match === null) continue
    const name = match[1]!
    const kind = FLAGS[name]
    const next = rest[i + 1]
    const inline = match[2]
    if (kind === "toggle") {
      parts.push(`--${name}`)
      continue
    }
    const value = inline ?? (next !== undefined && !next.startsWith("--") ? next : undefined)
    if (kind === undefined) {
      if (SECRET_FLAG.test(name)) parts.push(`--${name} ${HIDDEN}`)
      continue
    }
    if (inline === undefined && value !== undefined) i++
    if (value === undefined) continue
    const shown = kind === "url" ? plainUrl(value) : value
    parts.push(`--${name} ${/^[\w.,:=/%+-]*$/u.test(shown) ? shown : JSON.stringify(shown)}`)
  }
  return parts.join(" ")
}

const span = (seconds: number) =>
  seconds % 3600 === 0 ? `${seconds / 3600}h` : seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`

/** The run's settings, each with where its value came from; what the run does not use is absent. */
export function settingsOf(run: {
  readonly flags: CompileFlags
  readonly profile: RunProfile | undefined
  readonly options: CompileSpecOptions
  readonly compiled: CompiledExecutionSpec
  readonly folder: ParsedLoadFolder
  readonly region: string | undefined
  readonly regions: ParsedLoadFolder["regions"]
  readonly regionFlag: boolean
  /** `--machines`. */
  readonly machines?: number | undefined
  /** `--machine-size`. */
  readonly machineSize?: number | undefined
}): Setting[] {
  const { flags, profile, options, compiled, folder } = run
  const out: Setting[] = []
  const add = (name: string, value: string | number | undefined, source: Source) => {
    if (value !== undefined) out.push({ name, value: String(value), source })
  }
  /** The flag, else the profile, else `fallback`. */
  const from = (flag: unknown, own: unknown, fallback: Source): Source =>
    flag !== undefined ? "flag" : own !== undefined ? "profile" : fallback
  add("profile", profile?.name, "flag")
  if (options.debug !== undefined) add("debug", `1 iteration of each workflow, journal: ${options.debug}`, "flag")
  else if (options.smoke === true) add("smoke", "1 iteration of each workflow", "flag")
  else if (options.search !== undefined) {
    const { fromRps, toRps } = options.search
    add("search", `${fromRps}..${toRps}`, from(flags.search, profile?.search, "default"))
  } else if (compiled.closed !== undefined) {
    const { users, maxRate, rampUpSeconds, stages, budget, maxDurationSeconds } = compiled.closed
    const seconds = options.durationSeconds ?? DEFAULT_DURATION_SECONDS
    if (stages === undefined) add("users", users, from(flags.users, profile?.users, "readme"))
    else
      add(
        "users",
        stages.map((stage) => `${stage.startUsers}->${stage.users}:${span(stage.durationSeconds)}`).join(","),
        "profile",
      )
    if (budget !== undefined)
      add(
        "total" in budget ? "iterations" : "iterationsPerUser",
        "total" in budget ? budget.total : budget.perUser,
        "profile",
      )
    if (maxDurationSeconds !== undefined)
      add("maxDuration", span(maxDurationSeconds), from(undefined, profile?.maxDurationSeconds, "default"))
    add("maxRate", maxRate, from(flags.maxRate, profile?.maxRate, "readme"))
    if (rampUpSeconds > 0) add("rampUp", span(rampUpSeconds), from(flags.rampUp, profile?.rampUpSeconds, "readme"))
    if (stages === undefined && budget === undefined)
      add("duration", span(seconds), from(flags.duration, profile?.durationSeconds, "default"))
  } else if (options.stages !== undefined) {
    const stages = options.stages.map((stage) => stageLabel(stage, span))
    add("stages", stages.join(","), from(flags.stages, profile?.stages, "default"))
    add("startRps", options.startRps, from(flags.startRps, profile?.startRps, "derived"))
  } else {
    const model = folder.workload.model
    const seconds = options.durationSeconds ?? DEFAULT_DURATION_SECONDS
    // A profile of stages with --rps leaves its duration behind: then the value is the default's.
    const own = options.durationSeconds === undefined ? undefined : profile?.durationSeconds
    if (options.requestAverages !== undefined)
      add(
        "requestsPerSecond",
        flags.requestsPerSecond ?? profile?.requestsPerSecond,
        flags.requestsPerSecond === undefined ? "profile" : "flag",
      )
    add(
      "rps",
      options.rps ?? (model.kind === "open" ? model.nominalRate : undefined),
      options.requestAverages === undefined ? from(flags.rps, options.rps, "readme") : "derived",
    )
    add("duration", span(seconds), from(flags.duration, own, "default"))
  }
  if (options.smoke !== true) {
    if (options.hardDrainSeconds !== undefined) add("drain", span(options.hardDrainSeconds), "profile")
    add("onBusy", options.onBusy, "profile")
  }
  if (options.smoke !== true && options.warmupSeconds !== undefined)
    add("warmup", span(options.warmupSeconds), from(flags.warmup, profile?.warmupSeconds, "default"))
  if (run.regions !== undefined)
    add(
      "regions",
      Object.entries(run.regions)
        .map(([region, weight]) => `${region}:${weight}`)
        .join(","),
      run.regionFlag ? "flag" : "readme",
    )
  else add("region", run.region, run.regionFlag ? "flag" : folder.region === undefined ? "derived" : "readme")
  add("machines", run.machines ?? profile?.machines ?? folder.machines, from(run.machines, profile?.machines, "readme"))
  add("machineSize", run.machineSize ?? folder.machineSize, from(run.machineSize, undefined, "readme"))
  const vus = compiled.workflows.reduce((sum, workflow) => sum + workflow.maxVUs, 0)
  if (options.smoke !== true && compiled.closed === undefined && options.search === undefined)
    add("maxVUs", options.maxVUs ?? vus, from(flags.maxVus, profile?.maxVUs, "derived"))
  return out.slice(0, CLIENT_SETTINGS_MAX)
}

/**
 * The build a run belongs to: GitHub Actions, GitLab or Jenkins by their variables, else the git checkout of LOAD/.
 * `edits` says whether LOAD/ differs from its commit; without it nothing is claimed.
 */
export function buildOf(
  env: Environment,
  loadDir: string,
  edits?: (loadDir: string) => boolean | undefined,
): ClientInfo["ci"] {
  const some = (value: string | undefined) => (value === undefined || value.trim() === "" ? undefined : value.trim())
  const build = (
    provider: NonNullable<ClientInfo["ci"]>["provider"],
    url: string | undefined,
    commit: string | undefined,
    branch: string | undefined,
  ): ClientInfo["ci"] => {
    const link = some(url) === undefined ? undefined : plainUrl(some(url)!)
    return {
      provider,
      ...(link === undefined || link === HIDDEN ? {} : { url: link }),
      ...(some(commit) === undefined ? {} : { commit: some(commit)! }),
      ...(some(branch) === undefined ? {} : { branch: some(branch)! }),
    }
  }
  if (env["GITHUB_ACTIONS"] === "true") {
    const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: id } = env
    const url = server && repository && id ? `${server}/${repository}/actions/runs/${id}` : undefined
    return build("github", url, env["GITHUB_SHA"], some(env["GITHUB_HEAD_REF"]) ?? env["GITHUB_REF_NAME"])
  }
  if (some(env["GITLAB_CI"]) !== undefined)
    return build("gitlab", env["CI_JOB_URL"] ?? env["CI_PIPELINE_URL"], env["CI_COMMIT_SHA"], env["CI_COMMIT_REF_NAME"])
  if (some(env["JENKINS_URL"]) !== undefined)
    return build("jenkins", env["BUILD_URL"], env["GIT_COMMIT"], env["GIT_BRANCH"] ?? env["BRANCH_NAME"])
  const head = gitHead(resolve(loadDir))
  if (head === undefined) return undefined
  const checkout = build("git", undefined, head.commit, head.branch)!
  return edits?.(loadDir) === true ? { ...checkout, dirty: true } : checkout
}

/** Branch and commit read from `.git` itself: the public CLI starts no programs. Unreadable is unknown. */
function gitHead(from: string): { commit?: string | undefined; branch?: string | undefined } | undefined {
  try {
    for (let dir = from; ; dir = dirname(dir)) {
      const dot = join(dir, ".git")
      if (!existsSync(dot)) {
        if (dirname(dir) === dir) return undefined
        continue
      }
      // A worktree's `.git` is a file that points to its own directory; the refs are in the common one.
      const pointed = statSync(dot).isDirectory()
        ? dot
        : readFileSync(dot, "utf8")
            .replace(/^gitdir:\s*/u, "")
            .trim()
      const git = isAbsolute(pointed) ? pointed : resolve(dir, pointed)
      const common = join(git, "commondir")
      const shared = existsSync(common) ? resolve(git, readFileSync(common, "utf8").trim()) : git
      const head = readFileSync(join(git, "HEAD"), "utf8").trim()
      const ref = /^ref: (.+)$/u.exec(head)?.[1]
      if (ref === undefined) return { commit: head }
      const loose = join(shared, ref)
      const packed = join(shared, "packed-refs")
      const commit = existsSync(loose)
        ? readFileSync(loose, "utf8").trim()
        : existsSync(packed)
          ? readFileSync(packed, "utf8")
              .split("\n")
              .find((entry) => entry.endsWith(` ${ref}`))
              ?.split(" ")[0]
          : undefined
      return { commit, branch: ref.replace(/^refs\/heads\//u, "") }
    }
  } catch {
    return undefined
  }
}

export const clientInfoOf = (input: {
  readonly argv: readonly string[]
  readonly settings: readonly Setting[]
  readonly secrets?: readonly string[]
  readonly ci: ClientInfo["ci"]
  /** The folder: where the report links to and the notes it turned off. */
  readonly folder?: Readonly<{ links?: ReportLinks; lint?: LintOff }>
  /** Left out: a terminal, or CI by its variables. */
  readonly kind?: ClientInfo["kind"]
}): ClientInfo => ({
  cli_version: CLI_VERSION,
  kind: input.kind ?? (input.ci === undefined || input.ci.provider === "git" ? "cli" : "ci"),
  command: commandLine(input.argv),
  settings: input.settings,
  ...((input.secrets ?? []).length === 0 ? {} : { secrets: [...input.secrets!].sort().slice(0, CLIENT_SECRETS_MAX) }),
  ...(input.folder?.links === undefined ? {} : { links: input.folder.links }),
  ...(input.folder?.lint === undefined ? {} : { notes_off: input.folder.lint }),
  ...(input.ci === undefined ? {} : { ci: input.ci }),
})

/** Short values are left alone: hiding every `1` or `on` would hide the passport itself. */
const SECRET_MIN_CHARS = 4

/**
 * The passport with every value of the run's secrets hidden, wherever it turned up: a tag, a branch, a build link. Lines
 * are cut to their limits only here: cut before, a secret on the border would leave its beginning.
 */
export function withoutSecrets(client: ClientInfo, secrets: readonly string[]): ClientInfo {
  // The longest first: one secret may contain another.
  const values = secrets.filter((value) => value.length >= SECRET_MIN_CHARS).sort((a, b) => b.length - a.length)
  const forms = values.flatMap((value) => [
    ...new Set([value, encodeURIComponent(value), encodeURI(value), JSON.stringify(value).slice(1, -1)]),
  ])
  const hide = (text: string, max = CLIENT_LINE_MAX) =>
    forms.reduce((line, form) => line.replaceAll(form, HIDDEN), text).slice(0, max)
  const { ci } = client
  return {
    cli_version: client.cli_version,
    ...(client.kind === undefined ? {} : { kind: client.kind }),
    command: hide(client.command),
    settings: client.settings.map((setting) => ({ ...setting, value: hide(setting.value) })),
    ...(client.secrets === undefined ? {} : { secrets: client.secrets }),
    ...(client.links === undefined ? {} : { links: client.links }),
    ...(client.notes_off === undefined ? {} : { notes_off: client.notes_off }),
    ...(ci === undefined
      ? {}
      : {
          ci: {
            provider: ci.provider,
            ...(ci.url === undefined ? {} : { url: hide(ci.url) }),
            ...(ci.commit === undefined ? {} : { commit: hide(ci.commit, 64) }),
            ...(ci.branch === undefined ? {} : { branch: hide(ci.branch, 256) }),
            ...(ci.dirty === undefined ? {} : { dirty: ci.dirty }),
          },
        }),
  }
}
