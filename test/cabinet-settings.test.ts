import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { deleteAccount, purgeAccounts } from "../src/api/key-actions"
import { handle } from "../src/app"
import type { ModelPort } from "../src/credits"
import { and, count, eq } from "drizzle-orm"
import { accessKeys, keys, ledger, runs, scheduledRuns, type ScheduledRunRow } from "../src/db"
import {
  call,
  db,
  fakeLauncher,
  issueKey,
  OPERATOR,
  ORIGIN,
  spec,
  startRun,
  storeSummary,
  summary,
  withCreditsDown,
  signedIn,
  linkUser,
} from "./helpers"

// cabinet-layout, задача 8, и scoped-keys, задача 8: настройки окном — отображение, ключи доступа, удаление аккаунта.

const mainOf = async (keyId: string) =>
  (await db
    .select({ id: accessKeys.id })
    .from(accessKeys)
    .where(and(eq(accessKeys.keyId, keyId), eq(accessKeys.isMain, true)))
    .get())!.id
const countKeys = async (keyId: string) =>
  (await db.select({ n: count() }).from(accessKeys).where(eq(accessKeys.keyId, keyId)).get())!.n

async function setup(name: string) {
  const fake = fakeLauncher()
  const issued = await issueKey(fake, { credits: 64, max_concurrent_runs: 5 })
  await linkUser(fake, issued.key_id, `user_${name}`)
  const now = Date.now()
  const cookie = await signedIn(name, `${name}@example.com`)
  const send = (
    method: string,
    path: string,
    init: { form?: Record<string, string>; formData?: Array<[string, string]>; headers?: Record<string, string> } = {},
  ) => {
    let body: FormData | undefined
    if (init.form !== undefined || init.formData !== undefined) {
      body = new FormData()
      for (const [k, v] of Object.entries(init.form ?? {})) body.set(k, v)
      for (const [k, v] of init.formData ?? []) body.append(k, v)
    }
    return handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        body,
        headers: { cookie, "accept-language": "ru", ...(method === "POST" ? { origin: ORIGIN } : {}), ...init.headers },
      }),
      env,
      fake,
      now + 1_000,
      fake.prove,
    )
  }
  const schedule = async (id: string, status: ScheduledRunRow["status"] = "scheduled") => {
    await db.insert(scheduledRuns).values({
      id,
      keyId: issued.key_id,
      idempotencyKey: id,
      specHash: "h",
      origin: "https://shop.example.com",
      startAt: now + 3_600_000,
      deadline: now + 7_200_000,
      status,
      createdAt: now,
      updatedAt: now,
    })
  }
  const statusOf = async (table: "runs" | "scheduled_runs", id: string) =>
    table === "runs"
      ? (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, id)).get())?.status
      : (await db.select({ status: scheduledRuns.status }).from(scheduledRuns).where(eq(scheduledRuns.id, id)).get())
          ?.status
  const running = async () => {
    const started = await startRun(fake, issued.key, `run-${Math.random()}`, spec({ smoke: true }), now)
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const id = started.body.id as string
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, id))
    return id
  }
  return { fake, issued, send, schedule, statusOf, running, now, cookie }
}

