// Нагрузка на машину движка по плану прогона: частота, запросы, сессии, итерации в полёте и доработка после
// расписания. Чистые функции: допуск и цена в Worker (src/rules.ts) и оценка `check` для поиска ёмкости
// (cli/profiles.ts) считают одинаково.
import { Option, Predicate, Schema } from "effect"
import { deepCapabilities } from "./capabilities"
import { BROWSER_CACHE_BODY_BYTES, BROWSER_CACHE_BYTES, type EngineLoad, USER_STATE_BYTES } from "./generator-size"
import {
  ENGINE_MAX_IN_FLIGHT,
  ENGINE_MAX_SESSIONS,
  type LoadPlan,
  type Phase,
  type PlanWorkflow,
  type ProgramNode,
} from "./load-plan"
import { PlanClientRetry } from "./program/client"
import { PAGE_RESOURCES_ESTIMATE } from "./program/step-http"
import {
  calledWorkflows,
  innerLists,
  innerNodes,
  nodeExecutions,
  nodeId,
  nodeRetries,
  nodeRetryWaits,
} from "./workflow-nodes"

/** Workflow плана, как его читает расчёт: остальные поля не нужны. */
export type EngineWorkflow = Pick<
  PlanWorkflow,
  "arrivals" | "phases" | "program" | "role" | "drainSeconds" | "hardDrainSeconds"
> & {
  readonly id?: string
  readonly after?: PlanWorkflow["after"]
  readonly connections?: PlanWorkflow["connections"]
  readonly sockets?: PlanWorkflow["sockets"]
  readonly room?: PlanWorkflow["room"]
  readonly maxInFlight?: number
  readonly userSetup?: PlanWorkflow["userSetup"]
  readonly userOptions?: PlanWorkflow["userOptions"]
  readonly user?: PlanWorkflow["user"]
  readonly cache?: PlanWorkflow["cache"]
  readonly browser?: PlanWorkflow["browser"]
}
export type EnginePlan = {
  readonly workflows: ReadonlyArray<EngineWorkflow>
  readonly operations?: unknown
  readonly setup?: { readonly program: unknown }
  readonly teardown?: { readonly program: unknown }
  readonly setups?: ReadonlyArray<{ readonly program: unknown }>
  readonly teardowns?: ReadonlyArray<{ readonly program: unknown }>
  readonly dataFiles?: LoadPlan["dataFiles"]
  /** Поиск ёмкости плана: у поиска комнат (`unit: "rooms"`) нагрузка — `to` комнат в игре, а не частота. */
  readonly search?: { readonly unit?: "rooms"; readonly toMilli: number }
}

/**
 * Поиск комнат (room-search): сколько комнат в игре на верхней ступени (`to`); undefined — план без него. Частота
 * фазы такого плана ничего не значит: движок держит уровень комнат и стартует их не чаще одной в секунду.
 */
export const roomSearchToOf = (plan: Pick<EnginePlan, "search">): number | undefined =>
  plan.search?.unit === "rooms" ? plan.search.toMilli / 1000 : undefined

/** Комнат в секунду, с которыми поиск комнат стартует новые (load-rooms: по одной в секунду). */
export const ROOM_SEARCH_START_RATE = 1

/** Свои соединения вместо общих: одно на итерацию или на каждый запрос. */
export const opensConnections = (workflow: Pick<EngineWorkflow, "connections">): boolean =>
  workflow.connections === "per-iteration" || workflow.connections === "per-request"

/** Новых соединений в секунду при `iterations` итерациях в секунду, каждая из `requests` запросов. */
const dialsOf = (workflow: EngineWorkflow, iterations: number, requests: number): number =>
  !opensConnections(workflow) ? 0 : iterations * (workflow.connections === "per-request" ? requests : 1)

/** Самое долгое ожидание шага без запроса, с; `gathers` — считать и точки сбора. */
const waitSecondsOf = (node: unknown, gathers: boolean): number => {
  const { kind, pause, timeoutMs } = record(node) ?? {}
  return (num(record(pause)?.["maxMs"]) + (gathers && kind === "gather" ? num(timeoutMs) : 0)) / 1000
}

/** Сумма структурных пауз `beforeSeconds`/`afterSeconds` на любой глубине программы workflow. */
function pauseSecondsOf(value: unknown, gathers: boolean): number {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + pauseSecondsOf(item, gathers), 0)
  if (!Predicate.isObjectOrArray(value)) return 0
  if ("kind" in value && value.kind === "background") return 0
  let sum = 0
  for (const [name, item] of Object.entries(value)) {
    if ((name === "beforeSeconds" || name === "afterSeconds") && typeof item === "number" && item > 0) sum += item
    // Из веток choose идёт одна.
    else if (name === "branches" && Array.isArray(item))
      sum += Math.max(0, ...item.map((branch) => pauseSecondsOf(branch, gathers)))
    else sum += pauseSecondsOf(item, gathers)
  }
  if ("kind" in value && (value.kind === "wait" || value.kind === "gather")) sum += waitSecondsOf(value, gathers)
  return sum
}

/** Верхняя оценка ожиданий ретраев, ms: при Retry-After — (maxAttempts-1)*maxDelay, иначе точная сумма backoff. */
export function retryWaitMsOf(retry: {
  readonly maxAttempts: number
  readonly backoff: "fixed" | "exponential"
  readonly delayMs: number
  readonly maxDelayMs: number
  readonly respectRetryAfter: boolean
}): number {
  if (retry.respectRetryAfter) return (retry.maxAttempts - 1) * retry.maxDelayMs
  let sum = 0
  for (let attempt = 1; attempt < retry.maxAttempts; attempt++) {
    const base = retry.backoff === "fixed" ? retry.delayMs : retry.delayMs * 2 ** (attempt - 1)
    sum += Math.min(base, retry.maxDelayMs)
  }
  return sum
}

const decodeRetry = Schema.decodeUnknownOption(PlanClientRetry)

