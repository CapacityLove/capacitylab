// Окна тестирования: когда на хост можно давать нагрузку (например, прод — только ночью по будням).
// Окна задаёт владелец ключа на свой хост; Worker проверяет при старте, что весь прогон с запасом
// на запуск генератора помещается в окно. Время местное, в часовом поясе окна (IANA, по умолчанию UTC).
import { and, eq } from "drizzle-orm"
import { testWindows, type Db, type TestWindowRow } from "./db"
import { HttpError } from "./http"
import type { WindowInput } from "../shared/requests"
import { storedWindowsOf } from "./stored"

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const
import { checkWindow, isOpen, type HostWindows } from "../shared/views/window-clock"
export type { HostWindows, TestWindow } from "../shared/views/window-clock"

const invalid = (message: string) => new HttpError(400, "invalid_window", message)

/** `mon-fri`, `sat,sun`, `mon-wed,sat` или `daily` → номера дней недели. */
function parseDays(text: string): number[] {
  const value = text.trim().toLowerCase()
  if (value === "daily" || value === "every day") return [0, 1, 2, 3, 4, 5, 6]
  const days = new Set<number>()
  for (const part of value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)) {
    const [first, last, extra] = part.split("-").map((item) => item.trim())
    const start = DAYS.indexOf(first as (typeof DAYS)[number])
    const end = last === undefined ? start : DAYS.indexOf(last as (typeof DAYS)[number])
    if (start < 0 || end < 0 || extra !== undefined) throw invalid(`Days "${text}": write mon-fri, sat,sun or daily.`)
    for (let day = start; ; day = (day + 1) % 7) {
      days.add(day)
      if (day === end) break
    }
  }
  if (days.size === 0) throw invalid(`No days given: "${text}".`)
  return [...days].sort()
}

/** `HH:MM` (00:00–24:00) → минута суток. */
function parseMinute(text: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(text.trim())
  const minute = match ? Number(match[1]) * 60 + Number(match[2]) : Number.NaN
  if (!match || Number(match[2]) > 59 || !(minute >= 0 && minute <= 24 * 60))
    throw invalid(`Time "${text}": write HH:MM from 00:00 to 24:00.`)
  return minute
}

/** Проверить часовой пояс через Intl: неизвестный — отказ. */
function checkTz(tz: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return tz
  } catch {
    throw invalid(`Unknown time zone "${tz}": use an IANA name such as Europe/Berlin or UTC.`)
  }
}

export function parseWindows(input: typeof WindowInput.Type): HostWindows {
  const tz = checkTz(input.tz)
  const windows = input.windows.map((window) => {
    const from = parseMinute(window.from)
    const to = parseMinute(window.to)
    if (from === 24 * 60) throw invalid("A window cannot start at 24:00: write 00:00.")
    if (from === to) throw invalid(`Window ${window.from}–${window.to} is empty.`)
    return { days: parseDays(window.days), from, to: to === 0 ? 24 * 60 : to }
  })
  return { tz, windows }
}

