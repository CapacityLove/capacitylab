// Действия со счётом, общие для оператора (src/api/admin.ts) и кабинета (вкладка «Аккаунт»): закрытие и
// удаление. Ключи доступа и остановка их работы — access-keys.ts.
import { and, asc, eq, inArray, isNotNull, isNull, notExists, or, type SQLWrapper } from "drizzle-orm"
import {
  ACTIVE_RUN_STATUSES,
  agentJobs,
  baselines,
  cliLogins,
  dbOf,
  feedback,
  isActiveRun,
  keys,
  runMarks,
  runServerMetrics,
  runParts,
  runShares,
  runs,
  scheduledRuns,
  suiteRuns,
  suites,
  testWindows,
  notifications,
  webhookDeliveries,
  webhooks,
  type Db,
  localUploads,
} from "../db"
import { factDeletesOf } from "../run-facts"
import type { Launcher } from "../fly"
import type { ModelPort } from "../credits"
import { cancelInModel } from "../schedules"
import { HttpError } from "../http"
import { RELEASE_BATCH, releaseRun, reportKey } from "../runs"
import { capturesPrefixOf } from "../capture-store"
import { debugPrefixOf } from "../debug-store"
import { runLogsPrefixOf } from "../journal-store"
import { deleteObjects, deletePrefix, linkedSummaries, summaryKeysOf, summaryPrefixesOf } from "../summary-store"
import { KeyId } from "../../shared/credits"
import { quiet } from "../sign-in/quiet"
import { askDeletion, deleteAskedUser } from "../sign-in/users"
import { newRequestId, notReady, sendAccess } from "./account-model"

/**
 * Закрыть счёт (`CloseAccount`, решение `AccountClosing`) с пользователем, которого показывает строка счёта.
 * Строка отстала (`StaleLink`) — перечитать и повторить один раз.
 */
export async function closeAccount(credits: ModelPort, db: Db, keyId: string, now: number): Promise<void> {
  const requestId = newRequestId()
  for (const attempt of [1, 2]) {
    const [row] = await db.select({ clerkUserId: keys.clerkUserId }).from(keys).where(eq(keys.id, keyId)).limit(1)
    const closed = await sendAccess(
      credits,
      {
        _tag: "CloseAccount",
        keyId: KeyId.make(keyId),
        clerkUserId: row?.clerkUserId ?? null,
        at: now,
        by: "cabinet",
        requestId: `${requestId}:${attempt}`,
      },
      ["StaleLink"],
    )
    if (closed._tag === "Done") return
  }
  throw notReady("CloseAccount StaleLink")
}

/** Сколько прогонов удаляется одним batch D1. */
const DELETE_CHUNK = 100

const runActive = () =>
  new HttpError(
    409,
    "run_active",
    "A run of this key is going or about to start: stop it or wait, then delete the account.",
  )

const machinesUnconfirmed = () =>
  new HttpError(
    409,
    "machines_unconfirmed",
    "The machines of a finished run are not confirmed destroyed yet, so its refund is still due. Every attempt to delete the account asks again: try later, or write to support@capacitylab.dev.",
  )

/** Прогоны счёта, без которых данные удалять рано: идут, ещё не списаны или Fly не подтвердил уничтожение машин. */
export const unsettled = (keyId: SQLWrapper | string) =>
  and(
    eq(runs.keyId, keyId),
    or(
      inArray(runs.status, ACTIVE_RUN_STATUSES),
      isNull(runs.chargedAt),
      // Со строкой прогона пропал бы machine_id: машину никто не уничтожит, а возврат никто не выплатит.
      and(isNotNull(runs.launchClaimedAt), isNull(runs.machinesGoneAt)),
    ),
  )

