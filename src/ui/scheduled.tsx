/** @jsxImportSource hono/jsx */
// Вид отложенного прогона (schedule-timeline): когда начнётся по времени клиента, через сколько, до какого
// времени держит окно; запущенный — ссылкой на прогон.
import { t, type Lang, type Word } from "./i18n"
import { Layout, page } from "./layout"
import type { ShellView } from "./nav"
import { formatClock, formatWhen } from "../../shared/views/time"

export type ScheduledView = {
  readonly id: string
  readonly label: string
  readonly status: "scheduled" | "launching" | "started" | "failed" | "cancelled"
  readonly hosts: ReadonlyArray<string>
  readonly startAt: number
  readonly windowEnd: number | null
  readonly runHref: string | null
  readonly error: string | null
  readonly tz: string
  readonly now: number
}

/** «9 ч», «35 мин» до начала. */
const untilOf = (lang: Lang, ms: number): string => {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 60) return lang === "ru" ? `${minutes} мин` : `${minutes} min`
  const hours = Math.round(minutes / 60)
  return lang === "ru" ? `${hours} ч` : `${hours} h`
}

export function scheduledPage(lang: Lang, view: ScheduledView, shell: ShellView): string {
  const upcoming = view.status === "scheduled" && view.startAt > view.now
  return page(
    <Layout lang={lang} title={t(lang, "scheduledTitle")} shell={shell}>
      <h1>
        {t(lang, "scheduledTitle")} {view.label}
      </h1>
      <p class="muted">
        {t(lang, `sch_${view.status}` as Word)} · {view.hosts.join(", ")}
      </p>
      <p>
        {t(lang, "startsAt")} {formatWhen(view.startAt, view.tz)} <span class="tz">{view.tz}</span>
        {upcoming ? ` (${t(lang, "inHours")} ${untilOf(lang, view.startAt - view.now)})` : null}
        {view.windowEnd === null ? null : `, ${t(lang, "windowUntil")} ${formatClock(view.windowEnd, view.tz)}`}
      </p>
      {view.error === null ? null : <p class="error">{view.error}</p>}
      {view.status === "scheduled" ? (
        <form
          method="post"
          action={`/account/scheduled/${encodeURIComponent(view.id)}/cancel`}
          data-confirm={t(lang, "cancelScheduleConfirm")}
        >
          <button type="submit" class="secondary">
            {t(lang, "cancelSchedule")}
          </button>
        </form>
      ) : null}
      {view.runHref === null ? null : (
        <p>
          <a href={view.runHref}>{t(lang, "run")}</a>
        </p>
      )}
    </Layout>,
  )
}
