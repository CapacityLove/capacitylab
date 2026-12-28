/**
 * The bounds of a stop condition beyond `p95` and `errors`: other percentiles, averages, counts and rates, any other
 * metric, one side or both. Pure parsing: `LOAD/` fields and flag parts → `limits` of the plan and back.
 */
import { Predicate } from "effect"
import {
  LIMIT_TIMES,
  limitGoal,
  limitTitle,
  type LimitUnit,
  limitUnit,
  percentileShare,
} from "../shared/analysis/limits.js"
import { didYouMean } from "../shared/analysis/suggest.js"
import { isDeliveryMetric, isGroupMetric, type Limit, type StopCondition } from "../shared/load-plan.js"
import { durationMs } from "./duration.js"

type Metric = Readonly<{ name: string; kind: string; unit?: string }>
/** What the document declares and its load steps carry; an absent field is not checked. */
export type LimitScope = Readonly<{
  metrics?: readonly Metric[]
  tallies?: readonly string[]
  deliveries?: readonly string[]
  /** Operations by load workflow. */
  workflowOperations?: Readonly<Record<string, readonly string[]>>
  /** Пути групп по сценариям нагрузки. */
  groups?: Readonly<Record<string, readonly string[]>>
  /** Label names by operation, the listed values of a label, and the fields of `metadata`. */
  labels?: Readonly<Record<string, readonly string[]>>
  labelValues?: Readonly<Record<string, readonly string[]>>
  metadata?: readonly string[]
}>
type Refuse = (field: string, message: string) => void

const TIMES = [...LIMIT_TIMES].filter((metric) => metric !== "iteration_active")
const STATS: Readonly<Record<string, string>> = {
  body_in: "avg, max, sum or rate",
  body_out: "avg, max, sum or rate",
  requests: "count or rate",
  iterations: "count or rate",
  tally: "count or rate",
  delivery: "a percentile, avg, max or share",
  errors: "count, rate or share",
  unsent_slot: "count, rate or share",
  counter: "sum or rate",
  gauge: "last, min or max",
  rate: "share",
  histogram: "a percentile, avg, min or max",
}
const TIME_STATS = "a percentile, avg or max"
const METRICS = [...TIMES, "body_in", "body_out", "requests", "iterations", "errors", "unsent_slot"]
const MAX_LIMIT_MS = 3_600_000
const WORDS = { under: "lt", at_most: "le", over: "gt", at_least: "ge", between: "between" } as const
type Word = keyof typeof WORDS
const WORD_NAMES = Object.keys(WORDS) as Word[]

const spaced = (value: string) => value.trim().replaceAll(/(\d)\s+(?=[a-z/%])/giu, "$1")
const BYTES: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
}
const PER_SECOND: Readonly<Record<string, number>> = { s: 1, m: 60, min: 60, h: 3600 }
/** Число с единицей из таблицы: `200KB`, `1000/s`. */
const amount = (text: string, units: Readonly<Record<string, number>>, before = ""): number | undefined => {
  const [, digits, unit = ""] = /^(\d+(?:\.\d+)?)(\/?[a-z]*)$/iu.exec(text) ?? []
  const factor = unit.startsWith(before) ? units[unit.slice(before.length).toLowerCase()] : undefined
  return digits === undefined || factor === undefined ? undefined : Number(digits) * factor
}

const UNIT_HINT: Readonly<Record<LimitUnit, string>> = {
  ms: "a time with its unit up to 1h, e.g. 300ms or 2s",
  bytes: "a size with its unit, e.g. 200KB or 1MiB",
  bytes_per_second: "a size per second, e.g. 5MB/s",
  per_second: "a rate, e.g. 1000/s",
  count: "a whole number, e.g. 10",
  ratio: "a share 0%…100%, e.g. 2%",
}

