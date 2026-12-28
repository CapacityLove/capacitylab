// Пределы условия сверх границ `bounds` и их суд: любая метрика, свои строки сценария, группы и метки в сводке.
// Те же правила — `src/summary/limits.blood` и `src/verdict/scopes.blood` движка; равенство держит общий корпус
// test/fixtures/limit-verdicts.json.
import { isDeliveryMetric, type Limit, metricLimits, narrowed, percentileName, type StopCondition } from "../load-plan"
import { histogramCountAtMost, histogramQuantile, histogramTotal } from "./histogram"
import { judgeShare, minSample, type ShareOutcome } from "./share-test"
import type { LimitRow, ScopeRow, StageSummary } from "./summary"

/** Предел, как его называет строка сводки: у длительности итерации время запросов — своя метрика. */
export type ScopeLimit = Omit<Limit, "time">
export type LimitUnit = "ms" | "ratio" | "count" | "per_second" | "bytes" | "bytes_per_second"

/** `p99.9` → 0,999; другая статистика — undefined. Двух знаков достаточно: точнее ответов не хватит. */
export function percentileShare(stat: string): number | undefined {
  const p = Number(/^p(\d{1,2}(?:\.\d{1,2})?)$/u.exec(stat)?.[1] ?? 0)
  return p >= 1 ? Math.round(p * 100) / 10_000 : undefined
}

export const LIMIT_TIMES: ReadonlySet<string> = new Set([
  ...["latency", "first_event", "first_text", "first_tool", "tpot", "turn", "reply"],
  ...["dns", "connect", "tls", "blocked", "send", "wait", "receive", "slot_wait"],
  ...["first_message", "grpc_message", "ws_ping"],
  ...["iteration", "iteration_active", "group_duration", "group_response"],
])
const LATENESS: ReadonlySet<string> = new Set(
  [...LIMIT_TIMES].filter((metric) => metric !== "reply" && metric !== "slot_wait"),
)
/** Тики без слота — нарушения этих метрик. */
const SLOTS: ReadonlySet<string> = new Set(["latency", "first_event"])
const caps = ({ op }: ScopeLimit) => op === "lt" || op === "le" || op === "between"
const floors = ({ op }: ScopeLimit) => op === "gt" || op === "ge" || op === "between"
const top = ({ op, value, high }: ScopeLimit) => (op === "between" ? (high ?? value) : value)
/** Складывается по строкам условия, а не судится у каждой. */
const adds = ({ stat }: ScopeLimit) => stat === "count" || stat === "sum" || stat === "rate"

export function limitUnit({ metric, stat }: Pick<ScopeLimit, "metric" | "stat">): LimitUnit | undefined {
  if (stat === "share") return "ratio"
  if (LIMIT_TIMES.has(metric) || isDeliveryMetric(metric)) return "ms"
  const bytes = metric === "body_in" || metric === "body_out"
  if (stat === "rate") return bytes ? "bytes_per_second" : "per_second"
  if (bytes) return "bytes"
  return metric.startsWith("custom:") ? undefined : "count"
}

const r3 = (value: number) => Math.round(value * 1000) / 1000
const UNIT_TEXT: Readonly<Record<LimitUnit, string>> = {
  ms: " ms",
  ratio: "%",
  count: "",
  per_second: "/s",
  bytes: " B",
  bytes_per_second: " B/s",
}
/** Значение предела словами: `300 ms`, `2%`, `1000/s`; у своей метрики — число. */
export const limitValueText = (value: number, unit: LimitUnit | undefined): string =>
  unit === undefined ? String(r3(value)) : `${r3(unit === "ratio" ? value * 100 : value)}${UNIT_TEXT[unit]}`

/** Метрика и статистика словами: `p99.9`, `tls p95`, `errors count`, `group duration p95 (checkout)`. */
export const limitTitle = ({ metric, stat, groups }: Pick<ScopeLimit, "metric" | "stat" | "groups">): string =>
  metric === "latency"
    ? stat
    : `${metric.startsWith("tally:") || metric.startsWith("custom:") || isDeliveryMetric(metric) ? metric : metric.replaceAll("_", " ")} ${stat}${groups === undefined ? "" : ` (${groups.join(", ")})`}`

