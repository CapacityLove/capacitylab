// Допуск плана нагрузки: правила самого плана и машины движка. Чистые функции без ключа, базы и сети: их зовут сервис
// при приёме прогона и CLI в `check`, `compile` и перед запуском, поэтому отказ один и тот же.
import { userSides } from "./program/user-care"
import { Result } from "effect"
import {
  CAPACITY_ESTIMATED,
  DATA_BYTES_MAX,
  PER_ITERATION_MAX,
  capacityLimit,
  machineSizeRefusal,
  sizeFor,
  type GeneratorCpus,
  type Sizing,
  engineCpusOrNone,
  requestCapacityOf,
  shareOf,
  BROWSER_CACHE_BYTES,
  USER_STATE_BYTES,
  type EngineLoad,
} from "./generator-size"
import { CLOUD_ENGINE, ENGINES, type Engine, type EngineId } from "./requirements"
import { roleEntries, roleSeconds } from "./plan-roles"
import { readySeconds } from "./program/ready"
import { gatherRefusal, hasGathers } from "./gather"
import { requestCapRefusal } from "./request-cap"
import { targetEntries, targetPoolRefusal } from "./target-urls"
import { backgroundOnlyMap } from "./store-uses"
import { RUN_LIMITS } from "./run-limits"
import {
  ENGINE_MAX_IN_FLIGHT,
  ENGINE_MAX_SESSIONS,
  MAX_RUN_VUS,
  searchBoundSeconds,
  searchHoldMaxSeconds,
  type LoadPlan,
  type PlanWorkflow,
} from "./load-plan"
import { searchFromRefusalText, searchStageShortfall } from "./analysis/search-answer"
import { maxStreamTimeoutSeconds } from "./analysis/streams"
import { wireTarget } from "./program/wire"

import {
  connectionsOf,
  engineDrainS,
  engineLoadOf,
  mediaMembersOf,
  mediaPerMachineOf,
  mediaUsesRooms,
  mediaVideoOf,
  opensConnections,
  ROOM_SEARCH_START_RATE,
  roomSearchToOf,
  websocketPlan,
  hasOwnSchedules,
  isChained,
  peakSum,
  phaseIterations,
  schedulesEnd,
} from "./engine-load"

/** Отказ плану: код и HTTP-статус сервиса, понятный текст и подробности отказа. */
export class PlanRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

export type WorkflowInfo = {
  id: string
  name: string
  steps: number
  /** Фоновый workflow: идёт рядом с нагрузкой со своей частотой и показывается отдельно. */
  background?: true
}

export type AnalyzedSpec = {
  targetOrigin: string
  targetOrigins: string[]
  digest: string
  workflows: WorkflowInfo[]
  rps: number
  durationS: number
  plannedIterations: number
  smoke: boolean
  /** closed-модель: сколько пользователей держит прогон и точный потолок частоты. */
  closedUsers?: number
  closedMaxRate?: number
  /** Секунды на setup и teardown (движок даёт каждому до 60 с): столько машина и окно живут сверх длительности. */
  overheadS?: number
  /** Нагрузка прогона на машину движка (задаёт admit): по ней — размер машины и цена. */
  engine: EngineLoad
  /**
   * Сколько секунд после расписания дорабатывают итерации в полёте (удержание сессий, паузы, сроки шагов). Машина
   * (MAX_SECONDS) и сверка живут сверх длительности и на это время; цена его не включает.
   */
  drainS?: number
  /** Сколько готовые машины могут ждать команду старта (`start.max_wait_s` плана). */
  startWaitS?: number
  /** Больше одной машины: столько с равными долями плана в одном регионе (distributed.many-machines, media-machines). */
  machines?: Machines
  /** По какой таблице и какого размера машина; нет — Go и наименьшая, которой хватает. */
  sizing?: Sizing
}

const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

const SMOKE_DURATION_S = 10
/** Не больше стольких фоновых workflow в прогоне. */
const MAX_BACKGROUND_WORKFLOWS = 8
/** Потолок drainSeconds у closed-workflow, с. */
const MAX_CLOSED_DRAIN_S = 30
/** Не больше стольких шагов в workflow setup или teardown. */
const MAX_SETUP_STEPS = 64

export function validateOriginUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new PlanRefusal(400, "invalid_url", `targetBaseUrls "${raw}" is not a valid URL.`)
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PlanRefusal(400, "invalid_url", "Only http and https are supported.")
  }
  if (url.username !== "" || url.password !== "") {
    throw new PlanRefusal(400, "invalid_url", "A user name and password in the URL are not allowed; use secrets.")
  }
  if (url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    throw new PlanRefusal(400, "invalid_url", `targetBaseUrls must be an origin without a path or query: "${raw}".`)
  }
  return url
}

/** Цель протокола не по HTTP: `tcp://host:port`, `tls://…`, `udp://…`. */
function validateWireUrl(raw: string): string {
  const url = wireTarget(raw)
  if (url === undefined)
    throw new PlanRefusal(
      400,
      "invalid_url",
      `The address of an endpoint is tcp://host:port, tls://host:port or udp://host:port: "${raw}".`,
    )
  return `${url.protocol}//${url.host}`
}

/** Нарастающие итоги workflow прогона. */
type Tally = {
  maxDurationS: number
  plannedIterationsFloat: number
  allSmoke: boolean
  closedWorkflows: number
  closedUsers: number
  backgroundWorkflows: number
  closedMaxRateMilli: number
  workflows: WorkflowInfo[]
}

const invalid = (message: string) => new PlanRefusal(400, "invalid_request", message)