/** Повторы шага плана (`client.retry`); у шага их нет — undefined. */
const retryOf = (step: unknown): PlanClientRetry | undefined => {
  const retry = record(record(step)?.["client"])?.["retry"]
  return retry === undefined ? undefined : Option.getOrUndefined(decodeRetry(retry))
}

const redirectsOf = (step: unknown): number => num(record(record(record(step)?.["http"])?.["redirects"])?.["max"])

/** Дедлайн и ожидания попыток шага в дренаж, ms: старые планы без retry возвращают свой timeout как раньше. */
function retryDrainMsOf(step: Readonly<Record<string, unknown>>, timeoutMs: number): number {
  const retry = retryOf(step)
  return retry === undefined ? timeoutMs : retryWaitMsOf(retry) + retry.maxAttempts * timeoutMs
}

const pageResourcesOf = (step: unknown): number =>
  record(record(step)?.["http"])?.["resources"] === undefined ? 0 : PAGE_RESOURCES_ESTIMATE

/**
 * Сколько запросов сверх одного на шаг может уйти: повторы `client.retry`, у каждого — свои переходы, и ресурсы
 * страницы. `cors`: перед каждым запросом и переходом может пойти OPTIONS.
 */
export function extraRequestsOf(program: unknown, cors = false): number {
  const steps = record(program)?.["steps"]
  if (!Array.isArray(steps)) return 0
  return steps.reduce(
    (extra: number, step) =>
      extra + (retryOf(step)?.maxAttempts ?? 1) * (1 + redirectsOf(step)) * (cors ? 2 : 1) - 1 + pageResourcesOf(step),
    0,
  )
}

/** Самый долгий срок шага (`timeoutMilliseconds`, `timeoutMs` сообщения WebSocket) на любой глубине, с учётом попыток. */
export function maxTimeoutSecondsOf(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((most: number, item) => Math.max(most, maxTimeoutSecondsOf(item)), 0)
  if (!Predicate.isObjectOrArray(value)) return 0
  const attempts = retryOf(value)?.maxAttempts ?? 1
  let most = 0
  for (const [name, item] of Object.entries(value)) {
    if ((name === "timeoutMilliseconds" || name === "timeoutMs") && typeof item === "number" && item > 0)
      most = Math.max(most, (item / 1000) * attempts)
    else most = Math.max(most, maxTimeoutSecondsOf(item))
  }
  return most
}

/** Участников итерации: размер комнаты, без комнаты — один. */
export const roomSizeOf = (workflow: Pick<EngineWorkflow, "room">): number => workflow.room?.size ?? 1

/** Положительное число поля плана, иначе 0. */
const num = (value: unknown): number => (Predicate.isNumber(value) && value > 0 ? value : 0)
const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  Predicate.isObject(value) ? value : undefined
/** Выполняет ли место `seat` элемент со списком мест `seats` (нет списка — все места). */
const forSeat = (item: Readonly<Record<string, unknown>>, seat: number): boolean =>
  !Array.isArray(item["seats"]) || item["seats"].includes(seat)

type Bounds = { held: number; drain: number; http: number }
/** Удержание и доработка одного выполнения сессии, ms. */
type SessionBounds = Readonly<{ held: number; drain: number }>
type PlanStepRecord = Readonly<Record<string, unknown>>
type SessionKind = Readonly<{
  /** Поля шага плана, по которым виден протокол. */
  fields: readonly string[]
  bounds: (step: PlanStepRecord, seat: number, structured: boolean) => SessionBounds
  /** Поле есть и у обычного запроса: сессия — только такой шаг. */
  only?: (step: PlanStepRecord) => boolean
  /** Каждая сессия открывает своё соединение. */
  ownConnection?: true
}>

const items = (value: unknown): readonly PlanStepRecord[] =>
  Array.isArray(value) ? value.map(record).filter(Predicate.isNotUndefined) : []
const both = (ms: number): SessionBounds => ({ held: ms, drain: ms })

/** Элемент сценария: ожидание без ответа держит сессию, срок `reply` — только доработку. */
function messageBounds(message: PlanStepRecord): SessionBounds {
  const hold = num(message["holdMaxMs"]) || num(message["holdMs"])
  if (hold > 0) return both(hold)
  if ("collect" in message)
    return both(Math.max(0, ...items(message["collect"]).map((series) => num(series["timeoutMs"]))))
  const timeout = num(message["timeoutMs"])
  if ("expect" in message || "barrier" in message) return both(timeout)
  // Простая отправка без reply ничего не ждёт: её срок в доработку не входит.
  return { held: 0, drain: "reply" in message || message["ack"] === true ? timeout : 0 }
}

/** Самый долгий повтор: кругов на больший из `every` и ожиданий внутри; у `for` — срок и последний начатый круг. */
function repeatMs(repeat: PlanStepRecord, inner: number): number {
  const every = Array.isArray(repeat["everyMs"]) ? num(repeat["everyMs"][1]) : 0
  const rounds = (count: number) =>
    count === 0 ? Number.POSITIVE_INFINITY : (count - 1) * Math.max(every, inner) + inner
  const span = num(repeat["forMs"])
  return Math.min(
    rounds(num(repeat["count"]) || num(repeat["max"])),
    span === 0 ? Number.POSITIVE_INFINITY : span + inner,
  )
}

/** Границы сценария места `seat`; без места — всех сообщений подряд. */
export function messagesBounds(messages: unknown, seat?: number): SessionBounds {
  let sum = both(0)
  let outer: Readonly<{ sum: SessionBounds; repeat: PlanStepRecord }> | undefined
  for (const message of items(messages)) {
    const repeat = record(message["repeatStart"])
    if (repeat !== undefined) {
      outer = { sum, repeat }
      sum = both(0)
    } else if (message["repeatEnd"] === true && outer !== undefined) {
      const { repeat } = outer
      sum = {
        held: outer.sum.held + repeatMs(repeat, sum.held),
        drain: outer.sum.drain + repeatMs(repeat, sum.drain),
      }
      outer = undefined
    } else if (seat === undefined || forSeat(message, seat)) {
      const own = messageBounds(message)
      sum = { held: sum.held + own.held, drain: sum.drain + own.drain }
    }
  }
  return sum
}

