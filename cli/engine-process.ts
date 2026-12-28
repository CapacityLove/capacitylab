// Starts the generator engine as a child process: a private folder with the plan and the secrets, a clean environment,
// the operator's signals and a deadline. The one module of the public CLI that may start the engine
// (cli/build-cli.mjs); what the engine may do there is decided by cli/live-check.ts.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Option, Result, Schema } from "effect"
import { capabilityRefusal, withRunTags } from "../shared/requirements.js"
import type { LoadPlan } from "../shared/load-plan.js"

/** How much of the engine's stderr is kept for an error message. */
export const STDERR_TAIL_CHARS = 2000
/** Exit code of an engine that a signal ended. */
export const STOPPED_EXIT_CODE = 130
/** After the deadline the engine still runs teardown and writes its files. */
const GRACE_MS = 15_000

export type EngineCertificates = Readonly<{ caCertPath?: string; clientCertPath?: string; clientKeyPath?: string }>
/** The run is shared by several of the operator's machines: this process only coordinates them. */
export type EngineMachines = Readonly<{
  parts: number
  /** ADDR:PORT where the machines come. */
  listen: string
  /** The engine writes the code of the run here (0600): it names the coordinator and lets a machine in. */
  codeFile: string
  weights?: string
  joinTimeout?: string
  /** Hand the secret values out with the plan; otherwise every machine brings its own. */
  sendSecrets: boolean
}>
export type EngineJob = Readonly<{
  plan: LoadPlan
  /** Secret values by slot: the engine gets them in a 0600 file, never in argv or env. */
  secrets: Readonly<Record<string, string>>
  /** Tables outside the plan, name → file: the engine gets a folder with links to them. */
  dataPaths?: Readonly<Record<string, string>>
  runId: string
  /** The run's tags: attributes of its OTLP export. */
  tags?: readonly string[]
  engineBin: string
  certificates: EngineCertificates
  /** Other arguments; `dir` is the run's private folder, gone when `read` returns. */
  args?: (dir: string) => readonly string[]
  /** PATH comes from this map; nothing else is inherited. */
  env?: Readonly<Record<string, string | undefined>>
  onLine?: (line: string) => void
  onOutput?: (chunk: string) => void
  deadlineMs?: number
  /** Stops the engine like the operator's first signal. */
  signal?: AbortSignal
  machines?: EngineMachines
  /** Go on next to another run on this machine: a short probe spoils nothing. */
  unlocked?: boolean
}>
export type EngineExit = Readonly<{
  dir: string
  exitCode: number
  stderrTail: string
  /** The summary's text, when the engine wrote one. */
  summary: string | undefined
  signalled: boolean
  timedOut: boolean
}>

const decodeCapabilities = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ capabilities: Schema.Array(Schema.String) })),
)
/** What this engine can do beyond the plan's first form: `<engine> capabilities`. The Go engine has no such command. */
function engineCapabilities(engineBin: string, env: Record<string, string>): readonly string[] {
  const { stdout } = spawnSync(engineBin, ["capabilities"], { env, encoding: "utf8" })
  return Option.getOrUndefined(decodeCapabilities(stdout))?.capabilities ?? []
}

const EngineCheck = Schema.Struct({
  plan: Schema.Struct({ peakRps: Schema.Finite, connections: Schema.Finite, connections_basis: Schema.String }),
  warnings: Schema.Array(Schema.String),
})
export type EngineCheck = typeof EngineCheck.Type
const decodeCheck = Schema.decodeUnknownOption(Schema.fromJsonString(EngineCheck))

/** `<engine> check --plan`: would the plan run on this machine? No load and no connections. A string is the refusal. */
export function checkWithEngine(engineBin: string, plan: LoadPlan): EngineCheck | string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-check-"))
  try {
    const planPath = join(dir, "plan.json")
    writeFileSync(planPath, JSON.stringify(plan), { encoding: "utf8", mode: 0o600 })
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: dir }
    const { status, stdout, stderr, error } = spawnSync(engineBin, ["check", "--plan", planPath], {
      env,
      encoding: "utf8",
    })
    if (error !== undefined) return `Failed to start the engine (${engineBin}): ${error.message}`
    if (status !== 0) return stderr.trim() || `the engine exited with code ${status}`
    return Option.getOrElse(decodeCheck(stdout), () => `The engine ${engineBin} cannot check a plan: update it`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Asks an engine command that reads stdin and answers on stdout; it starts no load and gets no environment. */
export function askEngine(engineBin: string, command: string, input: string): Result.Result<string, string> {
  const { stdout, error } = spawnSync(engineBin, [command], {
    env: {},
    input,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  return error === undefined ? Result.succeed(stdout) : Result.fail(`The engine did not answer: ${error.message}`)
}

/** Splits a stream into lines; the last unterminated piece waits for the next chunk. */
export function lineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let rest = ""
  return (chunk) => {
    rest += chunk
    let at = rest.indexOf("\n")
    while (at >= 0) {
      onLine(rest.slice(0, at))
      rest = rest.slice(at + 1)
      at = rest.indexOf("\n")
    }
  }
}

function certificateArgs({ caCertPath, clientCertPath, clientKeyPath }: EngineCertificates): string[] {
  if (Boolean(clientCertPath) !== Boolean(clientKeyPath))
    throw new Error("Both --client-cert and --client-key must be provided together for mTLS.")
  return (
    [
      ["--ca-cert", "CA certificate", caCertPath],
      ["--client-cert", "Client certificate", clientCertPath],
      ["--client-key", "Client key", clientKeyPath],
    ] as const
  ).flatMap(([flag, what, path]) => {
    if (!path) return []
    if (!existsSync(resolve(path))) throw new Error(`${what} file not found: ${path}`)
    return [flag, resolve(path)]
  })
}

/** `run` on this machine, or `coordinate` for several. */
function commandArgs(job: EngineJob, files: Readonly<{ plan: string; summary: string; secrets: string }>): string[] {
  const common = ["--plan", files.plan, "--summary", files.summary, "--run-id", job.runId]
  const { machines } = job
  if (machines === undefined) return ["run", ...common, "--secrets", files.secrets]
  return [
    "coordinate",
    ...common,
    ...["--parts", String(machines.parts), "--listen", machines.listen, "--code-file", resolve(machines.codeFile)],
    ...(machines.weights === undefined ? [] : ["--weights", machines.weights]),
    ...(machines.joinTimeout === undefined ? [] : ["--join-timeout", machines.joinTimeout]),
    ...(machines.sendSecrets ? ["--send-secrets", files.secrets] : []),
  ]
}

/** Прокси окружения: строчное имя сильнее, как у curl. Движок печатает найденное без пароля. */
const proxyEnvironment = (env: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"].flatMap((name) => {
      const value = env[name.toLowerCase()] ?? env[name]
      return value === undefined ? [] : [[name, value]]
    }),
  )

