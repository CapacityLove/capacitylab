import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Result } from "effect"
import {
  changeCloudKey,
  clearCloudWindows,
  createCloudKey,
  keyRefusalHint,
  listCloudKeys,
  type FetchLike,
} from "../cloud-runner.js"
import { describeKey, expiresAtOf, parseExpires, parseScopes, parseTtl } from "../commands/keys.js"

const key = (fields: Record<string, unknown> = {}) => ({
  id: "ak_1",
  label: "ci",
  hint: "abcd",
  main: false,
  scopes: ["runs:write"],
  expires_at: null,
  revoked_at: null,
  last_used_at: null,
  created_at: "2026-12-12T10:00:00.000Z",
  ...fields,
})

describe("keys: разбор флагов", () => {
  test("--ttl в миллисекунды; ноль и мусор — отказ", () => {
    expect(Result.getOrThrow(parseTtl("30d"))).toBe(30 * 86_400_000)
    expect(Result.getOrThrow(parseTtl("12h"))).toBe(12 * 3_600_000)
    expect(Result.getOrThrow(parseTtl("90m"))).toBe(90 * 60_000)
    expect(Result.getOrThrow(parseTtl("2w"))).toBe(14 * 86_400_000)
    for (const raw of ["0d", "30", "1y", "d", "-1d"]) expect(Result.isFailure(parseTtl(raw))).toBe(true)
  })

  test("--scope: список известных прав без повторов", () => {
    expect(Result.getOrThrow(parseScopes("runs:write, runs:read,runs:write"))).toEqual(["runs:write", "runs:read"])
    expect(Result.isFailure(parseScopes("runs:write,admin"))).toBe(true)
    expect(Result.isFailure(parseScopes(" , "))).toBe(true)
  })

  test("--expires и --ttl → expires_at", () => {
    expect(Result.getOrThrow(parseExpires("2027-01-31"))).toBe("2027-01-31T00:00:00.000Z")
    expect(Result.isFailure(parseExpires("next week"))).toBe(true)
    const now = Date.parse("2026-12-12T10:00:00Z")
    expect(expiresAtOf(10 * 60_000, undefined, now)).toBe("2026-12-12T10:10:00.000Z")
    expect(expiresAtOf(undefined, "2027-01-31T00:00:00.000Z", now)).toBe("2027-01-31T00:00:00.000Z")
    expect(expiresAtOf(undefined, undefined, now)).toBeUndefined()
  })

  test("строка ключа: метка, права, срок, состояние, подсказка", () => {
    const now = Date.parse("2026-12-12T10:00:00Z")
    expect(describeKey(key({ main: true, label: "main", scopes: ["runs:read", "runs:write"] }), now)).toBe(
      "ak_1  main (main)  runs:read,runs:write  no expiry  …abcd  never used",
    )
    expect(describeKey(key({ expires_at: "2026-12-12T09:00:00.000Z" }), now)).toContain(
      "expired 2026-12-12T09:00:00.000Z",
    )
    expect(
      describeKey(key({ revoked_at: "2026-12-11T00:00:00.000Z", expires_at: "2026-12-12T09:00:00.000Z" }), now),
    ).toContain("revoked")
  })
})

describe("keys: отказы ключа понятны", () => {
  test("key_expired, key_revoked, missing_scope с правом", () => {
    expect(keyRefusalHint("key_expired")).toContain("keys create")
    expect(keyRefusalHint("key_revoked")).toContain("revoked")
    expect(keyRefusalHint("missing_scope", { scope: "runs:write" })).toContain("--scope runs:write")
    expect(keyRefusalHint("host_busy")).toBeUndefined()
  })

  test("missing_scope в ответе без схемы (окна) тоже называет право", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "missing_scope",
            message: "This key lacks the settings:write scope.",
            scope: "settings:write",
          },
        }),
        {
          status: 403,
          headers: { "content-type": "application/json" },
        },
      )
    const exit = await Effect.runPromiseExit(
      clearCloudWindows({ apiUrl: "https://api.test", apiKey: "cl_key", fetchImpl, host: "shop.example.com" }),
    )
    const message = String((Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error).message)
    expect(message).toContain("--scope settings:write")
    expect(message).not.toContain("the needed")
  })

  test("ответ API 403 missing_scope превращается в ошибку с подсказкой", async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(
        JSON.stringify({
          error: { code: "missing_scope", message: "This key lacks the keys:manage scope.", scope: "keys:manage" },
        }),
        {
          status: 403,
          headers: { "content-type": "application/json" },
        },
      )
    const exit = await Effect.runPromiseExit(listCloudKeys({ apiUrl: "https://api.test", apiKey: "cl_key", fetchImpl }))
    expect(Exit.isFailure(exit)).toBe(true)
    const message = String((Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error).message)
    expect(message).toContain("403 missing_scope")
    expect(message).toContain("--scope keys:manage")
  })
})

describe("keys: запросы к API", () => {
  test("create шлёт метку, права и срок; list, revoke и rotate — свои пути", async () => {
    const seen: Array<{ method: string; url: string; body: unknown; auth: string | null }> = []
    const fetchImpl: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers)
      seen.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        auth: headers.get("authorization"),
      })
      const url = String(input)
      const json =
        url.endsWith("/keys") && init?.method === "POST"
          ? { ...key(), key: "cl_new" }
          : url.endsWith("/keys")
            ? { keys: [key()] }
            : url.endsWith("/rotate")
              ? { ...key(), key: "cl_rotated", stopped_runs: [] }
              : { ...key(), revoked_at: "2026-12-12T10:00:00.000Z", stopped_runs: ["run_1"] }
      return new Response(JSON.stringify(json), {
        status: init?.method === "POST" && url.endsWith("/keys") ? 201 : 200,
        headers: { "content-type": "application/json" },
      })
    }
    const connection = { apiUrl: "https://api.test", apiKey: "cl_manager", fetchImpl }
    const issued = await Effect.runPromise(
      createCloudKey({ ...connection, label: "ci", scopes: ["runs:write"], expiresAt: "2026-12-12T10:10:00.000Z" }),
    )
    expect(issued.key).toBe("cl_new")
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "https://api.test/keys",
      body: { label: "ci", scopes: ["runs:write"], expires_at: "2026-12-12T10:10:00.000Z" },
      auth: "Bearer cl_manager",
    })
    expect((await Effect.runPromise(listCloudKeys(connection))).map((k) => k.id)).toEqual(["ak_1"])
    expect(
      (await Effect.runPromise(changeCloudKey({ ...connection, keyId: "ak_1", action: "revoke" }))).stopped_runs,
    ).toEqual(["run_1"])
    expect((await Effect.runPromise(changeCloudKey({ ...connection, keyId: "ak_1", action: "rotate" }))).key).toBe(
      "cl_rotated",
    )
    expect(seen.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://api.test/keys",
      "GET https://api.test/keys",
      "POST https://api.test/keys/ak_1/revoke",
      "POST https://api.test/keys/ak_1/rotate",
    ])
  })
})
