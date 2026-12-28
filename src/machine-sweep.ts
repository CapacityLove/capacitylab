// Сборщик машин без хозяина: идёт от списка Fly, а не от прогонов, поэтому видит и ту машину, о которой сервис забыл.
import { and, inArray } from "drizzle-orm"
import { ACTIVE_RUN_STATUSES, dbOf, runs } from "./db"
import { ORPHAN_MIN_AGE_MS } from "./warm-pool"

export type RunMachine = {
  readonly appName: string
  readonly id: string
  readonly runId: string
  /** NaN — Fly не назвал время создания. */
  readonly createdAt: number
}

/** Вызовы Fly сборщика; `list` — машины с `run_id` всех приложений сервиса или ошибка, частичного ответа нет. */
export interface SweepFly {
  list(): Promise<ReadonlyArray<RunMachine>>
  destroy(appName: string, machineId: string): Promise<void>
}

export const SWEEP_PER_PASS = 20
/** D1 принимает не больше 100 параметров в запросе. */
const RUNS_PER_QUERY = 90

/**
 * Удаляет машины закрытых и неизвестных прогонов старше 5 минут, старшие первыми. Список не прочитался — бросает, и не
 * удалено ничего. Не удалённая машина ждёт следующего прохода.
 */
export async function sweepMachines(db: D1Database, fly: SweepFly, now: number): Promise<number> {
  // Без времени создания возраст неизвестен: сравнение с NaN ложно, машина остаётся.
  const old = (await fly.list()).filter((machine) => now - machine.createdAt >= ORPHAN_MIN_AGE_MS)
  const runIds = [...new Set(old.map((machine) => machine.runId))]
  const live = new Set<string>()
  for (let at = 0; at < runIds.length; at += RUNS_PER_QUERY) {
    const rows = await dbOf(db)
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(inArray(runs.id, runIds.slice(at, at + RUNS_PER_QUERY)), inArray(runs.status, [...ACTIVE_RUN_STATUSES])),
      )
    for (const { id } of rows) live.add(id)
  }
  const orphans = old.filter((machine) => !live.has(machine.runId)).sort((a, b) => a.createdAt - b.createdAt)
  if (orphans.length > SWEEP_PER_PASS)
    console.log(JSON.stringify({ event: "machine_orphans_many", count: orphans.length, limit: SWEEP_PER_PASS }))
  const removed = await Promise.all(
    orphans.slice(0, SWEEP_PER_PASS).map(async ({ appName, id, runId }) => {
      const about = { app: appName, machine_id: id, run_id: runId }
      try {
        await fly.destroy(appName, id)
        console.log(JSON.stringify({ event: "machine_orphan_destroyed", ...about }))
        return 1
      } catch (error) {
        console.log(JSON.stringify({ event: "machine_orphan_failed", ...about, cause: String(error) }))
        return 0
      }
    }),
  )
  return removed.reduce<number>((sum, one) => sum + one, 0)
}