function checkOperations(plan: LoadPlan): void {
  for (const op of plan.operations) {
    if (op.deploymentId !== undefined && !Object.hasOwn(plan.targets, op.deploymentId)) {
      throw invalid(`Operation "${op.id}" refers to an unknown deploymentId "${op.deploymentId}".`)
    }
    if (op.protocol === undefined && (!op.path.startsWith("/") || op.path.startsWith("//"))) {
      throw new PlanRefusal(400, "invalid_url", `The path of operation "${op.id}" must start with a single "/".`)
    }
    for (const name of Object.keys(op.headers ?? {})) {
      if (name.toLowerCase() === "host" || !HEADER_NAME_PATTERN.test(name)) {
        throw new PlanRefusal(400, "invalid_header", `Header "${name}" is not allowed.`)
      }
    }
  }
}

/** Фон — open-workflow, не closed. */
function checkBackground(workflow: PlanWorkflow, backgroundWorkflows: number): void {
  if (workflow.arrivals.kind === "closed") {
    throw invalid(`Background workflow "${workflow.id}" must be an open workflow.`)
  }
  if (backgroundWorkflows > MAX_BACKGROUND_WORKFLOWS) {
    throw invalid(`At most ${MAX_BACKGROUND_WORKFLOWS} background workflows.`)
  }
}

/** Конец расписания workflow, с: фазы идут подряд. */
const scheduleSeconds = (workflow: PlanWorkflow): number =>
  Math.max(...workflow.phases.map((phase) => phase.startsAfterSeconds + phase.durationSeconds))

/**
 * closed-модель: движок начинает итерацию номер n не раньше start + n / maxRate, каждый пользователь —
 * не чаще раза в maxInFlight / maxRate с: maxRate — потолок частоты, который сверяется с потолком ключа.
 */
function tallyClosedWorkflow(
  workflow: PlanWorkflow,
  arrivals: Extract<PlanWorkflow["arrivals"], { kind: "closed" }>,
  tally: Tally,
): void {
  tally.closedWorkflows += 1
  if (arrivals.thinkMinMs > arrivals.thinkMaxMs) {
    throw invalid(`Workflow "${workflow.id}": thinkMinMs is greater than thinkMaxMs.`)
  }
  if ((arrivals.paceMinMs ?? 0) > (arrivals.paceMaxMs ?? 0))
    throw invalid(`Workflow "${workflow.id}": paceMinMs is greater than paceMaxMs.`)
  if (workflow.drainSeconds > MAX_CLOSED_DRAIN_S) {
    throw invalid(`Workflow "${workflow.id}": drainSeconds of a closed workflow is at most ${MAX_CLOSED_DRAIN_S}.`)
  }
  if (arrivals.stages !== undefined && arrivals.stages.length !== workflow.phases.length)
    throw invalid(`Workflow "${workflow.id}": a closed workflow has one phase per stage of users.`)
  if (arrivals.stages !== undefined && arrivals.iterations !== undefined)
    throw invalid(`Workflow "${workflow.id}" has either stages of users or a number of iterations.`)
  if (arrivals.iterations !== undefined && arrivals.maxDurationSeconds === undefined)
    throw invalid(`Workflow "${workflow.id}": iterations needs maxDurationSeconds.`)
  const durationS = arrivals.rampUpSeconds + arrivals.holdSeconds
  if (workflow.phases.some((phase) => phase.startsAfterSeconds < (arrivals.startAfterSeconds ?? 0)))
    throw invalid(`Workflow "${workflow.id}": a phase starts before startAfterSeconds.`)
  tally.closedMaxRateMilli += arrivals.maxRateMilli
  tally.closedUsers += workflow.maxInFlight
  if (tally.closedUsers > MAX_RUN_VUS) throw invalid(`At most ${MAX_RUN_VUS} concurrent users of a closed model.`)
  tally.plannedIterationsFloat += (arrivals.maxRateMilli / 1000) * durationS
  tally.maxDurationS = Math.max(tally.maxDurationS, (arrivals.startAfterSeconds ?? 0) + durationS)
}

/** Open-workflow по фазам. Фоновый может идти рядом с closed-нагрузкой; цена и потолки считают и его. */
function tallyOpenWorkflow(workflow: PlanWorkflow, tally: Tally): void {
  for (const phase of workflow.phases) {
    if (phase.count !== undefined && phase.burst !== undefined)
      throw invalid(`Workflow "${workflow.id}", ${phase.id}: a phase has either count or burst.`)
    tally.plannedIterationsFloat += phaseIterations(phase)
  }
  tally.maxDurationS = Math.max(tally.maxDurationS, scheduleSeconds(workflow))
}

function tallyWorkflow(plan: LoadPlan, workflow: PlanWorkflow, tally: Tally): void {
  if (!Object.hasOwn(plan.targets, workflow.deploymentId)) {
    throw invalid(`Workflow "${workflow.id}" refers to an unknown deploymentId "${workflow.deploymentId}".`)
  }
  const background = workflow.role === "background"
  if (background) {
    tally.backgroundWorkflows += 1
    checkBackground(workflow, tally.backgroundWorkflows)
  }
  tally.workflows.push({
    id: workflow.id,
    name: workflow.program.name,
    steps: workflow.program.steps.length,
    ...(background ? { background: true as const } : {}),
  })
  const { arrivals } = workflow
  if (workflow.hardDrainSeconds !== undefined && (arrivals.kind === "once" || plan.search !== undefined))
    throw invalid(`Workflow "${workflow.id}": hardDrainSeconds needs a schedule, not one iteration or a search.`)
  if (arrivals.kind === "once") {
    tally.plannedIterationsFloat += 1
    return
  }
  tally.allSmoke = false
  if (arrivals.kind === "closed") tallyClosedWorkflow(workflow, arrivals, tally)
  else tallyOpenWorkflow(workflow, tally)
}

