// Ожидаемые статусы диапазонами и проверки по умолчанию: всё решает компилятор, в плане — обычные числа и проверки.
import { Result, Schema } from "effect"
import type { Json, Path } from "./arazzo-document.js"

const MAX_STATUSES = 500
type Range = readonly [number, number]

const statusRange = (item: number | string): Range | undefined => {
  if (typeof item === "number") return [item, item]
  const [, hundred] = /^([1-5])xx$/u.exec(item) ?? []
  if (hundred !== undefined) return [Number(hundred) * 100, Number(hundred) * 100 + 99]
  const [, from, to = from] = /^(\d{3})(?:\.\.(\d{3}))?$/u.exec(item) ?? []
  if (from === undefined) return undefined
  const range: Range = [Number(from), Number(to)]
  return range[0] >= 100 && range[1] <= 599 && range[0] <= range[1] ? range : undefined
}
const numbersOf = ([from, to]: Range): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index)

/** `[2xx, "300..399", "!304"]` → числа по возрастанию; одни исключения — из 200…499. */
export function expandStatuses(
  items: readonly (number | string)[],
): Result.Result<readonly [number, ...number[]], string> {
  const included = new Set<number>()
  const excluded = new Set<number>()
  let positive = false
  for (const item of items) {
    const negative = typeof item === "string" && item.startsWith("!")
    const range = statusRange(negative ? item.slice(1) : item)
    if (range === undefined || (typeof item === "number" && (item < 100 || item > 599)))
      return Result.fail(`\`${item}\` is no status: use 200, "2xx", "200..299" or an exclusion "!204", from 100 to 599`)
    positive ||= !negative
    for (const status of numbersOf(range)) (negative ? excluded : included).add(status)
  }
  const base = positive ? [...included] : numbersOf([200, 499])
  const [first, ...rest] = base.filter((status) => !excluded.has(status)).sort((left, right) => left - right)
  if (first === undefined) return Result.fail("The exclusions leave no expected status")
  return rest.length < MAX_STATUSES ? Result.succeed([first, ...rest]) : Result.fail(`At most ${MAX_STATUSES} statuses`)
}

export const expectedStatusesSetting = Schema.Array(Schema.Union([Schema.Int, Schema.String])).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(50),
  Schema.makeFilter((items) => {
    const expanded = expandStatuses(items)
    return Result.isSuccess(expanded) || expanded.failure
  }),
)

const word = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))
export const tagsSetting = Schema.Array(word).check(Schema.isMinLength(1), Schema.isMaxLength(20), Schema.isUnique())
const ruleSchema = Schema.Struct({
  for: Schema.Union([
    Schema.Literal("all"),
    Schema.Struct({ tag: word }),
    Schema.Struct({ path: word }),
    Schema.Struct({ operation: word }),
  ]),
  checks: Schema.optionalKey(Schema.Array(Schema.Json).check(Schema.isMinLength(1), Schema.isMaxLength(50))),
  expectedStatuses: Schema.optionalKey(expectedStatusesSetting),
}).check(
  Schema.makeFilter(
    ({ checks, expectedStatuses }) =>
      checks !== undefined || expectedStatuses !== undefined || "A rule holds `checks` or `expectedStatuses`",
  ),
)
export const defaultChecksSetting = Schema.Array(ruleSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20))
export type DefaultRule = typeof ruleSchema.Type

export type RuleTarget = Readonly<{ operation: string; path: string; tags: readonly string[] }>
export const ruleApplies = (rule: DefaultRule, target: RuleTarget): boolean => {
  if (rule.for === "all") return true
  if ("tag" in rule.for) return target.tags.includes(rule.for.tag)
  if ("path" in rule.for) return rule.for.path === target.path
  return rule.for.operation === target.operation
}
export const ruleText = ({ for: target }: DefaultRule): string =>
  target === "all"
    ? "all"
    : Object.entries(target)
        .map(([kind, value]) => `${kind} ${String(value)}`)
        .join()

/** Числа списком диапазонов: `200-203, 205-299`. */
export function statusesText(statuses: readonly number[]): string {
  const ranges: [number, number][] = []
  for (const status of statuses) {
    const last = ranges.at(-1)
    if (last !== undefined && last[1] === status - 1) last[1] = status
    else ranges.push([status, status])
  }
  return ranges.map(([from, to]) => (from === to ? String(from) : `${from}-${to}`)).join(", ")
}

const nameOf = (check: Json): Json | undefined =>
  typeof check === "object" && check !== null && !Array.isArray(check)
    ? (check as Readonly<Record<string, Json>>)["name"]
    : undefined

export type PlacedCheck = Readonly<{ value: Json; at: Path }>
/** Общие проверки перед своими; своя с тем же именем заменяет общую, как и поздняя общая — раннюю. */
export function withDefaults(defaults: readonly PlacedCheck[], own: readonly PlacedCheck[]): readonly PlacedCheck[] {
  const all = [...defaults, ...own]
  return all.filter(({ value }, index) => {
    const name = nameOf(value)
    return (
      index >= defaults.length ||
      name === undefined ||
      !all.slice(index + 1).some((other) => nameOf(other.value) === name)
    )
  })
}
