import { describe, expect, it } from "vitest"
import { and, eq } from "drizzle-orm"
import { accessKeys, scheduledRuns } from "../src/db"
import { sha256Hex } from "../src/http"
import { call, db, fakeLauncher, issueKey, runRow, spec, startRun } from "./helpers"

describe("ключ main после scoped-keys", () => {
  it("новый счёт получает ключ main; хэш секрета — в access_keys", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const access = await db
      .select({ keyHash: accessKeys.keyHash, label: accessKeys.label, isMain: accessKeys.isMain })
      .from(accessKeys)
      .where(eq(accessKeys.keyId, key_id))
    expect(access).toEqual([{ keyHash: await sha256Hex(key), label: "main", isMain: true }])
    expect((await call(fake, "GET", "/me", { token: key })).status).toBe(200)
  })

  it("перевыпуск оператором меняет секрет main, старый получает 401 invalid_key", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const rotated = await call(fake, "POST", `/admin/keys/${key_id}/rotate`, { token: "test-operator-token" })
    expect(rotated.status).toBe(200)
    expect((await call(fake, "GET", "/me", { token: key })).body.error.code).toBe("invalid_key")
    expect((await call(fake, "GET", "/me", { token: rotated.body.key })).status).toBe(200)
  })

  it("отозванный счёт получает 401 key_revoked", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    expect((await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: "test-operator-token" })).status).toBe(
      200,
    )
    const refused = await call(fake, "GET", "/runs", { token: key })
    expect([refused.status, refused.body.error.code]).toEqual([401, "key_revoked"])
  })

  it("прогон и отложенный запуск помнят ключ доступа, которым созданы", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake)
    const mainId = (await db
      .select({ id: accessKeys.id })
      .from(accessKeys)
      .where(and(eq(accessKeys.keyId, key_id), eq(accessKeys.isMain, true)))
      .get())!.id
    const started = await startRun(fake, key, "now-run")
    expect(started.status).toBe(202)
    const queued = await startRun(fake, key, "later-run", {
      ...spec(),
      start_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    })
    expect(queued.status).toBe(202)
    expect((await runRow(started.body.id))?.accessKeyId).toBe(mainId)
    expect(
      (
        await db
          .select({ accessKeyId: scheduledRuns.accessKeyId })
          .from(scheduledRuns)
          .where(eq(scheduledRuns.keyId, key_id))
          .get()
      )?.accessKeyId,
    ).toBe(mainId)
  })
})
