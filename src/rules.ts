// Правила допуска прогона. Чистые функции: без БД и сети.
import { serverMetricsUrlIssue } from "../shared/analysis/server-metrics"
import { targetUrls } from "../shared/target-urls"
import { DEMO_HOST, DEMO_MAX_DURATION_S, DEMO_MAX_RPS, DEMO_ORIGIN } from "../shared/demo"
import { Result } from "effect"
import { HttpError } from "./http"
import { CLOUD_ENGINE, capabilityRefusal, cloudEngineOf, type EngineId, stepsOf } from "../shared/requirements"
import { admitPlan, validateOriginUrl, type AdmitPlan, type AnalyzedSpec } from "../shared/admission"
import { secretRowsIssue } from "../shared/program/secret-table"
import type { RunRequest } from "./schema"
import { dnsCloudRefusal } from "../shared/program/network-settings"
import { proxyCloudRefusal } from "../shared/program/proxy"
import { wireCloudRefusal } from "../shared/program/wire"
import { MEMORY_MB, machineSizeRefusal, shareOf, sizeFor } from "../shared/generator-size"
import { multiMachineRefusal } from "../shared/multi-machine"
import { emptyPartRefusal } from "../shared/segments"
import { MIN_REGION_SHARE, RUN_LIMITS } from "../shared/run-limits"
import { staticEgressOf, staticEgressRegionsOf, type StaticEgress } from "./static-egress"
import {
  ADAPTIVE_HOLD_SHORTEST_SECONDS,
  ROOM_SEAT_LIMIT_SECONDS,
  SEARCH_PAUSE_SECONDS,
  searchBoundSeconds,
  searchHoldMaxSeconds,
  searchMaxFailPauses,
  searchPauseMaxSeconds,
  searchStageCount,
  type LoadPlan,
  receiversOf,
} from "../shared/load-plan"

import { requireKeyHost, type KeyLimits } from "./key-limits"
import { tokenHostIssue } from "../shared/token-host"
import { isChained, mediaHostsOf, roomSearchToOf } from "../shared/engine-load"

// Машина движка и её нагрузка — в shared: по ним же `check` оценивает цену поиска ёмкости.
export { PER_ITERATION_MAX, SHARED_RPS_MAX, engineCpus, engineFits, type EngineLoad } from "../shared/generator-size"
export { engineDrainS } from "../shared/engine-load"
export { machineSeconds, paidSeconds, partPrice } from "../shared/admission"

export type Limits = {
  maxRps: number
  maxDurationS: number
  /** Потолок запросов/с одного прогона Blood (MAX_REQUEST_RATE); до OPEN_REQUEST_RATE включительно — выключен. */
  maxRequestRate?: number
  /** Адреса ключей со static_egress по регионам, первый — умолчание. */
  staticAddresses?: ReadonlyArray<StaticEgress>
}

/** Обычный потолок одного прогона: выше — предел цели, владение и остановка по ошибкам (src/target-limits.ts). */
export const OPEN_ITERATION_RATE = 1000
export const OPEN_REQUEST_RATE = 3000

/** Потолки сервиса из HARD_MAX_RPS и HARD_MAX_DURATION_S: выше них не пускает ни один ключ. */
export const hardLimitsOf = (
  env: Pick<
    Env,
    | "HARD_MAX_RPS"
    | "HARD_MAX_DURATION_S"
    | "MAX_REQUEST_RATE"
    | "STATIC_EGRESS_REGIONS"
    | "STATIC_EGRESS_IPS"
    | "AGENT_REGIONS"
  >,
): Limits => ({
  maxRps: Number(env.HARD_MAX_RPS),
  maxDurationS: Number(env.HARD_MAX_DURATION_S),
  maxRequestRate: Number(env.MAX_REQUEST_RATE),
  staticAddresses: staticEgressOf(env),
})

/** Потолок частоты прогона, итераций/с: где разрешено больше OPEN_REQUEST_RATE запросов/с, выше решает предел цели. */
export const rpsCeilingOf = ({ maxRps, maxRequestRate = 0 }: Limits, engine: EngineId): number =>
  engine !== CLOUD_ENGINE && maxRequestRate > OPEN_REQUEST_RATE ? Math.max(maxRps, maxRequestRate) : maxRps