/**
 * Удалить аккаунт. Сначала счёт закрывает модель (`CloseAccount`): все ключи отозваны, пользователь отвязан,
 * почта и метка забыты, и новый прогон уже не примут; затем edge удаляет данные (`purgeAccount`). Строка `keys` и
 * журнал остаются. Просьба записана до закрытия, и тем же
 * запросом кончаются все сессии человека, иначе вторая вкладка открыла бы новый счёт: что не удалилось сразу, доведёт cron (`purgeAccounts`). Модель не
 * ответила — 503, повтор доводит дело.
 * Машины закрытых прогонов уничтожаются здесь же: cron бросает их через неделю. Идёт прогон, отложенный запускается
 * или машины не подтверждены — 409, данные на месте; cron взял запуск уже после проверки — тот же 409, а отменённые
 * до него расписания остаются отменёнными.
 */
export async function deleteAccount(
  env: Env,
  launcher: Launcher,
  db: Db,
  credits: ModelPort,
  { keyId, userId }: { readonly keyId: string; readonly userId: string },
  now: number,
): Promise<void> {
  const held = await db
    .select({ id: runs.id, keyId: runs.keyId, status: runs.status })
    .from(runs)
    .where(unsettled(keyId))
  if (held.some((run) => isActiveRun(run.status))) throw runActive()
  const released = await Promise.all(
    held.slice(0, RELEASE_BATCH).map((run) => releaseRun(env, launcher, credits, run, now)),
  )
  if (released.filter(Boolean).length < held.length) throw machinesUnconfirmed()
  if (!(await cancelSchedules(db, credits, keyId, now))) throw runActive()
  await db.batch([
    db.update(keys).set({ deleteRequestedAt: now }).where(eq(keys.id, keyId)),
    ...askDeletion(db, userId, now),
  ])
  await closeAccount(credits, db, keyId, now)
  await quiet("user_purge", () => deleteAskedUser(db, userId)).catch((error) =>
    console.error(JSON.stringify({ event: "user_purge_failed", key_id: keyId, message: String(error) })),
  )
  await purgeAccount(env, db, credits, keyId, now).catch((error) =>
    console.error(JSON.stringify({ event: "account_purge_failed", key_id: keyId, message: String(error) })),
  )
}

/** Снять расписания счёта; false — одно уже запускается. */
async function cancelSchedules(db: Db, credits: ModelPort, keyId: string, now: number): Promise<boolean> {
  const rows = await db
    .select()
    .from(scheduledRuns)
    .where(and(eq(scheduledRuns.keyId, keyId), inArray(scheduledRuns.status, ["scheduled", "launching"])))
  if (rows.some((row) => row.status === "launching")) return false
  // Cron успел взять запуск — тоже: у прогона не должно пропасть расписание.
  for (const row of rows) if ((await cancelInModel(db, credits, row, "client", now))._tag === "Started") return false
  return true
}

/**
 * Удалить данные закрытого счёта: прогоны, их части и сводки, задания агентов, базы, отчёты, окна, отзывы, расписания
 * и предпросмотры. Повтор после сбоя в любом месте продолжает: объекты R2 удаляются до строк, из которых известны их
 * имена, а просьба стирается последней. Прогон успел стартовать до закрытия счёта — данные ждут, пока он закончится.
 */
