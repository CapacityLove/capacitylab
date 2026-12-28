// Подписки на извещения о прогонах (report.notifications): до 20 на счёт, с отбором и готовым сообщением для чата.
// Очередь, повторы, подпись и запрет адресов — общие с адресом счёта (src/webhooks.ts).
import { and, asc, count, eq, sql } from "drizzle-orm"
import type { Notification, RunNotification } from "../shared/api"
import { MAX_NOTIFICATIONS, NOTIFICATION_EVENTS, type NotificationInput } from "../shared/requests"
import type { Summary } from "./schema"
import { notifications, webhookDeliveries, webhooks, type Db } from "./db"
import { HttpError, randomToken } from "./http"
import { addressesOf } from "./proof"
import { isPrivateAddress } from "./rules"

export type NotificationRow = typeof notifications.$inferSelect
/** Адрес счёта в списке подписок: им управляет `/me/webhook`. */
export const ACCOUNT_WEBHOOK = "webhook"
const DEFAULT_EVENTS = ["fail", "not_delivered", "aborted"]
/** Неудачных попыток подряд, после которых подписка выключается. */
export const MAX_FAILURES = 20
const WORST_STEPS = 3

const listOf = (json: string) => JSON.parse(json) as string[]

const place = (raw: string) => {
  const url = new URL(raw)
  return { host: url.host, ends_with: raw.slice(-4) }
}

const present = (row: NotificationRow): Notification => ({
  id: row.id,
  kind: row.kind,
  ...place(row.url),
  events: listOf(row.events),
  tags: listOf(row.tags),
  hosts: listOf(row.hosts),
  ...(row.template === null ? {} : { template: row.template }),
  created_at: new Date(row.createdAt).toISOString(),
  disabled_at: row.disabledAt === null ? null : new Date(row.disabledAt).toISOString(),
})

export async function notificationsOf(db: Db, keyId: string): Promise<Notification[]> {
  const [own, rows] = await Promise.all([
    db.select().from(webhooks).where(eq(webhooks.keyId, keyId)).get(),
    db.select().from(notifications).where(eq(notifications.keyId, keyId)).orderBy(asc(notifications.createdAt)),
  ])
  const account: Notification[] =
    own === undefined
      ? []
      : [
          {
            id: ACCOUNT_WEBHOOK,
            kind: "webhook",
            ...place(own.url),
            events: NOTIFICATION_EVENTS.filter((event) => event !== "started"),
            tags: [],
            hosts: [],
            created_at: new Date(own.createdAt).toISOString(),
            disabled_at: own.disabledAt === null ? null : new Date(own.disabledAt).toISOString(),
          },
        ]
  return [...account, ...rows.map(present)]
}

export const notificationOf = (db: Db, keyId: string, id: string) =>
  db
    .select()
    .from(notifications)
    .where(and(eq(notifications.keyId, keyId), eq(notifications.id, id)))
    .get()

/** `url` уже прошёл правила адреса; имя за ним проверяется здесь и заново при каждой отправке. */
export async function addNotification(
  db: Db,
  fetcher: typeof fetch,
  keyId: string,
  input: NotificationInput,
  url: string,
  now: number,
): Promise<{ row: NotificationRow; shown: Notification }> {
  const refused = (message: string) => new HttpError(400, "invalid_notification", message)
  if (input.to !== undefined) throw refused("`to` goes with kind email.")
  if (input.template !== undefined && input.kind !== "webhook") throw refused("`template` goes with kind webhook.")
  const issue = input.template === undefined ? undefined : templateIssue(input.template)
  if (issue !== undefined) throw refused(issue)
  const addresses = await addressesOf(fetcher, new URL(url).hostname)
  if (addresses.length === 0) throw refused("The host of the address does not resolve.")
  if (addresses.some(isPrivateAddress)) throw refused("The host of the address resolves to a private network.")
  const row: NotificationRow = {
    id: `ntf_${randomToken(9)}`,
    keyId,
    kind: input.kind as NotificationRow["kind"],
    url,
    events: JSON.stringify([...new Set(input.events ?? DEFAULT_EVENTS)]),
    tags: JSON.stringify([...new Set(input.tags ?? [])]),
    hosts: JSON.stringify([...new Set((input.hosts ?? []).map((host) => host.toLowerCase()))]),
    template: input.template ?? null,
    failures: 0,
    createdAt: now,
    disabledAt: null,
  }
  const [{ total } = { total: 0 }] = await db
    .select({ total: count() })
    .from(notifications)
    .where(eq(notifications.keyId, keyId))
  if (total >= MAX_NOTIFICATIONS)
    throw new HttpError(409, "too_many_notifications", `An account has up to ${MAX_NOTIFICATIONS} notifications.`)
  await db.insert(notifications).values(row)
  return { row, shown: present(row) }
}

