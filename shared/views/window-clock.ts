// Часы окон тестирования (общие для Worker и кабинета): местные день и минута в поясе окна, открыто ли
// окно, помещается ли интервал. Проверка при старте (`src/windows.ts`) и неделя кабинета (`week.ts`)
// считают одинаково, с теми же переходами на летнее время.
import { DateTime } from "effect"

/** Сколько вперёд искать ближайшее окно для подсказки. */
const HORIZON_MINUTES = 8 * 24 * 60

/** Окно: дни недели (0 — воскресенье), с какой минуты и до какой (до `from` — значит через полночь). */
export type TestWindow = { days: readonly number[]; from: number; to: number }
export type HostWindows = { tz: string; windows: readonly TestWindow[] }

const QUARTER_MS = 15 * 60_000

/**
 * Местные день недели и минута суток момента `ms` в часовом поясе окна. Смещение пояса берётся раз в 15 минут
 * (переходы на летнее время и все смещения поясов кратны четверти часа), остальное — арифметикой: перебор восьми
 * дней стоит сотни запросов смещения к Intl, а не тысячи.
 */
export function localClock(tz: string): (ms: number) => { day: number; minute: number } {
  const zone = DateTime.zoneMakeNamedUnsafe(tz)
  const offsets = new Map<number, number>()
  const offsetAt = (ms: number) => {
    const quarter = Math.floor(ms / QUARTER_MS) * QUARTER_MS
    let offset = offsets.get(quarter)
    if (offset === undefined) {
      offset = DateTime.zonedOffset(DateTime.makeZonedUnsafe(quarter, { timeZone: zone }))
      offsets.set(quarter, offset)
    }
    return offset
  }
  return (ms) => {
    const local = DateTime.toPartsUtc(DateTime.makeUnsafe(ms + offsetAt(ms)))
    return { day: local.weekDay, minute: local.hour * 60 + local.minute }
  }
}

/** Открыто ли окно в минуту `ms` (окно до `from` идёт через полночь: вечер одного дня и утро следующего). */
export function openAt(host: HostWindows, at: { day: number; minute: number }): boolean {
  return host.windows.some((window) =>
    window.from < window.to
      ? window.days.includes(at.day) && at.minute >= window.from && at.minute < window.to
      : (window.days.includes(at.day) && at.minute >= window.from) ||
        (window.days.includes((at.day + 6) % 7) && at.minute < window.to),
  )
}

/** Открыто ли окно в момент `ms`. */
export function isOpen(host: HostWindows, ms: number): boolean {
  return openAt(host, localClock(host.tz)(ms))
}

/**
 * Помещается ли интервал [startMs, startMs + durationMs) в окна целиком (окна могут стыковаться),
 * и если нет — ближайшее начало, с которого поместится (по минутам, на восемь дней вперёд).
 * Ближайшее начало считается с запасом на минуту: повтор придёт чуть позже начала окна.
 */
export function checkWindow(
  host: HostWindows,
  startMs: number,
  durationMs: number,
): { fits: true } | { fits: false; nextStart?: number } {
  const local = localClock(host.tz)
  const firstMinute = Math.floor(startMs / 60_000) * 60_000
  // Минуты, которые задевает интервал сейчас, считая неполную первую, и при старте позже.
  const needNow = Math.max(1, Math.ceil((startMs - firstMinute + durationMs) / 60_000))
  const needLater = Math.ceil(durationMs / 60_000) + 1
  const open = (index: number) => openAt(host, local(firstMinute + index * 60_000))
  let nowFits = true
  for (let index = 0; index < needNow; index++)
    if (!open(index)) {
      nowFits = false
      break
    }
  if (nowFits) return { fits: true }
  let run = 0
  for (let index = 1; index < HORIZON_MINUTES + needLater; index++) {
    if (open(index)) {
      run += 1
      if (run >= needLater) return { fits: false, nextStart: firstMinute + (index - needLater + 1) * 60_000 }
    } else run = 0
  }
  return { fits: false }
}
