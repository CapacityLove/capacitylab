/**
 * Расписание чужой нагрузки → модель, веса и профили LOAD/. Общее для k6, Artillery и JMeter: формат отдаёт участки
 * частоты или число пользователей, а скачки, дробные секунды и несовпадающие расписания решаются здесь.
 */
import { SHARED_RPS_MAX } from "../../shared/generator-size.js"
import type { Capability, CapabilityTable } from "./capabilities.js"
import type { Load, LoadProfile, Origin } from "./model.js"
import type { Reporter } from "./report.js"

/** Нагрузка, которой в исходнике нет: одна итерация в секунду, а не выдуманная частота. */
export const NO_LOAD: Load = {
  model: { kind: "open", nominalRate: 1 },
  runs: { smoke: { rps: 1, duration: "10s" } },
}

export const USERS_MAX = 2500
export const VUS_MAX = 10_000
const PAUSE_FLOOR_SECONDS = 0.1
const PROFILES_MAX = 16
const USER_STAGES_MAX = 64
/** Срок прогона по числу итераций, если профиль его не назвал (load-format 7.3). */
const BUDGET_SECONDS = 600

/** Участок открытой модели; без `from` частота продолжается с конца прошлого, `count` — ровно столько итераций. */
export type Ramp = Readonly<{ seconds: number; from?: number; to: number; count?: number }>
export type Schedule =
  | Readonly<{ kind: "open"; ramps: readonly Ramp[]; maxVUs?: number }>
  | Readonly<{
      kind: "closed"
      users: number
      rampUpSeconds: number
      holdSeconds: number
      /** Наименьшая сумма пауз одной итерации. */
      pauseSeconds: number
      /** Наибольшее число запросов одной итерации, если известно. */
      requests?: number
      maxRate?: number
      /** Наименьшее время одной итерации: не чаще одной за столько. */
      paceSeconds?: number
      /** Число пользователей по участкам; `=` у скачка. Не переносится — остаётся полка `users`. */
      stages?: Readonly<{ start: number; steps: readonly UserStep[] }>
      /** Прогон кончается числом итераций: всех вместе или каждого пользователя. */
      budget?: Readonly<({ total: number } | { perUser: number }) & { maxSeconds?: number }>
    }>
/** Участок закрытой модели: к `to` пользователям за `seconds`; нулевой — скачок. */
export type UserStep = Readonly<{ seconds: number; to: number }>
export type ScenarioLoad = Readonly<{
  /** Имя сценария плана: им станет имя профиля, если расписания разные. */
  name: string
  schedule: Schedule
  startSeconds: number
  origin: Origin
}>

export type ComposedLoad = Readonly<{ load: Load; weights: readonly number[] }>

/**
 * Нагрузка нескольких сценариев одним документом: одинаковые расписания — веса, разные — профили. `whole` — сценарии
 * исходника ходят одним workflow, и доли у него нет.
 */
export function composeLoad(
  parts: readonly ScenarioLoad[],
  profile: string,
  table: CapabilityTable,
  report: Reporter,
  whole = false,
): ComposedLoad | undefined {
  const [first] = parts
  if (first === undefined) return undefined
  const { kind } = first.schedule
  const same = parts.filter((part) => part.schedule.kind === kind && sizeOf(part.schedule) > 0)
  for (const part of parts)
    if (part.schedule.kind !== kind)
      report.add({
        code: "mixed_models",
        level: "lost",
        origin: part.origin,
        element: part.name,
        reason: `a folder has one load model, and this one is ${kind}`,
        action: `import the scenario ${part.name} into a folder of its own`,
        ask: true,
      })
  if (same.length === 0) return undefined
  const builder = new Schedules(table, report)
  // Доля сценария — его пик: `--workflow` возьмёт от профиля ровно эту долю.
  const total = same.reduce((sum, part) => sum + sizeOf(part.schedule), 0)
  const weights = parts.map((part) => (same.includes(part) ? sizeOf(part.schedule) : 0))
  const together = same.every((part) => shapeOf(part) === shapeOf(first))
  const lead = same[0]!
  const runs: Record<string, LoadProfile> = {}
  if (together) runs[profile] = builder.profile(lead, total / sizeOf(lead.schedule), same)
  else {
    const row: Capability = table.independent_schedules
    report.row(row, lead.origin, same.map(({ name }) => name).join(", "))
    for (const part of same.slice(0, PROFILES_MAX)) {
      if (part.startSeconds > 0)
        report.row(table.start_time, part.origin, `${part.name}: starts after ${part.startSeconds}s`)
      runs[freeName(part.name, runs)] = builder.profile(part, whole ? 1 : total / sizeOf(part.schedule), [part])
    }
  }
  if (kind === "open") return { weights, load: { model: { kind: "open", nominalRate: rate(total) }, runs } }
  const paces = new Set(same.map(({ schedule }) => (schedule.kind === "closed" ? schedule.paceSeconds : undefined)))
  const [paceSeconds] = paces
  const pace: Capability = table.pacing
  const paced = paces.size === 1 && paceSeconds !== undefined ? pace.write?.({ seconds: paceSeconds }) : undefined
  if (paced === undefined && [...paces].some((value) => value !== undefined))
    report.row(pace, lead.origin, same.map(({ name }) => name).join(", "))
  const users = Math.min(USERS_MAX, Math.round(total))
  const rates = Object.values(runs).map((run) => run["maxRate"] as number)
  return {
    weights,
    load: { model: { kind: "closed", users, maxRate: Math.max(...rates), ...(paced as object | undefined) }, runs },
  }
}

