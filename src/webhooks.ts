// Извещение об исходе прогона (slo.finish-webhook): подписанный POST на закрытие прогона — адресу счёта и подпискам
// (src/notifications.ts) одной очередью.
//
// Событие ничего не теряет без записи в момент закрытия: его признак — сама строка закрытого прогона, а id
// доставки выводится из id прогона. Cron вставляет недостающие строки, повтор вставки ничего не меняет.
import {
  asc,
  and,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  notInArray,
  sql,
} from "drizzle-orm"
import type { Webhook, WebhookDelivery } from "../shared/api"
import { failedConditions, runVerdict, type VerdictFile } from "../shared/analysis/verdict-file"
import {
  ACTIVE_RUN_STATUSES,
  chargedRun,
  dbOf,
  notifications,
  rowFields,
  runs,
  webhookDeliveries,
  webhooks,
  type Db,
  scheduledRuns,
  suiteRuns,
  suites,
} from "./db"
import { heldTargetRps } from "../shared/analysis/staircase"
import type { NotificationInput } from "../shared/requests"
import { HttpError, randomToken } from "./http"
import {
  addNotification,
  dropPendingOf,
  enqueueNotifications,
  enqueueSuiteNotifications,
  MAX_FAILURES,
  messageOf,
  type Notice,
  notificationOf,
  type NotificationRow,
  numbersOf,
} from "./notifications"
import { originsOf, type Origins } from "./origins"
import { addressesOf } from "./proof"
import { isPrivateAddress, isPrivateOrLocalHostname } from "./rules"
import { findRun, specOf } from "./runs"
import { summaryOfRun } from "./summary-store"

const SCHEMA = "capacitylab.webhook/1"
/** Паузы между попытками; после последней доставка — `failed`. */
const RETRY_AFTER_MS = [1, 5, 30, 120, 360].map((minutes) => minutes * 60_000)
const ANSWER_TIMEOUT_MS = 10_000
const SEND_BATCH = 10
/** Срок, на который попытка закрепляет строку: параллельный тик не отправит её второй раз, даже последнюю в очереди. */
const LEASE_MS = 2 * SEND_BATCH * ANSWER_TIMEOUT_MS
/** Закрытый раньше прогон уже не извещается; журнал живёт дольше, иначе событие ушло бы снова. */
const EVENT_WINDOW_MS = 7 * 24 * 60 * 60_000
const KEEP_MS = 30 * 24 * 60 * 60_000
export const JOURNAL_LIMIT = 50
const MAX_FAILED_CONDITIONS = 8
const GONE = 410
/** Прогон, которого не было: его id в проверочном извещении. */
const TEST_RUN = "run_test"

type DeliveryRow = typeof webhookDeliveries.$inferSelect
type WebhookRow = typeof webhooks.$inferSelect
type SendError = "timeout" | "network" | "private_address" | "unresolved" | "disabled"

const invalidUrl = (message: string) => new HttpError(400, "invalid_webhook_url", message)

/** Адрес извещений: https, без учётных данных, не внутреннее имя. Адрес за именем проверяет каждая отправка. */
export function webhookUrl(input: string): string {
  const url = URL.canParse(input) ? new URL(input) : undefined
  if (url?.protocol !== "https:") throw invalidUrl("The webhook address must be an https:// URL.")
  if (url.username !== "" || url.password !== "")
    throw invalidUrl("The webhook address must not carry a user name or password.")
  if (isPrivateOrLocalHostname(url.hostname))
    throw invalidUrl("The webhook address must be public: private and local hosts are not allowed.")
  url.hash = ""
  return url.href
}