const SIGNS = { lt: "<", le: "<=", gt: ">", ge: ">=" } as const
/** Цель словами: `p99.9 <= 3000 ms`, `body in avg 1000 B…200000 B`. */
export function limitGoal(limit: Limit | ScopeLimit): string {
  const own = "time" in limit && limit.time !== undefined ? scopeLimit(limit) : limit
  const text = (value: number) => limitValueText(value, limitUnit(own))
  return own.op === "between"
    ? `${limitTitle(own)} ${text(own.value)}…${text(top(own))}`
    : `${limitTitle(own)} ${SIGNS[own.op]} ${text(own.value)}`
}
/** Чем нарушается: обратный знак. */
export function limitBreach(limit: Limit): string {
  const own = scopeLimit(limit)
  const against = { lt: ">=", le: ">", gt: "<=", ge: "<" } as const
  const text = (value: number) => limitValueText(value, limitUnit(own))
  return own.op === "between"
    ? `${limitTitle(own)} outside ${text(own.value)}…${text(top(own))}`
    : `${limitTitle(own)} ${against[own.op]} ${text(own.value)}`
}

function broken(limit: ScopeLimit, value: number): string {
  const text = (n: number) => limitValueText(n, limitUnit(limit))
  const want = {
    lt: `not below ${text(limit.value)}`,
    le: `above ${text(limit.value)}`,
    gt: `not above ${text(limit.value)}`,
    ge: `below ${text(limit.value)}`,
    between: `outside ${text(limit.value)}…${text(top(limit))}`,
  }[limit.op]
  return `${limitTitle(limit)} ${text(value)}, ${want}`
}

function holds({ op, value, high = value }: ScopeLimit, measured: number, raise = 0): boolean {
  switch (op) {
    case "lt":
      return measured < value + raise
    case "le":
      return measured <= value + raise
    case "gt":
      return measured > value
    case "ge":
      return measured >= value
    case "between":
      return measured >= value && measured <= high + raise
  }
}

const AVG_MIN = 30
const sampleOf = (target: number) => (target > 0 && target < 1 ? minSample(target) : 1)
/** Сколько замеров нужно, чтобы предел мог пройти; 1 — выборка не нужна. */
export function limitNeeds(limit: ScopeLimit): number {
  if (limit.stat === "avg") return AVG_MIN
  const share = percentileShare(limit.stat)
  if (share !== undefined) return Math.max(caps(limit) ? minSample(share) : 1, floors(limit) ? minSample(1 - share) : 1)
  if (limit.stat !== "share") return 1
  return Math.max(caps(limit) ? sampleOf(1 - top(limit)) : 1, floors(limit) ? sampleOf(limit.value) : 1)
}

const scopeLimit = ({ time, ...limit }: Limit): ScopeLimit =>
  time === "active" ? { ...limit, metric: "iteration_active" } : limit

/** Пределы условия, у которых есть строки в сводке: порядок — порядок замеров строки. */
export const scopeLimits = (condition: StopCondition): ScopeLimit[] => [
  ...(narrowed(condition)
    ? condition.bounds.map(
        ({ metric, percentile, maxMs }): ScopeLimit => ({ metric, stat: `p${percentile}`, op: "le", value: maxMs }),
      )
    : []),
  ...metricLimits(condition).map(scopeLimit),
]

/** Как условие называет свои пределы: `p95`, `tls p95`; по нему ошибки и советы называют причину. */
export const limitName = (condition: StopCondition, index: number): string =>
  index < condition.bounds.length
    ? percentileName(condition.bounds[index]!)
    : limitTitle(scopeLimit(metricLimits(condition)[index - condition.bounds.length]!))

type Place = Readonly<{ workflow?: string; operation?: string }>
export type JudgedScope = Place &
  Readonly<{
    limit?: ScopeLimit
    outcome: ShareOutcome
    good: number
    n: number
    target: number
    value?: number
    /** Сколько замеров нужно; нет — выборка не нужна. */
    needed?: number
    why?: string
    /** Итерации и проходы группы, которые не вошли в замер: неуспешные. */
    leftOut?: number
  }>
export type ScopeJudge = Readonly<{
  elapsed: number
  /** На сколько опоздал генератор: верхние пределы времён подняты на это. */
  raise?: number
  /** false — тики без слота не в счёт. */
  slot?: boolean
  /** Разгон и разогрев нижних пределов штук и частоты не доказывают. */
  ramp?: boolean
  /** Только пределы, которые мог нарушить один опоздавший генератор. */
  late?: boolean
}>