export async function removeNotification(db: Db, keyId: string, id: string): Promise<boolean> {
  const [removed] = await db.batch([
    db
      .delete(notifications)
      .where(and(eq(notifications.keyId, keyId), eq(notifications.id, id)))
      .returning({ id: notifications.id }),
    dropPendingOf(db, id),
  ])
  return removed.length > 0
}

export const dropPendingOf = (db: Db, id: string) =>
  db
    .update(webhookDeliveries)
    .set({ status: "failed", lastError: "disabled" })
    .where(and(eq(webhookDeliveries.notificationId, id), eq(webhookDeliveries.status, "pending")))

/**
 * Недостающие доставки подписок одним запросом: событие — сама строка прогона, поэтому закрытие по сроку и повтор
 * закрытия ничем не отличаются. Исход пишет `settleOutcomes` тем же тиком раньше.
 */
export const enqueueNotifications = (db: Db, now: number, windowMs: number) =>
  db.run(sql`
    INSERT INTO webhook_deliveries (id, key_id, run_id, notification_id, event, status, attempts, next_attempt_at, created_at)
    SELECT 'dlv_' || due.notification || '_' || due.run || '_' || due.event, due.key_id, due.run, due.notification, due.event,
      'pending', 0, ${now}, ${now}
    FROM (
      SELECT n.id AS notification, n.key_id, n.events, n.tags, n.hosts, r.id AS run,
        CASE
          WHEN e.value = 'started' THEN 'started'
          WHEN r.status <> 'done' OR r.outcome = 'not_run' THEN 'aborted'
          WHEN r.outcome IN ('pass', 'fail') THEN r.outcome
          ELSE 'not_delivered'
        END AS event, e.value AS wanted
      FROM notifications n
      JOIN runs r ON r.key_id = n.key_id AND r.created_at > ${now - 2 * windowMs}
      JOIN json_each(n.events) e
      WHERE n.disabled_at IS NULL AND r.charged_at IS NOT NULL AND r.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM suite_runs m WHERE m.schedule_id = substr(r.idempotency_key, 10)) AND r.source IS NULL
        AND CASE WHEN e.value = 'started'
          THEN r.t0_ms IS NOT NULL AND r.t0_ms <= ${now} AND r.t0_ms >= n.created_at AND r.t0_ms > ${now - windowMs}
          ELSE r.outcome IS NOT NULL AND r.finished_at >= n.created_at AND r.finished_at > ${now - windowMs} END
    ) due
    WHERE due.event = due.wanted
      AND NOT EXISTS (
        SELECT 1 FROM json_each(due.tags) t
        WHERE NOT EXISTS (SELECT 1 FROM run_tags WHERE run_tags.run_id = due.run AND run_tags.tag = t.value))
      AND (json_array_length(due.hosts) = 0 OR EXISTS (
        SELECT 1 FROM run_targets o JOIN json_each(due.hosts) h
        WHERE o.run_id = due.run AND (o.origin || ':' LIKE '%://' || h.value || ':%')))
    ON CONFLICT DO NOTHING`)

