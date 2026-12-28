// Ключи в ответах API и их выпуск: общее для входа по инвайту и оператора.
import type { Db } from "../db"
import { SCOPES } from "../../shared/scopes"
import { expiresSoon } from "../access"
import { HttpError, randomToken } from "../http"
import type { Applied, CreditsPort } from "../credits"
import { presentLimits, type KeyLimits } from "../key-limits"
import { runLimitsOf, type KeyGrant } from "../rules"
import { balanceOf } from "../runs"
import { KeyId } from "../../shared/credits"

/** Пределы одного прогона ключа в ответах API. */
export function presentRunLimits(
  key: Pick<KeyGrant, "maxRequestBytes" | "maxWorkflows" | "maxSecrets" | "maxMachines">,
) {
  const limits = runLimitsOf(key)
  return {
    max_request_bytes: limits.requestBytes,
    max_workflows: limits.workflows,
    max_secrets: limits.secrets,
    max_machines: limits.machines,
  }
}

/** Частота, длительность и слоты ключа или инвайта в ответах API. */
export const presentRates = (limits: { maxRps: number; maxDurationS: number; maxConcurrentRuns: number }) => ({
  max_rps: limits.maxRps,
  max_duration_s: limits.maxDurationS,
  max_concurrent_runs: limits.maxConcurrentRuns,
})

/** Флаги ключа в ответах API. */
export const presentFlags = (key: { staticEgress?: boolean | null; privateReports?: boolean | null }) => ({
  static_egress: Boolean(key.staticEgress),
  private_reports: Boolean(key.privateReports),
})

export const newKeySecret = () => `cl_${randomToken(32)}`

export const newAccessKeyId = () => `ak_${randomToken(8)}`

/** Все права: у ключа main и у сессии владельца. */
export const ALL_SCOPES_JSON = JSON.stringify(SCOPES)

/** Причины, которые пишет сама модель счёта (списание, возврат, перенос): оператору они недоступны. */
const RESERVED_REFS = ["charge:", "refund:", "compensate:", "carry-over:"] as const

/**
 * Начисление через модель счёта (`Granting`): строка `ledger` уже записана, когда ответ пришёл. Повтор с тем же
 * ref ничего не добавляет. Модель не ответила — `CreditsUnavailable` (503), повтор с тем же ref безопасен.
 * Баланс — `SUM(ledger)`, как у всех читателей: до переноса балансов (account-domain, задача 10) модель знает лишь
 * начисления после деплоя.
 */
export async function addCredit(
  db: Db,
  credits: CreditsPort,
  keyId: string,
  entry: { amount: number; kind: "grant" | "compensation"; ref: string; note?: string },
): Promise<Applied> {
  if (RESERVED_REFS.some((prefix) => entry.ref.startsWith(prefix))) {
    throw new HttpError(
      400,
      "ref_reserved",
      `A ref starting with ${RESERVED_REFS.join(", ")} is written by the credits model itself.`,
    )
  }
  const { applied } = await credits.grant({
    keyId: KeyId.make(keyId),
    ref: entry.ref,
    amount: entry.amount,
    kind: entry.kind,
    note: entry.note ?? null,
  })
  return { applied, balance: await balanceOf(db, keyId) }
}

/** `access_key` в `GET /me`: ключ запроса без секрета; null — сессия владельца. */
export const presentAccessKey = (
  access: {
    id: string
    label: string
    isMain: boolean
    scopes: ReadonlyArray<string>
    expiresAt: number | null
  } | null,
  now: number,
  limits: KeyLimits | null,
) =>
  access === null
    ? null
    : {
        id: access.id,
        label: access.label,
        main: access.isMain,
        scopes: [...access.scopes],
        expires_at: access.expiresAt === null ? null : new Date(access.expiresAt).toISOString(),
        expires_soon: expiresSoon(access.expiresAt, now),
        limits: presentLimits(limits),
      }
