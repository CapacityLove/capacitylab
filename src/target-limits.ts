// Нагрузка выше обычной: согласованный предел цели, согласие на цену и остановка по
// ошибкам. Правила — чистые функции; база — только чтение и запись пределов.
import { targetUrls } from "../shared/target-urls"
import { and, eq } from "drizzle-orm"
import type { AnalyzedSpec } from "../shared/admission"
import { roomSearchToOf } from "../shared/engine-load"
import { onAllRequests, type LoadPlan } from "../shared/load-plan"
import { targetLimits, type Db, type TargetLimitRow } from "./db"
import { HttpError } from "./http"
import { OPEN_ITERATION_RATE, OPEN_REQUEST_RATE } from "./rules"

/** Предел цели согласуют не дольше чем на столько. */
export const TARGET_LIMIT_MAX_MS = 90 * 24 * 3_600_000

export type TargetLimit = Pick<TargetLimitRow, "host" | "maxRequestRate" | "expiresAt">

/** Выше обычного потолка одного прогона: дальше нужны предел цели, владение, остановка по ошибкам. */
export const isHighRate = (plan: Pick<LoadPlan, "search" | "workflows">, analyzed: AnalyzedSpec): boolean =>
  !analyzed.smoke &&
  (analyzed.engine.requestRate > OPEN_REQUEST_RATE ||
    // Уровень поиска комнат — комнаты в игре, а не частота.
    (roomSearchToOf(plan as LoadPlan) === undefined && analyzed.rps > OPEN_ITERATION_RATE))

/** Хосты, которые получают нагрузку прогона: цели и `allowHosts`. Без порта: предел стережёт сервер, а не его порты. */
export const loadedHostsOf = (plan: Pick<LoadPlan, "targets" | "targetPools" | "allowHosts">): string[] => [
  ...new Set(
    [...targetUrls(plan), ...(plan.allowHosts ?? []).map((host) => `https://${host}`)].map((url) =>
      new URL(url).hostname.toLowerCase(),
    ),
  ),
]

/** Хост предела: порт в записи оператора ничего не значит. */
export const limitHostOf = (host: string): string => new URL(`https://${host}`).hostname

/** Сколько запросов/с согласовано для хоста на прогон, который кончится в `endsAt`; нет предела или истёк — обычный потолок. */
export const agreedRateOf = (limits: ReadonlyArray<TargetLimit>, host: string, endsAt: number): number =>
  Math.max(
    OPEN_REQUEST_RATE,
    limits.find((limit) => limit.host === host && limit.expiresAt >= endsAt)?.maxRequestRate ?? 0,
  )

/** Останавливает ли прогон доля ошибок всех запросов: предупреждение, `errors: 100%` и условие одного шага его не останавливают. */
const stopsOnErrors = (plan: Pick<LoadPlan, "stopConditions">): boolean =>
  plan.stopConditions?.conditions.some(
    (condition) =>
      condition.errorRatio !== undefined &&
      condition.errorRatio < 1 &&
      condition.severity !== "warn" &&
      onAllRequests(condition),
  ) === true

/** Чего не хватает прогону выше обычного потолка; порядок — от предела цели к согласию на цену. */
export function highRateRefusal(run: {
  plan: Pick<LoadPlan, "search" | "workflows" | "targets" | "targetPools" | "allowHosts" | "stopConditions">
  analyzed: AnalyzedSpec
  machines: number
  price: number
  maxPrice: number | undefined
  limits: ReadonlyArray<TargetLimit>
  endsAt: number
}): HttpError | undefined {
  const { plan, analyzed, machines, price, limits, endsAt } = run
  const rate = analyzed.engine.requestRate
  if (isHighRate(plan, analyzed)) {
    for (const host of loadedHostsOf(plan)) {
      const agreed = agreedRateOf(limits, host, endsAt)
      const known = limits.find((limit) => limit.host === host)
      if (rate > agreed || known === undefined || known.expiresAt < endsAt)
        return new HttpError(
          422,
          "target_limit_exceeded",
          `The run would send up to ${rate} requests/s to ${host}, and ${
            known === undefined
              ? `no limit is agreed on for it: without one a run is up to ${OPEN_ITERATION_RATE} iterations/s and ${OPEN_REQUEST_RATE} requests/s`
              : known.expiresAt < endsAt
                ? `its limit of ${known.maxRequestRate} ends at ${new Date(known.expiresAt).toISOString()}, before the run does`
                : `its agreed limit is ${agreed}`
          }. Nothing was charged. Lower the rate or write to support@capacitylab.dev to agree on a limit for the host.`,
          { host, request_rate: rate, max_request_rate: agreed },
        )
    }
    if (!stopsOnErrors(plan))
      return new HttpError(
        422,
        "stop_required",
        `A run over ${OPEN_ITERATION_RATE} iterations/s or ${OPEN_REQUEST_RATE} requests/s needs a stop condition on errors, e.g. stop: {when: [{errors: 5%}]}. Nothing was charged.`,
      )
  }
  // Комнаты медиа делились по машинам и раньше, без согласия: его спрашивают только за деление по частоте.
  if (machines > 1 && analyzed.machines?.limitedBy !== "media" && run.maxPrice === undefined)
    return new HttpError(
      422,
      "consent_required",
      `The run takes ${machines} generator machines and costs up to ${price} credits. Agree on the price first: max_price_credits: ${price} (--max-price ${price}). Nothing was charged.`,
      { machines, price },
    )
  return undefined
}

export const targetLimitsOf = (db: Db, keyId: string): Promise<TargetLimitRow[]> =>
  db.select().from(targetLimits).where(eq(targetLimits.keyId, keyId)).orderBy(targetLimits.host).all()

export async function setTargetLimit(db: Db, row: TargetLimitRow): Promise<void> {
  const { maxRequestRate, expiresAt, note, createdAt } = row
  await db
    .insert(targetLimits)
    .values(row)
    .onConflictDoUpdate({
      target: [targetLimits.keyId, targetLimits.host],
      set: { maxRequestRate, expiresAt, note, createdAt },
    })
}

export const removeTargetLimit = async (db: Db, keyId: string, host: string): Promise<boolean> =>
  (
    await db
      .delete(targetLimits)
      .where(and(eq(targetLimits.keyId, keyId), eq(targetLimits.host, host)))
      .returning({ host: targetLimits.host })
  ).length > 0

export const presentTargetLimit = (limit: TargetLimitRow) => ({
  host: limit.host,
  max_request_rate: limit.maxRequestRate,
  expires_at: new Date(limit.expiresAt).toISOString(),
})