/** Поток gRPC держит итерацию по своему сценарию или `hold`; без них — до срока вызова. */
function grpcBounds(step: PlanStepRecord, seat: number): SessionBounds {
  const grpc = record(step["grpc"])
  const deadline = num(grpc?.["deadlineMs"])
  if (grpc?.["messages"] === undefined) return both(Math.min(num(grpc?.["holdMs"]) || deadline, deadline))
  const { held, drain } = messagesBounds(grpc["messages"], seat)
  return { held: Math.min(held, deadline), drain: Math.min(drain, deadline) }
}

const voiceBounds = (step: PlanStepRecord): SessionBounds =>
  both(
    items(record(step["voice"])?.["turns"]).reduce(
      (sum, turn) =>
        sum +
        (turn["kind"] === "say"
          ? num(turn["durationMs"])
          : turn["kind"] === "listen"
            ? num(turn["timeoutMs"])
            : num(turn["ms"])),
      0,
    ),
  )

/**
 * Поток без своего удержания держит итерацию, пока идёт: до срока шага (в structured workflow — до 300 s, у списка
 * шагов — до 60 s).
 */
function streamBounds(step: PlanStepRecord, _seat: number, structured: boolean): SessionBounds {
  const commands = items(record(step["streamConfig"])?.["commands"])
  const timeout = num(step["timeoutMilliseconds"])
  if (commands.length > 0) {
    const sum = commands.reduce((total, command) => total + (num(command["holdMs"]) || num(command["timeoutMs"])), 0)
    return both(Math.min(sum, timeout || 600_000))
  }
  const own = timeout || 300_000
  return both(num(step["streamHoldMs"]) || (structured ? own : Math.min(own, 60_000)))
}

/** Долгие сессии: новый протокол — строка здесь, иначе он не попадёт ни в бюджет сессий, ни в доработку, ни в цену. */
const SESSION_KINDS: readonly SessionKind[] = [
  {
    // Закрытие сессии ждёт встречного кадра миллисекунды: своей границы у него нет.
    fields: ["websocket", "session"],
    // Повторные `onConnected` после обрывов в границы не входят: сколько их будет, решает сервер.
    bounds: (step, seat, structured) => {
      // Именованный поток: открытие кончается заголовками, работа — своими командами.
      if (step["stream"] !== undefined)
        return record(step["session"])?.["op"] === "open" ? both(0) : streamBounds(step, seat, structured)
      const socket = record(step["websocket"])
      const hello = messagesBounds(socket?.["onConnected"], seat)
      const own = messagesBounds(socket?.["messages"], seat)
      return { held: hello.held + own.held, drain: hello.drain + own.drain }
    },
    ownConnection: true,
  },
  { fields: ["voice"], bounds: voiceBounds },
  { fields: ["grpc"], bounds: grpcBounds, only: (step) => record(step["grpc"])?.["kind"] !== "unary" },
  { fields: ["stream", "streamHoldMs"], bounds: streamBounds },
]
const sessionKindOf = (step: PlanStepRecord | undefined): SessionKind | undefined =>
  SESSION_KINDS.find(
    ({ fields, only }) =>
      step !== undefined && fields.some((field) => step[field] !== undefined) && (only?.(step) ?? true),
  )

/** Шаг держит соединение, а не ждёт один ответ. */
export const isSessionStep = (step: object): boolean => sessionKindOf(record(step)) !== undefined

/** Какие именованные сессии открыты после шага. */
function followSession(open: Set<string>, step: PlanStepRecord): void {
  const session = record(step["session"])
  const name = String(session?.["name"])
  if (session?.["op"] === "open") open.add(name)
  if (session?.["op"] === "close") open.delete(name)
}
/** Сколько именованных сессий итерация держит разом; без них — одна обычная. */
function sessionsAtOnce(steps: ReadonlyArray<unknown>): number {
  const open = new Set<string>()
  return items(steps).reduce((most, step) => {
    followSession(open, step)
    return Math.max(most, open.size)
  }, 1)
}

/**
 * Верхние границы одной итерации места `seat`, с: `held` — удержания и ожидания сессий (`hold`, сроки `expect` и
 * `barrier`, лента и поток) — по ним бюджет сессий, машина и цена; `drain` — плюс сроки `reply` WebSocket и шагов
 * HTTP (`http`) — по ним доработка после расписания. Сроки `reply` в `held` не входят: ответ приходит за миллисекунды.
 * Визиты structured workflow (maxExecutions) множат верхнюю оценку.
 */
function seatBoundsOf(steps: ReadonlyArray<unknown>, seat: number, structured = false): Bounds {
  let held = 0
  let drain = 0
  let http = 0
  const open = new Set<string>()
  for (const step of items(steps)) {
    if (!forSeat(step, seat)) continue
    followSession(open, step)
    const executions = Math.max(1, num(step["maxExecutions"]) || 1)
    const session = sessionKindOf(step)?.bounds(step, seat, structured)
    if (session === undefined) {
      const own = retryDrainMsOf(step, num(step["timeoutMilliseconds"])) * executions
      http += own
      // Сессия между шагами держится и пока идут запросы HTTP.
      if (open.size > 0) held += own
    }
    held += (session?.held ?? 0) * executions
    drain += (session?.drain ?? 0) * executions
  }
  return { held: held / 1000, drain: (drain + http) / 1000, http: http / 1000 }
}

