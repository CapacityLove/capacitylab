// Колонка `runs.outcome`: исход закрытого прогона по его условиям, как в `GET /runs/:id/verdict`. Она нужна только
// фильтру и списку: пишется после закрытия, а что не записалось (и прогоны до колонки) доводит cron.
import { and, desc, eq, isNotNull, isNull, notInArray } from "drizzle-orm"
import { runVerdict } from "../shared/analysis/verdict-file"
import { ACTIVE_RUN_STATUSES, chargedRun, runs, type Db } from "./db"
import { specOf } from "./runs"
import { summaryOfRun } from "./summary-store"

/** Прогонов за тик: каждый — чтение R2 и запись D1. */
const OUTCOMES_PER_TICK = 20

/** Посчитать исходы закрытых прогонов без них: этого прогона или последних. Ответ — сколько записано. */
export async function settleOutcomes(env: Pick<Env, "REPORTS">, db: Db, runId?: string): Promise<number> {
  const rows = await db
    .select()
    .from(runs)
    .where(
      and(
        isNull(runs.outcome),
        isNotNull(runs.finishedAt),
        notInArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        chargedRun,
        runId === undefined ? undefined : eq(runs.id, runId),
      ),
    )
    .orderBy(desc(runs.finishedAt))
    .limit(OUTCOMES_PER_TICK)
  const written = await Promise.allSettled(
    rows.map(async (run) => {
      const { outcome } = runVerdict(
        { id: run.id, status: run.status, summary: await summaryOfRun(env.REPORTS, run), error: run.error },
        specOf(run).stop_conditions?.conditions,
        specOf(run).apdex,
      )
      await db.update(runs).set({ outcome }).where(eq(runs.id, run.id))
    }),
  )
  for (const [i, result] of written.entries())
    if (result.status === "rejected")
      console.log(JSON.stringify({ event: "outcome_failed", run_id: rows[i]!.id, cause: String(result.reason) }))
  return written.filter((result) => result.status === "fulfilled").length
}
