// report.notes, report.run-list: имя, заметка, отметки, страницы и удаление прогона.
import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { baselines, ledger, runs, runShares } from "../src/db"
import { purgeDeletedRuns } from "../src/run-delete"
import { settleOutcomes } from "../src/run-outcomes"
import {
  addAccessKey,
  call,
  claim,
  db,
  fakeLauncher,
  issueKey,
  linkUser,
  runRow,
  signedIn,
  spec,
  startRun,
  summary,
  type Fake,
} from "./helpers"

const NOTE = `# Почему\nкеш "выключен" & <script>alert(1)</script>\n\n- раз\n- [журнал](https://ci.example.com/1)\n![x](https://evil.example.com/p.png)\n[y](javascript:alert(1))\n`

const run = async (fake: Fake, key: string, over: Record<string, unknown> = {}, now = Date.now() - 600_000) => {
  const started = await startRun(fake, key, crypto.randomUUID(), { ...(spec() as object), ...over }, now)
  expect(started.status, JSON.stringify(started.body)).toBe(202)
  const id = started.body.id as string
  const token = fake.state.started.at(-1)!.runToken
  await claim(fake, `/runs/${id}/job`, { token, now })
  const finish = () => call(fake, "PUT", `/runs/${id}/result`, { token, now: now + 31_000, body: summary })
  return { id, finish }
}
const objects = async (runId: string) => {
  const found: string[] = []
  for (let cursor: string | undefined; ; ) {
    const page: R2Objects = await env.REPORTS.list(cursor === undefined ? {} : { cursor })
    found.push(...page.objects.map((object) => object.key).filter((name) => name.includes(runId)))
    if (!page.truncated) return found
    cursor = page.cursor
  }
}

describe("имя, заметка и отметки", () => {
  it("заметка доходит побайтно, правится и нигде не становится разметкой", async () => {
    const fake = fakeLauncher()
    const { key, key_id: keyId } = await issueKey(fake)
    const { id, finish } = await run(fake, key, { name: "без кеша", note: NOTE })
    await finish()
    const got = await call(fake, "GET", `/runs/${id}`, { token: key })
    expect(got.body).toMatchObject({ name: "без кеша", note: NOTE, outcome: "pass" })
    const mark = await call(fake, "POST", `/runs/${id}/marks`, {
      token: key,
      body: { at_ms: 6_000, text: "<b>базу</b> перезапустили" },
    })
    expect(mark.status, JSON.stringify(mark.body)).toBe(201)

    const linked = await linkUser(fake, keyId, "user_notesowner")
    expect(linked.status, JSON.stringify(linked.body)).toBe(200)
    const cookie = await signedIn("notesowner")
    for (const path of [`/account/runs/${id}`, `/reports/${id}`]) {
      const { body: text } = await call(fake, "GET", path, { headers: { cookie } })
      expect(text, path).toContain("без кеша")
      expect(text).toContain("&#60;script&#62;alert(1)&#60;/script&#62;")
      expect(text).toContain('<a href="https://ci.example.com/1"')
      expect(text).toContain("<code>+00:06</code> &#60;b&#62;базу")
      expect(text).not.toContain("<script>alert(1)")
      expect(text).not.toContain('src="https://evil')
      expect(text).not.toContain('href="javascript')
    }

    const shared = await call(fake, "POST", `/runs/${id}/share`, { token: key, body: {} })
    const page = `/s/${(shared.body.url as string).split("/").at(-1)}`
    for (const path of [page, `${page}/report`])
      expect((await call(fake, "GET", path)).body).not.toMatch(/без кеша|Почему|перезапустили/u)
    await call(fake, "POST", `/runs/${id}/share`, { token: key, body: { notes: true } })
    for (const path of [page, `${page}/report`]) expect((await call(fake, "GET", path)).body).toContain("без кеша")

    const patched = await call(fake, "PATCH", `/runs/${id}`, { token: key, body: { name: null, note: "иначе" } })
    expect(patched.body).toMatchObject({ note: "иначе" })
    expect(patched.body.name).toBeUndefined()
    expect((await call(fake, "DELETE", `/runs/${id}/marks/${mark.body.id}`, { token: key })).status).toBe(200)
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body.marks).toBeUndefined()
  })

  it("пределы, чужой ключ и ключ только для чтения", async () => {
    const fake = fakeLauncher()
    const { key, key_id: keyId } = await issueKey(fake)
    const { key: other } = await issueKey(fake)
    const { id, finish } = await run(fake, key)
    await finish()
    const post = (body: unknown) => call(fake, "POST", `/runs/${id}/marks`, { token: key, body })
    expect((await post({ at_ms: 3_600_000, text: "поздно" })).body.error.code).toBe("mark_outside_run")
    expect((await post({ at_ms: 1, text: "x".repeat(121) })).status).toBe(400)
    for (let i = 0; i < 50; i++) expect((await post({ at_ms: i, text: "m" })).status).toBe(201)
    expect((await post({ at_ms: 1, text: "m" })).body.error.code).toBe("too_many_marks")
    expect((await call(fake, "PATCH", `/runs/${id}`, { token: key, body: { name: "x".repeat(81) } })).status).toBe(400)
    for (const [method, path, body] of [
      ["GET", `/runs/${id}`, undefined],
      ["PATCH", `/runs/${id}`, { name: "мой" }],
      ["DELETE", `/runs/${id}`, undefined],
      ["POST", `/runs/${id}/marks`, { at_ms: 1, text: "m" }],
    ] as const)
      expect((await call(fake, method, path, { token: other, body })).status, method).toBe(404)
    const reader = await addAccessKey(keyId, ["runs:read"])
    expect((await call(fake, "PATCH", `/runs/${id}`, { token: reader.secret, body: { name: "x" } })).status).toBe(403)
    expect((await call(fake, "DELETE", `/runs/${id}`, { token: reader.secret })).status).toBe(403)
  })
})

