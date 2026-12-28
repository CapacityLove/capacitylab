// Сверка кредитов в cron: бросить заявки, которые модель не запускала (`AbandonLaunch`: поздний `LaunchRun` получит
// отказ), и удалить их. Запущенный прогон без машин закрывает `reconcile` по сроку старта. Очереди недошедших возвратов и сверки возвратов в cron нет, расхождения строки
// прогона с моделью показывает `op run:check`.
import { and, desc, eq, isNull, lte } from "drizzle-orm"
import type { CreditsPort } from "./credits"
import { dbOf, runs } from "./db"
import { dropRequest } from "./run-launch"
import { RunId } from "../shared/credits"

/** Заявка без захвата запуска старше этого — брошенная: запрос, который её записал, упал или получил 503. */
export const RESERVATION_TTL_MS = 2 * 60_000
/**
 * Заявок за один проход cron: у Worker не больше 32 вызовов через service binding за вызов, а закрытие прогонов и
 * расписания в том же cron тоже зовут модель. Остаток сверка доведёт следующей минутой.
 */
export const RECONCILE_BATCH = 5

/** Сверка кредитов: брошенные заявки. Возвращает число исправлений. */
export async function reconcileCredits(d1: D1Database, credits: CreditsPort, now: number): Promise<number> {
  const db = dbOf(d1)
  let fixed = 0
  const unsettled = (event: string, runId: string, error: unknown) =>
    console.log(JSON.stringify({ event, run_id: runId, cause: String(error) }))

  const requests = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.status, "starting"), isNull(runs.chargedAt), lte(runs.createdAt, now - RESERVATION_TTL_MS)))
    // Новые — первыми: заявки, на которых модель падает каждый раз, остаются в базе и не держат новые; старые сверка
    // доводит, когда новых нет.
    .orderBy(desc(runs.createdAt))
    .limit(RECONCILE_BATCH)
  for (const request of requests) {
    try {
      const answer = await credits.abandonLaunch({ runId: RunId.make(request.id), at: now })
      if (answer._tag !== "Abandoned") continue
      await dropRequest(db, request.id)
      fixed += 1
    } catch (error) {
      unsettled("request_unsettled", request.id, error)
    }
  }

  return fixed
}
