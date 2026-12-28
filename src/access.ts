// Годен ли ключ доступа и может ли он трогать другой ключ.
// Чистые функции без Effect: middleware и обработчики только превращают отказ в ответ.
import { Result, Schema } from "effect"
import { expandScopes, hasScope, SCOPES, Scopes, type RequiredScope, type Scope } from "../shared/scopes"

/** Права ключа из колонки `access_keys.scopes` (JSON-массив). */
export const storedScopesOf = Schema.decodeUnknownSync(Schema.fromJsonString(Scopes))

/** Ключ доступа вместе с отзывом его счёта — всё, что нужно для решения. */
export type AccessKeyState = {
  readonly scopes: ReadonlyArray<Scope>
  /** мс; null — бессрочный. */
  readonly expiresAt: number | null
  readonly revokedAt: number | null
  readonly accountRevokedAt: number | null
}

/** Отказ в форме ответа API: статус, код и понятный текст. */
export type Denied = {
  readonly status: 400 | 401 | 403 | 500
  readonly code: string
  readonly message: string
  readonly details?: Record<string, unknown>
}

export const KEY_TTL_MAX_MS = 365 * 24 * 60 * 60 * 1000
export const LABEL_MAX = 64
/** Предупреждать о сроке за 7 дней. */
export const EXPIRES_SOON_MS = 7 * 24 * 60 * 60 * 1000

const deny = (
  status: Denied["status"],
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Result.Result<never, Denied> =>
  Result.fail(details === undefined ? { status, code, message } : { status, code, message, details })

export const isExpired = (expiresAt: number | null, now: number): boolean => expiresAt !== null && now >= expiresAt

export const expiresSoon = (expiresAt: number | null, now: number): boolean =>
  expiresAt !== null && expiresAt - now < EXPIRES_SOON_MS

/**
 * Годен ли ключ и есть ли у него право. Порядок: неизвестен → отозван (сам или со счётом) →
 * истёк → право. `required === undefined` — эндпоинт не объявил право: отказ 500, а не пропуск.
 */
export function authorize<K extends AccessKeyState>(
  key: K | undefined,
  now: number,
  required: RequiredScope | undefined,
): Result.Result<K, Denied> {
  if (key === undefined) return deny(401, "invalid_key", "A valid key is required: Authorization: Bearer <key>.")
  if (key.revokedAt !== null || key.accountRevokedAt !== null) return deny(401, "key_revoked", "This key is revoked.")
  if (isExpired(key.expiresAt, now))
    return deny(
      401,
      "key_expired",
      "This key has expired: issue a new one with `capacitylab-load keys create` or in the cabinet.",
    )
  if (required === undefined)
    return deny(500, "internal_error", "Internal error. No credits are charged without a ledger entry.")
  if (!hasScope(key.scopes, required)) {
    return deny(403, "missing_scope", `This key lacks the ${required} scope.`, { scope: required })
  }
  return Result.succeed(key)
}

/** Срок цели не позже срока вызывающего; бессрочная цель — только у бессрочного вызывающего. */
const expiryWithin = (caller: number | null, target: number | null): boolean =>
  caller === null || (target !== null && target <= caller)

/**
 * Может ли ключ выпустить, перевыпустить или отозвать ключ `target`: права цели входят в права
 * вызывающего (с `runs:write ⇒ runs:read`), срок не позже. Права проверяются раньше срока.
 */
export function canManage(
  caller: Pick<AccessKeyState, "scopes" | "expiresAt">,
  target: Pick<AccessKeyState, "scopes" | "expiresAt">,
): Result.Result<void, Denied> {
  const allowed = expandScopes(caller.scopes)
  const extra = target.scopes.filter((scope) => !allowed.has(scope))
  if (extra.length > 0) {
    return deny(
      403,
      "scope_exceeds_issuer",
      `A key cannot manage a key with scopes it does not have: ${extra.join(", ")}.`,
      { scopes: extra },
    )
  }
  if (!expiryWithin(caller.expiresAt, target.expiresAt)) {
    return deny(403, "expiry_exceeds_issuer", "A key cannot manage a key that lives longer than itself.")
  }
  return Result.succeed(undefined)
}

const decodeScopes = Schema.decodeUnknownResult(Scopes)

export type KeyRequest = {
  readonly label: string
  readonly scopes: ReadonlyArray<Scope>
  readonly expiresAt: number | null
}

/** Проверка запроса на выпуск: метка 1–64, непустые права без повторов, срок в будущем и не дальше года. */
export function checkKeyRequest(
  input: { label: unknown; scopes: unknown; expiresAt: number | null },
  now: number,
): Result.Result<KeyRequest, Denied> {
  const label = typeof input.label === "string" ? input.label.trim() : ""
  if (label.length === 0 || label.length > LABEL_MAX) {
    return deny(400, "invalid_key_request", `label must be 1–${LABEL_MAX} characters.`)
  }
  const scopes = decodeScopes(input.scopes)
  if (Result.isFailure(scopes)) {
    return deny(400, "invalid_key_request", `scopes must be a non-empty list of: ${SCOPES.join(", ")}.`)
  }
  if (input.expiresAt !== null && (input.expiresAt <= now || input.expiresAt - now > KEY_TTL_MAX_MS)) {
    return deny(400, "invalid_expiry", "expires_at must be in the future and at most one year away.")
  }
  return Result.succeed({ label, scopes: [...new Set(scopes.success)], expiresAt: input.expiresAt })
}
