// Неделя расписания (schedule-timeline, «Модель недели»): чистая функция, события для календаря и для
// таблицы без JS. Время — мс UTC; границы суток и недели — в поясе клиента, окна — в поясе окна.
import { DateTime } from "effect"
import { checkWindow, localClock, openAt, type HostWindows } from "./window-clock"
import { partsIn } from "./time"

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
/** Горизонт отложенных прогонов (как у постановки): дальше событий не бывает. */
export const SCHEDULE_HORIZON_MS = 7 * DAY_MS

export type WeekWindow = { readonly host: string } & HostWindows
/** Прогон ключа; у идущего `plannedEnd` — старт + длительность: по нему проверяется занятость хоста. */
export type WeekRun = {
  readonly id: string
  readonly label: string
  readonly host: string
  readonly status: string
  readonly start: number
  readonly end: number | null
  readonly plannedEnd?: number
}
/** Шаг программы после текущего: оценка длительности. */
export type WeekProgramStep = { readonly kind: string; readonly durationMs: number }
export type WeekSchedule = {
  readonly id: string
  readonly label: string
  readonly hosts: ReadonlyArray<string>
  readonly startAt: number
  /** Длительность с запуском и завершением: `duration + overhead + START_GRACE_MS + WINDOW_FINISH_MS`. */
  readonly windowMs: number
  /** Сколько из `windowMs` — сам прогон; остальное — хвост запуска и завершения (бледнее). */
  readonly runMs: number
  readonly whenWindowOpens?: boolean
  readonly program?: ReadonlyArray<WeekProgramStep>
}

export type WeekEvent = {
  readonly kind: "window" | "run" | "scheduled" | "program"
  readonly host: string
  readonly start: number
  readonly end: number
  readonly id?: string
  readonly label?: string
  readonly status?: string
  readonly href?: string
  /** Конец самого прогона: дальше — хвост запуска и завершения. */
  readonly runEnd?: number
  /** Оценка (шаги программы): «≈». */
  readonly approx?: true
  readonly conflict?: "window" | "host_busy"
}

export type Week = {
  readonly week: string
  readonly tz: string
  readonly start: number
  readonly end: number
  readonly prev: string
  readonly next: string
  readonly days: ReadonlyArray<{ readonly date: string; readonly start: number; readonly end: number }>
  readonly events: ReadonlyArray<WeekEvent>
  /** Неделя целиком дальше горизонта отложенных прогонов. */
  readonly beyondHorizon: boolean
}

/**
 * Местное время в поясе → мс UTC. Время, которое было дважды (переход на зимнее время), — первое из двух; время,
 * которого не было (переход на летнее), сдвигается вперёд на длину перехода: 02:30 → 03:30 (`compatible`, как в Temporal).
 */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  return DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(
      { year, month, day, hour, minute },
      { timeZone: tz, adjustForTimeZone: true, disambiguation: "compatible" },
    ),
  )
}

/** Неделя ISO даты (год недели и номер). */
function isoWeekOf(year: number, month: number, day: number): { year: number; week: number } {
  const date = new Date(Date.UTC(year, month - 1, day))
  const weekday = (date.getUTCDay() + 6) % 7
  date.setUTCDate(date.getUTCDate() - weekday + 3)
  const firstThursday = new Date(Date.UTC(date.getUTCFullYear(), 0, 4))
  const week =
    1 +
    Math.round(
      (date.getTime() - firstThursday.getTime()) / DAY_MS / 7 - (3 - ((firstThursday.getUTCDay() + 6) % 7)) / 7,
    )
  return { year: date.getUTCFullYear(), week }
}

/** Понедельник недели ISO как дата (UTC-полночь календарной даты). */
function mondayOf(year: number, week: number): Date {
  const jan4 = new Date(Date.UTC(year, 0, 4))
  const monday = new Date(jan4)
  monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7)
  return monday
}

const weekLabel = (w: { year: number; week: number }) => `${w.year}-W${String(w.week).padStart(2, "0")}`
const WEEK = /^(\d{4})-W(\d{2})$/