/** Наибольшие паузы клиента (`client.pause`) итерации, с: шаг программы делает их при каждом выполнении. */
function clientPauseSecondsOf(steps: unknown): number {
  if (!Array.isArray(steps)) return 0
  return steps.reduce((sum: number, raw) => {
    const step = record(raw)
    const pause = record(record(step?.["client"])?.["pause"])
    const executions = Math.max(1, num(step?.["maxExecutions"]) || 1)
    return sum + ((num(pause?.["beforeMaxMs"]) + num(pause?.["afterMaxMs"])) / 1000) * executions
  }, 0)
}

/** Структурная программа workflow; у списка шагов её нет. */
const structuredOf = (workflow: Pick<EngineWorkflow, "program">) => record(record(workflow.program)?.["program"])
const limitOf = (workflow: Pick<EngineWorkflow, "program">, name: string): number =>
  num(record(structuredOf(workflow)?.["limits"])?.[name]) || Number.POSITIVE_INFINITY

/**
 * Паузы одной итерации, с: клиента и структурные (`beforeSeconds`/`afterSeconds`). Срок итерации структурного
 * workflow (`maxDurationSeconds`) движок проверяет перед каждой паузой, поэтому дольше него они не длятся.
 */
export function workflowPauseSecondsOf(workflow: Pick<EngineWorkflow, "program">, gathers = true): number {
  const pauses = clientPauseSecondsOf(record(workflow.program)?.["steps"]) + controlPauseSecondsOf(workflow, gathers)
  return Math.min(pauses, limitOf(workflow, "maxDurationSeconds"))
}

/** Структурные паузы итерации: с сессиями — по всем возможным заходам и с ожиданием `retryAfter`, иначе сумма объявленных. */
function controlPauseSecondsOf(workflow: Pick<EngineWorkflow, "program">, gathers: boolean): number {
  const { program } = workflow.program
  if (!holdsSessions(workflow) || program === undefined) return pauseSecondsOf(workflow.program, gathers)
  const maxDepth = Math.min(64, limitOf(workflow, "maxDepth"))
  const memo = new Map<string, number>()
  const pausesOf = (id: string, depth: number): number => {
    const key = `${id}:${depth}`
    const known = memo.get(key)
    if (known !== undefined) return known
    const sum = listPausesOf(program.workflows[id]?.steps ?? [], depth)
    memo.set(key, sum)
    return sum
  }
  const listPausesOf = (list: readonly ProgramNode[], depth: number): number => {
    const nodes = depth >= maxDepth ? [] : list
    const executions = nodeExecutions(nodes, 0)
    return nodes.reduce((total, node, i) => {
      const own =
        num(node.controls.beforeSeconds) +
        num(node.controls.afterSeconds) +
        num(node.controls.paceMaxMs) / 1000 +
        waitSecondsOf(node, gathers)
      const called = calledWorkflows(node).reduce((inner, next) => inner + pausesOf(next, depth + 1), 0)
      // Спутник идёт рядом: его паузы итерацию не удлиняют.
      const lists = (node.kind === "background" ? [] : innerLists(node)).map(({ steps }) =>
        listPausesOf(steps, depth + 1),
      )
      // Из веток идёт одна: берётся самая долгая.
      const inside = Math.max(0, ...lists)
      const times = executions[i] ?? 1
      return total + (own + called + inside) * times + (nodeRetryWaits(node) * times) / (1 + nodeRetries(node))
    }, 0)
  }
  return pausesOf(program.entry, 0)
}

/** Верхние границы итерации workflow по самому длинному маршруту места (без комнаты — единственного), с. */
export function iterationBoundsOf(workflow: Pick<EngineWorkflow, "program" | "room">): Bounds {
  const steps = workflow.program.steps
  const structured = record(workflow.program)?.["program"] !== undefined
  let held = 0
  let drain = 0
  let http = 0
  for (let seat = 0; seat < roomSizeOf(workflow); seat++) {
    const bounds = seatBoundsOf(steps, seat, structured)
    held = Math.max(held, bounds.held)
    drain = Math.max(drain, bounds.drain)
    http = Math.max(http, bounds.http)
  }
  return { held, drain, http }
}

/** Есть ли в плане шаг WebSocket: тогда доработка до ENGINE_MAX_SESSION_DRAIN_S, а не ENGINE_MAX_DRAIN_S. */
export const websocketPlan = (
  plan: Pick<EnginePlan, "workflows" | "operations" | "setup" | "teardown" | "setups" | "teardowns">,
): boolean => {
  const capabilities = deepCapabilities({
    operations: plan.operations,
    workflows: [...plan.workflows, plan.setup, plan.teardown, ...(plan.setups ?? []), ...(plan.teardowns ?? [])].map(
      (entry) => entry?.program,
    ),
  })
  return capabilities.has("websocket") || capabilities.has("voice")
}

/** Держит ли workflow сессии WebSocket, SSE или голоса: они идут по бюджету сессий. */
export const holdsSessions = (workflow: Pick<EngineWorkflow, "program">): boolean =>
  workflow.program.steps.some((step) => sessionKindOf(record(step)) !== undefined)

type Ticks = Pick<Phase, "startRateMilli" | "rateMilli" | "durationSeconds" | "count" | "burst">
/** Итераций фазы: точное число, залпы или площадь под частотой. */
export const phaseIterations = ({ startRateMilli, rateMilli, durationSeconds, count, burst }: Ticks): number =>
  count ??
  (burst === undefined
    ? ((startRateMilli + rateMilli) / 2000) * durationSeconds
    : burst.size * (burst.everySeconds === undefined ? 1 : Math.ceil(durationSeconds / burst.everySeconds)))

/** Есть ли в плане workflow со своим расписанием: id его ступеней — `<номер>.stage_N`. */
export const hasOwnSchedules = (plan: {
  readonly workflows: ReadonlyArray<{ readonly phases: ReadonlyArray<{ readonly id: string }> }>
}): boolean => plan.workflows.some(({ phases }) => phases.some(({ id }) => id.includes(".")))

type Chained = Pick<EngineWorkflow, "arrivals" | "phases" | "id" | "after">