/** `after`: кого ждут — в плане и не фон, круга нет. */
function checkChains({ workflows }: LoadPlan): void {
  for (const { id, role, after } of workflows) {
    if (after === undefined) continue
    const seen = new Set([id])
    let next: string | undefined = after.workflow
    if (role === "background") throw invalid(`Background workflow "${id}" cannot wait for another.`)
    while (next !== undefined) {
      const found = workflows.find((workflow) => workflow.id === next)
      if (found === undefined || found.role === "background")
        throw invalid(`Workflow "${id}": after names no workflow of the mix: "${next}".`)
      if (seen.has(next)) throw invalid(`Workflow "${id}": after goes in a circle.`)
      seen.add(next)
      next = found.after?.workflow
    }
  }
}

/** Workflow setup или teardown: шаги из plan.operations с известным deploymentId. */
function isValidSetupEntry(plan: LoadPlan, entry: NonNullable<LoadPlan["setup"]>): boolean {
  const { steps } = entry.program
  return (
    Object.hasOwn(plan.targets, entry.deploymentId) &&
    steps.length <= MAX_SETUP_STEPS &&
    steps.every((step) => plan.operations.some((op) => op.id === step.operationId))
  )
}

/**
 * setup и teardown: прогоны workflow до и после нагрузки; без своего срока каждый добавляет минуту машины.
 * Возвращает эти секунды сверх длительности.
 */
function tallySetupTeardown(plan: LoadPlan, tally: Tally): number {
  for (const { id, role, program } of userSides(plan))
    if (
      program.steps.length > MAX_SETUP_STEPS ||
      !program.steps.every((step) => plan.operations.some((op) => op.id === step.operationId))
    )
      throw invalid(`${role} of workflow ${id} must have at most ${MAX_SETUP_STEPS} steps, all in spec.operations.`)
  for (const entry of roleEntries(plan)) {
    if (!isValidSetupEntry(plan, entry))
      throw invalid(
        `spec: the setup or teardown ${entry.id} must name a workflow whose steps are in spec.operations with a known deploymentId.`,
      )
    tally.plannedIterationsFloat += 1
  }
  // Сеансы открытой модели готовятся до начала расписания.
  return (
    readySeconds(plan) +
    roleSeconds(plan) +
    Math.max(0, ...plan.workflows.map(({ userOptions }) => userOptions?.poolOverSeconds ?? 0))
  )
}

/**
 * Разобрать и проверить структурные инварианты плана, которых не выражает его схема,
 * вычислив фактические потолки (rps, duration_s, plannedIterations).
 */
function analyzeSpec(plan: LoadPlan): Omit<AnalyzedSpec, "engine"> {
  const pools = targetPoolRefusal(plan)
  if (pools !== undefined) throw invalid(pools)
  const baseOrigins = targetEntries(plan).map(([name, rawUrl]) =>
    plan.endpoints !== undefined && Object.hasOwn(plan.endpoints, name)
      ? validateWireUrl(rawUrl)
      : validateOriginUrl(rawUrl).origin,
  )
  checkOperations(plan)

  const tally: Tally = {
    maxDurationS: 0,
    plannedIterationsFloat: 0,
    allSmoke: true,
    closedWorkflows: 0,
    closedUsers: 0,
    backgroundWorkflows: 0,
    closedMaxRateMilli: 0,
    workflows: [],
  }
  for (const workflow of plan.workflows) tallyWorkflow(plan, workflow, tally)
  const overheadS = tallySetupTeardown(plan, tally)
  checkChains(plan)
  const gathers = gatherRefusal(plan)
  if (gathers !== undefined) throw invalid(`${gathers}.`)
  const caps = requestCapRefusal(plan)
  if (caps !== undefined) throw invalid(`${caps}.`)
  if (isChained(plan)) tally.maxDurationS = Math.max(tally.maxDurationS, schedulesEnd(plan.workflows, true))
  // Рядом закрытый и открытый workflow идут только со своими расписаниями: их движок просит отдельной возможностью.
  if (
    !hasOwnSchedules(plan) &&
    tally.closedWorkflows > 0 &&
    plan.workflows.some(
      ({ role, arrivals }) => role === "load" && arrivals.kind !== "closed" && arrivals.kind !== "once",
    )
  )
    throw invalid("Closed and open workflows cannot be mixed in one run.")
  if (hasOwnSchedules(plan) && (plan.search !== undefined || plan.adaptiveHold !== undefined))
    throw invalid("A workflow with its own schedule does not combine with a search or adaptive holds.")
  const rps = tally.allSmoke ? 1 : Math.max(1, Math.ceil(Math.round(peakSum(plan.workflows, () => 1000)) / 1000))
  const durationS = tally.allSmoke ? SMOKE_DURATION_S : Math.max(1, tally.maxDurationS)
  const plannedIterations = Math.max(1, Math.ceil(tally.plannedIterationsFloat))

  const uniqueOrigins = [...new Set(baseOrigins)]
  return {
    targetOrigin: uniqueOrigins[0]!,
    targetOrigins: uniqueOrigins,
    digest: plan.loadPlanDigest,
    workflows: tally.workflows,
    rps,
    durationS,
    plannedIterations,
    smoke: tally.allSmoke,
    ...(tally.closedWorkflows > 0
      ? { closedUsers: tally.closedUsers, closedMaxRate: tally.closedMaxRateMilli / 1000 }
      : {}),
    ...(overheadS > 0 ? { overheadS } : {}),
  }
}

/** План, который admit учитывает поверх расписания: поиск ёмкости длится дольше своей полки. */
export type AdmitPlan = Pick<LoadPlan, "search" | "workflows" | "adaptiveHold">

