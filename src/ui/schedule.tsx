/** @jsxImportSource hono/jsx */
// Страница расписания (schedule-timeline, задача 3): неделя ключа. EventCalendar (public/schedule.js) рисует
// события из JSON-блока; без JS видна та же модель таблицей «когда, что, хост, статус».
import { Icon } from "./icon"
import { ICONS, type IconName } from "./icons"
import { t, type Lang, type Word } from "./i18n"
import { Layout, page } from "./layout"
import type { ShellView } from "./nav"
import { formatClock, formatWhen } from "../../shared/views/time"
import type { Week, WeekEvent } from "../../shared/views/week"

export const EVENT_CALENDAR_JS = "/vendor/event-calendar-5.23.0.min.js"
export const EVENT_CALENDAR_CSS = "/vendor/event-calendar-5.23.0.min.css"
export const SCHEDULE_JS = "/schedule.js"

export type WeekMode = "day" | "week" | "hosts"

/** Поповер «запланировать»: открыт ли, что введено, ошибка постановки, ближайшее начало, промпт агенту. */
export type SlotState = {
  readonly open: boolean
  readonly digest?: string
  readonly start?: string
  readonly error?: string
  readonly next?: string
  readonly nextLabel?: string
  readonly prompt?: string
}

export type ScheduleView = {
  readonly plans: ReadonlyArray<{
    readonly digest: string
    readonly title: string | null
    readonly kept: boolean
    readonly durationS?: number
    readonly hosts?: ReadonlyArray<string>
  }>
  readonly slot: SlotState
  readonly week: Week
  readonly mode: WeekMode
  readonly now: number
  /** Хосты с окнами: легенда «окно» только когда они есть. */
  readonly prodHosts: ReadonlyArray<string>
}

/** Событие для календаря: время — местное в поясе клиента («YYYY-MM-DD HH:MM»), как его разбирает EventCalendar. */
export type CalendarEvent = {
  readonly start: string
  readonly end: string
  readonly title: string
  readonly resourceId: string
  readonly kind: WeekEvent["kind"]
  readonly status?: string
  readonly href?: string
  readonly conflict?: string
  readonly approx?: true
  readonly runEnd?: string
  /** Полная подпись для подсказки: метка, статус, хост, время. */
  readonly tip: string
  /** Lucide-иконка статуса (внутренность svg) вместо слова в событии. */
  readonly icon?: string
}

const statusWord = (lang: Lang, event: WeekEvent): string =>
  event.kind === "run" ? t(lang, `st_${event.status}` as Word) : t(lang, `ev_${event.kind}` as Word)

const titleOf = (lang: Lang, event: WeekEvent): string =>
  event.kind === "window" ? t(lang, "ev_window") : `${event.approx === true ? "≈ " : ""}${event.label ?? ""}`

const STATUS_ICON: Record<string, IconName> = {
  failed: "circle-x",
  stopped: "square",
  running: "loader-circle",
  starting: "loader-circle",
}

/** Иконка в событии: конфликт важнее статуса; у готового прогона и прочих событий иконки нет. */
const iconOf = (event: WeekEvent): IconName | undefined =>
  event.conflict !== undefined
    ? "triangle-exclamation-point"
    : event.kind === "run" && event.status !== undefined
      ? STATUS_ICON[event.status]
      : undefined

/**
 * Часы сетки по событиям недели: час запаса с обеих сторон, не уже 8 часов; без событий — 08–20.
 * Событие через полночь или на весь день — вся сутки.
 */
export function slotRangeOf(events: ReadonlyArray<{ readonly start: string; readonly end: string }>): {
  slotMinTime: string
  slotMaxTime: string
} {
  const hh = (h: number) => `${String(h).padStart(2, "0")}:00`
  if (events.length === 0) return { slotMinTime: hh(8), slotMaxTime: hh(20) }
  let lo = 24
  let hi = 0
  for (const e of events) {
    const sameDay = e.start.slice(0, 10) === e.end.slice(0, 10)
    // Конец ровно в полночь следующего дня — это 24:00, не переход через сутки.
    const endsAtMidnight = !sameDay && e.end.slice(11) === "00:00"
    if (!sameDay && !endsAtMidnight) return { slotMinTime: hh(0), slotMaxTime: hh(24) }
    lo = Math.min(lo, Number(e.start.slice(11, 13)))
    hi = Math.max(hi, endsAtMidnight ? 24 : Number(e.end.slice(11, 13)) + (e.end.slice(14, 16) === "00" ? 0 : 1))
  }
  lo = Math.max(0, lo - 1)
  hi = Math.min(24, hi + 1)
  while (hi - lo < 8) {
    if (hi < 24) hi++
    if (hi - lo < 8 && lo > 0) lo--
  }
  return { slotMinTime: hh(lo), slotMaxTime: hh(hi) }
}