/** Ждёт ли какой-то workflow конца другого. */
export const isChained = (plan: { readonly workflows: ReadonlyArray<Pick<PlanWorkflow, "after">> }): boolean =>
  plan.workflows.some(({ after }) => after !== undefined)

/** Конец расписания от своего начала, с. */
const ownEnd = ({ phases }: Pick<EngineWorkflow, "phases">): number =>
  Math.max(0, ...phases.map((phase) => phase.startsAfterSeconds + phase.durationSeconds))

/** Через сколько секунд нагрузки начнётся каждый workflow: предшественник кончает по расписанию или его ждут до отказа. */
export function chainStarts(workflows: ReadonlyArray<Chained>, waits = false): number[] {
  const startOf = (workflow: Chained, depth: number): number => {
    const { after } = workflow
    const before = after === undefined ? undefined : workflows.find(({ id }) => id === after.workflow)
    if (after === undefined || before === undefined || depth > workflows.length) return 0
    return startOf(before, depth + 1) + ownEnd(before) + (waits ? after.maxWaitSeconds : 0)
  }
  return workflows.map((workflow) => startOf(workflow, 0))
}

/** Самое позднее окончание расписаний, с: `waits` — если каждого ждать до отказа. */
export function schedulesEnd(workflows: ReadonlyArray<Chained>, waits = false): number {
  const starts = chainStarts(workflows, waits)
  return Math.max(0, ...workflows.map((workflow, index) => starts[index]! + ownEnd(workflow)))
}

/** Фазы от начала нагрузки, как они лягут по плану. */
export function plannedPhases<W extends Chained>(workflows: ReadonlyArray<W>): W[] {
  const starts = chainStarts(workflows)
  return workflows.map((workflow, index) =>
    starts[index] === 0
      ? workflow
      : {
          ...workflow,
          phases: workflow.phases.map((phase) => ({
            ...phase,
            startsAfterSeconds: phase.startsAfterSeconds + starts[index]!,
          })),
        },
  )
}

/** Частота workflow в миг `at` от начала нагрузки; `before` — перед самой границей. */
export function workflowRateAt(
  workflow: Pick<EngineWorkflow, "arrivals" | "phases">,
  at: number,
  before = false,
): number {
  const phase = workflow.phases.find(({ startsAfterSeconds: from, durationSeconds: seconds }) =>
    before ? at > from && at <= from + seconds : at >= from && at < from + seconds,
  )
  if (phase === undefined || workflow.arrivals.kind === "once") return 0
  if (workflow.arrivals.kind === "closed") return workflow.arrivals.maxRateMilli / 1000
  const { startRateMilli: from, rateMilli: to, startsAfterSeconds, durationSeconds } = phase
  const rate = from + ((to - from) * (at - startsAfterSeconds)) / durationSeconds
  return Math.max(rate, (phase.burst?.size ?? 0) * 1000) / 1000
}

/**
 * Наибольшая за прогон сумма `weigh(workflow) × частота`. Без своих расписаний ступени у всех общие, и это сумма пиков;
 * со своими пики приходятся на разное время, а сумма растёт только на границах фаз.
 */
export function peakSum<W extends Chained>(
  workflows: ReadonlyArray<W>,
  weigh: (workflow: W) => number = () => 1,
): number {
  if (!hasOwnSchedules({ workflows })) return workflows.reduce((sum, w) => sum + workflowPeakRate(w) * weigh(w), 0)
  // Когда начнётся ждущий, заранее неизвестно: цепочка держит своё наибольшее весь прогон.
  const next = (id: string | undefined) => workflows.filter(({ after }) => after !== undefined && after.workflow === id)
  const chainPeak = (w: W): number =>
    Math.max(
      workflowPeakRate(w) * weigh(w),
      next(w.id).reduce((sum, child) => sum + chainPeak(child), 0),
    )
  const chains = workflows.filter(({ id, after }) => after === undefined && next(id).length > 0)
  const chained = chains.reduce((sum, w) => sum + chainPeak(w), 0)
  workflows = workflows.filter((w) => w.after === undefined && !chains.includes(w))
  const bounds = new Set(
    workflows.flatMap(({ phases }) =>
      phases.flatMap((phase) => [phase.startsAfterSeconds, phase.startsAfterSeconds + phase.durationSeconds]),
    ),
  )
  return (
    chained +
    Math.max(
      0,
      ...[...bounds].flatMap((at) =>
        [true, false].map((before) => workflows.reduce((sum, w) => sum + workflowRateAt(w, at, before) * weigh(w), 0)),
      ),
    )
  )
}

/** Пиковая частота workflow, итераций в секунду; у залпа — весь залп за секунду. */
export function workflowPeakRate(workflow: Pick<EngineWorkflow, "arrivals" | "phases">): number {
  const { arrivals } = workflow
  if (arrivals.kind === "once") return 0
  if (arrivals.kind === "closed") return arrivals.maxRateMilli / 1000
  return (
    Math.max(
      ...workflow.phases.map((phase) =>
        Math.max(phase.startRateMilli, phase.rateMilli, (phase.burst?.size ?? 0) * 1000),
      ),
    ) / 1000
  )
}

/** Шагов в итерации workflow: верхний уровень программы. */
export const workflowSteps = (workflow: Pick<EngineWorkflow, "program">): number => workflow.program.steps.length

/** Сколько секунд итерация workflow живёт сама по себе, без ответов цели: свои паузы и своё удержание сессий. */
const iterationSecondsOf = (workflow: Pick<EngineWorkflow, "program" | "room">): number =>
  workflowPauseSecondsOf(workflow) + iterationBoundsOf(workflow).held + networkSecondsOf(workflow.program.steps)