/**
 * Длительность поиска ёмкости — его верхняя граница (design.md, «Цена»): в фазах плана одна полка hold.max, а движок
 * разворачивает её в N ступеней с паузами. По этой длительности цена, срок машины, окно и допуск; неиспользованные
 * минуты возвращает обычный расчёт по часам Worker.
 */
export function searchDurationS(plan: AdmitPlan | undefined): number | undefined {
  return plan?.search === undefined ? undefined : searchBoundSeconds(plan.search, searchHoldMaxSeconds(plan))
}

/**
 * Медиаучастников на машину генератора (livekit-media): WebRTC и Opus — не сокет. Участник весит в размере машины и
 * цене MEDIA_SESSION_WEIGHT сессий: 120 участников занимают память сессий самой большой машины (4x), 60 — 2x.
 */
export const MEDIA_MEMBERS_PER_MACHINE = 120
export const MEDIA_SESSION_WEIGHT = 600
/**
 * Видеопотоков VP8 (~0,65 Mbit/s каждый: свой исходящий и принятые камеры соседей) на машину: 400 ≈ 260 Mbit/s —
 * 4 стола по 10 с камерами (40 × 10). Поток весит MEDIA_VIDEO_STREAM_WEIGHT сессий: 400 потоков — самая большая
 * машина, как 120 голосовых участников; design.md livekit-media, §4.
 */
export const MEDIA_VIDEO_STREAMS_PER_MACHINE = 400
export const MEDIA_VIDEO_STREAM_WEIGHT =
  (MEDIA_MEMBERS_PER_MACHINE * MEDIA_SESSION_WEIGHT) / MEDIA_VIDEO_STREAMS_PER_MACHINE
/** Доработка итераций движка после расписания, с: дольше — 422 drain_over_limit (как потолок drainSeconds плана). */
export const ENGINE_MAX_DRAIN_S = 600
/** Доработка плана с WebSocket-шагом, с: сессия идёт до 60 мин (load-websocket, «Long sessions»). */
export const ENGINE_MAX_SESSION_DRAIN_S = 3600
/** Static egress: соединений и сессий на адрес цели (лимит Fly 1 024). */
export const STATIC_EGRESS_MAX_CONNECTIONS = 1000
/** Эфемерные порты машины (`ip_local_port_range 1024 65535`) и TIME_WAIT закрытого соединения, с. */
export const EPHEMERAL_PORTS = 65535 - 1024 + 1
export const TIME_WAIT_S = 60

const overLimit = (code: string, message: string, details: Record<string, unknown>) =>
  new PlanRefusal(422, code, message, details)

/** Голосовой участник занимает машину как MEDIA_SESSION_WEIGHT сессий, с камерой — по своим потокам (не меньше голосового). */
const mediaWeight = (members: number, cameraMembers: number, streams: number): number =>
  (members - cameraMembers) * MEDIA_SESSION_WEIGHT +
  Math.max(cameraMembers * MEDIA_SESSION_WEIGHT, streams * MEDIA_VIDEO_STREAM_WEIGHT)

/**
 * Сколько машин с равными долями плана нужно медиа, которое не помещается на одну (media-machines): наименьшее N ≤
 * предела, при котором у каждой машины целые комнаты в лимите голоса и видео. Иначе — 422 с причиной.
 */
function mediaMachinesOf(plan: LoadPlan, media: number, streams: number, most: number): number {
  const fits = (n: number) => {
    const share = mediaPerMachineOf(plan, n)
    return share.members <= MEDIA_MEMBERS_PER_MACHINE && share.streams <= MEDIA_VIDEO_STREAMS_PER_MACHINE
  }
  const limits = {
    max_media_members: MEDIA_MEMBERS_PER_MACHINE,
    max_video_streams: MEDIA_VIDEO_STREAMS_PER_MACHINE,
    max_machines: most,
  }
  const { room } = mediaPerMachineOf(plan, 1)
  if (room.members > MEDIA_MEMBERS_PER_MACHINE || room.streams > MEDIA_VIDEO_STREAMS_PER_MACHINE) {
    throw overLimit(
      "media_over_limit",
      `One room alone would hold ${room.members} media participants and ${room.streams} video streams (camera seats²); a room stays on one generator machine, which carries at most ${MEDIA_MEMBERS_PER_MACHINE} participants and ${MEDIA_VIDEO_STREAMS_PER_MACHINE} video streams. Lower the room size or the cameras.`,
      limits,
    )
  }
  if (isChained(plan))
    throw overLimit(
      "media_over_limit",
      `The run needs several machines for its media, and \`after\` works on one.`,
      limits,
    )
  // Поиск комнат, --adaptive-hold и закрытая модель с комнатной медиа — одна машина; голосовые звонки делятся по машинам.
  const roomMedia = mediaUsesRooms(plan)
  const single = roomMedia
    ? plan.search !== undefined
      ? "a capacity search"
      : plan.adaptiveHold !== undefined
        ? "--adaptive-hold"
        : plan.workflows.some((workflow) => workflow.arrivals.kind !== "open")
          ? "a closed model or a single iteration"
          : undefined
    : undefined
  const over = `~${media} media participants and ~${streams} video streams at once; one generator machine carries at most ${MEDIA_MEMBERS_PER_MACHINE} participants and ${MEDIA_VIDEO_STREAMS_PER_MACHINE} video streams (e.g. 4 rooms of 10 with cameras)`
  if (single !== undefined) {
    throw overLimit(
      "media_over_limit",
      `The run would hold ${over}, and ${single} runs on one machine only. Lower the rate, the hold, the room count or the cameras.`,
      limits,
    )
  }
  for (let n = 2; n <= most; n++) if (fits(n)) return n
  let needed = most + 1
  while (!fits(needed) && needed < 1000) needed++
  throw overLimit(
    "media_over_limit",
    `The run would hold ${over}; split across machines it needs ${needed} machines, and ${mostMachines(most)}. Lower the rate, the hold, the room count or the cameras${raiseMachines(most)}.`,
    { ...limits, machines_needed: needed },
  )
}