/** Набор шлёт одно извещение на весь набор: событие — его код, отбор — по прогонам, хоть один из которых подошёл. */
export const enqueueSuiteNotifications = (db: Db, now: number, windowMs: number) =>
  db.run(sql`
    INSERT INTO webhook_deliveries (id, key_id, suite_id, notification_id, event, status, attempts, next_attempt_at, created_at)
    SELECT 'dlv_' || due.notification || '_' || due.suite || '_' || due.event, due.key_id, due.suite, due.notification, due.event,
      'pending', 0, ${now}, ${now}
    FROM (
      SELECT n.id AS notification, n.key_id, n.events, n.tags, n.hosts, s.id AS suite,
        CASE s.exit_code WHEN 0 THEN 'pass' WHEN 3 THEN 'fail' WHEN 7 THEN 'not_delivered' WHEN 10 THEN 'not_delivered'
          ELSE 'aborted' END AS event
      FROM notifications n
      JOIN suites s ON s.key_id = n.key_id AND s.finished_at >= n.created_at AND s.finished_at > ${now - windowMs}
      WHERE n.disabled_at IS NULL
    ) due
    WHERE EXISTS (SELECT 1 FROM json_each(due.events) e WHERE e.value = due.event)
      AND ((json_array_length(due.tags) = 0 AND json_array_length(due.hosts) = 0) OR EXISTS (
        SELECT 1 FROM suite_runs m JOIN scheduled_runs c ON c.id = m.schedule_id
        WHERE m.suite_id = due.suite
          AND NOT EXISTS (
            SELECT 1 FROM json_each(due.tags) t
            WHERE NOT EXISTS (SELECT 1 FROM run_tags WHERE run_tags.run_id = c.run_id AND run_tags.tag = t.value))
          AND (json_array_length(due.hosts) = 0 OR EXISTS (
            SELECT 1 FROM run_targets o JOIN json_each(due.hosts) h
            WHERE o.run_id = c.run_id AND (o.origin || ':' LIKE '%://' || h.value || ':%')))))
    ON CONFLICT DO NOTHING`)

/** Извещения одного прогона для `GET /runs/:id`. */
export async function notificationsOfRun(db: Db, runId: string): Promise<RunNotification[]> {
  const rows = await db
    .select({ delivery: webhookDeliveries, kind: notifications.kind })
    .from(webhookDeliveries)
    .leftJoin(notifications, eq(notifications.id, webhookDeliveries.notificationId))
    .where(eq(webhookDeliveries.runId, runId))
    .orderBy(asc(webhookDeliveries.createdAt), asc(webhookDeliveries.id))
  return rows.map(({ delivery, kind }) => ({
    notification_id: delivery.notificationId ?? ACCOUNT_WEBHOOK,
    kind: kind ?? "webhook",
    event: delivery.event ?? "finished",
    status: delivery.status,
    attempts: delivery.attempts,
    last_status: delivery.lastStatus,
    last_error: delivery.lastError,
  }))
}

/** Что известно о прогоне для извещения; тело `capacitylab.webhook/1` и текст чата строятся из одного. */
export type Notice = Readonly<{
  schema: string
  delivery_id: string
  sent_at: string
  event: string
  test?: true
  /** Нет только у набора. */
  run_id?: string
  suite_id?: string
  suite_runs?: readonly { readonly name: string; readonly outcome: string; readonly run_id?: string }[]
  /** Ссылка на страницу со входом: публичной она прогон не делает. */
  run_url?: string
  report_url?: string
  name?: string
  outcome?: string
  exit_code?: number
  failed_conditions?: readonly string[]
  limit?: number
  p95_ms?: number
  failed_rate?: number
  worst_steps?: readonly { readonly step: string; readonly p95_ms: number; readonly failed_rate: number }[]
}>

/** Числа сводки для извещения; `held` — предел, который цель удержала. */
export function numbersOf(
  summary: Summary | null,
  held: number | undefined,
  names: ReadonlyMap<string, string>,
): Partial<Notice> {
  if (summary === null) return {}
  const failed = new Map((summary.failures ?? []).map((row) => [row.operation, row.failed]))
  const steps = (summary.operations ?? []).map((row) => ({
    step: names.get(row.operation) ?? row.operation,
    p95_ms: row.latency_ms.p95,
    failed_rate: row.requests > 0 ? (failed.get(row.operation) ?? 0) / row.requests : 0,
  }))
  return {
    ...(held === undefined ? {} : { limit: held }),
    p95_ms: summary.latency_ms.p95,
    failed_rate: summary.failed_rate,
    worst_steps: steps.sort((a, b) => b.failed_rate - a.failed_rate || b.p95_ms - a.p95_ms).slice(0, WORST_STEPS),
  }
}

const PLACE = /\{([a-z_0-9]+)\}/gu
const FIELDS = ["run_id", "run_url", "name", "event", "outcome", "limit", "p95_ms", "failed_rate"] as const

