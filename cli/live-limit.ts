// Сколько запросов отправит разовый проход с машины пользователя (`check --live`, `correlate`): без предела сценарий с
// `during` или большим `repeat` стал бы бесплатным генератором нагрузки.
import { isDeepStrictEqual } from "node:util"
import { Result } from "effect"
import type { LoadPlan } from "../shared/load-plan.js"
import { allNodes, nodeId } from "../shared/workflow-nodes.js"
import { workflowLeafId } from "./contracts/workflow-program.js"
import { journalEntries, type JournalEntry } from "./debug-view.js"

/** One command, every workflow, setup, teardown, retry and followed redirect included. */
export const LIVE_REQUESTS = 1_000
/** The engine's word for a spent `limits.maxRequests`. */
const SPENT = "workflow_requests_exhausted"
const VISITS = "workflow_visits_exhausted"

type Workflow = LoadPlan["workflows"][number]
type Program = Workflow["program"]
export type ProgramStep = Program["steps"][number]

export const requestsOf = (program: Program): readonly ProgramStep[] =>
  program.program === undefined
    ? program.steps
    : Object.values(program.program.workflows).flatMap(({ steps }) =>
        allNodes(steps).flatMap((node) => ("request" in node ? [node.request as ProgramStep] : [])),
      )

/** Запросов на один счёт движка: он считает попытки шага, а переходы, вход, переподключения и команды потока — нет. */
function wireRequests({ http, streamConfig }: ProgramStep): number {
  const login = http?.auth?.type === "digest" ? 1 : http?.auth?.type === "oauth2" ? 3 : 0
  return (
    (1 + (http?.redirects?.max ?? 0)) * (1 + (streamConfig?.reconnect?.maxAttempts ?? 0)) +
    login +
    (streamConfig?.commands?.length ?? 0)
  )
}

const attemptsOf = ({ client }: ProgramStep): number => client?.retry?.maxAttempts ?? 1

type Need = Readonly<{ program: Program; wire: number; most: number }>

/** `copies` — участники комнаты: у итерации каждого свой счёт. */
function needOf(program: Program, copies: number): Need {
  const steps = requestsOf(program)
  if (program.program === undefined)
    return { program, wire: copies, most: copies * steps.reduce((sum, step) => sum + attemptsOf(step), 0) }
  const wire = copies * Math.max(1, ...steps.map(wireRequests))
  return { program, wire, most: wire * program.program.limits.maxRequests }
}

/** Поровну, но кому нужно меньше доли, берёт своё, а остаток делят другие. */
function sharesOf(needs: readonly Need[], total: number): ReadonlyMap<Program, number> {
  const shares = new Map<Program, number>()
  let left = total
  for (const [index, { program, most }] of needs.toSorted((a, b) => a.most - b.most).entries()) {
    const share = Math.min(most, Math.floor(left / (needs.length - index)))
    shares.set(program, share)
    left -= share
  }
  return shares
}

function limited({ program, wire }: Need, share: number): Program | undefined {
  const requests = Math.floor(share / wire)
  if (program.program !== undefined) {
    const { limits } = program.program
    return requests < 1
      ? undefined
      : {
          ...program,
          program: { ...program.program, limits: { ...limits, maxRequests: Math.min(limits.maxRequests, requests) } },
        }
  }
  // Без повторов шаги идут по одному разу: урезать можно только попытки.
  if (program.steps.reduce((sum, step) => sum + attemptsOf(step), 0) <= requests) return program
  const attempts = Math.floor(requests / program.steps.length)
  if (attempts < 1) return undefined
  const fewer = (step: ProgramStep): ProgramStep => {
    const { retry, ...client } = step.client ?? {}
    if (retry === undefined || retry.maxAttempts <= attempts) return step
    return { ...step, client: { ...client, ...(attempts < 2 ? {} : { retry: { ...retry, maxAttempts: attempts } }) } }
  }
  const [first, ...rest] = program.steps
  return { ...program, steps: [fewer(first), ...rest.map(fewer)] }
}

/** The same plan that sends at most `total` requests, by the engine's own `limits.maxRequests`. */
export function limitRequests(plan: LoadPlan, total: number): Result.Result<LoadPlan, string> {
  const roles = [plan.setup, plan.teardown, ...(plan.setups ?? []), ...(plan.teardowns ?? [])]
  const needs = [
    ...roles.flatMap((role) => (role === undefined ? [] : [needOf(role.program, 1)])),
    ...plan.workflows.flatMap(({ program, userSetup, userTeardown, room }) =>
      [program, userSetup, userTeardown].flatMap((item) => (item === undefined ? [] : [needOf(item, room?.size ?? 1)])),
    ),
  ]
  const shares = sharesOf(needs, total)
  const programs = new Map(needs.map((need) => [need.program, limited(need, shares.get(need.program) ?? 0)]))
  if ([...programs.values()].includes(undefined))
    return Result.fail(`a single pass sends at most ${total} requests, and this scenario needs more: use \`run\``)
  const of = <T extends Readonly<{ program: Program }>>(role: T): T => ({
    ...role,
    program: programs.get(role.program) ?? role.program,
  })
  return Result.succeed({
    ...plan,
    ...(plan.setup === undefined ? {} : { setup: of(plan.setup) }),
    ...(plan.teardown === undefined ? {} : { teardown: of(plan.teardown) }),
    ...(plan.setups === undefined ? {} : { setups: plan.setups.map(of) }),
    ...(plan.teardowns === undefined ? {} : { teardowns: plan.teardowns.map(of) }),
    workflows: plan.workflows.map(({ userSetup, userTeardown, ...workflow }) => ({
      ...of(workflow),
      ...(userSetup === undefined ? {} : { userSetup: programs.get(userSetup) ?? userSetup }),
      ...(userTeardown === undefined ? {} : { userTeardown: programs.get(userTeardown) ?? userTeardown }),
    })),
  })
}