/** Обороты медленной сети за итерацию: по одному на запрос и три на открытие соединения. */
function networkSecondsOf(steps: ReadonlyArray<unknown>): number {
  const slow = items(steps).flatMap((step) => {
    const network = record(record(step)?.["http"])?.["network"]
    return Array.isArray(network) ? [Math.max(...network.map((share) => num(record(share)?.["rttMs"])))] : []
  })
  return slow.length === 0 ? 0 : (slow.reduce((sum, ms) => sum + ms, 0) + 3 * Math.max(...slow)) / 1000
}

/** Запас итерации на ответы цели сверх пауз и удержания, с: фон идёт редко, и медленный отчёт не должен его глушить. */
const ANSWER_SLACK_S = { load: 4, background: 30 } as const
/** Меньше итераций в полёте не бывает: редкая частота не упирается в один долгий ответ. */
const MIN_IN_FLIGHT = 10

/**
 * Предел итераций в полёте открытого workflow (`maxInFlight` плана, в участниках комнат): частота × (свои паузы +
 * своё удержание + запас) × размер комнаты. `vus` — доля явного `--max-vus`; у поиска комнат — `to` комнат в игре.
 */
export function openInFlightOf(
  workflow: EngineWorkflow,
  { vus, roomsTo }: { readonly vus?: number | undefined; readonly roomsTo?: number | undefined } = {},
): number {
  const iterations =
    (workflow.role === "background" ? undefined : (roomsTo ?? vus)) ??
    Math.max(
      MIN_IN_FLIGHT,
      ...workflow.phases.map(({ burst }) => burst?.size ?? 0),
      Math.ceil(workflowPeakRate(workflow) * (iterationSecondsOf(workflow) + ANSWER_SLACK_S[workflow.role])),
    )
  const most = holdsSessions(workflow) ? ENGINE_MAX_SESSIONS : ENGINE_MAX_IN_FLIGHT
  return Math.min(most, iterations * roomSizeOf(workflow))
}

/** Сессий workflow нагрузки разом: частота × участники × (удержание и паузы, не меньше секунды); у поиска комнат — `to`. */
function sessionsOf(plan: EnginePlan, workflow: EngineWorkflow): number {
  if (workflow.role === "background") return 0 // их держит предел в полёте
  const roomsTo = roomSearchToOf(plan)
  if (roomsTo !== undefined) return roomsTo * roomSizeOf(workflow)
  if (!holdsSessions(workflow)) return 0
  return (
    workflowPeakRate(workflow) *
    roomSizeOf(workflow) *
    Math.max(1, iterationSecondsOf(workflow)) *
    sessionsAtOnce(workflow.program.steps)
  )
}

/**
 * Соединений, которые итерации workflow держат к цели сверх сессий (их считает `engineLoadOf`). Каждая итерация в полёте
 * держит своё HTTP-соединение до конца, и на паузе тоже (движок: `httpc.Pool`). У сессии WebSocket соединение отдельное:
 * со своими HTTP-шагами итерация держит оба, без них — только сессию. Поток SSE идёт по HTTP-соединению итерации.
 */
export function connectionsOf(plan: EnginePlan, workflow: EngineWorkflow & { readonly maxInFlight: number }): number {
  const sockets = workflow.program.steps.filter((step) => sessionKindOf(record(step))?.ownConnection).length
  if (sockets > 0 && sockets < workflow.program.steps.length) return workflow.maxInFlight
  return Math.max(0, workflow.maxInFlight - Math.floor(sessionsOf(plan, workflow)))
}

/** Память движка под таблицы вне плана: развёрнутый файл и 8 байтов на строку (`data_memory` движка). */
const dataBytesOf = (files: NonNullable<LoadPlan["dataFiles"]>): number =>
  Object.values(files).reduce((sum, { bytes, unpackedBytes, rows }) => sum + (unpackedBytes ?? bytes) + rows * 8, 0)

/** Пользователей с `userSetup`: люди закрытой модели (слоты) и пул открытой. */
const preparedUsersOf = ({ userSetup, userOptions, maxInFlight = 0 }: EngineWorkflow): number =>
  userSetup === undefined ? 0 : (userOptions?.pool ?? maxInFlight)

/**
 * Память под кеши браузера. Кеш, который помнится между итерациями, растёт до предела у каждого пользователя; иначе он
 * живёт одну итерацию, и в нём не больше её ответов, а в открытой модели таких итераций — частота × длина.
 */
export function browserCacheBytesOf(workflow: EngineWorkflow): number {
  const { cache, user, userOptions, arrivals, maxInFlight = 0 } = workflow
  if (cache === undefined) return 0
  if (user?.keep?.includes("cache") === true) return (userOptions?.pool ?? maxInFlight) * BROWSER_CACHE_BYTES
  const atOnce =
    arrivals.kind === "open"
      ? Math.ceil(workflowPeakRate(workflow) * Math.max(1, iterationSecondsOf(workflow))) * roomSizeOf(workflow)
      : maxInFlight
  return (
    Math.min(maxInFlight, atOnce) * Math.min(BROWSER_CACHE_BYTES, workflowSteps(workflow) * BROWSER_CACHE_BODY_BYTES)
  )
}

/**
 * Нагрузка на машину движка (пик): новые соединения, запросы, сессии (частота × удержание и паузы) и итерации
 * в полёте без сессий (частота × паузы). Как если бы прогон шёл с одной машины.
 */