export type KeyGrant = Limits & {
  allowedHosts: ReadonlyArray<string>
  maxConcurrentRuns?: number
  staticEgress?: boolean
  privateReports?: boolean
  /** Пределы одного прогона ключа; без значения — умолчания RUN_LIMITS. */
  maxRequestBytes?: number
  maxWorkflows?: number
  maxSecrets?: number
  maxMachines?: number
  /** Пределы ключа доступа, которым пришёл запрос; null — только пределы счёта. */
  keyLimits?: KeyLimits | null
  /** Движок, который оператор включил ключу доступа; нет — умолчание сервиса (src/engine-choice.ts). */
  engine?: EngineId | undefined
}

/** Пределы прогона ключа с умолчаниями, но не выше потолков сервиса. */
export function runLimitsOf(key: Pick<KeyGrant, "maxRequestBytes" | "maxWorkflows" | "maxSecrets" | "maxMachines">) {
  return {
    requestBytes: Math.min(key.maxRequestBytes ?? RUN_LIMITS.requestBytes.default, RUN_LIMITS.requestBytes.ceiling),
    workflows: Math.min(key.maxWorkflows ?? RUN_LIMITS.workflows.default, RUN_LIMITS.workflows.ceiling),
    secrets: Math.min(key.maxSecrets ?? RUN_LIMITS.secrets.default, RUN_LIMITS.secrets.ceiling),
    machines: Math.min(key.maxMachines ?? RUN_LIMITS.machines.default, RUN_LIMITS.machines.ceiling),
  }
}

/**
 * Что сказать клиенту, упёршемуся в предел ключа: агент может попросить сам через feedback
 * (оператор видит ключ в `op feedback`), человек — написать в поддержку.
 */
export const raiseLimitHint = (field: string, ceiling: string | number) =>
  `ask to raise ${field} (up to ${ceiling}): \`capacitylab-load feedback "raise ${field} to N: why"\`, or write to support@capacitylab.dev`

const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/
const SECRET_SLOT_PATTERN = /^CAPACITYLAB_SECRET_\d+$/
/** Слоты параллельности ключа, если их не задали: столько прогонов сразу (тот же DEFAULT у колонки в D1). */
export const DEFAULT_MAX_CONCURRENT_RUNS = 5

export type GeneratorGuest = {
  readonly cpu_kind: "performance"
  readonly cpus: 1 | 2 | 4
  readonly memory_mb: 2048 | 4096 | 8192
}

/**
 * Подобрать размер одноразовой Fly-машины под профиль нагрузки и длительность,
 * чтобы генератор не упирался в CPU/RAM при поиске максимума и 3-часовых soak-тестах.
 */
export function selectGeneratorGuest(analyzed: Pick<AnalyzedSpec, "engine" | "sizing">): GeneratorGuest {
  const cpus = sizeFor(analyzed.engine, analyzed.sizing ?? { engine: CLOUD_ENGINE })
  return { cpu_kind: "performance", cpus, memory_mb: MEMORY_MB[cpus] }
}

/** Хост при выдаче ключа: точное имя, без масок, схемы и пути. */
export function normalizeHost(input: string): string {
  const host = input.trim().toLowerCase()
  if (!HOST_PATTERN.test(host) || !URL.canParse(`https://${host}`)) {
    throw new HttpError(400, "invalid_host", `Host "${input}" must look like example.com or example.com:8443.`)
  }
  return host
}

/** Внутреннее имя или частный, служебный или групповой IPv4-адрес. Точка в конце имени не меняет ответ. */
export function isPrivateOrLocalHostname(input: string): boolean {
  const hostname = input.replace(/\.$/, "")
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    !hostname.includes(".")
  ) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname)
  if (!ipv4) return false
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

/** Адрес, полученный из DNS: внутренний, служебный или с адресом IPv4 внутри. У IPv6 открыт только глобальный блок. */
export function isPrivateAddress(address: string): boolean {
  if (!address.includes(":"))
    return isPrivateOrLocalHostname(address) || /^(192\.0\.[02]|198\.1[89]|198\.51\.100|203\.0\.113)\./.test(address)
  const [first = 0, second = 0] = address.split(":").map((part) => Number.parseInt(part, 16) || 0)
  if (first < 0x2000 || first > 0x3fff || first === 0x2002) return true
  return first === 0x2001 && (second === 0 || second === 0xdb8)
}

/** Регионы, из которых можно запустить прогон: коды Fly из FLY_REGIONS и регионы агентов из AGENT_REGIONS. */
export const regionsOf = (env: Pick<Env, "FLY_REGIONS" | "AGENT_REGIONS">): string[] =>
  [env.FLY_REGIONS, env.AGENT_REGIONS ?? ""]
    .flatMap((list) => list.split(","))
    .map((code) => code.trim())
    .filter((code) => code !== "")