const mostMachines = (most: number) =>
  most < RUN_LIMITS.machines.ceiling ? `this key allows ${most} in one run` : `one run takes at most ${most}`
/** Как поднять предел; у потолка поднимать нечего. */
const raiseMachines = (most: number) =>
  most < RUN_LIMITS.machines.ceiling
    ? `, or ask to raise max_machines (up to ${RUN_LIMITS.machines.ceiling}): \`capacitylab-load feedback "raise max_machines to N: why"\``
    : ""

/** Почему прогону мало одной машины: что кончилось первым на меньшем их числе. */
export type MachineLimit =
  "requests" | "connections" | "sessions" | "in_flight" | "ports" | "memory" | "media" | "asked"
/** Прогон на нескольких машинах одного региона с равными долями: сколько их, нагрузка каждой и что задало число. */
export type Machines = { readonly count: number; readonly load: EngineLoad; readonly limitedBy: MachineLimit }

export type AdmitOptions = {
  readonly staticEgress?: boolean
  /** Регион прогона и сколько соединений к одному адресу цели держат все его постоянные адреса; нет — предел одного адреса. */
  readonly staticAddresses?: { readonly region: string; readonly maxConnections: number } | undefined
  /** Движок, который исполнит прогон: нагрузку по машинам делит только Blood, Go делит тики пачками. */
  readonly engine?: EngineId
  /** Сколько машин попросили (`machines`); нет — наименьшее число. */
  readonly machines?: number | undefined
  /** Сколько машин на прогон разрешено ключу; нет — умолчание нового ключа. */
  readonly maxMachines?: number | undefined
  /** Размер машины, который попросили (`machineSize`); нет — наименьший, которому нагрузка по силам. */
  readonly machineSize?: GeneratorCpus | undefined
  /** Прогон из нескольких регионов: у каждого своя машина, число машин на регион не задаётся. */
  readonly regions?: boolean
}

/** Почему этот план целиком на одной машине; undefined — делится. */
function wholeReason(
  plan: LoadPlan,
  { engine = CLOUD_ENGINE, staticEgress = false, regions = false }: AdmitOptions,
): string | undefined {
  const { name, capabilities }: Engine = ENGINES[engine]
  if (!capabilities.includes("distributed.split")) return `${name.toLowerCase()} sends a region's load from one machine`
  if (regions) return "a run from several regions has one machine in each"
  if (staticEgress) return "a key with a static egress IP runs from one machine"
  if (plan.workflows.some(({ arrivals }) => arrivals.kind === "closed")) return "a closed model runs on one machine"
  if (plan.workflows.every(({ arrivals }) => arrivals.kind === "once")) return "a smoke run is one iteration"
  if (isChained(plan)) return "a workflow that waits for another (`after`) runs on one machine"
  if (hasGathers(plan)) return "a workflow with `gather` runs on one machine"
  if (roomSearchToOf(plan) !== undefined) return "a search of rooms runs on one machine"
  return undefined
}

/**
 * Допуск прогона на движке без VU-потолков: итерации в полёте (`частота × паузы`), сессии
 * отдельно, эфемерные порты на адрес цели при `per-iteration` и `per-request`, static egress ≤ 1 000 соединений на
 * адрес и частота на машину. Возвращает нагрузку для размера машины и цены. Пределы — на машину: число машин —
 * наименьшее, при котором доля 1/N помещается во все; план, который не делится, меряется целиком. Предел статического
 * адреса — на весь прогон: адрес у машин общий.
 */