export function engineLoadOf(plan: EnginePlan): { load: EngineLoad; inFlight: number; heldPortRate: number } {
  const roomsTo = roomSearchToOf(plan)
  let inFlight = 0
  let perIterationRate = 0
  let requestRate = 0
  let sessions = 0
  let heldPortRate = 0
  const dial = (workflow: EngineWorkflow, iterations: number, requests: number) => {
    const dials = dialsOf(workflow, iterations, requests)
    perIterationRate += dials
    // Сброшенное соединение порта за собой не держит.
    if (workflow.sockets?.close !== "reset") heldPortRate += dials
  }
  for (const workflow of plan.workflows) {
    const requests = workflowSteps(workflow) + extraRequestsOf(workflow.program, workflow.browser?.cors !== undefined)
    if (roomsTo !== undefined && workflow.role !== "background") {
      // Поиск комнат: в игре не больше `to` комнат по `size` участников, новые стартуют по одной в секунду.
      sessions += sessionsOf(plan, workflow)
      requestRate += ROOM_SEARCH_START_RATE * roomSizeOf(workflow) * requests
      dial(workflow, ROOM_SEARCH_START_RATE * roomSizeOf(workflow), requests)
      continue
    }
    const rate = workflowPeakRate(workflow)
    // Итерации с сессиями держит бюджет сессий (комната — каждый участник), остальные и фон — предел in-flight.
    const seconds = iterationSecondsOf(workflow)
    if (workflow.role !== "background" && holdsSessions(workflow)) sessions += sessionsOf(plan, workflow)
    else {
      const held = rate * roomSizeOf(workflow) * seconds
      // Больше итераций, чем людей, закрытая модель не держит.
      inFlight += workflow.arrivals.kind === "closed" ? Math.min(held, workflow.maxInFlight ?? held) : held
    }
  }
  const scheduled = plan.workflows.filter(({ role }) => roomsTo === undefined || role === "background")
  const requestsOf = (workflow: EngineWorkflow) =>
    workflowSteps(workflow) + extraRequestsOf(workflow.program, workflow.browser?.cors !== undefined)
  const dialsPerIteration = (workflow: EngineWorkflow) => dialsOf(workflow, 1, requestsOf(workflow))
  requestRate += peakSum(scheduled, requestsOf)
  perIterationRate += peakSum(scheduled, dialsPerIteration)
  heldPortRate += peakSum(scheduled, (workflow) =>
    workflow.sockets?.close === "reset" ? 0 : dialsPerIteration(workflow),
  )
  const userBytes = plan.workflows.reduce(
    (sum, workflow) => sum + preparedUsersOf(workflow) * USER_STATE_BYTES + browserCacheBytesOf(workflow),
    0,
  )
  return {
    load: {
      perIterationRate: Math.ceil(perIterationRate),
      requestRate: Math.ceil(requestRate),
      sessions: Math.ceil(sessions),
      ...(plan.dataFiles === undefined ? {} : { dataBytes: dataBytesOf(plan.dataFiles) }),
      ...(userBytes === 0 ? {} : { userBytes }),
    },
    inFlight,
    heldPortRate: Math.ceil(heldPortRate),
  }
}

/**
 * Сколько секунд после расписания движок дорабатывает итерации в полёте: итерация, начатая в последний момент,
 * проходит свои паузы и верхнюю границу маршрута — удержания и сроки `expect`, `reply`, `barrier` сессий и сроки
 * шагов HTTP, сложенные по маршруту самого долгого места;
 * закрытая модель — до своего drainSeconds. Поток, который длится дольше, срок машины
 * закрывает исходом aborted. Срок машины MAX_SECONDS — длительность + это + минута на
 * сводку; цена и потолок длительности его включают.
 */
export function engineDrainS(plan: EnginePlan): number {
  // Поиск комнат сам отменяет идущие комнаты в конце (load-rooms): его нагрузочный workflow доработки не добавляет.
  const workflows =
    roomSearchToOf(plan) === undefined
      ? plan.workflows
      : plan.workflows.filter((workflow) => workflow.role === "background")
  let drain = 0
  for (const workflow of workflows) {
    const bounds = iterationBoundsOf(workflow)
    // После расписания точка сбора никого не держит.
    const pauses = workflowPauseSecondsOf(workflow, false)
    // Паузы и запросы HTTP вместе укладываются в срок структурной итерации; сессию он не обрывает.
    const over = Math.max(0, pauses + bounds.http - limitOf(workflow, "maxDurationSeconds"))
    const route = Math.max(bounds.held, bounds.drain - over)
    // `drain` профиля обрывает итерации сам, закрытая модель ждёт их drainSeconds плана.
    const cut = workflow.hardDrainSeconds
    const own = pauses + (workflow.role === "background" ? 0 : route)
    const waits = workflow.arrivals.kind === "closed" ? Math.max(own, workflow.drainSeconds) : own
    drain = Math.max(drain, cut === undefined ? waits : Math.min(own, cut))
  }
  if (workflows.length > 0 && workflows.every(({ hardDrainSeconds }) => hardDrainSeconds !== undefined))
    return Math.ceil(drain)
  drain = Math.max(
    drain,
    maxTimeoutSecondsOf(roomSearchToOf(plan) === undefined ? plan.operations : undefined),
    maxTimeoutSecondsOf(workflows.map((workflow) => workflow.program)),
  )
  return Math.ceil(drain)
}

/** Хост медиасервера WebSocket-шага (`websocket.media.livekit.host`, livekit-media), голосового шага (`voice.host`) или undefined. */
const mediaHostOf = (raw: unknown): string | undefined => {
  const step = record(raw)
  const livekit = record(record(record(step?.["websocket"])?.["media"])?.["livekit"])
  const voice = record(step?.["voice"])
  const host = livekit?.["host"] ?? voice?.["host"]
  return typeof host === "string" && host !== "" ? host.toLowerCase() : undefined
}

/** Хосты медиасерверов плана (livekit-media): Worker сверяет их со списком ключа, как цели. */
export function mediaHostsOf(
  plan: Pick<EnginePlan, "workflows" | "setup" | "teardown" | "setups" | "teardowns">,
): string[] {
  const hosts = new Set<string>()
  for (const workflow of [
    ...plan.workflows,
    plan.setup,
    plan.teardown,
    ...(plan.setups ?? []),
    ...(plan.teardowns ?? []),
  ]) {
    const steps = record(workflow?.program)?.["steps"]
    for (const step of Array.isArray(steps) ? steps : []) {
      const host = mediaHostOf(step)
      if (host !== undefined) hosts.add(host)
    }
  }
  return [...hosts]
}