const hmacHex = async (secret: string, text: string) => {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Секрет подписи выводится из id адреса и в базе не лежит: её утечка не даёт подделать извещение. */
const signingSecret = async (env: Pick<Env, "AUTH_SECRET">, id: string) =>
  `whsec_${await hmacHex(env.AUTH_SECRET, `${SCHEMA}:${id}`)}`

export const presentDelivery = (row: DeliveryRow): WebhookDelivery => ({
  id: row.id,
  run_id: row.runId ?? TEST_RUN,
  status: row.status,
  attempts: row.attempts,
  last_status: row.lastStatus,
  last_error: row.lastError,
  last_attempt_at: row.lastAttemptAt === null ? null : new Date(row.lastAttemptAt).toISOString(),
  next_attempt_at: row.status === "pending" ? new Date(row.nextAttemptAt).toISOString() : null,
  created_at: new Date(row.createdAt).toISOString(),
})

const presentWebhook = (row: WebhookRow): Webhook => ({
  url: row.url,
  created_at: new Date(row.createdAt).toISOString(),
  disabled_at: row.disabledAt === null ? null : new Date(row.disabledAt).toISOString(),
})

const webhookOf = (db: Db, keyId: string) => db.select().from(webhooks).where(eq(webhooks.keyId, keyId)).get()

/** Адрес счёта и последние доставки. */
export async function webhookState(db: Db, keyId: string) {
  const [webhook, deliveries] = await Promise.all([
    webhookOf(db, keyId),
    db
      .select()
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.keyId, keyId), isNull(webhookDeliveries.notificationId)))
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(JOURNAL_LIMIT),
  ])
  return {
    webhook: webhook === undefined ? null : presentWebhook(webhook),
    deliveries: deliveries.map(presentDelivery),
  }
}

/** Задать адрес: секрет новый и показывается только в этом ответе. */
export async function setWebhook(env: Env, db: Db, keyId: string, input: string, now: number) {
  const value = { id: randomToken(12), url: webhookUrl(input), createdAt: now, disabledAt: null }
  // Прогоны, закрытые до замены, ещё относятся к прежней строке: новая считает только с этого момента.
  await enqueueFinished(db, now)
  await db
    .insert(webhooks)
    .values({ keyId, ...value })
    .onConflictDoUpdate({ target: webhooks.keyId, set: value })
  return { ...presentWebhook({ keyId, ...value }), secret: await signingSecret(env, value.id) }
}

/** Убрать адрес: недоставленное больше не отправляется, журнал остаётся. */
export async function removeWebhook(db: Db, keyId: string): Promise<boolean> {
  const [removed] = await db.batch([
    db.delete(webhooks).where(eq(webhooks.keyId, keyId)).returning({ id: webhooks.id }),
    dropPending(db, keyId),
  ])
  return removed.length > 0
}

const dropPending = (db: Db, keyId: string) =>
  db
    .update(webhookDeliveries)
    .set({ status: "failed", lastError: "disabled" satisfies SendError })
    .where(
      and(
        eq(webhookDeliveries.keyId, keyId),
        isNull(webhookDeliveries.notificationId),
        eq(webhookDeliveries.status, "pending"),
      ),
    )

/** Проверочное извещение: одна попытка сразу, без повторов. */
export async function testWebhook(env: Env, db: Db, fetcher: typeof fetch, keyId: string, now: number) {
  const webhook = await webhookOf(db, keyId)
  if (webhook === undefined)
    throw new HttpError(404, "no_webhook", "No webhook is set: capacitylab-load webhook set <https URL>.")
  return tryNow(env, db, fetcher, { keyId, notificationId: null }, now)
}

async function tryNow(
  env: Env,
  db: Db,
  fetcher: typeof fetch,
  to: Pick<DeliveryRow, "keyId" | "notificationId">,
  now: number,
) {
  const [row] = await db
    .insert(webhookDeliveries)
    .values({
      id: `dlv_test_${randomToken(9)}`,
      ...to,
      runId: null,
      event: to.notificationId === null ? null : "pass",
      status: "pending",
      attempts: 0,
      nextAttemptAt: now + LEASE_MS,
      createdAt: now,
    })
    .returning()
  return presentDelivery(await attempt(env, db, fetcher, row!, now))
}