const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`

/** Окна в том виде, в каком их отдаёт API: `{days: "mon,tue", from: "01:00", to: "05:00"}`. */
export function presentWindows(host: HostWindows): {
  tz: string
  windows: Array<{ days: string; from: string; to: string }>
} {
  return {
    tz: host.tz,
    windows: host.windows.map((window) => ({
      days: window.days.map((day) => DAYS[day]).join(","),
      from: clock(window.from),
      to: clock(window.to),
    })),
  }
}

export { checkWindow, isOpen } from "../shared/views/window-clock"

// ── Хранение и проверка при старте прогона ───────────────────────────────────

const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/
const IPV6 = /^\[[0-9a-f:.]+\]$/
/** Хостов с окнами на ключ. */
const MAX_HOSTS = 32

/** Имя хоста как в URL цели: нижний регистр, без точки в конце (`prod.example.com.` — тот же хост). */
export const canonicalHost = (hostname: string) => hostname.toLowerCase().replace(/\.$/, "")

/** Имя хоста из пути API: без порта и схемы; IPv6 — в квадратных скобках, как в URL. */
export function windowHost(raw: string): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    throw invalid(`"${raw}" is not a host name.`)
  }
  const host = canonicalHost(decoded.trim())
  if (host.length > 253 || !(HOSTNAME.test(host) || IPV6.test(host)))
    throw invalid(`"${raw}" is not a host name: write prod.example.com, without a scheme or port.`)
  return host
}

const rowToWindows = (row: TestWindowRow): HostWindows => ({ tz: row.tz, windows: storedWindowsOf(row.windows) })

/** Окна ключа для хоста цели (`origin`); undefined — у хоста окон нет. */
async function hostWindowsOf(db: Db, keyId: string, origin: string): Promise<HostWindows | undefined> {
  const [row] = await db
    .select()
    .from(testWindows)
    .where(and(eq(testWindows.keyId, keyId), eq(testWindows.host, canonicalHost(new URL(origin).hostname))))
    .limit(1)
  return row === undefined ? undefined : rowToWindows(row)
}

export async function setWindows(
  db: Db,
  keyId: string,
  host: string,
  windows: HostWindows,
  now: number,
): Promise<void> {
  const others = await db.select({ host: testWindows.host }).from(testWindows).where(eq(testWindows.keyId, keyId))
  if (others.filter((row) => row.host !== host).length >= MAX_HOSTS)
    throw invalid(`Windows can be set for at most ${MAX_HOSTS} hosts of a key.`)
  const value = { tz: windows.tz, windows: JSON.stringify(windows.windows), updatedAt: now }
  await db
    .insert(testWindows)
    .values({ keyId, host, ...value })
    .onConflictDoUpdate({ target: [testWindows.keyId, testWindows.host], set: value })
}

export async function clearWindows(db: Db, keyId: string, host: string): Promise<boolean> {
  const removed = await db
    .delete(testWindows)
    .where(and(eq(testWindows.keyId, keyId), eq(testWindows.host, host)))
    .returning({ host: testWindows.host })
  return removed.length > 0
}

/** Окна ключа для `GET /me`: хост, часовой пояс, окна и открыто ли сейчас. */
export async function windowsOf(db: Db, keyId: string, now: number) {
  const rows = await db.select().from(testWindows).where(eq(testWindows.keyId, keyId))
  return rows.map((row) => {
    const host = rowToWindows(row)
    return { host: row.host, ...presentWindows(host), open_now: isOpen(host, now) }
  })
}

/** «Mon 01:00» в часовом поясе окна. */
function localLabel(ms: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms))
}

/**
 * Отказ `403 outside_test_window`, если у хоста цели есть окна и прогон (с запасом на запуск
 * генератора) не помещается в них целиком, начиная с `now`. Подсказывает ближайшее подходящее начало.
 */
export async function requireWindows(
  db: Db,
  keyId: string,
  origins: readonly string[],
  durationMs: number,
  now: number,
): Promise<void> {
  for (const origin of origins) {
    const host = await hostWindowsOf(db, keyId, origin)
    if (host === undefined) continue
    const result = checkWindow(host, now, durationMs)
    if (result.fits) continue
    const hostname = canonicalHost(new URL(origin).hostname)
    const shown = presentWindows(host)
    const list = shown.windows.map((window) => `${window.days} ${window.from}–${window.to}`).join("; ")
    const minutes = Math.ceil(durationMs / 60_000)
    throw new HttpError(
      403,
      "outside_test_window",
      `${hostname} cannot take load now: its test windows are ${list} (${host.tz}). ` +
        (result.nextStart === undefined
          ? `A ${minutes}-minute run with its start-up margin fits no window: shorten the run or widen a window.`
          : `A ${minutes}-minute run with its start-up margin fits from ${localLabel(result.nextStart, host.tz)} (${host.tz}).`),
      {
        host: hostname,
        ...shown,
        ...(result.nextStart === undefined ? {} : { next_window_start: new Date(result.nextStart).toISOString() }),
      },
    )
  }
}

/**
 * Самое раннее начало не раньше `from`, с которого прогон длиной `durationMs` помещается в окна всех
 * хостов цели. Хостов без окон не ограничивают; `none` — у целей нет окон вовсе; `never` — не помещается
 * на горизонте поиска (восемь дней).
 */
export async function windowStart(
  db: Db,
  keyId: string,
  origins: readonly string[],
  durationMs: number,
  from: number,
): Promise<{ kind: "at"; start: number } | { kind: "none" } | { kind: "never" }> {
  const hosts: HostWindows[] = []
  for (const origin of origins) {
    const host = await hostWindowsOf(db, keyId, origin)
    if (host !== undefined) hosts.push(host)
  }
  if (hosts.length === 0) return { kind: "none" }
  let start = from
  // Сдвиг к следующему началу у одного хоста может не подойти другому: пересчитываем, пока все не сойдутся.
  for (let round = 0; round < 16; round++) {
    let moved = false
    for (const host of hosts) {
      const result = checkWindow(host, start, durationMs)
      if (result.fits) continue
      if (result.nextStart === undefined) return { kind: "never" }
      start = Math.max(start, result.nextStart)
      moved = true
    }
    if (!moved) return { kind: "at", start }
  }
  return { kind: "never" }
}