const fine = (value: number) => (Math.abs(value) < 1e9 ? Math.round(value * 1e6) / 1e6 : value)
const ORDER: ReadonlyArray<ShareOutcome> = ["fail", "inconclusive", "unmeasured", "too_few", "pass"]
/** Доля от нуля держится всегда. */
const share = (good: number, n: number, target: number) => ({
  outcome: target <= 0 ? ("pass" as const) : judgeShare(good, n, target),
  good,
  n,
  target,
})
const worse = <A extends { readonly outcome: ShareOutcome }>(a: A, b: A): A =>
  ORDER.indexOf(b.outcome) < ORDER.indexOf(a.outcome) ? b : a
const unmeasured = (target: number) => ({ outcome: "unmeasured" as const, good: 0, n: 0, target })

/** Доля, с которой сравнивают; у прямого сравнения её нет. */
function targetOf(limit: ScopeLimit): number {
  const percentile = percentileShare(limit.stat)
  if (percentile !== undefined) return caps(limit) ? percentile : 1 - percentile
  if (limit.stat !== "share") return 0
  return caps(limit) ? 1 - top(limit) : limit.value
}

/** Прямое сравнение: интервала у среднего, максимума и счётчика нет. */
function direct(limit: ScopeLimit, value: number, n: number, raise = 0) {
  const ok = holds(limit, value, raise)
  const needed = limitNeeds(limit)
  return {
    outcome: n < needed ? ("too_few" as const) : ok ? ("pass" as const) : ("fail" as const),
    good: ok ? n : 0,
    n,
    target: 0,
    value: fine(value),
    ...(needed > 1 ? { needed } : {}),
    ...(ok ? {} : { why: broken(limit, value) }),
  }
}

/** Верхний предел штук — с начала прогона, нижний — за ступень; разгон нижнего не доказывает. */
function judgeSum(limit: ScopeLimit, row: Pick<LimitRow, "n" | "sum" | "so_far">, how: ScopeJudge) {
  if ((floors(limit) && how.ramp === true) || (limit.stat === "rate" && how.elapsed <= 0)) return unmeasured(0)
  const own = row.sum ?? 0
  if (limit.stat === "rate") return direct(limit, own / how.elapsed, row.n)
  const run = row.so_far ?? own
  if (limit.op === "between") return direct(limit, run > top(limit) ? run : own, row.n)
  return direct(limit, caps(limit) ? run : own, row.n)
}

function judgeRow(limit: ScopeLimit, row: LimitRow, slot: number, how: ScopeJudge) {
  const raise = LATENESS.has(limit.metric) ? (how.raise ?? 0) : 0
  const percentile = percentileShare(limit.stat)
  if (percentile !== undefined) {
    const hist = row.value_hist
    if (hist === undefined && row.n > (row.missed ?? 0)) return unmeasured(targetOf(limit))
    const within = (ms: number) => (hist === undefined ? 0 : histogramCountAtMost(hist, ms))
    const n = row.n + slot
    const low = () => share(n - within(limit.value), n, 1 - percentile)
    const high = () => share(within(top(limit) + raise), n, percentile)
    const out = limit.op === "between" ? worse(high(), low()) : caps(limit) ? high() : low()
    const value = hist === undefined || histogramTotal(hist) === 0 ? undefined : histogramQuantile(hist, percentile)
    const why =
      value !== undefined && !holds(limit, value)
        ? broken(limit, value)
        : `${limitTitle(limit)} ${out.good} of ${out.n} within the limit`
    return {
      ...out,
      ...(value === undefined ? {} : { value: fine(value) }),
      needed: limitNeeds(limit),
      ...(out.outcome === "fail" ? { why } : {}),
    }
  }
  if (limit.stat === "share") {
    const hits = Math.round(row.sum ?? 0)
    const value = row.n === 0 ? 0 : hits / row.n
    // Ноль случаев интервалом не доказать, а один случай его опровергает; доля 1 — так же снизу.
    if ((caps(limit) && top(limit) === 0) || (floors(limit) && limit.value === 1)) return direct(limit, value, row.n)
    const low = () => share(hits, row.n, limit.value)
    const high = () => share(row.n - hits, row.n, 1 - top(limit))
    const out = limit.op === "between" ? worse(high(), low()) : caps(limit) ? high() : low()
    return {
      ...out,
      value: fine(value),
      needed: limitNeeds(limit),
      ...(out.outcome === "fail" ? { why: broken(limit, value) } : {}),
    }
  }
  switch (limit.stat) {
    case "avg":
      return direct(limit, (row.sum ?? 0) / Math.max(row.n, 1), row.n, raise)
    case "min":
      return direct(limit, row.min ?? 0, row.n)
    case "max":
      return direct(limit, row.max ?? 0, row.n, raise)
    default:
      return direct(limit, row.last ?? 0, row.n)
  }
}