/** Подписка: у `webhook` — свой секрет подписи, показанный один раз. */
export async function subscribe(
  env: Env,
  db: Db,
  fetcher: typeof fetch,
  keyId: string,
  input: NotificationInput,
  now: number,
) {
  if (input.kind === "email")
    throw new HttpError(
      400,
      "email_not_available",
      "Email notices are not available yet: use webhook, slack, teams or discord.",
    )
  if (input.url === undefined) throw new HttpError(400, "invalid_notification", "A notification needs its url.")
  const { row, shown } = await addNotification(db, fetcher, keyId, input, webhookUrl(input.url), now)
  return { ...shown, ...(row.kind === "webhook" ? { secret: await signingSecret(env, row.id) } : {}) }
}

export async function testNotification(
  env: Env,
  db: Db,
  fetcher: typeof fetch,
  keyId: string,
  id: string,
  now: number,
) {
  if ((await notificationOf(db, keyId, id)) === undefined)
    throw new HttpError(404, "notification_not_found", "No such notification: see capacitylab-load notify list.")
  return tryNow(env, db, fetcher, { keyId, notificationId: id }, now)
}

/** Недостающие доставки закрытых прогонов тех счетов, у которых есть живой адрес. */
async function enqueueFinished(db: Db, now: number): Promise<void> {
  const row = {
    id: sql<string>`'dlv_' || ${runs.id}`,
    keyId: sql<string>`${runs.keyId}`,
    runId: sql<string>`${runs.id}`,
    suiteId: sql<null>`NULL`,
    notificationId: sql<null>`NULL`,
    event: sql<null>`NULL`,
    status: "pending" as const,
    attempts: 0,
    nextAttemptAt: now,
    createdAt: now,
  }
  await db
    .insert(webhookDeliveries)
    .select(
      db
        .select(rowFields(webhookDeliveries, row))
        .from(runs)
        .where(
          and(
            notInArray(runs.status, [...ACTIVE_RUN_STATUSES]),
            chargedRun,
            // Свой прогон человек только что отправил сам.
            isNull(runs.source),
            isNotNull(runs.finishedAt),
            gt(runs.finishedAt, now - EVENT_WINDOW_MS),
            exists(
              db
                .select({ id: webhooks.id })
                .from(webhooks)
                .where(
                  and(
                    eq(webhooks.keyId, runs.keyId),
                    isNull(webhooks.disabledAt),
                    gte(runs.finishedAt, webhooks.createdAt),
                  ),
                ),
            ),
            notExists(
              db
                .select({ id: webhookDeliveries.id })
                .from(webhookDeliveries)
                .where(and(eq(webhookDeliveries.runId, runs.id), isNull(webhookDeliveries.notificationId))),
            ),
          ),
        ),
    )
    .onConflictDoNothing()
}

/** Шаг cron: поставить новые события и отправить те, чьё время пришло. Ответ — сколько попыток сделано. */
export async function deliverWebhooks(env: Env, fetcher: typeof fetch, now: number): Promise<number> {
  const db = dbOf(env.DB)
  await enqueueFinished(db, now)
  await enqueueNotifications(db, now, EVENT_WINDOW_MS)
  await enqueueSuiteNotifications(db, now, EVENT_WINDOW_MS)
  await db
    .delete(webhookDeliveries)
    .where(and(lt(webhookDeliveries.createdAt, now - KEEP_MS), notInArray(webhookDeliveries.status, ["pending"])))
  const due = and(eq(webhookDeliveries.status, "pending"), lte(webhookDeliveries.nextAttemptAt, now))
  const taken = await db
    .update(webhookDeliveries)
    .set({ nextAttemptAt: now + LEASE_MS })
    .where(
      and(
        due,
        inArray(
          webhookDeliveries.id,
          db
            .select({ id: webhookDeliveries.id })
            .from(webhookDeliveries)
            .where(due)
            .orderBy(webhookDeliveries.nextAttemptAt)
            .limit(SEND_BATCH),
        ),
      ),
    )
    .returning()
  // Извещения одному адресу — по очереди: после ответа 410 следующее уже не уходит.
  await Promise.all(
    [...Map.groupBy(taken, (row) => row.notificationId ?? row.keyId).values()].map(async (rows) => {
      for (const row of rows) await attempt(env, db, fetcher, row, now)
    }),
  )
  return taken.length
}