const cameraOf = (raw: unknown): boolean =>
  record(record(record(record(raw)?.["websocket"])?.["media"])?.["livekit"])?.["video"] === "camera"

/** Мест комнаты (без комнаты — одно), которые выполняют медиашаг (camera — медиашаг с камерой). */
function mediaSeatsOf(workflow: Pick<EngineWorkflow, "program" | "room">, camera = false): number {
  let seats = 0
  for (let seat = 0; seat < roomSizeOf(workflow); seat++)
    if (
      workflow.program.steps.some(
        (raw) => mediaHostOf(raw) !== undefined && (!camera || cameraOf(raw)) && forSeat(record(raw) ?? {}, seat),
      )
    )
      seats++
  return seats
}

/**
 * Медиаучастников в пике (livekit-media): как сессии — частота × медиаместа × удержание итерации и паузы; поиск
 * комнат — to × медиаместа. Медиа держится до конца итерации, поэтому его удержание — удержание итерации.
 */
/** Итераций по расписанию workflow (открытая модель): площадь под частотой; once — одна; закрытая — без предела. */
function plannedIterationsOf(workflow: Pick<EngineWorkflow, "arrivals" | "phases">): number {
  if (workflow.arrivals.kind === "once") return 1
  if (workflow.arrivals.kind === "closed") return Number.POSITIVE_INFINITY
  return Math.ceil(workflow.phases.reduce((sum, phase) => sum + phaseIterations(phase), 0))
}

/** Комнат (итераций) workflow в игре одновременно: поиск комнат — to; иначе частота × удержание, не больше расписания. */
function concurrentRoomsOf(plan: EnginePlan, workflow: EngineWorkflow): number {
  const roomsTo = roomSearchToOf(plan)
  if (roomsTo !== undefined) return roomsTo
  // В игре одновременно не больше, чем итераций за всё расписание: 4 комнаты за 40 s не станут 246 из-за долгой партии.
  const concurrent = workflowPeakRate(workflow) * Math.max(1, iterationSecondsOf(workflow))
  return Math.min(concurrent, Math.max(1, plannedIterationsOf(workflow)) * parallelMediaOf(workflow))
}

/** Медиашагов одной итерации сразу: структурный workflow без цепочки зависимостей ведёт их рядом. */
function parallelMediaOf(workflow: Pick<EngineWorkflow, "program">): number {
  const program = workflow.program.program
  const inChain = (steps: readonly ProgramNode[], shuffled = false): boolean =>
    steps.every((node, i) => {
      const before = steps[i - 1]
      const { schedule } = node.controls
      return (
        (shuffled ||
          before === undefined ||
          schedule.kind === "sequence" ||
          schedule.steps.includes(nodeId(before) ?? "")) &&
        inChain(innerNodes(node), node.controls.shuffle)
      )
    })
  const chained = Object.values(program?.workflows ?? {}).every(({ steps }) => inChain(steps))
  if (chained) return 1
  const media = workflow.program.steps.filter((step) => mediaHostOf(step) !== undefined)
  const calls = media.reduce((sum, step) => sum + (num(record(step)?.["maxExecutions"]) || 1), 0)
  return Math.max(1, Math.min(calls, limitOf(workflow, "maxConcurrency")))
}

const loadWorkflows = (plan: EnginePlan) => plan.workflows.filter((workflow) => workflow.role !== "background")

export function mediaMembersOf(plan: EnginePlan): number {
  let members = 0
  for (const workflow of loadWorkflows(plan)) {
    const seats = mediaSeatsOf(workflow)
    if (seats > 0) members += concurrentRoomsOf(plan, workflow) * seats
  }
  return Math.ceil(members)
}

/**
 * Видеопотоков в пике (`video: camera`, по медиашагам с камерой): участник с камерой шлёт свой поток и принимает
 * камеры остальных мест комнаты с камерой — `места` потоков на участника, `комнаты × места²` на workflow. Приём
 * растёт с размером комнаты, поэтому лимит и цена видео — по потокам, а не по участникам (design.md livekit-media, §4).
 */
export function mediaVideoOf(plan: EnginePlan): { members: number; streams: number } {
  let members = 0
  let streams = 0
  for (const workflow of loadWorkflows(plan)) {
    const seats = mediaSeatsOf(workflow, true)
    if (seats === 0) continue
    const rooms = concurrentRoomsOf(plan, workflow)
    members += rooms * seats
    streams += rooms * seats * seats
  }
  return { members: Math.ceil(members), streams: Math.ceil(streams) }
}

/**
 * Медиа на одной из `machines` машин с равными долями плана (media-machines): движок делит прибытия по номерам
 * итераций, а комната — одна итерация, поэтому машина получает целые комнаты, не больше ⌈комнаты / машины⌉
 * каждого workflow. `room` — самая тяжёлая одна комната: её места на разные машины не разносятся.
 */
export function mediaUsesRooms(plan: EnginePlan): boolean {
  return loadWorkflows(plan).some((workflow) => workflow.room !== undefined && mediaSeatsOf(workflow) > 0)
}

export function mediaPerMachineOf(
  plan: EnginePlan,
  machines: number,
): { members: number; cameraMembers: number; streams: number; room: { members: number; streams: number } } {
  let members = 0
  let cameraMembers = 0
  let streams = 0
  const room = { members: 0, streams: 0 }
  for (const workflow of loadWorkflows(plan)) {
    const seats = mediaSeatsOf(workflow)
    if (seats === 0) continue
    const cameras = mediaSeatsOf(workflow, true)
    const rooms = Math.ceil(Math.ceil(concurrentRoomsOf(plan, workflow) - 1e-9) / machines)
    members += rooms * seats
    cameraMembers += rooms * cameras
    streams += rooms * cameras * cameras
    room.members = Math.max(room.members, seats)
    room.streams = Math.max(room.streams, cameras * cameras)
  }
  return { members, cameraMembers, streams, room }
}