const freeName = (name: string, taken: Readonly<Record<string, unknown>>): string => {
  const base = name.replace(/[^A-Za-z0-9_-]+/gu, "_").slice(0, 36) || "scenario"
  for (let index = 1; ; index++) {
    const candidate = index === 1 ? base : `${base}_${index}`
    if (!Object.hasOwn(taken, candidate)) return candidate
  }
}

/** Пик частоты или число пользователей. */
const sizeOf = (schedule: Schedule): number =>
  schedule.kind === "closed" ? schedule.users : Math.max(0, ...schedule.ramps.flatMap(({ from = 0, to }) => [from, to]))

/** Вид расписания без его размера. */
function shapeOf({ schedule, startSeconds }: ScenarioLoad): string {
  const size = sizeOf(schedule)
  return schedule.kind === "closed"
    ? JSON.stringify([
        startSeconds,
        schedule.rampUpSeconds,
        schedule.holdSeconds,
        schedule.stages && [
          schedule.stages.start,
          ...schedule.stages.steps.flatMap(({ seconds, to }) => [seconds, to / size]),
        ],
        schedule.budget && [
          "total" in schedule.budget ? schedule.budget.total / size : -schedule.budget.perUser,
          schedule.budget.maxSeconds,
        ],
      ])
    : JSON.stringify([
        startSeconds,
        schedule.ramps.map(({ seconds, from, to }) => [
          seconds,
          from === undefined ? null : (from / size).toFixed(6),
          (to / size).toFixed(6),
        ]),
      ])
}

const rate = (value: number): number => Math.round(value * 1000) / 1000

/** Участки словами профиля: целые секунды, скачок сливается со следующей полкой. */
function userStages(steps: readonly UserStep[], scale: number): readonly string[] {
  const out: string[] = []
  let [clock, written] = [0, 0]
  let jump: number | undefined
  for (const step of steps) {
    const to = Math.min(USERS_MAX, Math.round(step.to * scale))
    clock += step.seconds
    let seconds = Math.round(clock) - written
    if (seconds <= 0) {
      jump = to
      continue
    }
    written += seconds
    if (jump !== undefined) {
      const own = jump === to ? seconds : 1
      out.push(`=${jump}:${own}s`)
      seconds -= own
      jump = undefined
    }
    if (seconds > 0) out.push(`${to}:${seconds}s`)
  }
  return out
}

class Schedules {
  constructor(
    private readonly table: CapabilityTable,
    private readonly report: Reporter,
  ) {}

  /** Профиль одного расписания, увеличенный в `scale` раз. */
  profile({ schedule, origin, name }: ScenarioLoad, scale: number, all: readonly ScenarioLoad[]): LoadProfile {
    return schedule.kind === "closed"
      ? this.closed(schedule, scale, origin, name, all)
      : this.open(schedule, scale, origin, name, all)
  }