/** Самое точное событие исхода. */
function eventOf(sloStopped: boolean, verdict: VerdictFile) {
  if (sloStopped && verdict.outcome === "fail") return "run.slo_stopped"
  const trusted = verdict.outcome === "pass" || verdict.outcome === "fail" || verdict.reason === "stopped"
  return trusted ? "run.finished" : "run.unreliable"
}

/** Набор в извещении: имя, код и исходы прогонов. */
async function suiteNoticeOf(db: Db, id: string): Promise<Partial<Notice> | undefined> {
  const suite = await db.select().from(suites).where(eq(suites.id, id)).get()
  if (suite === undefined) return undefined
  const rows = await db
    .select({ name: suiteRuns.name, outcome: suiteRuns.outcome, runId: scheduledRuns.runId })
    .from(suiteRuns)
    .leftJoin(scheduledRuns, eq(scheduledRuns.id, suiteRuns.scheduleId))
    .where(eq(suiteRuns.suiteId, id))
    .orderBy(asc(suiteRuns.position))
  return {
    suite_id: id,
    name: suite.name,
    exit_code: suite.exitCode ?? 1,
    suite_runs: rows.map(({ name, outcome, runId }) => ({
      name,
      outcome: outcome ?? "cancelled",
      ...(runId === null ? {} : { run_id: runId }),
    })),
  }
}

/** Извещение без текстов ошибок цели: только исход, код, имена условий и числа. */
async function noticeOf(
  env: Env,
  db: Db,
  origins: Origins,
  row: DeliveryRow,
  now: number,
): Promise<Notice | undefined> {
  const head = { schema: SCHEMA, delivery_id: row.id, sent_at: new Date(now).toISOString() }
  if (row.suiteId !== null) {
    const suite = await suiteNoticeOf(db, row.suiteId)
    return suite === undefined ? undefined : { ...head, event: "suite.finished", ...suite }
  }
  if (row.runId === null)
    return {
      ...head,
      event: "run.finished",
      test: true,
      run_id: TEST_RUN,
      outcome: "pass",
      exit_code: 0,
      failed_conditions: [],
    }
  const run = await findRun(db, row.runId)
  if (run === null) return undefined
  const spec = specOf(run)
  const about = {
    run_url: `${origins.app}/account/runs/${run.id}`,
    ...((run.name ?? run.title) === null ? {} : { name: (run.name ?? run.title)! }),
  }
  if (row.event === "started") return { ...head, event: "run.started", run_id: run.id, ...about }
  const summary = await summaryOfRun(env.REPORTS, run)
  const conditions = spec.stop_conditions?.conditions
  const verdict = runVerdict({ id: run.id, status: run.status, summary, error: run.error }, conditions, spec.apdex)
  return {
    ...head,
    event: eventOf(summary?.slo_stop !== undefined, verdict),
    run_id: run.id,
    outcome: verdict.outcome,
    exit_code: verdict.exit_code,
    failed_conditions: failedConditions(verdict).slice(0, MAX_FAILED_CONDITIONS),
    ...(spec.private_reports ? {} : { report_url: `${origins.app}/reports/${run.id}` }),
    ...(row.notificationId === null
      ? {}
      : {
          ...about,
          ...numbersOf(
            summary,
            summary === null ? undefined : heldTargetRps(summary, conditions),
            new Map(
              (spec.operations ?? []).flatMap(({ id, name }) => (name === undefined ? [] : [[id, name] as const])),
            ),
          ),
        }),
  }
}

type Answer = { readonly status: number } | { readonly error: SendError }