function admitEngine(plan: LoadPlan, options: AdmitOptions): EngineLoad & { machines?: Machines } {
  const { staticEgress = false, engine = CLOUD_ENGINE, maxMachines: most = RUN_LIMITS.machines.default } = options
  const { load: base, inFlight: allInFlight, heldPortRate: allHeldPortRate } = engineLoadOf(plan)
  const media = mediaMembersOf(plan)
  const video = media === 0 ? { members: 0, streams: 0 } : mediaVideoOf(plan)
  const mediaMachines =
    media > MEDIA_MEMBERS_PER_MACHINE || video.streams > MEDIA_VIDEO_STREAMS_PER_MACHINE
      ? mediaMachinesOf(plan, media, video.streams, most)
      : 1
  const load =
    media === 0 ? base : { ...base, sessions: base.sessions + mediaWeight(media, video.members, video.streams) }
  // Машина части несёт свою долю итераций и целые комнаты (до ⌈комнаты / N⌉): по ним её размер и цена.
  const loadAt = (n: number): EngineLoad => {
    if (n === 1) return load
    const share = shareOf(base, 1 / n)
    if (media === 0) return share
    const rooms = mediaPerMachineOf(plan, n)
    return { ...share, sessions: share.sessions + mediaWeight(rooms.members, rooms.cameraMembers, rooms.streams) }
  }
  /** Что не помещается на машину при `n` машинах и нагрузке в `scale` от плана. */
  const overAt = (n: number, scale = 1): MachineLimit | undefined => {
    const share = scale / n
    if (allInFlight * share > ENGINE_MAX_IN_FLIGHT) return "in_flight"
    if (base.sessions * share > ENGINE_MAX_SESSIONS) return "sessions"
    if (allHeldPortRate * share * TIME_WAIT_S > EPHEMERAL_PORTS) return "ports"
    const machineLoad = scale === 1 ? loadAt(n) : shareOf(loadAt(n), scale)
    if (engineCpusOrNone(machineLoad, engine) !== undefined) return undefined
    const { dataBytes: _tables, userBytes: _users, ...withoutData } = machineLoad
    if (engineCpusOrNone(withoutData, engine) !== undefined) return "memory"
    if (machineLoad.perIterationRate > machineLoad.requestRate / 2) return "connections"
    return engineCpusOrNone({ ...machineLoad, sessions: 0 }, engine) === undefined ? "requests" : "sessions"
  }

  const whole = wholeReason(plan, options)
  const asked = options.machines ?? 1
  if (asked > most)
    throw overLimit(
      "machines_over_limit",
      `The run asks for ${asked} generator machines, and ${mostMachines(most)}. Lower machines${raiseMachines(most)}.`,
      {
        machines: asked,
        max_machines: most,
      },
    )
  let count = mediaMachines
  let limitedBy: MachineLimit = "media"
  if (whole === undefined) {
    for (let over = overAt(count); over !== undefined && count < most; over = overAt(count)) {
      limitedBy = over
      count++
    }
    const over = overAt(count)
    // Таблицы на машины не делятся: отказ о памяти ниже называет, что убрать.
    if (over !== undefined && over !== "memory")
      throw machinesOverLimit(plan, engine, over, most, (scale) => overAt(most, scale) === undefined)
  }
  if (options.machines !== undefined && asked < count)
    throw overLimit(
      "machine_too_small",
      `The run needs ${count} generator machines (limited by ${LIMIT_NAMES[limitedBy]}), and machines says ${asked}. Set machines to ${count}, leave it out, or lower the rate.`,
      { machines: asked, machines_needed: count, limited_by: limitedBy },
    )
  if (asked > count) {
    if (whole !== undefined && mediaMachines === 1)
      throw overLimit("machines_unsupported", `This run cannot take ${asked} machines: ${whole}. Leave machines out.`, {
        machines: asked,
      })
    count = asked
    limitedBy = "asked"
  }
  // Каждой машине нужен хотя бы один канал: меньше — и часть вызовов не пойдёт никуда.
  const channels = Math.min(
    ...[plan.pool, ...Object.values(plan.targetOptions ?? {}).map(({ pool }) => pool)].map(
      (pool) => pool?.channels ?? Infinity,
    ),
  )
  if (channels < count)
    throw invalid(
      `connections.channels ${channels} is less than one for each of ${count} machines: raise it or run on fewer`,
    )
  const machineLoad = loadAt(count)
  // Go меряет план целиком, даже когда медиа идёт на нескольких машинах: оценка строже, чем нужно.
  const share = whole === undefined ? 1 / count : 1
  const inFlight = allInFlight * share
  const heldPortRate = Math.ceil(allHeldPortRate * share)
  if (inFlight > ENGINE_MAX_IN_FLIGHT) {
    throw overLimit(
      "in_flight_over_limit",
      `Iterations in flight would reach ~${Math.ceil(inFlight)} (rate × the step pauses and a background workflow's holds); the generator holds at most ${ENGINE_MAX_IN_FLIGHT}. Lower the rate or shorten the pauses.`,
      { max_in_flight: ENGINE_MAX_IN_FLIGHT },
    )
  }
  if (base.sessions * share > ENGINE_MAX_SESSIONS) {
    if (roomSearchToOf(plan) !== undefined)
      throw overLimit(
        "sessions_over_limit",
        `The search of rooms would hold up to ${base.sessions} members at once (to × room size); one generator machine holds at most ${ENGINE_MAX_SESSIONS} sessions to one target address. Lower to.`,
        { max_sessions: ENGINE_MAX_SESSIONS },
      )
    throw overLimit(
      "sessions_over_limit",
      `The run would hold ~${base.sessions} WebSocket or SSE sessions at once (rate × room members × the session holds, waits and step pauses); one generator machine holds at most ${ENGINE_MAX_SESSIONS} to one target address. Lower the rate or the hold.`,
      { max_sessions: ENGINE_MAX_SESSIONS },
    )
  }
  // Каждое закрытое соединение держит эфемерный порт TIME_WAIT_S секунд.
  const portsInUse = heldPortRate * TIME_WAIT_S
  if (portsInUse > EPHEMERAL_PORTS) {
    throw overLimit(
      "ports_over_limit",
      `${heldPortRate} new connections/s (connections: per-iteration or per-request) keep ~${portsInUse} ephemeral ports in TIME_WAIT to one target address; a machine has ${EPHEMERAL_PORTS}. Lower the rate, close with \`connections.close: reset\` or use shared connections.`,
      { max_ports: EPHEMERAL_PORTS },
    )
  }
  if (staticEgress) {
    // Общие соединения держат итерации в полёте; свои соединения — порты в TIME_WAIT; сессии — свои.
    const shared = plan.workflows.reduce(
      (sum, workflow) => sum + (opensConnections(workflow) ? 0 : connectionsOf(plan, workflow)),
      0,
    )
    const connections = shared + portsInUse + base.sessions
    const { region, maxConnections = STATIC_EGRESS_MAX_CONNECTIONS } = options.staticAddresses ?? {}
    const count = maxConnections / STATIC_EGRESS_MAX_CONNECTIONS
    const carry = `the ${count === 1 ? "static address" : `${count} static addresses`}${region === undefined ? "" : ` of ${region}`} ${count === 1 ? "carries" : "carry"} ${maxConnections}`
    if (connections > maxConnections) {
      if (roomSearchToOf(plan) !== undefined)
        throw overLimit(
          "static_egress_capacity",
          `The search of rooms needs up to ${connections} connections and sessions to one target address (${base.sessions} members of to rooms and the shared connections); ${carry}. Lower to.`,
          { max_connections: maxConnections, connections_needed: connections },
        )
      throw overLimit(
        "static_egress_capacity",
        `The run needs up to ${connections} connections and sessions to one target address (the iterations in flight, pauses included, closed connections in TIME_WAIT for ${TIME_WAIT_S} s, sessions); ${carry}. Lower the rate or the in-flight limit, or use shared connections.`,
        { max_connections: maxConnections, connections_needed: connections },
      )
    }
  }
  const { dataBytes = 0, userBytes = 0, ...withoutData } = machineLoad
  if (
    dataBytes + userBytes > 0 &&
    engineCpusOrNone(machineLoad, engine) === undefined &&
    engineCpusOrNone(withoutData, engine) !== undefined
  ) {
    const cached = plan.workflows.some(({ cache }) => cache !== undefined)
    const state = `the state of the users ${dataBytes === 0 ? "takes " : ""}${Math.ceil(userBytes / 2 ** 20)} MiB (${USER_STATE_BYTES / 1024} KiB each${cached ? `, a browser cache up to ${BROWSER_CACHE_BYTES / 2 ** 20} MiB` : ""})`
    const memory = [
      ...(dataBytes === 0
        ? []
        : [`The tables outside the plan take ${Math.ceil(dataBytes / 2 ** 20)} MiB of memory unpacked`]),
      ...(userBytes === 0 ? [] : [dataBytes === 0 ? `T${state.slice(1)}` : state]),
    ]
    const advice = [
      ...(dataBytes === 0 ? [] : ["drop columns or rows the scenario does not read"]),
      ...(cached ? ["drop `cache`"] : []),
      ...(userBytes === 0 ? [] : ["lower the users"]),
    ]
    advice[0] = `${advice[0]!.charAt(0).toUpperCase()}${advice[0]!.slice(1)}`
    throw overLimit(
      "data_over_limit",
      `${memory.join(" and ")}; the largest generator machine holds at most ${DATA_BYTES_MAX / 2 ** 20} MiB of tables, user state and sessions together. ${advice.join(" or ")}.`,
      { max_data_bytes: DATA_BYTES_MAX },
    )
  }
  if (engineCpusOrNone(machineLoad, engine) === undefined) {
    throw overLimit(
      "engine_rate_over_limit",
      `The run needs more than one generator machine sends: ${load.perIterationRate} new connections/s (at most ${PER_ITERATION_MAX[4]}), ${load.requestRate} requests/s in all (at most ${requestCapacityOf(engine)} over shared connections), ${load.sessions} sessions. Lower the rate or use shared connections.`,
      { max_per_iteration_rate: PER_ITERATION_MAX[4], max_request_rate: requestCapacityOf(engine) },
    )
  }
  // У регионов доли разные: размер каждой машины сверяет сервис.
  if (options.regions !== true) {
    const small = machineSizeRefusal(machineLoad, { engine, cpus: options.machineSize })
    if (small !== undefined) throw overLimit("machine_too_small", small.message, small.details)
  }
  return { ...load, ...(count === 1 ? {} : { machines: { count, load: machineLoad, limitedBy } }) }
}

