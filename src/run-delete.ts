// Удаление одного прогона клиентом (`DELETE /runs/:id`). Прогон исчезает сразу и отовсюду (`deleted_at`), затем
// стираются его объекты R2 и всё описание; сбой посреди доводит cron. Остаются числа списания: строка журнала, цена,
// возврат и машины с их ставкой, без которых не сходится сверка кредитов.
import { and, asc, eq, isNotNull, isNull, notExists, notInArray, or } from "drizzle-orm"
import {
  ACTIVE_RUN_STATUSES,
  agentJobs,
  baselines,
  chargedRun,
  isActiveRun,
  runMarks,
  runParts,
  runs,
  runServerMetrics,
  runShares,
  webhookDeliveries,
  type Db,
  type RunRow,
} from "./db"
import { HttpError } from "./http"
import { factDeletesOf } from "./run-facts"
import { reportKey, specOf, type PublicRunSpec } from "./runs"
import { deleteCaptures } from "./capture-store"
import { journalKeyOf } from "./debug-store"
import { runLogPrefixOf } from "./journal-store"
import { deleteObjects, deletePrefix, scenarioKeyOf } from "./summary-store"

/** Прогонов за тик: каждый — несколько вызовов R2. */
const PURGE_BATCH = 5

const pinnedBy = (db: Db, runId: string) =>
  db.select({ target: baselines.target }).from(baselines).where(eq(baselines.runId, runId))

const active = (message: string) => new HttpError(409, "run_active", message)

export async function deleteRun(env: Pick<Env, "REPORTS">, db: Db, run: RunRow, now: number): Promise<void> {
  if (isActiveRun(run.status)) throw active("The run is going: stop it, then delete it.")
  // Без описания машин их никто не уничтожит, а возврат никто не выплатит.
  if (run.launchClaimedAt !== null && run.machinesGoneAt === null)
    throw active("The machines of the run are not confirmed destroyed yet, so its refund is still due: try later.")
  const [pin] = await pinnedBy(db, run.id).limit(1)
  if (pin !== undefined)
    throw new HttpError(409, "run_pinned", `The run is the baseline of ${pin.target}: pin another run first.`)
  const [hidden] = await db
    .update(runs)
    .set({ deletedAt: now })
    .where(
      and(
        eq(runs.id, run.id),
        chargedRun,
        notInArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        or(isNull(runs.launchClaimedAt), isNotNull(runs.machinesGoneAt)),
        notExists(pinnedBy(db, run.id)),
      ),
    )
    .returning()
  if (hidden === undefined) throw active("The run changed while it was being deleted: try again.")
  await purgeRun(env, db, hidden, now).catch((error) => purgeFailed(run.id, error))
}

const purgeFailed = (runId: string, error: unknown) =>
  console.error(JSON.stringify({ event: "run_purge_failed", run_id: runId, cause: String(error) }))

/** Стереть удалённый прогон. Объекты — раньше строк, из которых известны их имена: повтор после сбоя продолжает. */
async function purgeRun(env: Pick<Env, "REPORTS">, db: Db, run: RunRow, now: number): Promise<void> {
  const parts = await db.select({ key: runParts.summaryKey }).from(runParts).where(eq(runParts.runId, run.id))
  const keys = [run.summaryKey, ...parts.map((part) => part.key)].flatMap((key) => (key === null ? [] : [key]))
  await deleteObjects(env.REPORTS, [...keys, reportKey(run.id), journalKeyOf(run), scenarioKeyOf(run)])
  // И объекты, на которые D1 так и не сослался.
  for (const kind of ["summaries", "part-summaries"]) await deletePrefix(env.REPORTS, `${kind}/${run.keyId}/${run.id}/`)
  await deletePrefix(env.REPORTS, runLogPrefixOf(run))
  await deleteCaptures(env.REPORTS, run)
  await db.batch([
    db.delete(runMarks).where(eq(runMarks.runId, run.id)),
    db.delete(runServerMetrics).where(eq(runServerMetrics.runId, run.id)),
    db.delete(runShares).where(eq(runShares.runId, run.id)),
    db.delete(agentJobs).where(eq(agentJobs.runId, run.id)),
    db.delete(webhookDeliveries).where(eq(webhookDeliveries.runId, run.id)),
    ...factDeletesOf(db, [run.id]),
    db.update(runParts).set({ summaryKey: null }).where(eq(runParts.runId, run.id)),
    db
      .update(runs)
      .set({
        spec: JSON.stringify(blankSpec(specOf(run))),
        jobPayload: null,
        summaryKey: null,
        p95Ms: null,
        failedRate: null,
        error: null,
        name: null,
        note: null,
        profile: null,
        title: null,
        targetOrigin: null,
        digest: null,
        purgedAt: now,
      })
      .where(eq(runs.id, run.id)),
  ])
}

/** От описания остаются числа, по которым посчитана цена. */
const blankSpec = (spec: PublicRunSpec): PublicRunSpec => ({
  target_origin: "",
  digest: "",
  workflows: [],
  rps: spec.rps,
  duration_s: spec.duration_s,
  planned_iterations: spec.planned_iterations,
  smoke: spec.smoke,
  ...(spec.credits_per_minute === undefined ? {} : { credits_per_minute: spec.credits_per_minute }),
})

/** Cron: достереть удалённые прогоны, чьё стирание прервалось. */
export async function purgeDeletedRuns(env: Pick<Env, "REPORTS">, db: Db, now: number): Promise<number> {
  const rows = await db
    .select()
    .from(runs)
    .where(and(isNotNull(runs.deletedAt), isNull(runs.purgedAt)))
    .orderBy(asc(runs.deletedAt))
    .limit(PURGE_BATCH)
  let purged = 0
  for (const run of rows)
    await purgeRun(env, db, run, now).then(
      () => purged++,
      (error) => purgeFailed(run.id, error),
    )
  return purged
}
