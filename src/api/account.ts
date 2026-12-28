// Кабинет ключа и обращения агента (группы account и feedback в shared/api.ts).
import { HttpApiBuilder } from "effect/http-api"
import { presentSchedule } from "../schedules"
import { and, desc, eq, inArray } from "drizzle-orm"
import { chargedRun, isActiveRun, feedback, ledger, runs, scheduledRuns } from "../db"
import { presentFeedback } from "../feedback"
import { HttpError, randomToken } from "../http"
import { presentProof } from "../proof"
import { DEFAULT_MAX_CONCURRENT_RUNS, hardLimitsOf, regionAccess, rpsCeilingOf } from "../rules"
import { staticEgressOf, staticEgressRegionsOf } from "../static-egress"
import { engineOf } from "../engine-choice"
import { presentTargetLimit, targetLimitsOf } from "../target-limits"
import { Api } from "../../shared/api"
import { balanceOf, presentListedRun } from "../runs"
import { baselinesOf } from "../comparison"
import { clearWindows, isOpen, parseWindows, presentWindows, setWindows, windowHost, windowsOf } from "../windows"
import { notificationsOf, removeNotification } from "../notifications"
import { removeWebhook, setWebhook, subscribe, testNotification, testWebhook, webhookState } from "../webhooks"
import { NotificationInput, WebhookInput } from "../../shared/requests"
import { readJson, SubmitFeedback, WindowInput } from "../schema"
import { keyCan, ownRun, runWithKey } from "./context"
import { presentAccessKey, presentRunLimits, presentFlags } from "./keys"

/** Сколько последних прогонов, строк журнала и обращений показывают /me и /feedback. */
const ACCOUNT_LIST_LIMIT = 50
/** Сколько ближайших расписаний показывает /me. */
const ACCOUNT_SCHEDULES_LIMIT = 20
/** Предел тела обращения агента, байт. */
const FEEDBACK_MAX_BYTES = 16_384

