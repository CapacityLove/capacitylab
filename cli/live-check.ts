// `check --live`: one pass of every workflow by one user from this machine, and its table of requests and checks.
// It never becomes a free load generator: a plan with any other load is refused before the engine starts.
import { targetUrls } from "../shared/target-urls.js"
import type { CompiledExecutionSpec } from "./spec.js"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import { parse as parseYaml } from "yaml"
import { detailText } from "../shared/analysis/checks.js"
import type { LoadPlan } from "../shared/load-plan.js"
import { statusesText } from "./arazzo/default-checks.js"
import { journalEntries, journalText, resourcesText, type JournalEntry } from "./debug-view.js"
import { runEngine, type EngineCertificates } from "./engine-process.js"
import type { ExitReason } from "./exit-codes.js"
import { iterationsOf, LIVE_REQUESTS, limitReached, limitRequests, requestsOf, visitsSpent } from "./live-limit.js"
import { pointerToken } from "../shared/program/ids.js"

/** The whole pass, setup and teardown included. */
export const LIVE_DEADLINE_MS = 60_000

type Counts = Readonly<{ passed: number; failed: number; skipped: number; not_run: number }>
type CheckOutcome = Readonly<{ name: string; outcome: keyof Counts; severity?: "warn" }>
export type ProbeStep = Readonly<{
  step: string
  method?: string
  path?: string
  status?: number
  ms?: number
  outcome: string
  /** Why it failed, one line. */
  reason?: string
  outputs?: Readonly<Record<string, unknown>>
  checks: readonly CheckOutcome[]
  /** What the page of the step brought with it: the load has it beside the requests of the plan. */
  resources?: string
  /** Place in the LOAD/ folder. */
  at?: string
}>
export type Probe = Readonly<{
  workflows: ReadonlyArray<
    Readonly<{ id: string; role?: string; outcome: string; reason?: string; steps: readonly ProbeStep[] }>
  >
  checks: Counts
}>

export const isPrivateHost = (host: string): boolean => {
  const name = host.replace(/^\[|\]$/gu, "").toLowerCase()
  const [a = 0, b = 0, ...rest] = /^\d+(?:\.\d+){3}$/u.test(name) ? name.split(".").map(Number) : []
  if (rest.length > 0)
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b < 128)
    )
  if (name.includes(":")) return name === "::1" || /^(?:f[cd]|fe[89ab])/u.test(name)
  // Имя без точки — узел своей сети (compose, k8s).
  return !name.includes(".") || /\.(?:localhost|local|internal|test|lan|home\.arpa)$/u.test(name)
}

/** Why this plan may not run from a user's machine. */
export function liveRefusal(plan: LoadPlan): string | undefined {
  if (plan.debug === undefined || plan.workflows.some(({ arrivals }) => arrivals.kind !== "once"))
    return "check --live runs every workflow once by one user: a load goes through `run`"
  for (const target of targetUrls(plan)) {
    const url = new URL(target)
    if (url.protocol === "http:" && !isPrivateHost(url.hostname))
      return `http:// is for localhost and private addresses: use https:// for ${url.host}`
  }
  return undefined
}

/** `<workflowId>/<stepId>` → its JSON Pointer in the Arazzo document. */
export function stepPointers(dir: string, arazzo: string | readonly string[]): ReadonlyMap<string, string> {
  const found = new Map<string, string>()
  let at = ""
  const walk = (value: unknown, pointer: string, workflow: string): void => {
    if (typeof value !== "object" || value === null) return
    const { workflowId, stepId } = value as Readonly<Record<string, unknown>>
    const inside = /^\/workflows\/\d+$/u.test(pointer) && typeof workflowId === "string" ? workflowId : workflow
    if (typeof stepId === "string" && !found.has(`${inside}/${stepId}`)) found.set(`${inside}/${stepId}`, at + pointer)
    for (const [key, item] of Object.entries(value)) walk(item, `${pointer}/${pointerToken(key)}`, inside)
  }
  if (typeof arazzo === "string") walk(parseYaml(readFileSync(join(dir, arazzo), "utf8")), "", "")
  else
    for (const file of arazzo) {
      // У сценария из нескольких файлов место шага — вместе с файлом.
      at = `LOAD/${file}#`
      walk(parseYaml(readFileSync(join(dir, file), "utf8")), "", "")
    }
  return found
}

type Request = Extract<JournalEntry, { type: "request" }>
type StepEnd = Extract<JournalEntry, { type: "step_end" }>