function templateIssue(template: string): string | undefined {
  const unknown = [...template.matchAll(PLACE)].find(([, name]) => !FIELDS.some((known) => known === name))
  return unknown === undefined
    ? undefined
    : `Unknown {${unknown[1]}} in the template. Known: ${FIELDS.map((name) => `{${name}}`).join(" ")}`
}

const isJson = (text: string) => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** Подстановка в JSON экранируется как часть строки: имя прогона не может дописать полей. */
function filled(template: string, notice: Notice): { type: string; body: string } {
  const json = isJson(template.replaceAll(PLACE, "0"))
  const body = template.replaceAll(PLACE, (_, name: (typeof FIELDS)[number]) => {
    const text = String(notice[name] ?? "")
    return json ? JSON.stringify(text).slice(1, -1) : text
  })
  return { type: json ? "application/json" : "text/plain; charset=utf-8", body }
}

const TITLES: Readonly<Record<string, string>> = {
  started: "started",
  pass: "passed",
  fail: "failed",
  not_delivered: "is not a verdict: the load was not delivered or measured",
  aborted: "was aborted",
}
const percent = (share: number) => `${(share * 100).toFixed(2)} %`
const millis = (value: number) => `${Math.round(value)} ms`

/** Строки сообщения чата без разметки: имена пишет клиент, их экранирует канал. */
function linesOf(notice: Notice, event: string): string[] {
  const { failed_conditions = [], worst_steps = [], p95_ms, failed_rate, limit } = notice
  const numbers = [
    ...(p95_ms === undefined ? [] : [`p95 ${millis(p95_ms)}`]),
    ...(failed_rate === undefined ? [] : [`errors ${percent(failed_rate)}`]),
    ...(limit === undefined ? [] : [`held ${limit} iterations/s`]),
  ]
  return [
    notice.suite_id === undefined
      ? `${notice.test === true ? "Test notice. " : ""}Run ${notice.name ?? notice.run_id?.slice(0, 8)} ${TITLES[event] ?? event}`
      : `Suite ${notice.name} ${TITLES[event] ?? event}`,
    ...(notice.suite_runs ?? []).map((run) => `${run.name}: ${run.outcome}`),
    ...(numbers.length === 0 ? [] : [numbers.join(", ")]),
    ...(failed_conditions.length === 0 ? [] : [`Not met: ${failed_conditions.join("; ")}`]),
    ...(event === "fail"
      ? worst_steps.map((row) => `${row.step}: p95 ${millis(row.p95_ms)}, errors ${percent(row.failed_rate)}`)
      : []),
  ]
}

/** Slack: `<`, `>` и `&` — разметка; `<!channel>` из имени прогона никого не позовёт. */
const slackText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
/** Markdown: знаки разметки и упоминания — буквами. */
const markdownText = (text: string) => text.replace(/[\\`*_~[\]()<>#|@]/gu, "\\$&")

/** Тело запроса подписки. */
export function messageOf(
  row: Pick<NotificationRow, "kind" | "template">,
  notice: Notice,
  event: string,
): { type: string; body: string } {
  if (row.kind === "webhook")
    return row.template === null
      ? { type: "application/json", body: JSON.stringify(notice) }
      : filled(row.template, notice)
  const [title = "", ...rest] = linesOf(notice, event)
  const url = notice.run_url
  const json = (value: unknown) => ({ type: "application/json", body: JSON.stringify(value) })
  if (row.kind === "slack")
    return json({
      text: [
        `*${slackText(title)}*`,
        ...rest.map(slackText),
        ...(url === undefined ? [] : [`<${url}|Open the run>`]),
      ].join("\n"),
    })
  if (row.kind === "discord")
    return json({
      content: [
        `**${markdownText(title)}**`,
        ...rest.map(markdownText),
        ...(url === undefined ? [] : [`[Open the run](${url})`]),
      ]
        .join("\n")
        .slice(0, 2000),
      allowed_mentions: { parse: [] },
    })
  return json({
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            { type: "TextBlock", text: markdownText(title), weight: "bolder", size: "medium", wrap: true },
            ...rest.map((line) => ({ type: "TextBlock", text: markdownText(line), wrap: true })),
          ],
          ...(url === undefined ? {} : { actions: [{ type: "Action.OpenUrl", title: "Open the run", url }] }),
        },
      },
    ],
  })
}