/** Значение предела в единице плана; undefined — не та запись. У своей метрики — число, единица объявлена раньше. */
function limitValue(raw: unknown, unit: LimitUnit | undefined, own: string | undefined): number | undefined {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? spaced(raw) : ""
  const plain = /^-?\d+(?:\.\d+)?$/u.test(text) ? Number(text) : undefined
  switch (unit) {
    case "ms": {
      const part = /^(\d+\.\d{1,3})ms$/iu.exec(text)?.[1]
      const ms = part === undefined ? durationMs(text.toLowerCase()) : Number(part)
      return ms !== undefined && ms <= MAX_LIMIT_MS ? ms : undefined
    }
    case "bytes":
      return amount(text, BYTES)
    case "bytes_per_second":
      return text.toLowerCase().endsWith("/s") ? amount(text.slice(0, -2), BYTES) : undefined
    case "per_second": {
      const [digits = "", per] = text.split("/")
      const seconds = per === undefined ? undefined : PER_SECOND[per.toLowerCase()]
      return seconds === undefined || !/^\d+(?:\.\d+)?$/u.test(digits) ? undefined : Number(digits) / seconds
    }
    case "count":
      return plain !== undefined && plain >= 0 && Number.isSafeInteger(plain) ? plain : undefined
    case "ratio": {
      const share = text.endsWith("%") ? Number(text.slice(0, -1).trim() || "x") / 100 : plain
      return share !== undefined && share >= 0 && share <= 1 ? share : undefined
    }
    default:
      return (
        plain ??
        (own !== undefined && text.endsWith(own) ? limitValue(text.slice(0, -own.length), unit, undefined) : undefined)
      )
  }
}

/** Почему у метрики нет такой статистики; undefined — есть. */
function metricRefusal(
  metric: string,
  stat: string,
  scope: LimitScope,
): Readonly<{ field: string; message: string }> | undefined {
  const [, prefix, name = ""] = /^(tally|custom|delivery):(.*)$/u.exec(metric) ?? []
  const names = {
    custom: scope.metrics?.map((own) => own.name),
    tally: scope.tallies,
    delivery: scope.deliveries,
  }[prefix ?? "tally"]
  if (prefix === undefined && !METRICS.includes(metric))
    return {
      field: "metric",
      message: `no metric \`${metric.slice(0, 48)}\`${didYouMean(metric, METRICS)}. The metrics are ${METRICS.join(", ")}, tally:<name>, custom:<name> and delivery:<name>`,
    }
  if (prefix !== undefined && names !== undefined && !names.includes(name))
    return {
      field: "metric",
      message:
        prefix === "custom"
          ? `x-capacitylab-load.metrics does not declare \`${name}\`${didYouMean(name, names)}`
          : prefix === "delivery"
            ? `x-capacitylab-load.deliveries does not declare \`${name}\`${didYouMean(name, names)}`
            : `no step of the load counts \`${name}\` in tally${didYouMean(name, names)}`,
    }
  const kind = prefix === "custom" ? scope.metrics?.find((own) => own.name === name)?.kind : (prefix ?? metric)
  if (kind === undefined) return undefined
  const stats = STATS[kind] ?? TIME_STATS
  const known = stats.split(/, | or /u)
  if (known.includes(stat) || (known.includes("a percentile") && percentileShare(stat) !== undefined)) return undefined
  const percentile = known.includes("a percentile") && /^p\d/u.test(stat)
  return {
    field: "stat",
    message: percentile
      ? `${stat} is not a percentile from p1 to p99.99 with at most two digits after the point`
      : `stat of ${metric} is ${stats}, not ${stat}`,
  }
}

/** Один предел по словам или знаку; undefined — отказ уже сказан. */
function limitOf(
  { metric, stat, time, groups }: Pick<Limit, "metric" | "stat" | "time" | "groups">,
  word: Word,
  raw: unknown,
  scope: LimitScope,
  refuse: Refuse,
  field: string = word,
): Limit | undefined {
  const refused = metricRefusal(metric, stat, scope)
  if (refused !== undefined) {
    refuse(field === word ? refused.field : field, refused.message)
    return undefined
  }
  const unit = limitUnit({ metric, stat })
  const declared = scope.metrics?.find(({ name }) => metric === `custom:${name}`)?.unit
  const title = limitTitle({ metric, stat })
  const hint = unit === undefined ? `a number${declared === undefined ? "" : `, in ${declared}`}` : UNIT_HINT[unit]
  const read = (value: unknown) => limitValue(value, unit, declared)
  const op = WORDS[word]
  const [value, high] =
    word === "between" ? (Array.isArray(raw) && raw.length === 2 ? raw.map(read) : []) : [read(raw), undefined]
  if (value === undefined || (word === "between" && high === undefined)) {
    refuse(field, word === "between" ? `between of ${title} is [from, to], each ${hint}` : `${title} is ${hint}`)
    return undefined
  }
  if (high !== undefined && high < value) {
    refuse(field, `between of ${title} is empty: it goes from the smaller value to the larger one`)
    return undefined
  }
  if (metric === "errors" && stat === "share" && (op === "lt" || op === "le") && value === 0) {
    refuse(field, "no run can prove a share of exactly 0: write errors_count: 0")
    return undefined
  }
  if (op === "lt" && value === 0) {
    refuse(field, `${title} is never below 0`)
    return undefined
  }
  return {
    metric,
    stat,
    op,
    value,
    ...(high === undefined ? {} : { high }),
    ...(time === undefined ? {} : { time }),
    ...(groups === undefined ? {} : { groups }),
  }
}