const LIMIT_NAMES: Record<MachineLimit, string> = {
  requests: "requests per second",
  connections: "new connections per second",
  sessions: "open sessions",
  in_flight: "iterations in flight",
  ports: "ephemeral ports",
  memory: "memory for tables and user state",
  media: "media",
  asked: "machines",
}

/** Нагрузке мало и восьми машин: назвать наибольшую частоту, которая помещается. */
function machinesOverLimit(
  plan: LoadPlan,
  engine: EngineId,
  over: MachineLimit,
  most: number,
  fits: (scale: number) => boolean,
): PlanRefusal {
  let low = 0
  let high = 1
  for (let i = 0; i < 24; i++) {
    const middle = (low + high) / 2
    if (fits(middle)) low = middle
    else high = middle
  }
  const rate = Math.round(peakSum(plan.workflows, () => 1000)) / 1000
  const largest = Math.floor(rate * low)
  return overLimit(
    "machines_over_limit",
    `The run needs more than ${most} generator machines, and ${mostMachines(most)}: ${LIMIT_NAMES[over]} do not fit. The highest rate ${most} machines carry for this scenario is ${largest} iterations/s${CAPACITY_ESTIMATED[engine] ? " (by an estimate of the engine's capacity)" : ""}. Lower the rate${raiseMachines(most)}.`,
    { max_machines: most, max_rate: largest, limited_by: over },
  )
}

/** Секунды машины по плану: длительность, setup и teardown, доработка итераций движка. */
export const machineSeconds = (analyzed: Pick<AnalyzedSpec, "durationS" | "overheadS" | "drainS">): number =>
  analyzed.durationS + (analyzed.overheadS ?? 0) + (analyzed.drainS ?? 0)

/** То же вместе с ожиданием команды старта: столько машина стоит самое большее. */
export const paidSeconds = (analyzed: Pick<AnalyzedSpec, "durationS" | "overheadS" | "drainS" | "startWaitS">) =>
  machineSeconds(analyzed) + (analyzed.startWaitS ?? 0)

/**
 * Цена части: минуты машины (длительность, setup и teardown, доработка движка `drainS`, ожидание старта) на ставку её машины,
 * минимум 1 кредит. Списывается заранее; неотработанные минуты возвращает модель счёта при закрытии (`Closing`).
 */
export const partPrice = (
  analyzed: Pick<AnalyzedSpec, "durationS" | "overheadS" | "drainS" | "startWaitS">,
  creditsPerMinute: number,
): number => Math.max(1, Math.ceil(paidSeconds(analyzed) / 60) * creditsPerMinute)

