// Пояс клиента (schedule-timeline, «Часовой пояс»): один источник — cookie `tz`; без неё или с чужим
// значением — UTC. Любое время кабинета — в этом поясе, с подписью пояса один раз на странице.

import { DateTime, Option } from "effect"

/** Пояс из значения cookie: известный пояс IANA — он; нет значения, смещение вместо имени или чужое — UTC. */
export function zoneOf(value: string | undefined): string {
  if (value === undefined || value === "" || value.length > 64) return "UTC"
  return DateTime.zoneFromString(value).pipe(
    Option.filter(DateTime.isTimeZoneNamed),
    Option.match({ onNone: () => "UTC", onSome: (zone) => zone.id }),
  )
}

/** Момент `ms` в поясе `tz` (пояс уже проверен: zoneOf или окна хоста). */
const zonedAt = (ms: number, tz: string): DateTime.Zoned => DateTime.makeZonedUnsafe(ms, { timeZone: tz })

/** Части местного времени в поясе: год, месяц, день, час, минута. */
export function partsIn(
  ms: number,
  tz: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  const { year, month, day, hour, minute } = DateTime.toParts(zonedAt(ms, tz))
  return { year, month, day, hour, minute }
}

const pad = (n: number) => String(n).padStart(2, "0")

/** «2026-12-12 14:05» в поясе клиента. */
export function formatWhen(ms: number, tz: string): string {
  const p = partsIn(ms, tz)
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

/** «14:05» в поясе клиента. */
export function formatClock(ms: number, tz: string): string {
  const p = partsIn(ms, tz)
  return `${pad(p.hour)}:${pad(p.minute)}`
}

/** «2026-12-12T14:05:00+03:00»: ISO со смещением пояса клиента — для промпта агенту (`--at`). */
export function isoWithOffset(ms: number, tz: string): string {
  const zoned = zonedAt(Math.floor(ms / 60_000) * 60_000, tz)
  const p = DateTime.toParts(zoned)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:00${DateTime.zonedOffsetIso(zoned)}`
}

const MONTHS = {
  ru: ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"],
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
} as const

/** «10 дек» в поясе клиента; другой год — «10 дек 2025». */
export function formatDay(ms: number, tz: string, lang: "ru" | "en", now = ms): string {
  const p = partsIn(ms, tz)
  const day = lang === "ru" ? `${p.day} ${MONTHS.ru[p.month - 1]}` : `${MONTHS.en[p.month - 1]} ${p.day}`
  return p.year === partsIn(now, tz).year ? day : `${day} ${p.year}`
}

/** Шапка прогона: «10 дек, 14:20–14:24»; конца нет — «10 дек, 14:20»; через полночь — второй день целиком. */
export function formatSpan(start: number, end: number | undefined, tz: string, lang: "ru" | "en", now = start): string {
  const head = `${formatDay(start, tz, lang, now)}, ${formatClock(start, tz)}`
  if (end === undefined) return head
  const sameDay = formatDay(start, tz, lang, now) === formatDay(end, tz, lang, now)
  return `${head}–${sameDay ? formatClock(end, tz) : `${formatDay(end, tz, lang, now)}, ${formatClock(end, tz)}`}`
}

/** Строка поиска: «сегодня 15:12», «вчера 15:00», иначе «10 дек». */
export function formatRecent(ms: number, tz: string, lang: "ru" | "en", now: number): string {
  const day = formatDay(ms, tz, lang, now)
  if (day === formatDay(now, tz, lang, now)) return `${lang === "ru" ? "сегодня" : "today"} ${formatClock(ms, tz)}`
  // Вчера — по календарю пояса, а не «минус сутки»: в день перевода часов сутки короче.
  const yesterday = DateTime.toParts(DateTime.subtract(zonedAt(now, tz), { days: 1 }))
  const p = partsIn(ms, tz)
  if (p.year === yesterday.year && p.month === yesterday.month && p.day === yesterday.day)
    return `${lang === "ru" ? "вчера" : "yesterday"} ${formatClock(ms, tz)}`
  return day
}