function failureReason(plan: LoadPlan, request: Request | undefined, end: StepEnd | undefined): string {
  if (request?.error !== undefined) return `${request.error.kind}: ${request.error.detail}`
  const failure = end?.failure ?? request?.checks?.find((check) => check.failure !== undefined)?.failure
  if (failure !== undefined) return detailText(failure)
  const operation = plan.operations.find(({ id }) => id === request?.operation)
  if (request?.status !== undefined && operation !== undefined && !operation.expectedStatuses.includes(request.status))
    return `status — expected ${statusesText(operation.expectedStatuses)}, got ${request.status}`
  return request?.reason ?? end?.reason ?? "failed"
}

/** The table of a pass: what the journal says about every step, and the steps it never reached. */
export function probeOf(plan: LoadPlan, journal: string, pointers: ReadonlyMap<string, string>, file: string): Probe {
  const workflows = iterationsOf(plan, journalEntries(journal)).map((iteration) => {
    const { id, role, program, own } = iteration
    const requests = own.filter((entry) => entry.type === "request")
    const ends = own.filter((entry) => entry.type === "step_end")
    const pages = own.filter((entry) => entry.type === "resources")
    const finish = own.find((entry) => entry.type === "iteration_end")
    const at = (step: string) => {
      const pointer = pointers.get(`${id}/${step}`) ?? pointers.get(`${program.id}/${step}`)
      return pointer === undefined ? {} : { at: pointer.startsWith("/") ? `${file}#${pointer}` : pointer }
    }
    const spent = visitsSpent(iteration)
    const place = spent === undefined ? undefined : pointers.get(spent.step)
    const taken = new Map<string, number>()
    const reached = requests.map((request): ProbeStep => {
      // У повторов шага и проходов цикла концы идут в том же порядке, что и последние запросы.
      const list = ends.filter(({ step }) => step === request.step)
      const last = requests.findLast(({ step, call }) => step === request.step && call === request.call) === request
      const nth = taken.get(request.step) ?? 0
      if (last) taken.set(request.step, nth + 1)
      const end = last ? list[nth] : undefined
      const outcome = end?.outcome === "failed" ? "failed" : request.outcome
      const url = URL.parse(request.url)
      const page = last ? pages.filter(({ step }) => step === request.step)[nth] : undefined
      return {
        step: request.step,
        method: request.method,
        path: url === null ? request.url : `${url.pathname}${url.search}`,
        ...(request.status === undefined ? {} : { status: request.status }),
        ms: Math.round(request.timing.total),
        outcome,
        ...(outcome === "failed" ? { reason: journalText(failureReason(plan, request, end)) } : {}),
        ...(end?.outputs === undefined ? {} : { outputs: end.outputs }),
        ...(page === undefined ? {} : { resources: journalText(resourcesText(page)) }),
        checks: (request.checks ?? []).map(({ name, outcome, severity }) => ({
          name,
          outcome,
          ...(severity === undefined ? {} : { severity }),
        })),
        ...at(request.step),
      }
    })
    const missed = requestsOf(program).flatMap((step): ProbeStep[] => {
      if (requests.some((request) => request.step === step.stepId)) return []
      const end = ends.find((entry) => entry.step === step.stepId)
      const operation = plan.operations.find(({ id }) => id === step.operationId)
      const checks = step.checks ?? operation?.responseChecks ?? []
      const outcome = end?.outcome ?? "not_run"
      return [
        {
          step: step.stepId,
          outcome,
          ...(outcome === "failed" ? { reason: journalText(failureReason(plan, undefined, end)) } : {}),
          checks: checks.map((check, index) => ({
            name: "name" in check && check.name !== undefined ? check.name : `check ${index + 1}`,
            outcome: "not_run" as const,
          })),
          ...at(step.stepId),
        },
      ]
    })
    return {
      id,
      ...(role === undefined ? {} : { role }),
      outcome: finish?.outcome ?? (own.length === 0 ? "not_run" : "interrupted"),
      ...(spent === undefined
        ? {}
        : {
            reason: `${place === undefined ? id : place.startsWith("/") ? `${file}#${place}` : place}: ${spent.reason}`,
          }),
      steps: [...reached, ...missed],
    }
  })
  const counts = { passed: 0, failed: 0, skipped: 0, not_run: 0 }
  for (const { steps } of workflows) for (const { checks } of steps) for (const { outcome } of checks) counts[outcome]++
  return { workflows, checks: counts }
}