export function calendarEventsOf(lang: Lang, week: Week): CalendarEvent[] {
  return week.events.map((event) => {
    const start = formatWhen(event.start, week.tz)
    const end = formatWhen(event.end, week.tz)
    const conflict = event.conflict === undefined ? undefined : t(lang, `conflict_${event.conflict}` as Word)
    const icon = iconOf(event)
    const tip = [
      titleOf(lang, event),
      statusWord(lang, event),
      event.host,
      `${start}–${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11) : end}`,
      conflict,
    ]
      .filter((part) => part !== undefined && part !== "")
      .join(" · ")
    return {
      start,
      end,
      title: titleOf(lang, event),
      tip,
      ...(icon === undefined ? {} : { icon: ICONS[icon] }),
      resourceId: event.host,
      kind: event.kind,
      ...(event.status === undefined ? {} : { status: event.status }),
      ...(event.href === undefined ? {} : { href: event.href }),
      ...(conflict === undefined ? {} : { conflict }),
      ...(event.approx === undefined ? {} : { approx: event.approx }),
      ...(event.runEnd === undefined ? {} : { runEnd: formatWhen(event.runEnd, week.tz) }),
    }
  })
}

/** JSON в `<script type="application/json">`: `<` экранирован, данные клиента не выходят из блока. */
export const jsonBlock = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")

const MODES: ReadonlyArray<{ mode: WeekMode; word: Word }> = [
  { mode: "day", word: "viewDay" },
  { mode: "week", word: "viewWeek" },
  { mode: "hosts", word: "viewHosts" },
]

const hrefOf = (week: string | null, mode: WeekMode) => {
  const params = new URLSearchParams()
  if (week !== null) params.set("week", week)
  if (mode !== "week") params.set("view", mode)
  const query = params.toString()
  return query === "" ? "/account/schedule" : `/account/schedule?${query}`
}

/** «7–13 декабря», «28 ноября – 4 декабря»; по-английски «Dec 7–13». */
export const rangeLabel = (lang: Lang, week: Pick<Week, "days">): string => {
  const first = new Date(`${week.days[0]!.date}T00:00:00Z`)
  const last = new Date(`${week.days[6]!.date}T00:00:00Z`)
  const full = new Intl.DateTimeFormat(lang, {
    day: "numeric",
    month: lang === "ru" ? "long" : "short",
    timeZone: "UTC",
  })
  if (first.getUTCMonth() !== last.getUTCMonth()) return `${full.format(first)} – ${full.format(last)}`
  return lang === "ru" ? `${first.getUTCDate()}–${full.format(last)}` : `${full.format(first)}–${last.getUTCDate()}`
}