/** Регион прогона из запроса: обязателен и должен быть из списка сервиса. Умолчания нет. */
export function requireRegion(region: string | undefined, env: Pick<Env, "FLY_REGIONS" | "AGENT_REGIONS">): string {
  const regions = regionsOf(env)
  if (region === undefined) {
    throw new HttpError(
      400,
      "region_required",
      "No generator region: where should the load come from? Add region to x-capacitylab-load or pass --region.",
      { regions },
    )
  }
  if (!regions.includes(region)) {
    throw new HttpError(
      400,
      "invalid_region",
      `No region "${region.slice(0, 16)}". Available: ${regions.join(", ")}.`,
      { regions },
    )
  }
  return region
}

/** Часть прогона: машина в регионе и её вес в плане. */
export type RegionShare = { region: string; weight: number }

/** Регионы для ключа: со static_egress — только те, где есть постоянный адрес. */
export const regionAccess = (
  env: Pick<Env, "FLY_REGIONS" | "AGENT_REGIONS" | "STATIC_EGRESS_REGIONS">,
  key: Pick<KeyGrant, "staticEgress">,
) => {
  const allowed = staticEgressRegionsOf(env)
  return regionsOf(env).map((code) =>
    key.staticEgress !== true || allowed.includes(code)
      ? { code, available: true }
      : {
          code,
          available: false,
          unavailable_reason: "the key has static egress and the region has no static address",
        },
  )
}

/**
 * Откуда пойдёт нагрузка: один регион (`region`) или несколько с весами (`regions`). Умолчания нет,
 * кроме ключа со static_egress: у него регион по умолчанию — первый из STATIC_EGRESS_REGIONS.
 * Такой ключ идёт только из регионов со статическим IP (иначе клиент увидит адрес не из своего
 * allowlist): известный сервису регион вне их — 422 region_unsupported, неизвестный код — 400 invalid_region.
 * Порядок частей — порядок записи в запросе; он задаёт и порядок долей плана.
 */