  private open(
    { ramps }: Extract<Schedule, { kind: "open" }>,
    scale: number,
    origin: Origin,
    name: string,
    all: readonly ScenarioLoad[],
  ): LoadProfile {
    const exact = ramps.length === 1 ? ramps[0]!.count : undefined
    const counted = (this.table.count_over_window as Capability).write
    if (exact !== undefined && counted !== undefined)
      return {
        ...(counted({ count: Math.round(exact * scale), seconds: Math.round(ramps[0]!.seconds) }) as LoadProfile),
        ...this.maxVUs(all, scale, origin),
      }
    const start = this.rate((ramps[0]?.from ?? ramps[0]?.to ?? 0) * scale, origin, name)
    const stages: string[] = []
    let current = start
    /** Частота, на которой кончается записанное. */
    let reached = start
    let clock = 0
    let written = 0
    let shifted = false
    for (const ramp of ramps) {
      const from = ramp.from === undefined ? current : this.rate(ramp.from * scale, origin, name)
      const to = this.rate(ramp.to * scale, origin, name)
      clock += ramp.seconds
      // Границы ступеней стоят на целых секундах; ошибка не копится.
      let seconds = Math.round(clock) - written
      shifted ||= Math.abs(clock - Math.round(clock)) > 1e-6
      written += Math.max(0, seconds)
      const row: Capability = this.table.step_jump
      if (ramp.seconds > 0 && seconds > 0) {
        // Ступень нулевой длины — скачок в начале следующей.
        if (from !== reached) {
          const isHold = from === to && row.write !== undefined
          const own = isHold ? seconds : 1
          stages.push(row.write === undefined ? `${from}:1s` : String(row.write({ to: from, seconds: own })))
          if (!isHold) this.report.rowOnce(row, origin, `${name}: jumps of the rate`)
          seconds -= own
        }
        if (seconds > 0) stages.push(`${to}:${seconds}s`)
        reached = to
      }
      current = to
    }
    if (shifted) this.rounded("duration_rounded", origin, name, "a stage lasts a whole number of seconds here")
    const maxVUs = this.maxVUs(all, scale, origin)
    const [only] = stages
    if (stages.length === 1 && start === current && start > 0)
      return { rps: start, duration: only!.split(":")[1]!, ...maxVUs }
    return { stages: stages.join(","), start, ...maxVUs }
  }

  private maxVUs(all: readonly ScenarioLoad[], scale: number, origin: Origin): Readonly<{ maxVUs?: number }> {
    const caps = all.flatMap(({ schedule }) =>
      schedule.kind === "open" && schedule.maxVUs !== undefined ? [schedule.maxVUs] : [],
    )
    if (caps.length < all.length) return {}
    const cap = Math.ceil(caps.reduce((sum, value) => sum + value, 0) * (all.length === 1 ? scale : 1))
    if (cap > VUS_MAX) this.capped(origin, `${cap} users at once`, `${VUS_MAX} iterations`)
    return { maxVUs: Math.max(1, Math.min(VUS_MAX, cap)) }
  }