const OLD_PERCENTILES: ReadonlySet<string> = new Set(["p50", "p90", "p95", "p99"])
const COUNTS = /^(errors|requests|iterations)_(count|rate)$/u
/** Короткая запись: `p99.9`, `avg`, `max`, `errors_count`, `requests_rate`. */
function shorthand(key: string): Pick<Limit, "metric" | "stat"> | undefined {
  const count = COUNTS.exec(key)
  if (count !== null) return { metric: count[1]!, stat: count[2]! }
  return key === "avg" || key === "max" || (/^p\d/u.test(key) && !OLD_PERCENTILES.has(key))
    ? { metric: "latency", stat: key }
    : undefined
}
const OWN_KEYS: ReadonlySet<string> = new Set(["metric", "stat", "time", "groups", ...WORD_NAMES, "group", "labels"])

const isPaths = (value: unknown): value is readonly string[] =>
  Array.isArray(value) &&
  value.length >= 1 &&
  value.length <= 64 &&
  value.every((path) => typeof path === "string" && path !== "")

export type TakenLimits = Readonly<{
  /** Поля условия без разобранных здесь. */
  rest: Readonly<Record<string, unknown>>
  limits: readonly Limit[]
  /** Было ли здесь хоть одно поле предела, пусть и с ошибкой. */
  named: boolean
  group?: string
  labels?: Readonly<Record<string, string>>
}>

/** Забирает из условия `stop.when` новые поля; остальное разбирает прежняя схема. */
export function takeLimits(entry: Readonly<Record<string, unknown>>, scope: LimitScope, refuse: Refuse): TakenLimits {
  const limits: Limit[] = []
  const add = (limit: Limit | undefined) => (limit === undefined ? undefined : limits.push(limit))
  const mine = (key: string) => OWN_KEYS.has(key) || shorthand(key) !== undefined
  for (const [key, raw] of Object.entries(entry)) {
    const short = shorthand(key)
    if (short === undefined) continue
    if (Predicate.isObject(raw)) {
      const words = Object.keys(raw)
      const wrong = words.find((word) => !(word in WORDS))
      if (words.length === 0 || wrong !== undefined)
        refuse(key, `${key} takes ${WORD_NAMES.join(", ")}${wrong === undefined ? "" : `, not ${wrong}`}`)
      else for (const word of words as Word[]) add(limitOf(short, word, raw[word], scope, refuse, key))
    } else if (short.metric === "latency" || short.metric === "errors")
      add(limitOf(short, "at_most", raw, scope, refuse, key))
    else refuse(key, `${key} needs a side: {at_least: ${short.stat === "rate" ? "1000/s" : "1000"}} or {at_most: …}`)
  }
  const words = WORD_NAMES.filter((word) => word in entry)
  const { metric, stat, time, groups, group, labels } = entry
  const general = [metric, stat, time, groups].some((value) => value !== undefined) || words.length > 0
  if (general) {
    if (typeof metric !== "string")
      refuse("metric", `${["stat", "time", "groups", ...words].find((key) => key in entry)} goes with metric`)
    else if (metric === "apdex")
      refuse(
        "metric",
        "Apdex is counted after the run: write x-capacitylab-load.apdex: {satisfied: 500ms, at_least: 0.9}",
      )
    else if (typeof stat !== "string")
      refuse("stat", `metric: ${metric} needs stat, e.g. stat: ${TIMES.includes(metric) ? "p95" : "count"}`)
    else if (words.length === 0) refuse("metric", `metric: ${metric} needs a side: ${WORD_NAMES.join(", ")}`)
    else if (metric === "iteration" && time !== "full" && time !== "active")
      refuse(
        "time",
        "metric: iteration needs time: full (from start to end) or active (its requests without the pauses)",
      )
    else if (metric !== "iteration" && time !== undefined) refuse("time", "time goes only with metric: iteration")
    else if (isGroupMetric(metric) && !isPaths(groups))
      refuse("groups", `metric: ${metric} needs groups, 1 to 64 paths of groups of steps, e.g. groups: [checkout/pay]`)
    else if (!isGroupMetric(metric) && groups !== undefined)
      refuse(
        "groups",
        "groups goes only with metric: group_duration or group_response; to judge the requests inside a group write group: <name>",
      )
    else
      for (const word of words)
        add(
          limitOf(
            {
              metric,
              stat,
              ...(time === undefined ? {} : { time: time as "full" | "active" }),
              ...(isPaths(groups) ? { groups } : {}),
            },
            word,
            entry[word],
            scope,
            refuse,
          ),
        )
  }
  if (limits.length > 8) refuse("", "one condition takes at most 8 limits")
  const labelled =
    Predicate.isObject(labels) &&
    Object.values(labels).every((value) => ["string", "number", "boolean"].includes(typeof value))
  if (labels !== undefined && !labelled) refuse("labels", "labels is {name: value}, up to 4")
  if (group !== undefined && typeof group !== "string") refuse("group", "group is the name of a group of steps")
  return {
    rest: Object.fromEntries(Object.entries(entry).filter(([key]) => !mine(key))),
    limits,
    named: general || Object.keys(entry).some((key) => shorthand(key) !== undefined),
    ...(typeof group === "string" ? { group } : {}),
    ...(labelled
      ? { labels: Object.fromEntries(Object.entries(labels).map(([name, value]) => [name, String(value)])) }
      : {}),
  }
}