async function purgeAccount(
  env: Pick<Env, "DB" | "REPORTS">,
  db: Db,
  credits: ModelPort,
  keyId: string,
  now: number,
): Promise<boolean> {
  // Наборы — первыми: иначе cron поставит следующий прогон вместо снятого.
  await db
    .update(suites)
    .set({ stoppedAt: now })
    .where(and(eq(suites.keyId, keyId), isNull(suites.finishedAt), isNull(suites.stoppedAt)))
  if (!(await cancelSchedules(db, credits, keyId, now))) return false
  if ((await db.select({ id: runs.id }).from(runs).where(unsettled(keyId)).limit(1)).length > 0) return false
  await deleteObjects(env.REPORTS, await summaryKeysOf(db, keyId))
  const ids = (await db.select({ id: runs.id }).from(runs).where(eq(runs.keyId, keyId))).map((row) => row.id)
  await deleteObjects(env.REPORTS, ids.map(reportKey))
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
    const chunk = ids.slice(i, i + DELETE_CHUNK)
    await db.batch([
      db.delete(agentJobs).where(inArray(agentJobs.runId, chunk)),
      db.delete(baselines).where(inArray(baselines.runId, chunk)),
      db.delete(runParts).where(inArray(runParts.runId, chunk)),
      db.delete(runShares).where(inArray(runShares.runId, chunk)),
      db.delete(runMarks).where(inArray(runMarks.runId, chunk)),
      db.delete(runServerMetrics).where(inArray(runServerMetrics.runId, chunk)),
      ...factDeletesOf(db, chunk),
      db.delete(runs).where(inArray(runs.id, chunk)),
    ])
  }
  await db.batch([
    db.delete(baselines).where(eq(baselines.keyId, keyId)),
    db.delete(scheduledRuns).where(eq(scheduledRuns.keyId, keyId)),
    db
      .delete(suiteRuns)
      .where(inArray(suiteRuns.suiteId, db.select({ id: suites.id }).from(suites).where(eq(suites.keyId, keyId)))),
    db.delete(suites).where(eq(suites.keyId, keyId)),
    db.delete(testWindows).where(eq(testWindows.keyId, keyId)),
    db.delete(localUploads).where(eq(localUploads.keyId, keyId)),
    db.delete(webhookDeliveries).where(eq(webhookDeliveries.keyId, keyId)),
    db.delete(webhooks).where(eq(webhooks.keyId, keyId)),
    db.delete(notifications).where(eq(notifications.keyId, keyId)),
    db.delete(feedback).where(eq(feedback.keyId, keyId)),
    db.delete(cliLogins).where(eq(cliLogins.accountId, keyId)),
  ])
  await deletePrefix(env.REPORTS, `plans/${keyId}/`)
  await deletePrefix(env.REPORTS, `scenarios/${keyId}/`)
  await deletePrefix(env.REPORTS, debugPrefixOf(keyId))
  await deletePrefix(env.REPORTS, capturesPrefixOf(keyId))
  await deletePrefix(env.REPORTS, runLogsPrefixOf(keyId))
  // Прогон, перенесённый к другому счёту, ссылается на объект под прежним: его сводка остаётся.
  for (const prefix of summaryPrefixesOf(keyId))
    await deletePrefix(env.REPORTS, prefix, (names) => linkedSummaries(db, names))
  await db.update(keys).set({ deleteRequestedAt: null }).where(eq(keys.id, keyId))
  return true
}

/** Счетов за один cron. */
const PURGE_BATCH = 3

/** Cron: довести удаление закрытых счетов, чьи данные не удалились сразу. */
export async function purgeAccounts(
  env: Pick<Env, "DB" | "REPORTS">,
  credits: ModelPort,
  now: number,
): Promise<number> {
  const db = dbOf(env.DB)
  const waiting = await db
    .select({ id: keys.id })
    .from(keys)
    .where(
      and(
        isNotNull(keys.deleteRequestedAt),
        // Модель закрыла счёт: отозван и отвязан от пользователя. Просьба, на которую модель не ответила, ждёт повтора
        // клиента; отзыв оператором (пользователь остаётся) её не исполняет.
        isNotNull(keys.revokedAt),
        isNull(keys.clerkUserId),
        notExists(db.select({ id: runs.id }).from(runs).where(unsettled(keys.id))),
      ),
    )
    .orderBy(asc(keys.deleteRequestedAt))
    .limit(PURGE_BATCH)
  let purged = 0
  for (const { id } of waiting) {
    try {
      // В конец очереди: счёт с постоянной ошибкой не должен держать остальных.
      await db.update(keys).set({ deleteRequestedAt: now }).where(eq(keys.id, id))
      if (await purgeAccount(env, db, credits, id, now)) purged += 1
    } catch (error) {
      console.error(JSON.stringify({ event: "account_purge_failed", key_id: id, message: String(error) }))
    }
  }
  return purged
}