/** Открытые интервалы окон хоста на [from, to): по минутам, соседние минуты сливаются. */
export function windowIntervals(host: HostWindows, from: number, to: number): Array<{ start: number; end: number }> {
  const local = localClock(host.tz)
  const out: Array<{ start: number; end: number }> = []
  let open: number | undefined
  for (let at = Math.floor(from / MINUTE_MS) * MINUTE_MS; at < to; at += MINUTE_MS) {
    if (openAt(host, local(at))) open ??= at
    else if (open !== undefined) {
      out.push({ start: open, end: at })
      open = undefined
    }
  }
  if (open !== undefined) out.push({ start: open, end: to })
  return out
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end && b.start < a.end

export function weekOf(input: {
  readonly now: number
  readonly tz: string
  readonly week?: string
  readonly windows: ReadonlyArray<WeekWindow>
  readonly runs: ReadonlyArray<WeekRun>
  readonly schedules: ReadonlyArray<WeekSchedule>
}): Week {
  const today = partsIn(input.now, input.tz)
  const parsed = input.week === undefined ? null : WEEK.exec(input.week)
  const iso =
    parsed === null
      ? isoWeekOf(today.year, today.month, today.day)
      : { year: Number(parsed[1]), week: Math.min(53, Math.max(1, Number(parsed[2]))) }
  const monday = mondayOf(iso.year, iso.week)
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(monday.getTime() + i * DAY_MS)
    const next = new Date(date.getTime() + DAY_MS)
    return {
      date: date.toISOString().slice(0, 10),
      start: zonedToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 0, 0, input.tz),
      end: zonedToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, input.tz),
    }
  })
  const start = days[0]!.start
  const end = days[6]!.end
  const label = (offset: number) => {
    const date = new Date(monday.getTime() + offset * DAY_MS)
    return weekLabel(isoWeekOf(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()))
  }
  const range = { start, end }
  const windowsOf = new Map(input.windows.map((w) => [w.host, w] as const))

  const events: WeekEvent[] = []
  for (const w of input.windows)
    for (const interval of windowIntervals(w, start, end)) events.push({ kind: "window", host: w.host, ...interval })

  const runEvents: WeekEvent[] = input.runs
    .map((run) => ({
      kind: "run" as const,
      host: run.host,
      id: run.id,
      label: run.label,
      status: run.status,
      start: run.start,
      end: run.end ?? input.now,
      href: `/account/runs/${encodeURIComponent(run.id)}`,
    }))
    .filter((event) => overlaps(event, range))
  events.push(...runEvents)

  // Отложенные: начало (у «когда откроется окно» — ближайшее подходящее), хвост запуска, шаги программы.
  const planned: WeekEvent[] = []
  for (const schedule of input.schedules) {
    let at = schedule.startAt
    if (schedule.whenWindowOpens === true) {
      for (const host of schedule.hosts) {
        const w = windowsOf.get(host)
        if (w === undefined) continue
        const fit = checkWindow(w, at, schedule.windowMs)
        if (!fit.fits && fit.nextStart !== undefined) at = Math.max(at, fit.nextStart)
      }
    }
    for (const host of schedule.hosts) {
      const w = windowsOf.get(host)
      const outside = w !== undefined && !checkWindow(w, at, schedule.windowMs).fits
      planned.push({
        kind: "scheduled",
        host,
        id: schedule.id,
        label: schedule.label,
        start: at,
        end: at + schedule.windowMs,
        runEnd: at + schedule.runMs,
        href: `/account/scheduled/${encodeURIComponent(schedule.id)}`,
        ...(outside ? { conflict: "window" as const } : {}),
      })
      let stepAt = at + schedule.windowMs
      for (const step of schedule.program ?? []) {
        planned.push({
          kind: "program",
          host,
          id: schedule.id,
          label: step.kind,
          start: stepAt,
          end: stepAt + step.durationMs,
          approx: true,
          href: `/account/scheduled/${encodeURIComponent(schedule.id)}`,
        })
        stepAt += step.durationMs
      }
    }
  }
  // Пересечение с другим прогоном того же хоста — host_busy, как при запуске.
  const busy = [
    ...input.runs
      .filter((r) => r.end === null)
      .map((r) => ({ id: r.id, host: r.host, start: r.start, end: Math.max(input.now, r.plannedEnd ?? input.now) })),
    ...planned.filter((e) => e.kind === "scheduled"),
  ]
  for (const [index, event] of planned.entries()) {
    if (event.kind !== "scheduled" || event.conflict !== undefined) continue
    if (
      busy.some(
        (other) => other !== event && other.id !== event.id && other.host === event.host && overlaps(other, event),
      )
    )
      planned[index] = { ...event, conflict: "host_busy" }
  }
  events.push(...planned.filter((event) => overlaps(event, range)))

  return {
    week: weekLabel(iso),
    tz: input.tz,
    start,
    end,
    prev: label(-7),
    next: label(7),
    days,
    events: events.sort((a, b) => a.start - b.start || a.kind.localeCompare(b.kind)),
    beyondHorizon: start > input.now + SCHEDULE_HORIZON_MS,
  }
}