/** Машины одного региона и цена прогона на них: одно правило для сервиса и `check` без сети. */
export function machineQuote(analyzed: AnalyzedSpec) {
  const machines = analyzed.smoke ? 1 : (analyzed.machines?.count ?? 1)
  const load = machines === 1 ? analyzed.engine : analyzed.machines!.load
  const sizing = analyzed.sizing ?? { engine: CLOUD_ENGINE }
  const cpus = sizeFor(load, sizing)
  return {
    machines,
    cpus,
    creditsPerMinute: machines * cpus,
    price: machines * partPrice(analyzed, cpus),
    requestRate: analyzed.engine.requestRate,
    capacity: capacityLimit(load, cpus, sizing.engine),
    ...(machines === 1 ? {} : { limitedBy: analyzed.machines!.limitedBy }),
  }
}

/** Первая ступень поиска должна успеть набрать ответов на вердикт. */
function checkSearchStage(plan: LoadPlan): void {
  // Первая ступень поиска должна успеть набрать ответов на вердикт по каждому SLO (и по доле ошибок): иначе поиск
  // кончится `too_few` уже на from, а прогон будет оплачен (живая проверка 5a2ac063). Тот же счёт у `check`.
  // У поиска комнат правило частоты не действует: ответы на ходы и минимум выборки судит сам движок (`too_few`).
  if (plan.search !== undefined && plan.search.unit !== "rooms") {
    const holdMaxSeconds = searchHoldMaxSeconds(plan)
    const search = {
      rps: plan.search.fromMilli / 1000,
      holdMinSeconds: plan.adaptiveHold?.minSeconds ?? 0,
      holdMaxSeconds,
    }
    const streamSteps = plan.workflows.flatMap((workflow) =>
      workflow.program.steps.map((step) => ({
        workflow: workflow.id,
        operation: step.operationId,
        ...(step.stream === undefined ? {} : { stream: step.stream }),
        ...(step.timeoutMilliseconds === undefined ? {} : { timeoutMilliseconds: step.timeoutMilliseconds }),
      })),
    )
    const streamTimeoutSeconds = maxStreamTimeoutSeconds(plan.stopConditions?.conditions, streamSteps)
    const short = searchStageShortfall(search, plan.stopConditions?.conditions, streamTimeoutSeconds)
    if (short !== undefined) {
      const text = searchFromRefusalText(
        { fromRps: search.rps, holdMinSeconds: search.holdMinSeconds, holdMaxSeconds },
        plan.stopConditions?.conditions,
        streamTimeoutSeconds,
      )
      throw new PlanRefusal(
        422,
        "search_stage_too_short",
        `A capacity search stage would be too short to judge the SLO: ${text}. Nothing was charged.`,
        {
          min_answers: short.need,
          from_needed: short.fromNeeded,
          hold_max_needed_s: short.holdNeeded,
        },
      )
    }
  }
}

/**
 * Допуск плана по его собственным правилам, без ключа, хостов и секретов: что прогон займёт (частота, срок, машина) или
 * отказ. Один на всех: сервис (src/rules.ts) добавляет пределы ключа, `check`, `compile` и офлайн-запуск зовут его же.
 */
export function admitPlan(plan: LoadPlan, options: AdmitOptions = {}): Result.Result<AnalyzedSpec, PlanRefusal> {
  return Result.try({
    try: () => admittedPlan(plan, options),
    catch: (error) => {
      if (error instanceof PlanRefusal) return error
      throw error
    },
  })
}

function admittedPlan(plan: LoadPlan, options: AdmitOptions): AnalyzedSpec {
  const spec = analyzeSpec(plan)
  const searchS = searchDurationS(plan)
  checkSearchStage(plan)
  const { machines, ...engine } = admitEngine(plan, options)
  const alone = options.regions === true || machines !== undefined ? backgroundOnlyMap(plan) : undefined
  if (alone !== undefined) throw new PlanRefusal(422, "store_not_shared", alone)
  // Доработка движка: итерации в полёте после расписания (удержание сессий, сроки шагов). Машина живёт и платит
  // это время, поэтому оно входит в потолок длительности и не бывает дольше ENGINE_MAX_DRAIN_S
  // (план с WebSocket-шагом — ENGINE_MAX_SESSION_DRAIN_S: партия или долгая сессия идёт до часа).
  const drainS = engineDrainS(plan)
  const maxDrainS = websocketPlan(plan) ? ENGINE_MAX_SESSION_DRAIN_S : ENGINE_MAX_DRAIN_S
  if (drainS > maxDrainS) {
    throw new PlanRefusal(
      422,
      "drain_over_limit",
      `An iteration started at the end of the schedule would run ${drainS} s more (session holds, step pauses and timeouts along its route); the generator finishes iterations within ${maxDrainS} s. Shorten the hold or the timeouts, or split a long session into several iterations.`,
      {
        max_drain_s: maxDrainS,
      },
    )
  }
  return {
    ...spec,
    ...(searchS === undefined ? {} : { durationS: Math.max(spec.durationS, searchS) }),
    // Поиск комнат стартует не больше одной комнаты в секунду: столько частоты он и занимает у ключа, а частота фазы
    // плана у него ничего не значит (уровень — комнаты в игре).
    ...(roomSearchToOf(plan) === undefined ? {} : { rps: ROOM_SEARCH_START_RATE }),
    engine,
    ...(drainS > 0 ? { drainS } : {}),
    ...(machines === undefined ? {} : { machines }),
    ...(plan.start === undefined ? {} : { startWaitS: plan.start.max_wait_s }),
    sizing: {
      engine: options.engine ?? CLOUD_ENGINE,
      ...(options.machineSize === undefined ? {} : { cpus: options.machineSize }),
    },
  }
}