/** Runs one plan to the end of the engine and hands `read` what it left behind. */
export async function runEngine<A>(job: EngineJob, read: (exit: EngineExit) => A): Promise<A> {
  const certificates = certificateArgs(job.certificates)
  // mkdtemp creates the directory 0700; the files inside are 0600 as well.
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-local-"))
  try {
    const planPath = join(dir, "plan.json")
    const summaryPath = join(dir, "summary.json")
    const secretsPath = join(dir, "secrets.json")
    writeFileSync(secretsPath, JSON.stringify(job.secrets), { encoding: "utf8", mode: 0o600 })

    // The coordinator reads no rows: each machine has the files itself.
    const tables = job.machines === undefined ? Object.entries(job.dataPaths ?? {}) : []
    const dataDir = join(dir, "data")
    if (tables.length > 0) mkdirSync(dataDir, { mode: 0o700 })
    for (const [name, path] of tables) symlinkSync(resolve(path), join(dataDir, name))

    // Clean environment (env -i semantics): never hand arbitrary shell secrets to the engine.
    const env = {
      ...proxyEnvironment(job.env ?? process.env),
      PATH: (job.env ?? process.env)["PATH"] ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: dir,
      TMPDIR: dir,
      // `off` skips the engine's one-run-per-machine lock.
      ...(job.unlocked === true || process.env["LOADGEN_LOCK"] === "off" ? { LOADGEN_LOCK: "off" } : {}),
    }
    // Only a plan that names requirements asks the engine: one that lacks them refuses the plan less clearly.
    if (job.plan.requires !== undefined) {
      const capabilities = engineCapabilities(job.engineBin, env)
      const refused = capabilityRefusal(job.plan, { name: `The engine ${job.engineBin}`, capabilities })
      if (refused !== undefined) throw new Error(`unsupported_capability: ${refused.message}`)
    }
    const tagged = job.plan.telemetry !== undefined && (job.tags?.length ?? 0) > 0
    const plan = tagged ? withRunTags(job.plan, job.tags, engineCapabilities(job.engineBin, env)) : job.plan
    writeFileSync(planPath, JSON.stringify(plan), { encoding: "utf8", mode: 0o600 })

    let stderrTail = ""
    const engine = Promise.withResolvers<number>()
    const args = [
      ...commandArgs(job, { plan: planPath, summary: summaryPath, secrets: secretsPath }),
      ...(tables.length === 0 ? [] : ["--data-dir", dataDir]),
      ...(job.args?.(dir) ?? []),
      ...certificates,
    ]
    const child = spawn(job.engineBin, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    // The engine stops on SIGTERM and still writes the summary: forward the first signal as SIGTERM. A second
    // signal means the operator will not wait: SIGKILL, no summary.
    let signals = 0
    const onSignal = () => {
      signals += 1
      child.kill(signals === 1 ? "SIGTERM" : "SIGKILL")
    }
    // The CLI exiting for any other reason must not leave the engine loading the target.
    const onExit = () => {
      child.kill("SIGKILL")
    }
    let timedOut = false
    const timers =
      job.deadlineMs === undefined
        ? []
        : [
            setTimeout(() => {
              timedOut = true
              child.kill("SIGTERM")
            }, job.deadlineMs),
            setTimeout(() => child.kill("SIGKILL"), job.deadlineMs + GRACE_MS),
          ]
    const onAbort = () => child.kill("SIGTERM")
    if (job.signal?.aborted) onAbort()
    job.signal?.addEventListener("abort", onAbort)
    process.on("SIGINT", onSignal)
    process.on("SIGTERM", onSignal)
    process.on("exit", onExit)
    const unhook = () => {
      for (const timer of timers) clearTimeout(timer)
      job.signal?.removeEventListener("abort", onAbort)
      process.off("SIGINT", onSignal)
      process.off("SIGTERM", onSignal)
      process.off("exit", onExit)
    }
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on(
      "data",
      lineSplitter((line) => job.onLine?.(line)),
    )
    child.stderr.on("data", (text: string) => {
      stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS)
      job.onOutput?.(text)
    })
    child.on("error", (err) => {
      unhook()
      engine.reject(new Error(`Failed to start the engine (${job.engineBin}): ${err.message}`))
    })
    child.on("close", (code, signal) => {
      unhook()
      engine.resolve(code ?? (signal ? STOPPED_EXIT_CODE : 1))
    })
    const exitCode = await engine.promise
    const summary = existsSync(summaryPath) ? readFileSync(summaryPath, "utf8") : undefined
    return read({ dir, exitCode, stderrTail, summary, signalled: signals > 0, timedOut })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