describe("список", () => {
  it("250 прогонов по 100: без пропусков и повторов, хотя между страницами появился новый", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const { id } = await run(fake, key)
    const row = (await runRow(id))!
    // Три прогона на миллисекунду: порядок держит id.
    const copies = Array.from({ length: 249 }, (_, i) => ({
      ...row,
      id: `copy-${String(i).padStart(3, "0")}`,
      idempotencyKey: `copy-${i}`,
      seq: 1000 + i,
      createdAt: row.createdAt - 1 - Math.floor(i / 3),
    }))
    for (const copy of copies) await db.insert(runs).values(copy)
    const seen: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 10; page++) {
      const query: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`
      const { body } = await call(fake, "GET", `/runs?limit=100${query}`, { token: key })
      seen.push(...body.runs.map((item: { id: string }) => item.id))
      cursor = body.next_cursor
      if (cursor === null) break
      await db.insert(runs).values({
        ...row,
        id: `new-${page}`,
        idempotencyKey: `new-${page}`,
        seq: 5000 + page,
        createdAt: row.createdAt + 1000,
      })
    }
    expect(seen).toHaveLength(250)
    expect(new Set(seen)).toEqual(new Set([id, ...copies.map((copy) => copy.id)]))
    expect((await call(fake, "GET", "/runs?cursor=zzz", { token: key })).body.error.code).toBe("invalid_cursor")
  })

  it("отбор: время, хост, профиль, исход, ключ, текст", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const now = Date.now() - 600_000
    const client = { cli_version: "1", command: "capacitylab-load run --profile release --rps 5", settings: [] }
    const one = await run(fake, key, { name: "Без Кеша 100%", client }, now)
    await one.finish()
    const two = await run(fake, key, {}, now + 60_000)
    await two.finish()
    const host = new URL((await runRow(one.id))!.targetOrigin!).host
    const find = async (query: string) => {
      const { status, body } = await call(fake, "GET", `/runs?${query}`, { token: key })
      return status === 200 ? body.runs.map((item: { id: string }) => item.id) : body.error.code
    }
    const both = [two.id, one.id]
    expect(await find(`since=${new Date(now + 1).toISOString()}`)).toEqual([two.id])
    expect(await find(`until=${new Date(now + 1).toISOString()}`)).toEqual([one.id])
    expect(await find(`host=${host}`)).toEqual(both)
    expect(await find("host=hop.example.com")).toEqual([])
    expect(await find("profile=release")).toEqual([one.id])
    expect(await find("outcome=pass")).toEqual(both)
    expect(await find("outcome=fail")).toEqual([])
    expect(await find("q=100%25")).toEqual([one.id])
    expect(await find("key=main")).toEqual(both)
    expect(await find("key=ci")).toEqual([])
    expect(await find("since=вчера")).toBe("invalid_filter")
    expect(await find("outcome=bad")).toBe("invalid_filter")
  })

  it("исход прежних прогонов доводит cron", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const { id, finish } = await run(fake, key)
    await finish()
    await db.update(runs).set({ outcome: null }).where(eq(runs.id, id))
    expect(await settleOutcomes(env, db)).toBeGreaterThan(0)
    expect((await runRow(id))!.outcome).toBe("pass")
  })
})

describe("удаление", () => {
  it("стирает всё, кроме списания; повтор ключа не запускает снова", async () => {
    const fake = fakeLauncher()
    const { key, key_id: keyId } = await issueKey(fake)
    const { id, finish } = await run(fake, key, { name: "тайна", note: "тайна" })
    expect((await call(fake, "DELETE", `/runs/${id}`, { token: key })).body.error.code).toBe("run_active")
    await finish()
    await call(fake, "POST", `/runs/${id}/share`, { token: key, body: {} })
    await call(fake, "POST", `/runs/${id}/marks`, { token: key, body: { at_ms: 1, text: "тайна" } })
    await db.insert(baselines).values({ keyId, target: "https://a.example.com", runId: id, pinnedAt: 1 })
    expect((await call(fake, "DELETE", `/runs/${id}`, { token: key })).body.error.code).toBe("run_pinned")
    await db.delete(baselines).where(eq(baselines.runId, id))
    expect((await objects(id)).length).toBeGreaterThan(0)
    const money = await db.select().from(ledger).where(eq(ledger.runId, id))
    const before = (await runRow(id))!

    const gone = await call(fake, "DELETE", `/runs/${id}`, { token: key })
    expect([gone.status, gone.body]).toEqual([204, ""])
    expect(await objects(id)).toEqual([])
    expect(await db.select().from(ledger).where(eq(ledger.runId, id))).toEqual(money)
    const row = (await runRow(id))!
    expect(row).toMatchObject({ price: before.price, refunded: before.refunded, summaryKey: null, note: null })
    expect(JSON.stringify(row)).not.toMatch(/тайна|example\.com/u)
    expect(await db.select().from(runShares).where(eq(runShares.runId, id))).toEqual([])
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).status).toBe(404)
    expect((await call(fake, "GET", "/runs", { token: key })).body.runs).toEqual([])
    const again = await startRun(fake, key, before.idempotencyKey)
    expect([again.status, again.body.error.code]).toEqual([409, "run_deleted"])
  })

  it("хранилище отказало: прогона уже не видно, объекты доводит cron", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const { id, finish } = await run(fake, key)
    await finish()
    const broken = {
      ...env,
      REPORTS: new Proxy(env.REPORTS, {
        get: (bucket, name) => {
          if (name === "delete") return () => Promise.reject(new Error("R2 is down"))
          const own = Reflect.get(bucket, name)
          return typeof own === "function" ? own.bind(bucket) : own
        },
      }),
    }
    expect((await call(fake, "DELETE", `/runs/${id}`, { token: key, env: broken })).status).toBe(204)
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).status).toBe(404)
    expect((await objects(id)).length).toBeGreaterThan(0)
    expect(await purgeDeletedRuns(env, db, Date.now())).toBe(1)
    expect(await objects(id)).toEqual([])
  })
})
