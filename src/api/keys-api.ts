// Ключи доступа ключом с keys:manage (группа keys в shared/api.ts). Ключ трогает только ключи не шире
// и не дольше себя (canManage); порядок отказов — как в спеке.
import { Result, Schema } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../../shared/api"
import { canManage, checkKeyRequest, storedScopesOf } from "../access"
import type { AccessKeyRow } from "../db"
import { instantOf, readJson } from "../schema"
import { accessKeysOf, issueAccessKey, ownAccessKey, presentKey, revokeAccessKey, rotateAccessKey } from "./access-keys"
import { deniedError, runWithKey, type Key } from "./context"
import { HttpError } from "../http"
import { keyLimitsOf } from "../key-limits"
import { type By, issuingSecret } from "./account-model"
import { hasScope, type Scope } from "../../shared/scopes"

const KeyBody = Schema.Struct({
  label: Schema.optional(Schema.Unknown),
  scopes: Schema.optional(Schema.Unknown),
  expires_at: Schema.optional(Schema.Unknown),
  max_run_credits: Schema.optional(Schema.Unknown),
  max_day_credits: Schema.optional(Schema.Unknown),
  max_month_credits: Schema.optional(Schema.Unknown),
  max_rps: Schema.optional(Schema.Unknown),
  allowed_hosts: Schema.optional(Schema.Unknown),
})

/** `expires_at` с провода: нет или null — бессрочный; ISO-время с поясом — миллисекунды; прочее — нельзя разобрать. */
function expiryOf(value: unknown): number | null | "invalid" {
  if (value === undefined || value === null) return null
  return instantOf(value) ?? "invalid"
}

/** Ключ запроса, который вызывает /keys*: группа принимает только ключи, сессия сюда не доходит. */
function callerOf(key: Key) {
  if (key.access === null)
    throw new HttpError(401, "invalid_key", "A valid key is required: Authorization: Bearer <key>.")
  return key.access
}

const targetOf = (row: AccessKeyRow) => ({ scopes: storedScopesOf(row.scopes), expiresAt: row.expiresAt })

function mayManage(
  key: Key,
  target: { readonly scopes: ReadonlyArray<Scope>; readonly expiresAt: number | null },
): void {
  // Ключ с пределами не выпускает ключей и не трогает чужих: новый ключ был бы без его пределов.
  if (key.keyLimits != null)
    throw new HttpError(
      403,
      "key_limited",
      "This key has limits of its own, so it cannot issue, rotate or revoke keys. A person does it in the account page: Settings → Connection.",
    )
  const decided = canManage(callerOf(key), target)
  if (Result.isFailure(decided)) throw deniedError(decided.failure)
}

export const KeysLive = HttpApiBuilder.group(Api, "keys", (handlers) =>
  handlers
    .handleRaw("create", () =>
      runWithKey(async ({ request, db, credits, now }, key) => {
        const body = await readJson(request, KeyBody)
        const expiry = expiryOf(body.expires_at)
        const checked = checkKeyRequest(
          { label: body.label, scopes: body.scopes, expiresAt: expiry === "invalid" ? null : expiry },
          now,
        )
        if (Result.isFailure(checked)) throw deniedError(checked.failure)
        if (expiry === "invalid")
          throw new HttpError(
            400,
            "invalid_expiry",
            "expires_at must be an ISO time with a time zone (Z or ±hh:mm), in the future and at most one year away.",
          )
        const { label: _label, scopes: _scopes, expires_at: _expires, ...limitsBody } = body
        const limits = keyLimitsOf(limitsBody)
        if (Result.isFailure(limits)) throw new HttpError(400, "invalid_key_request", limits.failure)
        mayManage(key, checked.success)
        const { row, secret } = await issuingSecret(
          issueAccessKey(
            credits,
            db,
            key.id,
            { ...checked.success, limits: limits.success },
            callerOf(key).id as By,
            now,
          ),
        )
        return { ...presentKey(row), key: secret }
      }),
    )
    .handle("list", () =>
      runWithKey(async ({ db }, key) => ({ keys: (await accessKeysOf(db, key.id)).map(presentKey) })),
    )
    .handle("revoke", ({ params }) =>
      runWithKey(async ({ env, db, launcher, credits, now }, key) => {
        // Свой ключ — без keys:manage (logout). Чужой без права — 403 до поиска: ответ не выдаёт, есть ли такой ключ.
        const self = callerOf(key).id === params.id
        if (!self && !hasScope(callerOf(key).scopes, "keys:manage")) {
          throw new HttpError(403, "missing_scope", "This key lacks the keys:manage scope.", { scope: "keys:manage" })
        }
        const row = await ownAccessKey(db, key.id, params.id)
        if (!self) mayManage(key, targetOf(row))
        const { row: revoked, ...stopped } = await revokeAccessKey(
          env,
          launcher,
          credits,
          db,
          row,
          callerOf(key).id as By,
          now,
        )
        return { ...presentKey(revoked), ...stopped }
      }),
    )
    .handle("rotate", ({ params }) =>
      runWithKey(async ({ env, db, launcher, credits, now }, key) => {
        const row = await ownAccessKey(db, key.id, params.id)
        mayManage(key, targetOf(row))
        const {
          row: rotated,
          secret,
          ...stopped
        } = await issuingSecret(rotateAccessKey(env, launcher, credits, db, row, callerOf(key).id as By, now))
        return { ...presentKey(rotated), key: secret, ...stopped }
      }),
    ),
)