type Iteration = Readonly<{ id: string; role?: string; program: Program; own: readonly JournalEntry[] }>

/** Every workflow a single pass runs, in its order, with what the journal says about it: nothing if it never started. */
export function iterationsOf(plan: LoadPlan, entries: readonly JournalEntry[]): readonly Iteration[] {
  const starts = entries.filter((entry) => entry.type === "iteration_start")
  const of = (id: string, role: string | undefined, program: Program, single = false): Iteration => {
    const start = starts.find(
      (entry) =>
        (role === undefined ? entry.role === undefined || entry.role === "load" : entry.role === role) &&
        (single || entry.workflow === id),
    )
    const own = start === undefined ? [] : entries.filter((entry) => entry.type !== "end" && entry.iter === start.iter)
    return { id, ...(role === undefined ? {} : { role }), program, own }
  }
  return [
    ...(plan.setup === undefined ? [] : [of("setup", "setup", plan.setup.program, true)]),
    ...(plan.setups ?? []).map(({ id, program }) => of(id, "setup", program)),
    ...plan.workflows.flatMap(({ id, program, userSetup, userTeardown }) => [
      ...(userSetup === undefined ? [] : [of(id, "user_setup", userSetup)]),
      of(id, undefined, program),
      ...(userTeardown === undefined ? [] : [of(id, "user_teardown", userTeardown)]),
    ]),
    ...(plan.teardown === undefined ? [] : [of("teardown", "teardown", plan.teardown.program, true)]),
    ...(plan.teardowns ?? []).map(({ id, program }) => of(id, "teardown", program)),
  ]
}

/** The step that `goto` or `retry` brought back more often than its `maxVisits` allows, when that ended the iteration. */
export function visitsSpent({ program, own }: Iteration): Readonly<{ step: string; reason: string }> | undefined {
  const code = own.find((entry) => entry.type === "iteration_end")?.reason
  if (program.program === undefined || (code !== VISITS && code !== SPENT)) return undefined
  const { entry, workflows } = program.program
  const ends = own.filter((item) => item.type === "step_end")
  const counts = new Map<string, number>()
  for (const { step } of ends) counts.set(step, (counts.get(step) ?? 0) + 1)
  const last = ends.at(-1)
  const next = last?.action?.target ?? (last?.action?.type === "retry" ? last.step : undefined)
  const often = [...counts].toSorted(([, a], [, b]) => b - a).map(([step]) => step)
  for (const name of next === undefined ? often : [next, ...often]) {
    // Шаг вызванного workflow журнал зовёт `<workflow>/<шаг>`.
    const [step = "", workflow = entry] = name.split("/").toReversed()
    const node = allNodes(workflows[workflow]?.steps ?? []).find((item) => nodeId(item) === step)
    if (node === undefined) continue
    // Предел запросов шага движок называет тем же словом, что и предел всей итерации.
    const most = program.steps.find(({ stepId }) => stepId === workflowLeafId(workflow, step))?.maxExecutions
    if (code === SPENT && (most === undefined || (counts.get(name) ?? 0) < most)) continue
    const field = `x-capacitylab-load.execution.steps.${workflow}.${step}.maxVisits`
    return {
      step: `${workflow}/${step}`,
      reason: `${VISITS}: step ${step} came back more often than its maxVisits (${node.controls.maxVisits}) allows; \`${field}\` sets the limit`,
    }
  }
  return undefined
}

/** Why the pass stopped short, when it is our limit and not the scenario's own. */
export function limitReached(own: LoadPlan, ran: LoadPlan, journal: string, total: number): string | undefined {
  if (!journal.includes(`"${SPENT}"`) || isDeepStrictEqual(own, ran)) return undefined
  const stopped = iterationsOf(ran, journalEntries(journal)).filter((iteration) =>
    iteration.own.some((entry) => entry.type === "iteration_end" && entry.reason === SPENT),
  )
  if (stopped.length > 0 && stopped.every((iteration) => visitsSpent(iteration) !== undefined)) return undefined
  return `a single pass is limited to ${total} requests: a load goes through \`run\``
}