/** Одна отправка: имя разрешается заново каждый раз, перенаправление — ответ получателя, а не новый адрес. */
async function post(
  fetcher: typeof fetch,
  url: string,
  secret: string | undefined,
  { type, body }: { type: string; body: string },
  now: number,
): Promise<Answer> {
  const { hostname } = new URL(url)
  const addresses = await addressesOf(fetcher, hostname)
  if (addresses.length === 0) return { error: "unresolved" }
  if (isPrivateOrLocalHostname(hostname) || addresses.some(isPrivateAddress)) return { error: "private_address" }
  const t = Math.floor(now / 1000)
  try {
    const response = await fetcher(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": type,
        "user-agent": "capacitylab-webhook/1 (+https://capacitylab.dev)",
        // Чату подпись не нужна: он её не проверяет.
        ...(secret === undefined
          ? {}
          : { "CapacityLab-Signature": `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}` }),
      },
      body,
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    })
    // Код уже получен: обрыв ненужного тела не делает из 410 сбой сети с повтором.
    await response.body?.cancel().catch(() => undefined)
    return { status: response.status }
  } catch (error) {
    return { error: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network" }
  }
}

/** Проверочная доставка: ни прогона, ни набора. */
const isTest = (row: DeliveryRow) => row.runId === null && row.suiteId === null

/** 4xx — отказ получателя, повтор его не изменит; 408 и 429 — просьба прийти позже. */
const refusedForGood = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429

/** Попытка доставки и запись её итога; `row` уже закреплена за этим вызовом. */
async function attempt(env: Env, db: Db, fetcher: typeof fetch, row: DeliveryRow, now: number): Promise<DeliveryRow> {
  const subscription = row.notificationId === null ? undefined : await notificationOf(db, row.keyId, row.notificationId)
  const target = row.notificationId === null ? await webhookOf(db, row.keyId) : subscription
  const notice = await noticeOf(env, db, originsOf(env), row, now)
  const answer: Answer =
    target === undefined || target.disabledAt !== null || notice === undefined
      ? { error: "disabled" }
      : await post(
          fetcher,
          target.url,
          subscription === undefined || subscription.kind === "webhook"
            ? await signingSecret(env, target.id)
            : undefined,
          subscription === undefined
            ? { type: "application/json", body: JSON.stringify(notice) }
            : messageOf(subscription, notice, row.event ?? ""),
          now,
        )
  const status = "status" in answer ? answer.status : null
  const delivered = status !== null && status >= 200 && status < 300
  const final =
    status === GONE ||
    isTest(row) ||
    ("error" in answer && answer.error === "disabled") ||
    (subscription !== undefined && status !== null && refusedForGood(status))
  const pause = final ? undefined : RETRY_AFTER_MS[row.attempts]
  const [saved] = await db
    .update(webhookDeliveries)
    .set({
      status: delivered ? "delivered" : pause === undefined ? "failed" : "pending",
      attempts: row.attempts + 1,
      nextAttemptAt: now + (pause ?? 0),
      lastStatus: status,
      lastError: "error" in answer ? answer.error : null,
      lastAttemptAt: now,
    })
    .where(eq(webhookDeliveries.id, row.id))
    .returning()
  if (subscription !== undefined && subscription.disabledAt === null) {
    // Проверка подписку не судит: её зовут и для ещё не готового приёмника.
    if (!isTest(row)) await countFailure(db, subscription, delivered, status === GONE, now)
    return saved ?? row
  }
  if (status === GONE && target !== undefined)
    await db.batch([
      db
        .update(webhooks)
        .set({ disabledAt: now })
        .where(and(eq(webhooks.keyId, row.keyId), eq(webhooks.id, target.id))),
      dropPending(db, row.keyId),
    ])
  return saved ?? row
}

/** Подряд неудачные попытки подписки; на двадцатой или при 410 она выключается, и очередь её пустеет. */
async function countFailure(db: Db, { id }: NotificationRow, delivered: boolean, gone: boolean, now: number) {
  const [counted] = await db
    .update(notifications)
    .set({ failures: delivered ? 0 : sql`${notifications.failures} + 1` })
    .where(eq(notifications.id, id))
    .returning({ failures: notifications.failures })
  if (!gone && (counted?.failures ?? 0) < MAX_FAILURES) return
  await db.batch([
    db.update(notifications).set({ disabledAt: now }).where(eq(notifications.id, id)),
    dropPendingOf(db, id),
  ])
}
