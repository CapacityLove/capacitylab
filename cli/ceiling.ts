// `ceiling` of the Enterprise runner (6.24): the engine measured on this computer. Never import this file from cli/cli.ts.
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Option, Schema } from "effect"
import type { LoadPlan } from "../shared/load-plan.js"
import { lineSplitter, STDERR_TAIL_CHARS, STOPPED_EXIT_CODE } from "./engine-process.js"

const CeilingResult = Schema.Struct({
  schema: Schema.Literal("capacitylab.ceiling/1"),
  rps: Schema.Finite,
  iterations_per_s: Schema.Finite,
  limited_by: Schema.String,
  cpu_us_per_request: Schema.Finite,
  threads: Schema.Finite,
  plan_iterations_per_s: Schema.Finite,
})
export type CeilingResult = typeof CeilingResult.Type
const decodeCeiling = Schema.decodeUnknownOption(Schema.fromJsonString(CeilingResult))

/**
 * How much of this plan the engine makes on this computer (`<engine> ceiling`, 6.24): against the engine's own sink, a
 * second process, unless `target` names another address of this computer.
 */
export async function measureCeiling(
  options: Readonly<{
    plan: LoadPlan
    engineBin?: string
    target?: string
    threads?: number
    env?: Readonly<Record<string, string | undefined>>
    onOutput?: (chunk: string) => void
  }>,
): Promise<CeilingResult> {
  const engineBin = options.engineBin ?? "capacitylab-engine"
  const tmpDir = mkdtempSync(join(tmpdir(), "capacitylab-ceiling-"))
  const env = { PATH: (options.env ?? process.env)["PATH"] ?? "/usr/local/bin:/usr/bin:/bin", HOME: tmpDir }
  const children: ReturnType<typeof spawn>[] = []
  const gone: Promise<unknown>[] = []
  const stop = () => {
    for (const child of children) child.kill("SIGKILL")
  }
  const start = (args: readonly string[]) => {
    const child = spawn(engineBin, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    children.push(child)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    const { promise: ended, resolve: closed, reject: failed } = Promise.withResolvers<number>()
    child.on("error", (error) => failed(new Error(`Failed to start the engine (${engineBin}): ${error.message}`)))
    child.on("close", (code) => closed(code ?? STOPPED_EXIT_CODE))
    gone.push(ended.catch(() => {}))
    return { child, ended }
  }
  const onSignal = () => stop()
  for (const event of ["SIGINT", "SIGTERM", "exit"] as const) process.on(event, onSignal)
  try {
    const plan = join(tmpDir, "plan.json")
    writeFileSync(plan, JSON.stringify(options.plan), { encoding: "utf8", mode: 0o600 })
    const sinkAddress = async () => {
      const { child, ended } = start(["sink", "--port", "0"])
      const { promise: said, resolve: done } = Promise.withResolvers<string>()
      child.stdout.on(
        "data",
        lineSplitter((line) => {
          const url = /^sink: (http:\/\/127\.0\.0\.1:\d+)/u.exec(line)?.[1]
          if (url !== undefined) done(url)
        }),
      )
      const quit = ended.then((code): never => {
        throw new Error(`${engineBin} sink ended with code ${code}: does this engine have it?`)
      })
      quit.catch(() => {})
      return await Promise.race([said, quit])
    }
    const target = options.target ?? (await sinkAddress())
    let result: CeilingResult | undefined
    let tail = ""
    const { child, ended } = start([
      "ceiling",
      "--plan",
      plan,
      "--target",
      target,
      "--json",
      ...(options.threads === undefined ? [] : ["--threads", String(options.threads)]),
    ])
    child.stdout.on(
      "data",
      lineSplitter((line) => (result = Option.getOrUndefined(decodeCeiling(line)) ?? result)),
    )
    child.stderr.on("data", (text: string) => {
      tail = (tail + text).slice(-STDERR_TAIL_CHARS)
      options.onOutput?.(text)
    })
    const code = await ended
    if (result === undefined) throw new Error(tail.trim() || `${engineBin} ceiling ended with code ${code}`)
    return result
  } finally {
    stop()
    await Promise.all(gone)
    for (const event of ["SIGINT", "SIGTERM", "exit"] as const) process.off(event, onSignal)
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

const LIMITS: Readonly<Record<string, string>> = {
  cpu: "the CPU",
  ports: "local ports or open files",
  memory: "memory",
  in_flight: "the limit of iterations in flight (maxVUs) of the scenario",
}
export function describeCeiling(ceiling: CeilingResult): string {
  const { rps, iterations_per_s, limited_by, plan_iterations_per_s: asks } = ceiling
  const plan = `the plan asks for ${asks} iterations/s`
  if (rps === 0) return `Not measured: the first step already failed (${limited_by}); ${plan}.`
  if (limited_by === "target")
    return `Not the limit of the generator: the target gave out first, after ${rps} requests/s; ${plan}.`
  if (limited_by === "") return `No limit found up to ${iterations_per_s} iterations/s; ${plan}.`
  return `Upper bound on this machine: ${rps} requests/s = ${iterations_per_s} iterations/s, limited by ${LIMITS[limited_by] ?? limited_by}; ${plan}. TLS and a real network lower it several times.`
}