const cell = (value: unknown): string => {
  const text = journalText(typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

/** The table and, under it, every failure with its place in the folder. */
export function probeLines({ workflows, checks }: Probe): readonly string[] {
  const rows = workflows.flatMap(({ id, steps }) =>
    steps.map((step, index) => ({
      cells: [
        index === 0 ? id : "",
        step.step,
        step.method === undefined ? "" : `${step.method} ${cell(step.path)}`,
        step.method === undefined ? "" : String(step.status ?? "no answer"),
        step.ms === undefined ? "" : `${step.ms} ms`,
      ],
      tail:
        step.outcome === "ok"
          ? Object.entries(step.outputs ?? {})
              .map(([name, value]) => `${name}=${cell(value)}`)
              .join("  ")
          : step.outcome.replace("_", " ").toUpperCase(),
    })),
  )
  const widths = [0, 1, 2, 3, 4].map((column) => Math.max(0, ...rows.map(({ cells }) => cells[column]!.length)))
  const failed = workflows.flatMap(({ steps }) => steps.filter(({ outcome }) => outcome === "failed"))
  const warned = workflows.flatMap(({ steps }) =>
    steps.flatMap((step) =>
      step.checks
        .filter(({ outcome, severity }) => outcome === "failed" && severity === "warn")
        .map(({ name }) => `warning: ${step.at ?? step.step}: ${journalText(name)}`),
    ),
  )
  return [
    ...rows.map(({ cells, tail }) =>
      [
        ...cells.map((text, column) => (column > 2 ? text.padStart(widths[column]!) : text.padEnd(widths[column]!))),
        tail,
      ]
        .join("  ")
        .trimEnd(),
    ),
    `${checks.passed} check${checks.passed === 1 ? "" : "s"} passed, ${checks.failed} failed, ${checks.skipped} skipped${checks.not_run === 0 ? "" : `, ${checks.not_run} not run`}`,
    ...workflows.flatMap(({ steps }) =>
      steps.flatMap(({ step, resources }) => (resources === undefined ? [] : [`${step}: ${resources}`])),
    ),
    ...failed.map(({ at, step, reason }) => `${at ?? step}: ${reason ?? "failed"}`),
    ...workflows.flatMap(({ reason }) => (reason === undefined ? [] : [reason])),
    ...warned,
  ]
}

/** What the pass ended with. */
export function probeEnding(
  probe: Probe,
  ran: Readonly<{ signalled: boolean; engineFailed: boolean; timedOut: boolean }>,
): ExitReason {
  if (ran.signalled) return "interrupted"
  const steps = probe.workflows.flatMap(({ steps }) => steps)
  const sent = steps.filter(({ method }) => method !== undefined)
  if (ran.engineFailed && sent.length === 0) return "generator_failed"
  if (sent.length > 0 && sent.every(({ status }) => status === undefined)) return "target_down"
  if (probe.workflows.some(({ role, outcome }) => role === "setup" && outcome !== "completed")) return "setup_failed"
  if (sent.length === 0) return "no_requests"
  if (ran.timedOut) return "gate_failed"
  return probe.workflows.every(({ outcome }) => outcome === "completed" || outcome === "refused")
    ? "passed"
    : "gate_failed"
}

export type LivePass = Readonly<{
  journal: string
  signalled: boolean
  timedOut: boolean
  /** The engine's last words when it refused the plan or broke. */
  error: string | undefined
  /** The pass ran into its limit of requests. */
  limit: string | undefined
}>

/** Runs the plan once; the journal is the only thing it brings back. */
export async function livePass(
  input: Readonly<{
    plan: LoadPlan
    secrets: Readonly<Record<string, string>>
    dataPaths?: CompiledExecutionSpec["dataPaths"] | undefined
    engineBin: string
    certificates: EngineCertificates
    deadlineMs?: number
    /** Requests this pass may send: `correlate` splits the limit between its two. */
    requests?: number
  }>,
): Promise<Result.Result<LivePass, string>> {
  const refused = liveRefusal(input.plan)
  if (refused !== undefined) return Result.fail(refused)
  const total = input.requests ?? LIVE_REQUESTS
  const limited = limitRequests(input.plan, total)
  if (Result.isFailure(limited)) return Result.fail(limited.failure)
  const plan = limited.success
  return Result.succeed(
    await runEngine(
      {
        plan,
        secrets: input.secrets,
        ...(input.dataPaths === undefined ? {} : { dataPaths: input.dataPaths }),
        runId: "live_check",
        engineBin: input.engineBin,
        certificates: input.certificates,
        unlocked: true,
        args: (dir) => ["--debug-journal", join(dir, "journal.jsonl")],
        deadlineMs: input.deadlineMs ?? LIVE_DEADLINE_MS,
      },
      ({ dir, exitCode, stderrTail, signalled, timedOut }): LivePass => {
        const journal = readText(join(dir, "journal.jsonl"))
        const last = stderrTail.trim().split("\n").at(-1) ?? ""
        return {
          journal,
          signalled,
          timedOut,
          limit: limitReached(input.plan, plan, journal, total),
          error:
            exitCode === 0 || timedOut || signalled ? undefined : last || `the engine exited with code ${exitCode}`,
        }
      },
    ),
  )
}

const readText = (path: string): string => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}