/** Почему условию нечего судить в этом документе: сценарий без названных операций, незнакомая группа или метка. */
export function placeRefusals(
  { workflows, operations, group, labels }: Pick<StopCondition, "workflows" | "operations" | "group" | "labels">,
  scope: LimitScope,
): ReadonlyArray<Readonly<{ field: string; message: string }>> {
  const inside = scope.workflowOperations
  const here = workflows ?? Object.keys(inside ?? {})
  const own = inside === undefined ? undefined : here.flatMap((id) => inside[id] ?? [])
  const judged = own?.filter((id) => operations === undefined || operations.includes(id))
  const missing =
    workflows !== undefined && operations !== undefined && judged?.length === 0
      ? [
          {
            field: "operations",
            message: `${workflows.join(", ")} has none of ${operations.join(", ")}: no request fits both`,
          },
        ]
      : []
  const named = [...new Set(Object.values(scope.groups ?? {}).flatMap(groupNames))]
  if (labels !== undefined && Object.keys(labels).length > 4)
    return [{ field: "labels", message: "labels is {name: value}, up to 4" }]
  return [
    ...missing,
    ...(group !== undefined && workflows !== undefined
      ? [{ field: "group", message: "A condition takes workflows or group, not both" }]
      : []),
    ...(group !== undefined && scope.groups !== undefined && !named.includes(group)
      ? [{ field: "group", message: `no group \`${group}\` in the load${didYouMean(group, named)}` }]
      : []),
    ...Object.entries(labels ?? {}).flatMap(([name, value]) => {
      const values = scope.labelValues?.[name]
      if (scope.labels === undefined || judged === undefined) return []
      if (!judged.some((id) => scope.labels?.[id]?.includes(name)))
        return [
          {
            field: "labels",
            message: scope.metadata?.includes(name)
              ? `\`${name}\` is metadata, kept only with samples: a threshold needs a label, write it in \`labels\` of the step`
              : `no step of this condition has the label \`${name}\`${didYouMean(
                  name,
                  [...new Set(Object.values(scope.labels).flat())].filter((known) => known !== name),
                )}`,
          },
        ]
      return values === undefined || values.includes(value)
        ? []
        : [{ field: "labels", message: `\`${value}\` is not in labelValues.${name}: ${values.join(", ")}` }]
    }),
  ]
}
/** Группу называют её именем или путём. */
const groupNames = (paths: readonly string[]) => [...new Set(paths.flatMap((path) => [path, ...path.split("/")]))]

