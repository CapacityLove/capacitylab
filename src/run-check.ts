// `op run:check` (run-domain, «Оператор»): строка прогона в `runs` и строки его частей в `run_parts` — проекция
// модели `Run`, и их сверяют с самой моделью. Расхождение — повод оператору посмотреть прогон: проекция
// отстала, или прогон довели мимо модели.
import { and, asc, eq, gt, inArray, isNotNull, sql, sum } from "drizzle-orm"
import type { CreditsPort } from "./credits"
import { ACTIVE_RUN_STATUSES, dbOf, ledger, refundRefOf, runParts, runs, type RunPartRow } from "./db"
import { RunId, type RunStateResult } from "../shared/credits"

/** Прогонов за страницу: каждый стоит вызова модели, а у Worker не больше 32 вызовов через binding за вызов. */
export const RUNS_PER_CHECK = 25

type Finding = {
  run_id: string
  row: { status: string; refunded: number; compensated: number; machines_gone: boolean; parts: string[] }
  model: {
    state: string
    refunded: number
    compensated: number
    machines_gone: boolean
    charge: number
    ended: number
    done: number
  }
  ledger_refund: number
}

/**
 * Части открытого прогона сходятся с моделью: закончившихся строк (`done`, `lost`) столько, сколько частей закончилось
 * в `Run`, и с результатом — столько же. У закрытого прогона части закрыло закрытие (`lost`), сверять нечего.
 */
const partsAgree = (rows: ReadonlyArray<Pick<RunPartRow, "status">>, model: RunStateResult): boolean =>
  model.state === "Closed" ||
  (rows.filter((row) => row.status === "done" || row.status === "lost").length === model.ended &&
    rows.filter((row) => row.status === "done").length === model.done)

/** Прогоны модели (`launch_claimed_at` есть) после `after`, по id. */
export async function checkRuns(d1: D1Database, credits: CreditsPort, after?: string) {
  const db = dbOf(d1)
  // Строка возврата ищется по `ref` без ключа: прогон могли перенести на другой ключ, а журнал остался под прежним.
  const refundSum = db
    .select({ total: sql<number>`COALESCE(${sum(ledger.amount)}, 0)`.mapWith(Number) })
    .from(ledger)
    .where(eq(ledger.ref, refundRefOf(runs.id)))
  const rows = await db
    .select({
      id: runs.id,
      status: runs.status,
      refunded: runs.refunded,
      compensated: runs.compensated,
      machinesGoneAt: runs.machinesGoneAt,
      ledgerRefund: sql<number>`(${refundSum})`.mapWith(Number),
    })
    .from(runs)
    .where(
      and(
        isNotNull(runs.launchClaimedAt),
        isNotNull(runs.chargedAt),
        after === undefined ? undefined : gt(runs.id, after),
      ),
    )
    .orderBy(asc(runs.id))
    .limit(RUNS_PER_CHECK)
  const partRows =
    rows.length === 0
      ? []
      : await db
          .select()
          .from(runParts)
          .where(
            inArray(
              runParts.runId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(asc(runParts.part))
  const findings: Array<Finding> = []
  const unanswered: Array<{ run_id: string; error: string }> = []
  for (const row of rows) {
    try {
      const parts = partRows.filter((part) => part.runId === row.id)
      const model = await credits.runState({ runId: RunId.make(row.id) })
      const active = (ACTIVE_RUN_STATUSES as ReadonlyArray<string>).includes(row.status)
      const machinesGone = row.machinesGoneAt !== null
      const agrees =
        (active ? model.state === "Starting" || model.state === "Running" : model.state === "Closed") &&
        model.refunded === row.refunded &&
        model.machinesGone === machinesGone &&
        model.compensated === row.compensated &&
        row.ledgerRefund === row.refunded &&
        partsAgree(parts, model)
      if (!agrees) {
        findings.push({
          run_id: row.id,
          row: {
            status: row.status,
            refunded: row.refunded,
            compensated: row.compensated,
            machines_gone: machinesGone,
            parts: parts.map((part) => part.status),
          },
          model: {
            state: model.state,
            refunded: model.refunded,
            compensated: model.compensated,
            machines_gone: model.machinesGone,
            charge: model.charge,
            ended: model.ended,
            done: model.done,
          },
          ledger_refund: row.ledgerRefund,
        })
      }
    } catch (error) {
      unanswered.push({ run_id: row.id, error: String(error) })
    }
  }
  return {
    checked: rows.length,
    findings,
    unanswered,
    next: rows.length === RUNS_PER_CHECK ? rows[rows.length - 1]!.id : null,
  }
}