  private closed(
    schedule: Extract<Schedule, { kind: "closed" }>,
    scale: number,
    origin: Origin,
    name: string,
    all: readonly ScenarioLoad[],
  ): LoadProfile {
    const wanted = Math.round(schedule.users * scale)
    if (wanted > USERS_MAX) this.capped(origin, `${wanted} users`, `${USERS_MAX} users`)
    const users = Math.max(1, Math.min(USERS_MAX, wanted))
    const closed = all.flatMap(({ schedule: own }) => (own.kind === "closed" ? [own] : []))
    const pause = Math.max(PAUSE_FLOOR_SECONDS, Math.min(...closed.map(({ pauseSeconds }) => pauseSeconds)))
    // Придуманный потолок не должен требовать больше, чем шлёт одна машина: такую папку не примет `check`.
    const most = Math.max(1, Math.floor(SHARED_RPS_MAX[4] / Math.max(1, ...closed.map(({ requests = 1 }) => requests))))
    const known = closed.every(({ maxRate }) => maxRate !== undefined)
    const maxRate = known
      ? this.rate(closed.reduce((sum, own) => sum + own.maxRate!, 0) * (all.length === 1 ? scale : 1), origin, name)
      : Math.min(most, Math.max(1, Math.ceil(users / pause)))
    if (!known)
      this.report.add({
        code: "max_rate_assumed",
        level: "changed",
        origin,
        element: name,
        reason: `a closed model needs a ceiling of iterations/s: ${maxRate} is ${maxRate === most ? "the most one generator machine sends" : `${users} users without waiting for answers`}`,
        action:
          "lower it only if it must limit the load: a ceiling that is reached sets the rate instead of the target",
        ask: true,
      })
    const rampUp = Math.round(schedule.rampUpSeconds)
    const { stages, budget } = schedule
    if (stages !== undefined) {
      const row: Capability = this.table.closed_stages
      const steps = userStages(stages.steps, scale)
      const start = Math.round(stages.start * scale)
      const written = steps.length > USER_STAGES_MAX ? undefined : row.write?.({ start, steps })
      if (written !== undefined) return { ...(written as LoadProfile), maxRate }
      this.report.row(row, origin, `${name}: ${[stages.start, ...stages.steps.map(({ to }) => to)].join(" → ")} users`)
    }
    if (budget !== undefined) {
      if (budget.maxSeconds === undefined)
        this.report.add({
          code: "budget_deadline",
          level: "changed",
          origin,
          element: name,
          reason:
            "a run of a set number of iterations ends after 10 minutes at the latest, and the source has no limit",
          action: "set `maxDuration` of the profile if the iterations need more",
        })
      const deadline = budget.maxSeconds ?? (rampUp >= BUDGET_SECONDS ? rampUp + BUDGET_SECONDS : undefined)
      return {
        users,
        ...((this.table.iteration_budget as Capability).write?.(
          "total" in budget ? { total: Math.round(budget.total * scale) } : { perUser: budget.perUser },
        ) as LoadProfile),
        ...(deadline === undefined ? {} : { maxDuration: `${Math.max(rampUp + 1, Math.round(deadline))}s` }),
        ...(rampUp > 0 ? { rampUp: `${rampUp}s` } : {}),
        maxRate,
      }
    }
    const hold = Math.max(1, Math.round(schedule.rampUpSeconds + schedule.holdSeconds) - rampUp)
    return { users, maxRate, ...(rampUp > 0 ? { rampUp: `${rampUp}s` } : {}), duration: `${hold}s` }
  }

  private rate(value: number, origin: Origin, name: string): number {
    const written = rate(value)
    if (Math.abs(written - value) > 1e-7)
      this.rounded("rate_rounded", origin, name, "a rate is a multiple of 0.001 iterations/s")
    // Ненулевая частота нулём не становится.
    return written === 0 && value > 0 ? 0.001 : written
  }

  private readonly said = new Set<string>()
  private rounded(code: string, origin: Origin, name: string, reason: string): void {
    if (this.said.has(`${code} ${name}`)) return
    this.said.add(`${code} ${name}`)
    this.report.add({
      code,
      level: "changed",
      origin,
      element: name,
      reason,
      action: "nothing, if the difference does not matter",
    })
  }

  private capped(origin: Origin, element: string, limit: string): void {
    this.report.add({
      code: "load_capped",
      level: "lost",
      origin,
      element,
      reason: `one run has at most ${limit}`,
      action: "use the open model (`rps`) or several runs",
      ask: true,
    })
  }
}

/** `1h2m3.5s`, `500ms`, `90`: секунды; числа без единицы читает `unit`. */
export function secondsOf(value: unknown, unit: "s" | "ms"): number | undefined {
  if (typeof value === "number")
    return Number.isFinite(value) && value >= 0 ? value / (unit === "ms" ? 1000 : 1) : undefined
  if (typeof value !== "string") return undefined
  const text = value.trim().toLowerCase()
  if (/^\d+(?:\.\d+)?$/u.test(text)) return Number(text) / (unit === "ms" ? 1000 : 1)
  const parts = [
    ...text.matchAll(
      /(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|days?|d)/gu,
    ),
  ]
  if (parts.length === 0 || parts.map(([whole]) => whole).join("") !== text.replace(/\s+(?=\d)/gu, "")) return undefined
  const sizes: Readonly<Record<string, number>> = { d: 86_400, h: 3600, m: 60, s: 1 }
  return parts.reduce(
    (sum, [, amount, name]) => sum + Number(amount) * (/^(?:ms|milli|msec)/u.test(name!) ? 0.001 : sizes[name![0]!]!),
    0,
  )
}
