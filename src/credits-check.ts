// `op credits:check`: модель счёта, журнал и прогоны сходятся.
import {
  and,
  asc,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  notInArray,
  sql,
  sum,
  type SQL,
} from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { KeyId, type CreditsPort } from "../shared/credits"
import { ACTIVE_RUN_STATUSES, dbOf, ledger, refundRefOf, refundRowOf, runs, type Db } from "./db"

/**
 * Счетов на страницу: у Worker не больше 32 вызовов через service binding за один запрос, каждый вызов модели — один
 * (developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings, «Limits»). `op` листает страницы сам.
 */
export const ACCOUNTS_PER_PAGE = 25

/** Резерв старше этого сверка в cron должна была уже убрать: она не работает или модель не отвечает. */
const STUCK_RESERVATION_MS = 10 * 60_000
/** Окно, в котором ищутся списания без прогона: позже их не отличить от прогонов удалённых счетов. */
const ORPHAN_CHARGE_MS = 24 * 60 * 60_000

/** Счёт, на котором модель не ответила (503) или отказала (400): его называют оператору, остальные идут дальше. */
const failed = (keyId: string, error: unknown) => ({ key_id: keyId, error: String(error) })

/** SUM по счёту: drizzle отдаёт его строкой (или null), а сравнивают его с числом модели. */
const ledgerSum: SQL<number> = sql<number>`COALESCE(${sum(ledger.amount)}, 0)`.mapWith(Number)

/** Страница счетов журнала по порядку `key_id`, после `after`; `next` — с какого продолжить, или null. */
async function accountsPage(db: Db, after: string | undefined) {
  const rows = await db
    .select({ keyId: ledger.keyId, sum: ledgerSum })
    .from(ledger)
    .where(after === undefined ? undefined : gt(ledger.keyId, after))
    .groupBy(ledger.keyId)
    .orderBy(asc(ledger.keyId))
    .limit(ACCOUNTS_PER_PAGE)
  return { rows, next: rows.length === ACCOUNTS_PER_PAGE ? rows[rows.length - 1]!.keyId : null }
}

/**
 * Проверка без окна по времени: что не сходится между моделью, журналом и прогонами. Пустые списки — всё сходится.
 * Балансы сверяются по странице счетов после `after`; проверки журнала и прогонов (без модели) — на первой странице.
 */
export async function checkCredits(d1: D1Database, credits: CreditsPort, now: number, after?: string) {
  const db = dbOf(d1)
  const page = await accountsPage(db, after)
  const accounts: Array<{ key_id: string; ledger: number; model: number }> = []
  const unanswered: Array<{ key_id: string; error: string }> = []
  for (const { keyId, sum: sumInLedger } of page.rows) {
    try {
      const model = await credits.balance({ keyId: KeyId.make(keyId) })
      if (model !== sumInLedger) accounts.push({ key_id: keyId, ledger: sumInLedger, model })
    } catch (error) {
      unanswered.push(failed(keyId, error))
    }
  }
  if (after !== undefined) return { accounts, unanswered, next: page.next }
  return { accounts, unanswered, next: page.next, ...(await ledgerFindings(db, now)) }
}

/**
 * Что видно без модели: возвраты против прогонов, брошенные списания и застрявшие резервы. Двойной возврат не
 * ищется: модель платит возврат прогона один раз (`Closing`/`Releasing`, инвариант `RefundedOnce`), под каким бы ключом он ни
 * пришёл; десять двойных возвратов до неё (строки 591–600, 2026-12-19) владелец оставил на балансе.
 */
async function ledgerFindings(db: Db, now: number) {
  // Резерв (`charged_at IS NULL`) не сравнивается: сверка в cron вернула ему цену и удаляет его следующей минутой.
  const refunds = await db
    .select({ ledger_id: ledger.id, run_id: runs.id, ledger: ledger.amount, run: runs.refunded })
    .from(ledger)
    .innerJoin(runs, eq(ledger.ref, refundRefOf(runs.id)))
    .where(and(isNotNull(runs.chargedAt), ne(ledger.amount, runs.refunded)))

  const unsentRefunds = await db
    .select({ run_id: runs.id, refunded: runs.refunded })
    .from(runs)
    .where(
      and(
        isNotNull(runs.chargedAt),
        gt(runs.refunded, 0),
        notInArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        notExists(db.select({ id: ledger.id }).from(ledger).where(refundRowOf(ledger, runs.id))),
      ),
    )

  // Списание без прогона и без возврата: исходное списание (`ChargeRun` до run-domain) дошло после того, как сверка удалила резерв
  // (design, «Сверка в cron»). Решает оператор: так же выглядит прогон счёта, удалённого за эти сутки.
  const refund = alias(ledger, "refund")
  const orphanCharges = await db
    .select({ ledger_id: ledger.id, key_id: ledger.keyId, run_id: ledger.runId, amount: ledger.amount })
    .from(ledger)
    .where(
      and(
        eq(ledger.kind, "charge"),
        gte(ledger.createdAt, now - ORPHAN_CHARGE_MS),
        notExists(db.select({ id: runs.id }).from(runs).where(eq(runs.id, ledger.runId))),
        notExists(db.select({ id: refund.id }).from(refund).where(refundRowOf(refund, ledger.runId))),
      ),
    )

  const stuckReservations = await db
    .select({ run_id: runs.id, key_id: runs.keyId, created_at: runs.createdAt })
    .from(runs)
    .where(and(isNull(runs.chargedAt), lte(runs.createdAt, now - STUCK_RESERVATION_MS)))

  return {
    refunds,
    unsent_refunds: unsentRefunds,
    orphan_charges: orphanCharges,
    stuck_reservations: stuckReservations,
  }
}
