// Отпечаток плана (6.20): что человек или агент видел в check, describe и estimate, то и должно запуститься. Считается
// по плану, как его читает схема, с ключами по порядку, поэтому у CLI и сервиса один и тот же. Правка сценария меняет
// `loadPlanDigest` внутри плана, а флаг запуска — сам план.
import { Predicate, Schema } from "effect"
import { LoadPlan } from "./load-plan"

const decode = Schema.decodeUnknownSync(LoadPlan)

const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted)
  if (!Predicate.isObject(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  )
}

export const PLAN_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/

/** `sha256:…` плана; `plan` — скомпилированный или уже прочитанный схемой. */
export async function planDigestOf(plan: unknown): Promise<string> {
  const text = JSON.stringify(sorted(decode(JSON.parse(JSON.stringify(plan)))))
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))
  return `sha256:${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`
}