export function planRegions(
  req: Pick<RunRequest, "region" | "regions">,
  env: Pick<Env, "FLY_REGIONS" | "AGENT_REGIONS" | "STATIC_EGRESS_REGIONS">,
  key: Pick<KeyGrant, "staticEgress">,
): RegionShare[] {
  const staticEgress = key.staticEgress === true
  const allowed = staticEgressRegionsOf(env)
  if (staticEgress && allowed.length === 0) {
    throw new HttpError(
      422,
      "region_unsupported",
      "Static egress is not available right now: no region has a static egress IP. Write to support@capacitylab.dev.",
      { regions: allowed },
    )
  }
  const known = staticEgress ? [...new Set([...regionsOf(env), ...allowed])] : regionsOf(env)
  const usable = staticEgress ? allowed : known
  const check = (region: string) => {
    if (!known.includes(region)) {
      throw new HttpError(
        400,
        "invalid_region",
        `No region "${region.slice(0, 16)}". Available: ${usable.join(", ")}.`,
        { regions: usable },
      )
    }
    if (!usable.includes(region)) {
      throw new HttpError(
        422,
        "region_unsupported",
        `Region ${region} has no static egress IP: a key with static_egress runs only from ${allowed.join(", ")}.`,
        { region, regions: allowed },
      )
    }
  }
  if (req.regions === undefined) {
    if (req.region === undefined) {
      if (staticEgress) return [{ region: allowed[0]!, weight: 1 }]
      return [{ region: requireRegion(undefined, env), weight: 1 }]
    }
    check(req.region)
    return [{ region: req.region, weight: 1 }]
  }
  if (req.region !== undefined) {
    throw new HttpError(400, "invalid_request", "Give either region or regions, not both.", { regions: usable })
  }
  const parts = Object.entries(req.regions).map(([region, weight]) => ({ region, weight }))
  if (parts.length === 0) {
    throw new HttpError(400, "region_required", "regions lists no region: where should the load come from?", {
      regions: usable,
    })
  }
  for (const part of parts) check(part.region)
  const total = parts.reduce((sum, part) => sum + part.weight, 0)
  const small = parts.find((part) => part.weight / total < MIN_REGION_SHARE)
  if (small !== undefined) {
    throw new HttpError(
      400,
      "invalid_request",
      `Region "${small.region}" has less than 5% of the plan: each machine must carry a real share of the load.`,
      { regions: usable },
    )
  }
  return parts
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
/** Доля как несократимая дробь: `0`, `1` или `n/d`. */
const fraction = (numerator: number, denominator: number): string => {
  if (numerator === 0) return "0"
  if (numerator === denominator) return "1"
  const divisor = gcd(numerator, denominator)
  return `${numerator / divisor}/${denominator / divisor}`
}

/** Часть без единой итерации по плану: её машина стоила бы денег и молчала. Отказ до списания. */
export function requireNoEmptyPart(plan: Pick<LoadPlan, "workflows">, shares: ReadonlyArray<RegionShare>): void {
  refuseSeveralMachines(emptyPartRefusal(plan, shares))
}

/**
 * Доли плана для машин: сегменты по весам частей. Каждая машина получает один и тот же план и
 * свой `executionSegment`; движок сам делит частоту прибытий, а сумма сегментов даёт план целиком.
 */
export function executionSegments(parts: ReadonlyArray<RegionShare>): { segments: string[] } {
  const total = parts.reduce((sum, part) => sum + part.weight, 0)
  const bounds = [0]
  for (const part of parts) bounds.push(bounds[bounds.length - 1]! + part.weight)
  const marks = bounds.map((bound) => fraction(bound, total))
  return { segments: parts.map((_, index) => `${marks[index]}:${marks[index + 1]}`) }
}

/** Размер машины части: по её доле нагрузки, тем же правилом, что у прогона с одной машиной. */
export function partGuest(analyzed: Pick<AnalyzedSpec, "engine" | "sizing">, share: number): GeneratorGuest {
  const { sizing } = analyzed
  const load = shareOf(analyzed.engine, share)
  const small = sizing === undefined ? undefined : machineSizeRefusal(load, sizing)
  if (small !== undefined) throw new HttpError(422, "machine_too_small", small.message, small.details)
  return selectGeneratorGuest({ engine: load, ...(sizing === undefined ? {} : { sizing }) })
}

const refuseSeveralMachines = (refusal: string | undefined): void => {
  if (refusal !== undefined) throw new HttpError(400, "regions_unsupported", refusal)
}

/** Закрытую модель делит между машинами только движок с `distributed.closed-many`. */
export function requireSplittable(analyzed: Pick<AnalyzedSpec, "closedUsers">, engine: EngineId): void {
  const { capabilities } = cloudEngineOf(engine)
  refuseSeveralMachines(
    multiMachineRefusal({
      closed: analyzed.closedUsers !== undefined,
      closedSplits: capabilities.includes("distributed.closed-many"),
    }),
  )
}

/** Поиск комнат и сценарии друг за другом не делятся между машинами; отказ — до списания. Медиа сверх одной машины отклоняет раньше admitPlan. */
export function requireSearchSplits(plan: Pick<Partial<LoadPlan>, "search" | "workflows">, multi: boolean): void {
  if (multi)
    refuseSeveralMachines(
      multiMachineRefusal({
        roomSearch: plan.search?.unit === "rooms",
        chained: isChained({ workflows: plan.workflows ?? [] }),
      }),
    )
}

/** Отказ поиску, который не помещается в потолок длительности: называет более узкий диапазон или меньший hold.max. */
function searchOverLimit(
  plan: AdmitPlan & { search: NonNullable<LoadPlan["search"]> },
  durationS: number,
  drainS: number,
  maxDurationS: number,
): HttpError {
  const { search } = plan
  const holdMax = searchHoldMaxSeconds(plan)
  const stages = searchStageCount(search)
  const maxPauses = searchMaxFailPauses(search)
  const budget = maxDurationS - drainS
  const from = search.fromMilli / 1000
  const to0 = search.toMilli / 1000
  let to = to0
  while (to > from && searchBoundSeconds({ ...search, toMilli: to * 1000 }, holdMax) > budget)
    to = Math.max(from, to - 1)
  let holdFits = holdMax
  while (holdFits > 0 && searchBoundSeconds(search, holdFits) > budget) holdFits--
  const narrower =
    to < to0 && searchBoundSeconds({ ...search, toMilli: to * 1000 }, holdMax) <= budget
      ? `narrow the range to ${from}..${to} it/s`
      : ""
  // hold.max не короче 20 s (переход и три окна) и hold.min.
  const shorter =
    holdFits >= Math.max(ADAPTIVE_HOLD_SHORTEST_SECONDS, plan.adaptiveHold?.minSeconds ?? 0) &&
    searchBoundSeconds(search, holdFits) <= budget
      ? `shorten hold.max to ${holdFits}s`
      : ""
  const hint = [narrower, shorter].filter(Boolean).join(" or ") || "raise from, narrow the range or coarsen --precision"
  return new HttpError(
    422,
    "duration_over_limit",
    `The capacity search may take up to ${durationS} s (${stages} stages × (hold.max ${holdMax} s + 1 s) + up to ${maxPauses} recovery pauses × ${searchPauseMaxSeconds(holdMax)} s)${drainS > 0 ? ` plus ${drainS} s to finish iterations in flight` : ""}, over the ceiling of ${maxDurationS} s: ${hint}. A search usually ends well before its bound, and the unused minutes are refunded.`,
    {
      max_duration_s: maxDurationS,
    },
  )
}

/**
 * Отказ поиску комнат сверх потолка длительности ключа (load-rooms, «Worker prices and admits a search of rooms»): число
 * ступеней, каждая — рассадка до 3 минут и hold.max, и что поместится — меньший hold.max или меньший `to`.
 */
function roomSearchTooLong(
  plan: AdmitPlan & { search: NonNullable<LoadPlan["search"]> },
  durationS: number,
  drainS: number,
  ceilingS: number,
): HttpError {
  // Подсказки сверяются с тем же правилом, что и отказ: граница поиска + доработка фоновых workflow <= потолок.
  const maxDurationS = ceilingS - drainS
  const { search } = plan
  const holdMax = searchHoldMaxSeconds(plan)
  const stages = searchStageCount(search)
  const step = ROOM_SEAT_LIMIT_SECONDS + SEARCH_PAUSE_SECONDS + 1
  let holdFits = Math.floor(maxDurationS / stages) - step
  while (holdFits > 0 && searchBoundSeconds(search, holdFits) > maxDurationS) holdFits--
  const from = search.fromMilli / 1000
  let to = search.toMilli / 1000
  while (to > from && searchBoundSeconds({ ...search, toMilli: to * 1000 }, holdMax) > maxDurationS) to--
  const narrower =
    to < search.toMilli / 1000 && searchBoundSeconds({ ...search, toMilli: to * 1000 }, holdMax) <= maxDurationS
      ? `narrow the range to ${from}..${to}`
      : ""
  const shorter =
    holdFits >= Math.max(ADAPTIVE_HOLD_SHORTEST_SECONDS, plan.adaptiveHold?.minSeconds ?? 0)
      ? `shorten hold.max to ${holdFits}s`
      : ""
  const hint = [shorter, narrower].filter(Boolean).join(" or ") || "ask the operator to raise the key's max_duration_s"
  return new HttpError(
    422,
    "search_too_long",
    `The search of rooms may take up to ${durationS} s: ${stages} stages × (up to ${ROOM_SEAT_LIMIT_SECONDS} s to seat the rooms + hold.max ${holdMax} s + ${SEARCH_PAUSE_SECONDS + 1} s), ${drainS > 0 ? ` plus ${drainS} s to finish background iterations` : ""}, over the key's ceiling of ${ceilingS} s: ${hint}. Nothing was charged; a search usually ends well before its bound, and the unused minutes are refunded.`,
    {
      max_duration_s: ceilingS,
      stages,
    },
  )
}

/** Кредитов за минуту машины: по числу выделенных ядер (performance-1x — 1, 2x — 2, 4x — 4). */
export const creditsPerMinute = (analyzed: Pick<AnalyzedSpec, "engine" | "sizing">): number =>
  selectGeneratorGuest(analyzed).cpus

/** Идёт ли нагрузка на учебный магазин. */
export const loadsDemo = (plan: Pick<LoadPlan, "targets" | "targetPools" | "allowHosts">): boolean =>
  [...targetUrls(plan).map((url) => URL.parse(url)?.host), ...(plan.allowHosts ?? [])].includes(DEMO_HOST)

/** Учебный магазин общий: пределы одни для всех ключей, и для тех, у кого он в списке хостов. */
function requireDemoLimits({ rps, durationS }: AnalyzedSpec): void {
  if (rps <= DEMO_MAX_RPS && durationS <= DEMO_MAX_DURATION_S) return
  throw new HttpError(
    422,
    "demo_limit",
    `${DEMO_HOST} is a shared training shop: a run on it takes at most ${DEMO_MAX_RPS} iterations/s and ${DEMO_MAX_DURATION_S} s, and this one asks for ${rps} iterations/s and ${durationS} s. Nothing was charged. For more load, use your own target.`,
    { max_rps: DEMO_MAX_RPS, max_duration_s: DEMO_MAX_DURATION_S },
  )
}

/** Имена, которые прошли `admit` и подтверждение: цели и `allowHosts`. */
export const provenNames = (plan: LoadPlan): string[] => [
  ...new Set(
    [...targetUrls(plan), ...(plan.allowHosts ?? []).map((host) => `https://${host}`)].map(
      (url) => new URL(url).hostname,
    ),
  ),
]

/** Адреса подмен `hosts` и имена TLS: частный адрес и чужое имя сервера не пройдут и с подтверждением. */
function admitOverrides(plan: LoadPlan, unlisted: readonly string[], key: KeyGrant): void {
  const refuse = (message: string) => {
    throw new HttpError(403, "host_not_allowed", message, { allowed_hosts: key.allowedHosts })
  }
  for (const { match, to } of plan.hosts ?? [])
    for (const place of to)
      if ("address" in place && (place.address.includes(":") || isPrivateOrLocalHostname(place.address)))
        refuse(
          `\`hosts\` sends ${match} to ${place.address}: the cloud generator does not connect to private or IPv6 addresses given by hand.`,
        )
  // Хост вне списка доказывает себя сертификатом на своё имя: проверка по чужому имени это отменила бы.
  const names = provenNames(plan)
  for (const [target, { tls }] of Object.entries(plan.targetOptions ?? {})) {
    const name = tls?.serverName
    if (typeof name === "string" && unlisted.length > 0 && !names.includes(name.toLowerCase()))
      refuse(
        `\`tls.serverName: ${name}\` of target ${target} is neither a target nor in \`allowHosts\`: a host that is not on the key's list proves itself by a certificate for its own name.`,
      )
  }
}

/** Наименьшая ёмкость адресов среди регионов прогона; адреса не записаны — предел одного. */
function staticAddressesFor({ region, regions }: Pick<RunRequest, "region" | "regions">, hard: Limits) {
  const known = hard.staticAddresses ?? []
  const asked = regions === undefined ? [region ?? known[0]?.region] : Object.keys(regions)
  return known
    .filter((row) => asked.includes(row.region))
    .sort((a, b) => a.max_connections - b.max_connections)
    .map((row) => ({ region: row.region, maxConnections: row.max_connections }))[0]
}

/**
 * Проверить описание нагрузки и секреты против того, что оператор разрешил ключу.
 * Возвращает вычисленный AnalyzedSpec и origin'ы хостов вне списка ключа: их владелец должен
 * подтвердить ключ (src/proof.ts) до списания. При отказе бросает HttpError (ничего не списывает).
 */
export function admit(
  req: RunRequest,
  key: KeyGrant,
  hard: Limits,
  engine: EngineId = CLOUD_ENGINE,
): AnalyzedSpec & { unlistedOrigins: string[] } {
  const plan = req.spec
  const local = wireCloudRefusal(plan)
  if (local !== undefined) throw new HttpError(422, "local_only", `${local}. Nothing was charged.`)
  const proxied = proxyCloudRefusal(plan)
  if (proxied !== undefined) throw new HttpError(422, "proxy_not_allowed", `${proxied}. Nothing was charged.`)
  const named = dnsCloudRefusal(plan)
  if (named !== undefined) throw new HttpError(422, "dns_servers_not_allowed", `${named}. Nothing was charged.`)
  if (receiversOf(plan).some(({ otlp }) => otlp.allowPrivateAddress === true))
    throw new HttpError(
      400,
      "invalid_request",
      "telemetry.otlp.allowPrivateAddress works only with the local engine: a cloud machine does not reach private addresses. Nothing was charged.",
    )
  if (plan.detail === true)
    throw new HttpError(
      400,
      "invalid_request",
      "The file of details (`detail: true`, --detail) is written only by a local run: capacitylab-load run --local. Nothing was charged.",
    )
  if (plan.samples !== undefined)
    throw new HttpError(
      400,
      "invalid_request",
      "The file of raw requests (`samples`, --samples) is written only by a local run: capacitylab-load run --local. Nothing was charged.",
    )
  // Раньше остального: движок отверг бы такой план уже на оплаченной машине.
  const unsupported = capabilityRefusal(plan, cloudEngineOf(engine))
  if (unsupported !== undefined)
    throw new HttpError(422, "unsupported_capability", `${unsupported.message}. Nothing was charged.`, {
      capabilities: unsupported.missing,
    })
  if (req.machines !== undefined && req.regions !== undefined)
    throw new HttpError(
      400,
      "invalid_request",
      "machines does not go with regions: a run from several regions has one machine in each.",
    )
  const own = admitPlan(plan, {
    staticEgress: key.staticEgress === true,
    staticAddresses: staticAddressesFor(req, hard),
    engine,
    machines: req.machines,
    maxMachines: runLimitsOf(key).machines,
    machineSize: req.machine_size,
    regions: req.regions !== undefined,
  })
  if (Result.isFailure(own)) {
    const { status, code, message, details } = own.failure
    throw new HttpError(status, code, message, details)
  }
  const analyzed = own.success
  const { requestRate } = analyzed.engine
  const maxRequestRate = Math.max(OPEN_REQUEST_RATE, hard.maxRequestRate ?? 0)
  if (requestRate > maxRequestRate)
    throw new HttpError(
      422,
      "engine_rate_over_limit",
      `The run would send up to ${requestRate} requests/s; the service sends at most ${maxRequestRate} in one run. Lower the rate.`,
      { max_request_rate: maxRequestRate },
    )
  const drainS = analyzed.drainS ?? 0
  const unlistedOrigins: string[] = []
  // Хосты, куда прогон ходит вне целей, получают ту же нагрузку: у них те же правила и то же подтверждение.
  const allowed = (plan.allowHosts ?? []).map((host) => `https://${host}`)
  for (const rawUrl of [...targetUrls(plan), ...allowed]) {
    const url = validateOriginUrl(rawUrl)
    // У любого ключа, и для хоста из его списка: движок не соединяется с частными диапазонами (internal/httpc),
    // и прогон на внутренний адрес состоял бы из одних отказов.
    if (isPrivateOrLocalHostname(url.hostname.toLowerCase())) {
      throw new HttpError(
        403,
        "host_not_allowed",
        `Host ${url.host} is an internal name, a private address or an IPv6 literal: the cloud generator does not connect to internal addresses, and IPv6 literals are not supported.`,
        {
          allowed_hosts: key.allowedHosts,
        },
      )
    }
    requireKeyHost(key.keyLimits, url.host)
    // url.host включает нестандартный порт, поэтому "example.com" не разрешает "example.com:8443".
    if (key.allowedHosts.includes(url.host.toLowerCase())) continue
    // Подтверждение привязано к имени, а не к адресу: сервер за этим именем доказывает себя только
    // сертификатом. Поэтому хост вне списка — только https с проверкой сертификата.
    if (url.protocol !== "https:") {
      throw new HttpError(
        403,
        "host_not_allowed",
        `Host ${url.host} is not on the key's list: such a host takes load over https only. Use https://${url.host} or write to support@capacitylab.dev to add the host to the key.`,
        {
          allowed_hosts: key.allowedHosts,
        },
      )
    }
    // Учебный магазин открыт всем: его владелец — мы.
    if (url.origin === DEMO_ORIGIN) continue
    if (!unlistedOrigins.includes(url.origin)) unlistedOrigins.push(url.origin)
  }
  if (loadsDemo(plan)) requireDemoLimits(analyzed)
  admitOverrides(plan, unlistedOrigins, key)
  // Иначе вход ушёл бы на хост, которого не проверяли выше, и движок отказал бы уже после списания.
  const alien = tokenHostIssue(plan)
  if (alien !== undefined) throw new HttpError(403, "host_not_allowed", alien, { allowed_hosts: key.allowedHosts })
  // Без https хост вне списка ничем себя не доказывает, а по http его дают запросить http-цель и `allowDowngrade`.
  const plain =
    targetUrls(plan).some((url) => url.startsWith("http:")) ||
    stepsOf(plan.workflows).some(
      ({ http }) =>
        http?.redirects?.allowDowngrade === true ||
        (http?.auth?.type === "oauth2" && http.auth.tokenUrl.startsWith("http:")),
    )
  const unproven = allowed.find((url) => unlistedOrigins.includes(new URL(url).origin))
  if (plain && unproven !== undefined)
    throw new HttpError(
      403,
      "host_not_allowed",
      `Host ${new URL(unproven).host} of allowHosts is not on the key's list: such a host takes load over https only, and an http:// target, an http:// tokenUrl or allowDowngrade could send it plain http. Write to support@capacitylab.dev to add the host to the key.`,
      { allowed_hosts: key.allowedHosts },
    )
  // Медиасервер (livekit-media) — только из списка ключа: подтверждение https-хоста к нему не относится.
  for (const host of mediaHostsOf(plan)) {
    requireKeyHost(key.keyLimits, host)
    if (isPrivateOrLocalHostname(host.replace(/:\d+$/u, "")) || !key.allowedHosts.includes(host))
      throw new HttpError(
        403,
        "host_not_allowed",
        `Media host ${host} is not on the key's list: the generator joins only a LiveKit server the key allows. Write to support@capacitylab.dev to add ${host} to the key.`,
        {
          allowed_hosts: key.allowedHosts,
        },
      )
  }
  // Опция действует на весь прогон, поэтому с хостом вне списка она запрещена целиком.
  if (unlistedOrigins.length > 0 && plan.insecureSkipTLSVerify === true) {
    throw new HttpError(
      403,
      "host_not_allowed",
      `Host ${new URL(unlistedOrigins[0]!).host} is not on the key's list: certificate checks cannot be turned off for it (insecureSkipTLSVerify, --insecure).`,
      {
        allowed_hosts: key.allowedHosts,
      },
    )
  }

  if (req.server_metrics !== undefined) {
    const issue = serverMetricsUrlIssue(req.server_metrics.url, {
      anywhere: false,
      isPrivate: isPrivateOrLocalHostname,
    })
    if (issue !== undefined) throw new HttpError(400, "invalid_server_metrics", issue)
  }
  const secrets = req.secrets ?? {}
  for (const slot of Object.keys(secrets)) {
    if (!SECRET_SLOT_PATTERN.test(slot)) {
      throw new HttpError(400, "invalid_request", `Secret name "${slot}" must look like CAPACITYLAB_SECRET_<N>.`)
    }
  }
  const tables = plan.secretData ?? {}
  const tableSlots = new Set(Object.values(tables).map(({ env }) => env))
  const rowsIssue = secretRowsIssue(tables, req.secret_data ?? {})
  if (rowsIssue !== undefined) throw new HttpError(400, "invalid_secret_data", rowsIssue)
  if (tableSlots.size > 0 && req.program !== undefined)
    throw new HttpError(
      400,
      "invalid_secret_data",
      "A program (--program) does not take secret tables: run its steps apart.",
    )
  const requiredSlots = plan.requiredSecretEnv.filter((slot) => !tableSlots.has(slot))
  for (const requiredSlot of requiredSlots) {
    const val = secrets[requiredSlot]
    if (val === undefined || val === "") {
      throw new HttpError(400, "missing_secret", `Required secret "${requiredSlot}" was not passed.`)
    }
  }

  const limits = runLimitsOf(key)
  if (plan.workflows.length > limits.workflows) {
    throw new HttpError(
      422,
      "workflows_over_limit",
      `The run has ${plan.workflows.length} workflows (the mix and background ones); this key allows ${limits.workflows}. Leave out the rarest workflows, or ${raiseLimitHint("max_workflows", RUN_LIMITS.workflows.ceiling)}.`,
      {
        max_workflows: limits.workflows,
      },
    )
  }
  const secretCount = new Set([...requiredSlots, ...Object.keys(secrets)]).size
  if (secretCount > limits.secrets) {
    throw new HttpError(
      422,
      "secrets_over_limit",
      `The run uses ${secretCount} secrets; this key allows ${limits.secrets}. To run it, ${raiseLimitHint("max_secrets", RUN_LIMITS.secrets.ceiling)}.`,
      {
        max_secrets: limits.secrets,
      },
    )
  }

  const ceiling = rpsCeilingOf(hard, engine)
  const maxRps = Math.min(key.maxRps, ceiling, key.keyLimits?.maxRps ?? ceiling)
  // Уровень поиска комнат — комнаты в игре, а не частота: потолок частоты ключа к нему не применяется.
  if (roomSearchToOf(plan) === undefined && analyzed.rps > maxRps) {
    throw new HttpError(422, "rps_over_limit", `Rate ${analyzed.rps} rps exceeds the ceiling of ${maxRps} rps.`, {
      max_rps: maxRps,
    })
  }
  const maxDurationS = Math.min(key.maxDurationS, hard.maxDurationS)
  if (analyzed.durationS + drainS > maxDurationS) {
    if (plan.search?.unit === "rooms")
      throw roomSearchTooLong({ ...plan, search: plan.search }, analyzed.durationS, drainS, maxDurationS)
    if (plan.search !== undefined)
      throw searchOverLimit({ ...plan, search: plan.search }, analyzed.durationS, drainS, maxDurationS)
    const detail =
      drainS > 0
        ? `Duration ${analyzed.durationS} s plus ${drainS} s to finish iterations in flight (session holds, timeouts)`
        : `Duration ${analyzed.durationS} s`
    throw new HttpError(422, "duration_over_limit", `${detail} exceeds the ceiling of ${maxDurationS} s.`, {
      max_duration_s: maxDurationS,
    })
  }
  return { ...analyzed, unlistedOrigins }
}