/** Почему предел на проход группы здесь ничего не измерит: незнакомый путь или сужение, которого у прохода нет. */
export function groupRefusals(
  { workflows, operations, group, labels, limits = [] }: Omit<StopCondition, "label">,
  scope: LimitScope,
): ReadonlyArray<Readonly<{ name: string; message: string }>> {
  const narrowedBy = [workflows && "workflows", operations && "operations", group && "group", labels && "labels"].find(
    Boolean,
  )
  const delivery = limits.find(({ metric }) => isDeliveryMetric(metric))
  if (delivery !== undefined && narrowedBy)
    return [
      {
        name: narrowedBy,
        message: `${delivery.metric} is of the whole run: it takes no ${narrowedBy}. Write the other bounds as a condition of their own`,
      },
    ]
  const mine = limits.filter(({ metric }) => isGroupMetric(metric)) as readonly Limit[]
  if (mine.length === 0) return []
  const wrong = operations !== undefined ? "operations" : group !== undefined ? "group" : labels && "labels"
  const inside = Object.entries(scope.groups ?? {}).filter(([id]) => workflows?.includes(id) ?? true)
  const known = [...new Set(inside.flatMap(([, paths]) => paths))]
  const unknown =
    scope.groups === undefined ? [] : mine.flatMap(({ groups = [] }) => groups.filter((path) => !known.includes(path)))
  return [
    ...(wrong === undefined
      ? []
      : [
          {
            name: wrong,
            message: `${mine[0]!.metric} is of a whole pass of a group: it takes workflows, not ${wrong}. Write the other bounds as a condition of their own`,
          },
        ]),
    ...[...new Set(unknown)].map((path) => ({
      name: "groups",
      message: `no group \`${path}\` in ${workflows?.join(", ") ?? "the load"}${didYouMean(path, known)}. ${known.length === 0 ? "No step there has x-capacitylab-load.group" : `The groups are ${known.join(", ")}`}`,
    })),
  ]
}

const GROUP_FLAG = /^(group_(?:duration|response))_(p\d[\d.]*|avg|max)\s*\[([^\]]+)\]\s*([<>]=?)\s*(.+)$/u
const FLAG = /^(p\d[\d.]*|avg|max|(?:errors|requests|iterations)_(?:count|rate))\s*([<>]=?)\s*(.+)$/u
const GOAL = { "<": "under", "<=": "at_most", ">": "over", ">=": "at_least" } as const
/** Знак `--stop-when` называет нарушение: цель — обратная. */
const BROKEN = { "<": "at_least", "<=": "over", ">": "at_most", ">=": "under" } as const

/** Часть `--slo` или `--stop-when`: предел, текст отказа или undefined — такой части здесь нет. */
export function flagLimit(part: string, sign: "<" | ">"): Limit | string | undefined {
  const [, whole, stat = "", path = "", side, bound] = GROUP_FLAG.exec(part) ?? []
  const [, key = "", written = side, value = bound ?? ""] = FLAG.exec(part) ?? []
  const metric = whole === undefined ? shorthand(key) : { metric: whole, stat, groups: [path.trim()] }
  if (metric === undefined) return undefined
  let refused: string | undefined
  const limit = limitOf(
    metric,
    (sign === "<" ? GOAL : BROKEN)[written as keyof typeof GOAL],
    value,
    {},
    (_, message) => {
      refused = message
    },
  )
  return limit ?? refused
}
/** Предел обратно во флаг; undefined — у флага для него нет слов. */
export function limitFlag({ metric, stat, op, value, groups = [] }: Limit, sign: "<" | ">"): string | undefined {
  const ofGroup = groups.length === 1 && !/[[\]]/u.test(groups[0]!)
  const key = metric === "latency" ? stat : `${metric}_${stat}${ofGroup ? `[${groups[0]}]` : ""}`
  if ((shorthand(key) === undefined && !ofGroup) || op === "between") return undefined
  const words: Readonly<Record<string, string>> = sign === "<" ? GOAL : BROKEN
  const written = Object.keys(words).find((name) => WORDS[words[name] as Word] === op)!
  const unit = limitUnit({ metric, stat })
  return `${key}${written}${value}${unit === "ms" ? "ms" : unit === "per_second" ? "/s" : ""}`
}

/** Предел, который зависит от длины и частоты ступени: поиску он не подходит. */
export const sumLimit = (condition: Pick<StopCondition, "limits">): string | undefined => {
  const found = condition.limits?.find(({ stat }) => stat === "count" || stat === "sum" || stat === "rate")
  return found === undefined ? undefined : limitGoal(found)
}
