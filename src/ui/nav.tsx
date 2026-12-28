// Каркас кабинета по холсту: левая панель (`Nav`) и путь до первого прогона (`Journey`).
import type { JourneyState, JourneyStep } from "../../shared/views/journey"
import { Icon } from "./icon"
import type { IconName } from "./icons"
import { t, type Lang, type Word } from "./i18n"

export type NavSection = "plans" | "search" | "schedule" | "keys" | null

export type RecentItem = {
  readonly href: string
  readonly label: string
  readonly status: "plan" | "starting" | "running" | "done" | "failed" | "stopped"
}

/** Всё, что каркас показывает вокруг страницы. */
export type ShellView = {
  readonly section: NavSection
  readonly open: boolean
  readonly scheduled: number
  readonly recent: ReadonlyArray<RecentItem>
  /** Курсор следующего чанка «Недавних» (`<createdAt>:<id>`), если в базе есть более старые прогоны. */
  readonly recentNext?: string | null
  /** Путь открытой страницы: её пункт в «Недавних» выделен. */
  readonly path?: string
  /** Почта, с которой человек вошёл. */
  readonly email: string
  readonly journey: ReadonlyArray<{ step: JourneyStep; state: JourneyState }> | null
  /** Тема из cookie `theme`; auto — как в системе. */
  readonly theme?: "light" | "dark" | "auto"
  /** Пояс клиента (cookie `tz`, иначе UTC): время на страницах и его подпись. */
  readonly tz?: string
}

export const STATUS_ICON: Record<RecentItem["status"], { name: IconName; color?: string }> = {
  plan: { name: "file-text" },
  starting: { name: "circle-dot", color: "var(--series-achieved)" },
  running: { name: "loader-circle", color: "var(--series-achieved)" },
  done: { name: "circle-check", color: "var(--success)" },
  failed: { name: "circle-x", color: "var(--destructive)" },
  stopped: { name: "circle", color: "var(--muted-foreground)" },
}

/** Буквы аватара — из почты. */
export const initialsOf = (email: string): string => email.slice(0, 2).toUpperCase()

function Item(props: {
  href: string
  icon: IconName
  color?: string
  label: string
  current?: boolean
  badge?: number
  recent?: boolean
}) {
  return (
    <a
      class={props.recent ? "nav-item nav-recent" : "nav-item"}
      href={props.href}
      aria-current={props.current ? "page" : undefined}
      title={props.label}
    >
      <Icon name={props.icon} color={props.color} />
      <span class="nav-label">{props.label}</span>
      {props.badge !== undefined && props.badge > 0 ? <span class="nav-badge">{String(props.badge)}</span> : null}
    </a>
  )
}

/** Строки «Недавних» в панели — используются и при SSR, и в чанках `GET /account/recent`. */
export function RecentItems(props: { items: ReadonlyArray<RecentItem>; current?: string | undefined }) {
  return (
    <>
      {props.items.map((item) => (
        <Item
          href={item.href}
          icon={STATUS_ICON[item.status].name}
          color={STATUS_ICON[item.status].color}
          label={item.label}
          current={item.href === props.current}
          recent
        />
      ))}
    </>
  )
}

export function Nav(props: { lang: Lang; shell: ShellView }) {
  const { lang, shell } = props
  return (
    <nav class={shell.open ? "side" : "side closed"} aria-label={t(lang, "navSections")}>
      <div class="side-head">
        <strong class="nav-label">CapacityLab</strong>
        <button
          type="button"
          class="icon-button"
          data-nav-toggle
          aria-label={t(lang, "navToggle")}
          aria-expanded={shell.open ? "true" : "false"}
        >
          <span class="when-open">
            <Icon name="panel-left-close" />
          </span>
          <span class="when-closed">
            <Icon name="panel-left-open" />
          </span>
        </button>
      </div>
      <Item href="/account/plans" icon="workflow" label={t(lang, "navPlans")} current={shell.section === "plans"} />
      <Item href="/account/runs" icon="search" label={t(lang, "navSearch")} current={shell.section === "search"} />
      <Item
        href="/account/schedule"
        icon="calendar-clock"
        label={t(lang, "navSchedule")}
        current={shell.section === "schedule"}
        badge={shell.scheduled}
      />
      <Item
        href="/account/settings?tab=connect"
        icon="key-round"
        label={t(lang, "navKeys")}
        current={shell.section === "keys"}
      />
      {shell.recent.length > 0 ? (
        <>
          <hr />
          <span class="nav-caption nav-label">{t(lang, "navRecent")}</span>
          <div class="nav-recent-list" data-recent-list data-recent-next={shell.recentNext ?? undefined}>
            <RecentItems items={shell.recent} current={shell.path} />
            {shell.recentNext ? <div class="nav-recent-sentinel" data-recent-sentinel aria-hidden="true" /> : null}
          </div>
        </>
      ) : null}
      <details class="account">
        <summary aria-label={t(lang, "navAccount")}>
          <span class="avatar" aria-hidden="true">
            {initialsOf(shell.email)}
          </span>
          <span class="account-text nav-label">
            <span>{shell.email}</span>
          </span>
          <span class="nav-label">
            <Icon name="chevrons-up-down" size={16} />
          </span>
        </summary>
        <div role="menu" class="menu">
          <a role="menuitem" href="/account/settings">
            <Icon name="settings" />
            {t(lang, "settings")}
          </a>
          <form method="post" action="/account/sign-out">
            <button type="submit" role="menuitem">
              <Icon name="log-out" />
              {t(lang, "signOut")}
            </button>
          </form>
        </div>
      </details>
    </nav>
  )
}

const JOURNEY_ICON: Record<JourneyState, { name: IconName; color?: string }> = {
  done: { name: "circle-check", color: "var(--success)" },
  current: { name: "circle-dot", color: "var(--warning)" },
  todo: { name: "circle" },
}

export function Journey(props: { lang: Lang; steps: ReadonlyArray<{ step: JourneyStep; state: JourneyState }> }) {
  return (
    <ol id="journey" class="journey" aria-label={t(props.lang, "journey")}>
      {props.steps.map(({ step, state }) => (
        <li class={state} aria-current={state === "current" ? "step" : undefined}>
          <Icon name={JOURNEY_ICON[state].name} color={JOURNEY_ICON[state].color} size={16} />
          <span>{t(props.lang, `j_${step}` as Word)}</span>
        </li>
      ))}
    </ol>
  )
}
