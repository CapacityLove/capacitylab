// Пределы ключа доступа (6.20): потратить за прогон, день и месяц UTC, частота и хосты. Кредиты держит модель счёта
// (credits/src/Budget), частоту и хосты — правила приёма. Чистые функции: разбор, сравнение и отказы.
import { Result, Schema } from "effect"
import type { KeyLimitsRow } from "./db"
import { nextPeriodAt } from "../credits/src/Budget/periods"
import { HttpError } from "./http"
import { stringsOf } from "./stored"

export const KEY_HOSTS_MAX = 20
/** Предел в кредитах и частоте не больше этого: дальше число уже не предел. */
const LIMIT_MAX = 1_000_000_000

/** null — предел счёта. */
export type KeyLimits = {
  readonly maxRunCredits: number | null
  readonly maxDayCredits: number | null
  readonly maxMonthCredits: number | null
  readonly maxRps: number | null
  readonly allowedHosts: ReadonlyArray<string> | null
}

const HOST = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/

const whole = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: LIMIT_MAX }))
/** Пределы с провода (`POST /keys`); нет поля или null — предел счёта. */
export const KeyLimitsBody = Schema.Struct({
  max_run_credits: Schema.optionalKey(Schema.NullOr(whole)),
  max_day_credits: Schema.optionalKey(Schema.NullOr(whole)),
  max_month_credits: Schema.optionalKey(Schema.NullOr(whole)),
  max_rps: Schema.optionalKey(Schema.NullOr(whole)),
  allowed_hosts: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(KEY_HOSTS_MAX))),
  ),
})
const decodeBody = Schema.decodeUnknownResult(KeyLimitsBody)

/** Пределы из тела запроса или формы; null — ни одного не задано. Ошибка — текст отказа. */
export function keyLimitsOf(body: unknown): Result.Result<KeyLimits | null, string> {
  const decoded = decodeBody(body)
  if (Result.isFailure(decoded))
    return Result.fail(
      `max_run_credits, max_day_credits, max_month_credits and max_rps are whole numbers from 1; allowed_hosts is a list of 1–${KEY_HOSTS_MAX} hosts.`,
    )
  const input = decoded.success
  const hosts = input.allowed_hosts?.map((host) => host.trim().toLowerCase()) ?? null
  const bad = hosts?.find((host) => host.length > 253 || !HOST.test(host))
  if (bad !== undefined)
    return Result.fail(`allowed_hosts: ${JSON.stringify(bad)} is not a host: use stage.example.com or *.example.com.`)
  const limits: KeyLimits = {
    maxRunCredits: input.max_run_credits ?? null,
    maxDayCredits: input.max_day_credits ?? null,
    maxMonthCredits: input.max_month_credits ?? null,
    maxRps: input.max_rps ?? null,
    allowedHosts: hosts === null ? null : [...new Set(hosts)],
  }
  return Result.succeed(isLimited(limits) ? limits : null)
}

const isLimited = (limits: KeyLimits): boolean => Object.values(limits).some((limit) => limit !== null)

/** Пределы ключа из строки `key_limits`; нет строки или все пусты — null. */
export function storedLimitsOf(row: KeyLimitsRow | null | undefined): KeyLimits | null {
  if (row === null || row === undefined) return null
  const limits: KeyLimits = {
    maxRunCredits: row.maxRunCredits,
    maxDayCredits: row.maxDayCredits,
    maxMonthCredits: row.maxMonthCredits,
    maxRps: row.maxRps,
    allowedHosts: row.allowedHosts === null ? null : stringsOf(row.allowedHosts),
  }
  return isLimited(limits) ? limits : null
}

export const presentLimits = (limits: KeyLimits | null) =>
  limits === null
    ? null
    : {
        max_run_credits: limits.maxRunCredits,
        max_day_credits: limits.maxDayCredits,
        max_month_credits: limits.maxMonthCredits,
        max_rps: limits.maxRps,
        allowed_hosts: limits.allowedHosts,
      }

/** `*.name` — любое имя под `name`, но не само `name`; порт в пределе — только этот порт, без него — любой. */
const covers = (pattern: string, host: string, hostname: string): boolean => {
  const name = /:\d+$/.test(pattern) ? host : hostname
  return pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) : name === pattern
}

/** Хост вне пределов ключа — отказ, даже если счёт этот хост подтвердил. `host` — с портом, если он не обычный. */
export function requireKeyHost(limits: KeyLimits | null | undefined, host: string): void {
  const allowed = limits?.allowedHosts
  const lower = host.toLowerCase()
  if (allowed === null || allowed === undefined) return
  if (allowed.some((pattern) => covers(pattern, lower, lower.replace(/:\d+$/, "")))) return
  throw new HttpError(
    403,
    "key_host_not_allowed",
    `This key may load only ${allowed.join(", ")}, and the run goes to ${lower}. A person changes the key's hosts in the account page: Settings → Connection.`,
    { host: lower, allowed_hosts: allowed },
  )
}

/** Цена выше предела ключа на прогон: программа считается суммой шагов. */
export const keyRunBudget = (price: number, limit: number) =>
  new HttpError(
    403,
    "key_run_budget",
    `The run costs ${price} credits and this key may spend at most ${limit} on one run. Nothing was charged. Shorten the run or lower its rate; a person raises the limit in the account page: Settings → Connection.`,
    { price, max_run_credits: limit },
  )

export function keyPeriodBudget(
  refused: { period: "day" | "month"; price: number; limit: number; spent: number },
  now: number,
): HttpError {
  const resetsAt = new Date(nextPeriodAt(refused.period, now)).toISOString()
  return new HttpError(
    403,
    "key_period_budget",
    `The run costs ${refused.price} credits, and this key has spent ${refused.spent} of its ${refused.limit} for this ${refused.period} (UTC). Nothing was charged. The count starts again at ${resetsAt}; a person raises the limit in the account page: Settings → Connection.`,
    {
      period: refused.period,
      price: refused.price,
      [`max_${refused.period}_credits`]: refused.limit,
      spent: refused.spent,
      resets_at: resetsAt,
    },
  )
}

/** Отложенный запуск, который не пройдёт ни в какой день: отказ при постановке, а не ночью. Потраченное сверит модель при старте. */
export function requireEverAffordable(limits: KeyLimits | null | undefined, price: number, startAt: number): void {
  if (limits === null || limits === undefined) return
  if (limits.maxRunCredits !== null && price > limits.maxRunCredits) throw keyRunBudget(price, limits.maxRunCredits)
  if (limits.maxDayCredits !== null && price > limits.maxDayCredits)
    throw keyPeriodBudget({ period: "day", price, limit: limits.maxDayCredits, spent: 0 }, startAt)
  if (limits.maxMonthCredits !== null && price > limits.maxMonthCredits)
    throw keyPeriodBudget({ period: "month", price, limit: limits.maxMonthCredits, spent: 0 }, startAt)
}