describe("настройки", () => {
  it("вкладки и баланс в долларах; отображение — cookie без D1, тема на странице", async () => {
    const { send } = await setup("settingsview1")
    const billing = await (await send("GET", "/account/settings?tab=billing")).text()
    expect(billing).toContain('<dialog open="" class="settings"')
    expect(billing).toContain("$3.20")
    // История начислений: выдача ключа с кредитами — строка «Начисление» с суммой.
    expect(billing).toContain("История начислений")
    expect(billing).toMatch(/<td>Начисление[^<]*<\/td><td>\$3\.20<\/td>/)
    const display = await (await send("GET", "/account/settings?tab=display")).text()
    expect(display).toContain('data-autosubmit="true"')
    expect(display).toContain("Europe/Moscow (UTC+3)")
    for (const tab of ["account", "billing", "display", "connect"])
      expect(billing).toContain(`href="/account/settings?tab=${tab}"`)
    const saved = await send("POST", "/account/settings/display", {
      form: { lang: "en", theme: "dark", tz: "Europe/Berlin", units: "tpm" },
    })
    expect(saved.status).toBe(303)
    const cookies = saved.headers.getSetCookie()
    expect(cookies.map((c) => c.split(";")[0])).toEqual(["lang=en", "theme=dark", "tz=Europe%2FBerlin", "units=tpm"])
    // Неверные значения не пишутся.
    const bad = await send("POST", "/account/settings/display", {
      form: { theme: "neon", tz: "Mars/Base", units: "rps" },
    })
    expect(bad.headers.getSetCookie()).toEqual([])
    const page = await (await send("GET", "/account/settings?tab=display")).text()
    expect(page).toContain('value="tpm"')
  })

  it("перевыпуск main: ключ один раз, старый 401, идущий прогон остановлен, отложенный отменён; id и баланс на месте", async () => {
    const { fake, issued, send, schedule, statusOf, running } = await setup("settingsrot2")
    await schedule("sch_rotate1")
    const runId = await running()
    const main = await mainOf(issued.key_id)
    const res = await send("POST", `/account/keys/${main}/rotate`)
    const body = await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toContain("no-store")
    const secret = /CAPACITYLAB_KEY=(cl_[A-Za-z0-9_-]+)/.exec(body)?.[1]
    expect(secret).toBeDefined()
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(401)
    const me = await call(fake, "GET", "/me", { token: secret! })
    expect(me.status).toBe(200)
    expect(me.body.key_id).toBe(issued.key_id)
    expect(["stopping", "stopped", "failed", "done"]).toContain(await statusOf("runs", runId))
    // Секрет мог утечь: поставленное ключом не стартует (scoped-keys, «перевыпуск отменяет расписания»).
    expect(await statusOf("scheduled_runs", "sch_rotate1")).toBe("cancelled")
    // Страница после обновления секрета не показывает.
    expect(await (await send("GET", "/account/settings?tab=connect")).text()).not.toContain(secret!)
  })

  it("отзыв main: ключ 401, отложенный отменён, кабинет открывается, перевыпуск — 409 key_revoked", async () => {
    const { fake, issued, send, schedule, statusOf } = await setup("settingsrev3")
    await schedule("sch_revoke1")
    const main = await mainOf(issued.key_id)
    const res = await send("POST", `/account/keys/${main}/revoke`)
    expect(res.status).toBe(303)
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(401)
    expect(await statusOf("scheduled_runs", "sch_revoke1")).toBe("cancelled")
    const page = await send("GET", "/account/settings?tab=connect")
    expect(page.status).toBe(200)
    const html = await page.text()
    // Отозванный ключ из списка убран; после отзыва всех ключей — форма выпуска.
    expect(html).not.toContain(`data-key="${main}"`)
    expect(html).toContain('action="/account/keys"')
    // Ключи меняются на месте: формы заменяют только #keys (cabinet.js, data-inplace).
    expect(html).toContain('<div id="keys">')
    expect(html).toContain('class="issue-key" data-inplace="keys"')
    const again = await send("POST", `/account/keys/${main}/rotate`)
    expect(again.status).toBe(409)
  })

  it("чужой Origin → 403, секрет прежний; чужой ключ — 404", async () => {
    const { fake, issued, send } = await setup("settingsorg4")
    const main = await mainOf(issued.key_id)
    const res = await send("POST", `/account/keys/${main}/rotate`, { headers: { origin: "https://evil.example" } })
    expect(res.status).toBe(403)
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(200)
    const other = await issueKey(fake)
    expect((await send("POST", `/account/keys/${await mainOf(other.key_id)}/revoke`)).status).toBe(404)
    expect((await call(fake, "GET", "/me", { token: other.key })).status).toBe(200)
  })

  it("The owner manages keys in the cabinet", async () => {
    const { fake, issued, send } = await setup("settingskeys6")
    const created = await send("POST", "/account/keys", {
      formData: [
        ["label", "ci"],
        ["scope", "runs:write"],
        ["ttl_days", "30"],
      ],
    })
    expect(created.status).toBe(200)
    expect(created.headers.get("cache-control")).toContain("no-store")
    const secret = /CAPACITYLAB_KEY=(cl_[A-Za-z0-9_-]+)/.exec(await created.text())![1]!
    const me = await call(fake, "GET", "/me", { token: secret })
    expect(me.body.access_key).toMatchObject({ label: "ci", main: false, scopes: ["runs:write"] })
    expect(Date.parse(me.body.access_key.expires_at) - Date.now()).toBeGreaterThan(29 * 24 * 3600_000)
    const id = me.body.access_key.id as string
    // Секрет показан один раз.
    const list = await (await send("GET", "/account/settings?tab=connect")).text()
    expect(list).not.toContain(secret)
    // Список: строка на ключ с правами словами; форма выпуска свёрнута за «New key», без развёрнутых галочек.
    expect(list).toContain('<ul class="key-list">')
    expect(list).toContain(`<li class="key-row" data-key="${id}">`)
    expect(list).toMatch(/<details class="new-key" data-reset[^>]*>/)
    expect(list).not.toMatch(/<details class="new-key"[^>]*open/)
    for (const word of [
      "Читать прогоны",
      "Запускать прогоны",
      "Менять настройки",
      "Управлять ключами",
      "Новый ключ",
      "Создать",
      "Отмена",
    ])
      expect(list).toContain(word)
    expect(list).toContain('type="radio" name="ttl_days"')
    expect((await send("POST", `/account/keys/${id}/revoke`)).status).toBe(303)
    expect(await (await send("GET", "/account/settings?tab=connect")).text()).not.toContain(`data-key="${id}"`)
    const revoked = await call(fake, "GET", "/me", { token: secret })
    expect([revoked.status, revoked.body.error.code]).toEqual([401, "key_revoked"])
    // Отозван один ключ, не счёт: main и кабинет работают.
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(200)
    expect((await send("GET", "/account/plans")).status).toBe(200)
    // Срок через 2 года — 400 invalid_expiry.
    const before = await countKeys(issued.key_id)
    const tooLong = await send("POST", "/account/keys", {
      formData: [
        ["label", "ci"],
        ["scope", "runs:write"],
        ["ttl_days", "730"],
      ],
    })
    expect(tooLong.status).toBe(400)
    expect(await tooLong.text()).toContain("one year")
    // Без Origin и с чужим Origin — 403, ключ не создаётся.
    expect(
      (
        await send("POST", "/account/keys", {
          formData: [
            ["label", "x"],
            ["scope", "runs:read"],
          ],
          headers: { origin: "" },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await send("POST", "/account/keys", {
          formData: [
            ["label", "x"],
            ["scope", "runs:read"],
          ],
          headers: { origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403)
    expect(await countKeys(issued.key_id)).toBe(before)
  })
})

describe("удаление аккаунта", () => {
  it("неверная почта — 400 без изменений; при идущем прогоне — 409 run_active", async () => {
    const { fake, issued, send, running } = await setup("settingsdel5")
    const wrong = await send("POST", "/account/delete", { form: { email: "b@example.com" } })
    expect(wrong.status).toBe(400)
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(200)
    await running()
    const busy = await send("POST", "/account/delete", { form: { email: "settingsdel5@example.com" } })
    expect(busy.status).toBe(409)
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(200)
  })

  it("удаление: ключ 401, прогонов, отчётов и отложенных нет, журнал на месте", async () => {
    const { fake, issued, send, schedule, now } = await setup("settingsdel6")
    const ids: string[] = []
    for (const n of [1, 2, 3]) {
      const started = await startRun(fake, issued.key, `del-${n}`, spec({ smoke: true }), now)
      ids.push(started.body.id as string)
      await db.update(runs).set({ status: "done", machinesGoneAt: now }).where(eq(runs.id, started.body.id))
      await env.REPORTS.put(`reports/${started.body.id}.html`, "<p>r</p>")
    }
    await schedule("sch_delete1")
    await env.REPORTS.put(`plans/${issued.key_id}/abc.json`, "{}")
    // Сводка, перенесённая к счёту вместе с прогоном (в её ключе — прежний счёт), и объекты, на которые D1 не сослался.
    const moved = await storeSummary(ids[0]!, summary)
    await db.update(runs).set(moved).where(eq(runs.id, ids[0]!))
    const orphans = [`summaries/${issued.key_id}/gone/a.json`, `part-summaries/${issued.key_id}/gone/0.json`]
    for (const orphan of orphans) await env.REPORTS.put(orphan, "{}")
    // Прогон, который перенесли от этого счёта к другому: его сводка лежит под этим счётом и остаётся.
    const other = await issueKey(fake)
    const kept = `summaries/${issued.key_id}/moved/a.json`
    await env.REPORTS.put(kept, JSON.stringify(summary))
    const theirs = await startRun(fake, other.key, "moved-away", spec({ smoke: true }), now)
    await db.update(runs).set({ summaryKey: kept }).where(eq(runs.id, theirs.body.id))
    const ledgerRows = async () =>
      (await db.select({ n: count() }).from(ledger).where(eq(ledger.keyId, issued.key_id)).get())?.n
    const ledgerBefore = await ledgerRows()

    const res = await send("POST", "/account/delete", { form: { email: "SettingsDel6@example.com" } })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("Аккаунт удалён")
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(401)
    expect((await db.select({ n: count() }).from(runs).where(eq(runs.keyId, issued.key_id)).get())?.n).toBe(0)
    expect(
      (await db.select({ n: count() }).from(scheduledRuns).where(eq(scheduledRuns.keyId, issued.key_id)).get())?.n,
    ).toBe(0)
    for (const id of ids) expect(await env.REPORTS.get(`reports/${id}.html`)).toBeNull()
    for (const gone of [`plans/${issued.key_id}/abc.json`, moved.summaryKey, ...orphans])
      expect(await env.REPORTS.head(gone), gone).toBeNull()
    expect(await env.REPORTS.head(kept)).not.toBeNull()
    expect(await ledgerRows()).toBe(ledgerBefore)
    const key = await db
      .select({ clerkUserId: keys.clerkUserId, email: keys.email, revokedAt: keys.revokedAt })
      .from(keys)
      .where(eq(keys.id, issued.key_id))
      .get()
    expect(key).toMatchObject({ clerkUserId: null, email: null })
    expect(key?.revokedAt).not.toBeNull()
  })
})

// #697
describe("удаление аккаунта: машины и гонки", () => {
  const runsOf = async (keyId: string) => db.select().from(runs).where(eq(runs.keyId, keyId))
  const markOf = async (keyId: string) =>
    (await db.select({ at: keys.deleteRequestedAt }).from(keys).where(eq(keys.id, keyId)).get())!.at

  it("Fly не подтвердил машины закрытого прогона — 409, данные на месте; подтвердил — удаляется", async () => {
    const { fake, issued, send, now } = await setup("settingsdel8")
    const id = (await startRun(fake, issued.key, "held", spec({ smoke: true }), now)).body.id as string
    const token = fake.state.started.at(-1)!.runToken
    await call(fake, "GET", `/runs/${id}/job`, { token, now })
    fake.state.destroyFails = true
    await call(fake, "PUT", `/runs/${id}/result`, { token, now: now + 5_000, body: summary })
    // Старше окна cron: сам он машины больше не уничтожает, это делает сама просьба удалить аккаунт.
    await db
      .update(runs)
      .set({ finishedAt: now - 8 * 86_400_000 })
      .where(eq(runs.id, id))
    const form = { email: "settingsdel8@example.com" }
    const refused = await send("POST", "/account/delete", { form })
    expect(refused.status).toBe(409)
    expect(await refused.text()).toContain("not confirmed destroyed")
    expect(await runsOf(issued.key_id)).toHaveLength(1)
    fake.state.destroyFails = false
    expect((await send("POST", "/account/delete", { form })).status).toBe(200)
    expect(await runsOf(issued.key_id)).toHaveLength(0)
    expect(await markOf(issued.key_id)).toBeNull()
  })

  it("прогон успел стартовать до закрытия счёта: счёт закрыт, прогон не теряет машин, данные удаляет cron после него", async () => {
    const { fake, issued, running, now } = await setup("settingsdel9")
    const account = { keyId: issued.key_id, userId: "user_settingsdel9" }
    let raced = ""
    const racing: ModelPort = {
      ...fake.credits,
      access: {
        ...fake.credits.access,
        send: async (command) => {
          if (command._tag === "CloseAccount") raced = await running()
          return fake.credits.access.send(command)
        },
      },
    }
    await deleteAccount(env, fake.launcher, db, racing, account, now)
    expect((await call(fake, "GET", "/me", { token: issued.key })).status).toBe(401)
    expect((await runsOf(issued.key_id)).map((row) => row.id)).toEqual([raced])
    expect(await purgeAccounts(env, fake.credits, now + 60_000)).toBe(0)
    await db.update(runs).set({ status: "done", machinesGoneAt: 1 }).where(eq(runs.id, raced))
    expect(await purgeAccounts(env, fake.credits, now + 120_000)).toBe(1)
    expect(await runsOf(issued.key_id)).toHaveLength(0)
    expect(await purgeAccounts(env, fake.credits, now + 180_000)).toBe(0)
  })

  it("R2 не ответил: счёт закрыт, данные доудаляет cron", async () => {
    const { fake, issued, running, now } = await setup("settingsdel10")
    const account = { keyId: issued.key_id, userId: "user_settingsdel10" }
    const id = await running()
    await db.update(runs).set({ status: "done", machinesGoneAt: 1 }).where(eq(runs.id, id))
    await env.REPORTS.put(`plans/${issued.key_id}/left.json`, "{}")
    const down = {
      list: () => Promise.reject(new Error("R2 is down")),
      delete: () => Promise.reject(new Error("R2 is down")),
    }
    await deleteAccount({ ...env, REPORTS: down as unknown as R2Bucket }, fake.launcher, db, fake.credits, account, now)
    expect(await markOf(issued.key_id)).toBe(now)
    expect(await purgeAccounts(env, fake.credits, now + 60_000)).toBe(1)
    expect(await env.REPORTS.head(`plans/${issued.key_id}/left.json`)).toBeNull()
    expect(await runsOf(issued.key_id)).toHaveLength(0)
  })

  it("модель не ответила: счёт открыт, cron данные не трогает, повтор удаляет", async () => {
    const { fake, issued, running, now } = await setup("settingsdel11")
    const account = { keyId: issued.key_id, userId: "user_settingsdel11" }
    const id = await running()
    await db.update(runs).set({ status: "done", machinesGoneAt: 1 }).where(eq(runs.id, id))
    await expect(deleteAccount(env, fake.launcher, db, withCreditsDown(fake).credits, account, now)).rejects.toThrow()
    expect(await purgeAccounts(env, fake.credits, now + 60_000)).toBe(0)
    // Отзыв оператором просьбу не исполняет: счёт модель так и не закрыла, клиент мог передумать.
    await call(fake, "POST", `/admin/keys/${issued.key_id}/revoke`, { token: OPERATOR })
    expect(await purgeAccounts(env, fake.credits, now + 90_000)).toBe(0)
    expect(await runsOf(issued.key_id)).toHaveLength(1)
    await deleteAccount(env, fake.launcher, db, fake.credits, account, now + 120_000)
    expect(await runsOf(issued.key_id)).toHaveLength(0)
  })
})

describe("пояс клиента на страницах", () => {
  it("время прогона — в поясе cookie с подписью; неверная cookie и её отсутствие — UTC", async () => {
    const { send, running, cookie } = await setup("settingstz7")
    const id = await running()
    const moscow = await (
      await send("GET", `/account/runs/${id}`, { headers: { cookie: `${cookie}; tz=Europe%2FMoscow` } })
    ).text()
    expect(moscow).toContain('<span class="tz">Europe/Moscow</span>')
    const bad = await (
      await send("GET", `/account/runs/${id}`, { headers: { cookie: `${cookie}; tz=Mars%2FBase` } })
    ).text()
    expect(bad).toContain('<span class="tz">UTC</span>')
    const none = await (await send("GET", "/account/runs")).text()
    expect(none).toContain('<caption class="tz">UTC</caption>')
  })
})
