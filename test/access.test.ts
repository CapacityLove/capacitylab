import { Result } from "effect"
import { describe, expect, it } from "vitest"
import {
  authorize,
  canManage,
  checkKeyRequest,
  expiresSoon,
  KEY_TTL_MAX_MS,
  type AccessKeyState,
  type Denied,
} from "../src/access"
import { hasScope } from "../shared/scopes"

const NOW = Date.parse("2027-01-01T00:00:00Z")
const DAY = 24 * 60 * 60 * 1000

const key = (over: Partial<AccessKeyState> = {}): AccessKeyState => ({
  scopes: ["runs:read", "runs:write", "settings:write", "keys:manage"],
  expiresAt: null,
  revokedAt: null,
  accountRevokedAt: null,
  ...over,
})

const denied = <A>(result: Result.Result<A, Denied>): Denied => {
  if (Result.isSuccess(result)) throw new Error("expected a refusal")
  return result.failure
}

describe("authorize", () => {
  it("пропускает годный ключ с правом", () => {
    expect(Result.isSuccess(authorize(key(), NOW, "runs:write"))).toBe(true)
    expect(Result.isSuccess(authorize(key({ scopes: ["settings:write"] }), NOW, "any"))).toBe(true)
  })

  it("неизвестный ключ — 401 invalid_key", () => {
    expect(denied(authorize(undefined, NOW, "any"))).toMatchObject({ status: 401, code: "invalid_key" })
  })

  it("ключ истекает ровно в expires_at", () => {
    expect(Result.isSuccess(authorize(key({ expiresAt: NOW + 1 }), NOW, "any"))).toBe(true)
    expect(denied(authorize(key({ expiresAt: NOW }), NOW, "any"))).toMatchObject({ status: 401, code: "key_expired" })
  })

  it("отзыв ключа или счёта важнее истечения", () => {
    expect(denied(authorize(key({ revokedAt: NOW - DAY, expiresAt: NOW - 1 }), NOW, "any"))).toMatchObject({
      status: 401,
      code: "key_revoked",
    })
    expect(denied(authorize(key({ accountRevokedAt: NOW - DAY }), NOW, "any"))).toMatchObject({
      status: 401,
      code: "key_revoked",
    })
  })

  it("401 раньше 403: истёкший ключ без права получает key_expired", () => {
    expect(denied(authorize(key({ scopes: ["runs:read"], expiresAt: NOW - 1 }), NOW, "settings:write")).code).toBe(
      "key_expired",
    )
  })

  it("нет права — 403 missing_scope с названием права", () => {
    expect(denied(authorize(key({ scopes: ["runs:read"] }), NOW, "runs:write"))).toEqual({
      status: 403,
      code: "missing_scope",
      message: "This key lacks the runs:write scope.",
      details: { scope: "runs:write" },
    })
  })

  it("эндпоинт без объявленного права — 500, а не пропуск", () => {
    expect(denied(authorize(key(), NOW, undefined))).toMatchObject({ status: 500, code: "internal_error" })
  })

  it("runs:write включает runs:read, других подразумеваний нет", () => {
    expect(hasScope(["runs:write"], "runs:read")).toBe(true)
    expect(hasScope(["runs:read"], "runs:write")).toBe(false)
    expect(hasScope(["keys:manage"], "settings:write")).toBe(false)
  })
})

describe("canManage", () => {
  const ok = (result: Result.Result<void, Denied>) => expect(Result.isSuccess(result)).toBe(true)

  it("права цели входят в права вызывающего с подразумеванием", () => {
    ok(
      canManage({ scopes: ["runs:write", "keys:manage"], expiresAt: null }, { scopes: ["runs:read"], expiresAt: null }),
    )
    expect(
      denied(canManage({ scopes: ["keys:manage"], expiresAt: null }, { scopes: ["settings:write"], expiresAt: null })),
    ).toMatchObject({
      status: 403,
      code: "scope_exceeds_issuer",
      details: { scopes: ["settings:write"] },
    })
  })

  it("срок цели не позже срока вызывающего", () => {
    const caller = { scopes: ["runs:write", "keys:manage"] as const, expiresAt: NOW + 30 * DAY }
    ok(canManage({ ...caller, scopes: [...caller.scopes] }, { scopes: ["runs:read"], expiresAt: NOW + 30 * DAY }))
    expect(
      denied(canManage({ ...caller, scopes: [...caller.scopes] }, { scopes: ["runs:read"], expiresAt: NOW + 31 * DAY }))
        .code,
    ).toBe("expiry_exceeds_issuer")
  })

  it("срочный не трогает бессрочный, бессрочный трогает любой", () => {
    expect(
      denied(
        canManage(
          { scopes: ["runs:write", "keys:manage"], expiresAt: NOW + 30 * DAY },
          { scopes: ["runs:read"], expiresAt: null },
        ),
      ).code,
    ).toBe("expiry_exceeds_issuer")
    ok(canManage({ scopes: ["runs:read"], expiresAt: null }, { scopes: ["runs:read"], expiresAt: NOW + DAY }))
  })

  it("права проверяются раньше срока", () => {
    // Узкий срочный ключ против широкого бессрочного: сначала права.
    expect(denied(canManage({ scopes: ["keys:manage"], expiresAt: NOW + 7 * DAY }, key())).code).toBe(
      "scope_exceeds_issuer",
    )
    // Широкий срочный против широкого бессрочного: права укладываются, срок нет.
    expect(denied(canManage({ scopes: key().scopes, expiresAt: NOW + 7 * DAY }, key())).code).toBe(
      "expiry_exceeds_issuer",
    )
  })
})

describe("checkKeyRequest", () => {
  it("принимает метку, права и срок до года, убирает повторы прав", () => {
    const result = checkKeyRequest(
      { label: " ci ", scopes: ["runs:write", "runs:write"], expiresAt: NOW + KEY_TTL_MAX_MS },
      NOW,
    )
    expect(result).toEqual(Result.succeed({ label: "ci", scopes: ["runs:write"], expiresAt: NOW + KEY_TTL_MAX_MS }))
  })

  it("метка вне 1–64, пустые или неизвестные права — invalid_key_request", () => {
    for (const input of [
      { label: "", scopes: ["runs:read"] },
      { label: "x".repeat(65), scopes: ["runs:read"] },
      { label: "ci", scopes: [] },
      { label: "ci", scopes: ["admin"] },
      { label: "ci", scopes: "runs:read" },
    ]) {
      expect(denied(checkKeyRequest({ ...input, expiresAt: null }, NOW))).toMatchObject({
        status: 400,
        code: "invalid_key_request",
      })
    }
  })

  it("срок в прошлом, сейчас или дальше года — invalid_expiry", () => {
    for (const expiresAt of [NOW - 1, NOW, NOW + KEY_TTL_MAX_MS + 1]) {
      expect(denied(checkKeyRequest({ label: "ci", scopes: ["runs:read"], expiresAt }, NOW))).toMatchObject({
        status: 400,
        code: "invalid_expiry",
      })
    }
  })

  it("expires_soon — меньше 7 дней до срока", () => {
    expect(expiresSoon(NOW + 6 * DAY, NOW)).toBe(true)
    expect(expiresSoon(NOW + 8 * DAY, NOW)).toBe(false)
    expect(expiresSoon(null, NOW)).toBe(false)
  })
})