export const AccountLive = HttpApiBuilder.group(Api, "account", (handlers) =>
  handlers
    .handle("me", () =>
      runWithKey(async ({ env, db, origins, now }, key) => {
        // Без runs:read прогоны, расписания и базы не видны: ключ без права читать их не узнает и через /me.
        const seesRuns = keyCan(key, "runs:read")
        const [runRows, ledgerRows] = await Promise.all([
          db
            .select()
            .from(runs)
            .where(and(eq(runs.keyId, key.id), chargedRun))
            .orderBy(desc(runs.createdAt))
            .limit(ACCOUNT_LIST_LIMIT),
          db
            .select({
              amount: ledger.amount,
              kind: ledger.kind,
              ref: ledger.ref,
              note: ledger.note,
              runId: ledger.runId,
              createdAt: ledger.createdAt,
            })
            .from(ledger)
            .where(eq(ledger.keyId, key.id))
            .orderBy(desc(ledger.id))
            .limit(ACCOUNT_LIST_LIMIT),
        ])
        const hard = hardLimitsOf(env)
        const engine = engineOf(env, key)
        const targetLimits = await targetLimitsOf(db, key.id)
        const activeRows = runRows.filter((run) => isActiveRun(run.status))
        const maxConcurrentRuns = key.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS
        return {
          key_id: key.id,
          label: key.label,
          balance: await balanceOf(db, key.id),
          allowed_hosts: key.allowedHosts,
          host_proof: presentProof(key.id),
          max_rps: key.maxRps,
          single_run_max_rps: Math.min(key.maxRps, rpsCeilingOf(hard, engine), key.keyLimits?.maxRps ?? Infinity),
          max_duration_s: Math.min(key.maxDurationS, hard.maxDurationS),
          max_concurrent_runs: maxConcurrentRuns,
          ...presentFlags(key),
          // Ключ со static_egress идёт только из этих регионов; без региона в запросе — из первого.
          ...(key.staticEgress === true
            ? { static_egress_regions: staticEgressRegionsOf(env), static_egress_addresses: staticEgressOf(env) }
            : {}),
          ...(engine === "blood" ? { engine: "blood" as const } : {}),
          ...(targetLimits.length === 0 ? {} : { target_limits: targetLimits.map(presentTargetLimit) }),
          region_access: regionAccess(env, key),
          ...presentRunLimits(key),
          active_runs: activeRows.length,
          active_rps: activeRows.reduce((sum, run) => sum + run.rps, 0),
          baselines: seesRuns ? await baselinesOf(db, key.id) : [],
          windows: await windowsOf(db, key.id, now),
          runs: seesRuns ? runRows.map((run) => presentListedRun(run, origins)) : [],
          schedules: !seesRuns
            ? []
            : (
                await db
                  .select()
                  .from(scheduledRuns)
                  .where(
                    and(eq(scheduledRuns.keyId, key.id), inArray(scheduledRuns.status, ["scheduled", "launching"])),
                  )
                  .orderBy(scheduledRuns.startAt)
                  .limit(ACCOUNT_SCHEDULES_LIMIT)
              ).map((row) => presentSchedule(row, origins)),
          access_key: presentAccessKey(key.access, now, key.keyLimits ?? null),
          ledger: ledgerRows.map((entry) => ({
            amount: entry.amount,
            kind: entry.kind,
            ref: entry.ref,
            note: entry.note,
            run_id: entry.runId,
            created_at: new Date(entry.createdAt).toISOString(),
          })),
        }
      }),
    )
    .handleRaw("setWindows", ({ params }) =>
      runWithKey(async ({ request, db, now }, key) => {
        const host = windowHost(params.host)
        const windows = parseWindows(await readJson(request, WindowInput))
        await setWindows(db, key.id, host, windows, now)
        return { host, ...presentWindows(windows), open_now: isOpen(windows, now) }
      }),
    )
    .handle("clearWindows", ({ params }) =>
      runWithKey(async ({ request, db }, key) => {
        const host = windowHost(params.host)
        return { host, removed: await clearWindows(db, key.id, host) }
      }),
    )
    .handle("getWebhook", () => runWithKey(({ db }, key) => webhookState(db, key.id)))
    .handleRaw("setWebhook", () =>
      runWithKey(async ({ request, env, db, now }, key) =>
        setWebhook(env, db, key.id, (await readJson(request, WebhookInput)).url, now),
      ),
    )
    .handle("removeWebhook", () => runWithKey(async ({ db }, key) => ({ removed: await removeWebhook(db, key.id) })))
    .handle("notifications", () =>
      runWithKey(async ({ db }, key) => ({ notifications: await notificationsOf(db, key.id) })),
    )
    .handleRaw("addNotification", () =>
      runWithKey(async ({ request, env, db, fetcher, now }, key) =>
        subscribe(env, db, fetcher, key.id, await readJson(request, NotificationInput), now),
      ),
    )
    .handle("removeNotification", ({ params }) =>
      runWithKey(async ({ db }, key) => ({
        id: params.id,
        removed: await removeNotification(db, key.id, params.id),
      })),
    )
    .handle("testNotification", ({ params }) =>
      runWithKey(({ env, db, fetcher, now }, key) => testNotification(env, db, fetcher, key.id, params.id, now)),
    )
    .handle("testWebhook", () =>
      runWithKey(({ env, db, fetcher, now }, key) => testWebhook(env, db, fetcher, key.id, now)),
    ),
)

// Обращения агента: что пошло не так. id (fb_...) потом показывает статус и ответ оператора.
export const FeedbackLive = HttpApiBuilder.group(Api, "feedback", (handlers) =>
  handlers
    .handleRaw("send", () =>
      runWithKey(async ({ request, db, origins, now }, key) => {
        const input = await readJson(request, SubmitFeedback, { maxBytes: FEEDBACK_MAX_BYTES })
        if (input.run_id !== undefined) await ownRun(db, key, input.run_id)
        const [row] = await db
          .insert(feedback)
          .values({
            id: `fb_${randomToken(8)}`,
            keyId: key.id,
            runId: input.run_id ?? null,
            source: "agent",
            message: input.message,
            status: "open",
            createdAt: now,
            updatedAt: now,
          })
          .returning()
        return presentFeedback(row!, origins)
      }),
    )
    .handle("list", () =>
      runWithKey(async ({ request, db, origins }, key) => {
        const rows = await db
          .select()
          .from(feedback)
          .where(eq(feedback.keyId, key.id))
          .orderBy(desc(feedback.createdAt))
          .limit(ACCOUNT_LIST_LIMIT)
        return { feedback: rows.map((row) => presentFeedback(row, origins)) }
      }),
    )
    .handle("get", ({ params }) =>
      runWithKey(async ({ request, db, origins }, key) => {
        const [row] = await db
          .select()
          .from(feedback)
          .where(and(eq(feedback.id, params.id), eq(feedback.keyId, key.id)))
          .limit(1)
        if (row === undefined) throw new HttpError(404, "feedback_not_found", "This key has no such feedback.")
        return presentFeedback(row, origins)
      }),
    ),
)
