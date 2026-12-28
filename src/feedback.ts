// Обращения по ключу: агент клиента сообщает, что пошло не так; генератор — что оборвал прогон.
import type { FeedbackRow } from "./db"
import type { Origins } from "./origins"

export function presentFeedback(row: FeedbackRow, origins: Origins) {
  return {
    id: row.id,
    status: row.status,
    source: row.source,
    run_id: row.runId,
    message: row.message,
    reply: row.reply,
    created_at: new Date(row.createdAt).toISOString(),
    updated_at: new Date(row.updatedAt).toISOString(),
    status_url: `${origins.api}/feedback/${row.id}`,
  }
}

/** Текст обращения генератора об обрыве: без значений запросов, только код и причина. */
export function generatorAbortMessage(exitCode: number, reason: string | undefined): string {
  return `The generator cut the run short: it exited with code ${exitCode}${reason ? ` (${reason})` : ""}. The results are incomplete; the run paid for machine minutes up to the cut.`
}

/** Текст обращения о прогоне без результата: клиент заплатил всю цену и остался без отчёта. */
export function noResultMessage(): string {
  return "The generator returned no result: the run was closed as no_result and paid in full, with no report. Check the machine log and decide on compensation (POST /admin/keys/:id/credit)."
}

/** Текст обращения о возврате, который cron не смог выпустить за час. */
export function refundWithheldMessage(refund: number): string {
  return `The run closed, but the refund of ${refund} credits for unused time was not made: for an hour Fly has not confirmed that the machines are destroyed, or the model has not answered. The run was paid in full. The cron keeps retrying for 7 days after the run closed and pays the refund once Fly confirms; to release it sooner, check that the run's machines are gone, then run op run:refund RUN_ID (POST /admin/runs/:id/refund).`
}

/** Текст обращения о части прогона из нескольких генераторов, которая не прислала результат. */
export function partLostMessage(regions: ReadonlyArray<string>): string {
  return `A multi-generator run closed without the result of: ${regions.join(", ")}. The summary comes from the other parts and is incomplete; the lost part paid until the run closed. Check its machine log and decide on compensation (POST /admin/keys/:id/credit).`
}