/** Счётчики предела, сложенные по строкам; у `each` — по его именам. */
function added(
  rows: ReadonlyArray<ScopeRow>,
  each: StopCondition["each"],
  limitOf: (row: ScopeRow) => LimitRow | undefined,
) {
  const out = new Map<string, { place: Place; n: number; sum: number; so_far: number }>()
  for (const row of rows) {
    const found = limitOf(row)
    if (found === undefined) continue
    const name = each === undefined ? "" : (row[each] ?? "")
    const sum = out.get(name) ?? { place: each === undefined ? {} : { [each]: name }, n: 0, sum: 0, so_far: 0 }
    sum.n += found.n
    sum.sum += found.sum ?? 0
    sum.so_far += found.so_far ?? 0
    out.set(name, sum)
  }
  return [...out.values()]
}

const placeOf = ({ workflow, operation }: ScopeRow): Place => ({
  ...(workflow === undefined ? {} : { workflow }),
  ...(operation === undefined ? {} : { operation }),
})

/** Ровная ли ступень замера: по разгону и разогреву нижние пределы штук и частоты не судят. */
export const unevenStage = (stage: Pick<StageSummary, "start_rps" | "target_rps" | "measure">): boolean =>
  stage.start_rps !== stage.target_rps || stage.measure === false

/** Исходы условия по его строкам в ступени; пусто — судить нечем: условия без пределов и сужения или прежняя сводка. */
export function judgeScopes(
  stage: Pick<StageSummary, "scopes">,
  condition: StopCondition,
  how: ScopeJudge,
): JudgedScope[] {
  const narrow = narrowed(condition)
  if (!narrow && metricLimits(condition).length === 0) return []
  const rows = (stage.scopes ?? []).filter((row) => row.condition === condition.label)
  const oldKind =
    metricLimits(condition).length === 0 && condition.group === undefined && condition.labels === undefined
  // Сводка прежнего движка или не хватило строк: условие на сценарий только останавливало прогон.
  if (rows.length === 0 && oldKind) return []
  const out: JudgedScope[] = []
  scopeLimits(condition).forEach((limit, index) => {
    if (how.late === true && !(LATENESS.has(limit.metric) && (limit.op === "lt" || limit.op === "le"))) return
    const before = out.length
    const limitOf = (row: ScopeRow) => {
      const found = row.limits?.[index]
      return found?.metric === limit.metric && found.stat === limit.stat ? found : undefined
    }
    if (adds(limit))
      for (const { place, ...sum } of added(rows, condition.each, limitOf))
        out.push({ ...place, limit, ...judgeSum(limit, sum, how) })
    else
      for (const row of rows) {
        const found = limitOf(row)
        if (found === undefined) continue
        const slot = how.slot !== false && SLOTS.has(limit.metric) ? (row.unsent_slot ?? 0) : 0
        const at = {
          ...placeOf(row),
          limit,
          ...(found.left_out === undefined ? {} : { leftOut: found.left_out }),
        }
        if (found.n + slot > 0) out.push({ ...at, ...judgeRow(limit, found, slot, how) })
        else if (row.requests > 0 || found.left_out !== undefined) out.push({ ...at, ...unmeasured(targetOf(limit)) })
      }
    if (out.length === before) out.push({ limit, ...unmeasured(targetOf(limit)) })
  })
  if (how.late === true || !narrow || condition.errorRatio === undefined) return out
  const target = 1 - condition.errorRatio
  const judged = rows.flatMap((row): JudgedScope[] =>
    row.requests === 0
      ? []
      : [
          {
            ...placeOf(row),
            value: row.failed / row.requests,
            ...share(row.requests - row.failed, row.requests, target),
          },
        ],
  )
  return [...out, ...(judged.length === 0 ? [unmeasured(target)] : judged)]
}