export function schedulePage(lang: Lang, view: ScheduleView, shell: ShellView): string {
  const { week, mode } = view
  const hosts = [...new Set(week.events.map((event) => event.host))].sort()
  const events = calendarEventsOf(lang, week)
  const config = {
    view: mode === "day" ? "timeGridDay" : mode === "hosts" ? "resourceTimeGridWeek" : "timeGridWeek",
    // День — сегодня, если он в этой неделе, иначе понедельник.
    date:
      view.now >= week.start && view.now < week.end ? formatWhen(view.now, week.tz).slice(0, 10) : week.days[0]!.date,
    locale: lang,
    tz: week.tz,
    draft: t(lang, "newRun"),
    resources: hosts.map((host) => ({ id: host, title: host })),
    events,
    ...slotRangeOf(events.filter((event) => event.kind !== "window")),
  }
  return page(
    <Layout
      lang={lang}
      title={t(lang, "navSchedule")}
      shell={shell}
      head={[
        <link rel="stylesheet" href={EVENT_CALENDAR_CSS} />,
        <script src={EVENT_CALENDAR_JS} defer />,
        <script src={SCHEDULE_JS} defer />,
      ]}
    >
      <h1 class="week-title">
        {t(lang, "navSchedule")} <span class="tz muted">{week.tz}</span>
      </h1>
      <header class="week-head">
        <nav class="week-nav">
          <a class="outline-button" href={hrefOf(null, mode)}>
            {t(lang, "today")}
          </a>
          <a class="outline-button square" href={hrefOf(week.prev, mode)} aria-label={t(lang, "prevWeek")}>
            <Icon name="chevron-left" size={16} />
          </a>
          <a class="outline-button square" href={hrefOf(week.next, mode)} aria-label={t(lang, "nextWeek")}>
            <Icon name="chevron-right" size={16} />
          </a>
          <strong>{rangeLabel(lang, week)}</strong>
        </nav>
        <a
          class="outline-button square slot-open"
          href={`${hrefOf(week.week, mode)}${hrefOf(week.week, mode).includes("?") ? "&" : "?"}slot=1`}
          aria-label={t(lang, "scheduleRun")}
        >
          <Icon name="plus" size={16} />
        </a>
        <nav class="segmented-links">
          {MODES.map((item) => (
            <a href={hrefOf(week.week, item.mode)} aria-current={item.mode === mode ? "page" : undefined}>
              {t(lang, item.word)}
            </a>
          ))}
        </nav>
      </header>
      {view.prodHosts.length === 0 && !week.events.some((e) => e.conflict !== undefined) ? null : (
        <p class="week-legend">
          {view.prodHosts.length === 0 ? null : (
            <span>
              <i class="swatch swatch-window" /> {t(lang, "ev_window")} {view.prodHosts.join(", ")}
            </span>
          )}
          {week.events.some((e) => e.conflict !== undefined) ? (
            <span>
              <i class="swatch swatch-conflict" /> {t(lang, "conflict")}
            </span>
          ) : null}
        </p>
      )}
      {week.beyondHorizon ? <p class="muted">{t(lang, "beyondHorizon")}</p> : null}
      <div id="week-calendar" />
      <SlotDialog lang={lang} view={view} />
      <script type="application/json" id="week-data" dangerouslySetInnerHTML={{ __html: jsonBlock(config) }} />
      {week.events.length === 0 ? (
        <p class="muted week-empty">{t(lang, "weekEmpty")}</p>
      ) : (
        <div class="table-scroll">
          <table class="week-table">
            <thead>
              <tr>
                <th>{t(lang, "when")}</th>
                <th>{t(lang, "what")}</th>
                <th>{t(lang, "host")}</th>
                <th>{t(lang, "statusWord")}</th>
              </tr>
            </thead>
            <tbody>
              {week.events.map((event) => (
                <tr class={event.conflict === undefined ? undefined : "conflict"}>
                  <td>
                    {formatWhen(event.start, week.tz)}–{formatClock(event.end, week.tz)}
                  </td>
                  <td>
                    {event.href === undefined ? titleOf(lang, event) : <a href={event.href}>{titleOf(lang, event)}</a>}
                  </td>
                  <td>{event.host}</td>
                  <td>
                    {statusWord(lang, event)}
                    {event.conflict === undefined ? null : ` · ${t(lang, `conflict_${event.conflict}` as Word)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Layout>,
  )
}

/** «1 ч», «30 мин», «1 ч 30 мин». */
export const durationLabel = (lang: Lang, seconds: number): string => {
  const minutes = Math.max(1, Math.round(seconds / 60))
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  const hu = lang === "ru" ? "ч" : "h"
  const mu = lang === "ru" ? "мин" : "min"
  return [h > 0 ? `${h} ${hu}` : "", m > 0 ? `${m} ${mu}` : ""].filter((x) => x !== "").join(" ")
}

/** Хост плана; у хоста с окнами — «prod · host», как в легенде окна. */
const hostLabel = (host: string, prod: ReadonlyArray<string>) => (prod.includes(host) ? `prod · ${host}` : host)

function SlotDialog(props: { lang: Lang; view: ScheduleView }) {
  const { lang, view } = props
  const slot = view.slot
  const selected = slot.digest ?? view.plans[0]?.digest
  const close = hrefOf(view.week.week, view.mode)
  const plan = view.plans.find((p) => p.digest === selected)
  return (
    <dialog id="slot" class="slot" open={slot.open} aria-label={t(lang, "newRun")}>
      <header>
        <strong data-slot-title>{t(lang, "newRun")}</strong>
        <a href={close} class="icon-button slot-close" aria-label={t(lang, "close")}>
          <Icon name="x" size={16} />
        </a>
      </header>
      {view.plans.length === 0 ? (
        <p class="muted">{t(lang, "slotNoPlans")}</p>
      ) : (
        <form method="post" action="/account/schedule">
          <input type="hidden" name="week" value={view.week.week} />
          <input type="hidden" name="view" value={view.mode} />
          <label>
            <span>{t(lang, "slotPlan")}</span>
            <select name="digest">
              {view.plans.map((p) => (
                <option
                  value={p.digest}
                  selected={p.digest === selected}
                  data-duration={p.durationS === undefined ? undefined : String(p.durationS)}
                  data-hosts={
                    p.hosts === undefined ? undefined : p.hosts.map((h) => hostLabel(h, view.prodHosts)).join(", ")
                  }
                >
                  {p.title ?? p.digest.slice(0, 12)}
                  {p.durationS === undefined ? "" : ` · ${durationLabel(lang, p.durationS)}`}
                </option>
              ))}
            </select>
          </label>
          <p class="slot-field">
            <span>{t(lang, "host")}</span>
            <output data-slot-hosts>{plan?.hosts?.map((h) => hostLabel(h, view.prodHosts)).join(", ") ?? "—"}</output>
          </p>
          <label>
            <span>
              {t(lang, "slotStart")} <span class="tz">{view.week.tz}</span>
            </span>
            <input type="datetime-local" name="start" value={slot.start ?? ""} required />
          </label>
          {slot.error === undefined ? null : <p class="error">{slot.error}</p>}
          {slot.prompt === undefined ? null : (
            <div class="slot-prompt">
              <p class="muted">{t(lang, "slotPrompt")}</p>
              <pre>{slot.prompt}</pre>
            </div>
          )}
          <p class="slot-actions">
            <button type="submit" class="success-button">
              {t(lang, "scheduleRun")}
            </button>
            {slot.next === undefined ? null : (
              <button type="submit" name="start" value={slot.next} class="outline-button">
                {t(lang, "putAt")} {slot.nextLabel}
              </button>
            )}
            <a href={close} class="outline-button slot-close">
              {t(lang, "cancel")}
            </a>
          </p>
        </form>
      )}
    </dialog>
  )
}
