// Правила, которые нельзя упростить: проверяются на границе HTTP с настоящими D1 и R2.
import { env } from "cloudflare:workers"
import { CreditsUnavailable } from "../shared/credits"
import { Effect, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "@effect/vitest"
import { START_GRACE_MS, FINISH_GRACE_MS, STOP_RESULT_MS, closeRun, reconcile, releaseMachines } from "../src/runs"
import { invites, keys, ledger, runs } from "../src/db"
import { count, eq } from "drizzle-orm"
import { FlyLauncher, flyLauncher } from "../src/fly"
import { creditsPerMinute, partPrice, planRegions, requireSearchSplits, selectGeneratorGuest } from "../src/rules"
import { histogramOf } from "../shared/analysis/histogram"
import { capacityVerdict, heldTargetRps, stageElapsed } from "../shared/analysis/report"
import { DEFAULT_WINDOW_TZ, WindowInput } from "../shared/requests"
import { hostProver, requireOwnAddresses } from "../src/proof"
import { checkWindow, isOpen, parseWindows, windowHost } from "../src/windows"
import {
  balanceOf,
  call,
  claim,
  db,
  loadStarted,
  fakeLauncher,
  issueKey,
  issueOpenInvite,
  ledgerOf,
  OPERATOR,
  ORIGIN,
  spec,
  runRow,
  startRun,
  summary,
  withCreditsDown,
  specPatched,
  type Fake,
  signedIn,
} from "./helpers"
import { handle } from "../src/app"
import { requireQuietDemo } from "../src/demo"

// Хранилище общее на файл, а reconcile закрывает все просроченные прогоны,
// поэтому проверяем состояние своего прогона, а не число закрытых.
const statusOf = async (runId: string) =>
  (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)).get())?.status

describe("ключ", () => {
  it("хранится только хэшем и показывается один раз", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const row = await db.select().from(keys).where(eq(keys.id, key_id)).get()
    expect(JSON.stringify(row)).not.toContain(key)
    const listed = await call(fake, "GET", "/admin/keys", { token: OPERATOR })
    expect(JSON.stringify(listed.body)).not.toContain(key)
  })

  it("список ключей у оператора показывает баланс по журналу", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const balanceListed = async () =>
      (await call(fake, "GET", "/admin/keys", { token: OPERATOR })).body.keys.find((k: any) => k.key_id === key_id)
        .balance
    expect(await balanceListed()).toBe(10)
    expect((await startRun(fake, key, "charged")).status).toBe(202)
    expect(await balanceListed()).toBe(9)
    expect(await balanceListed()).toBe(await balanceOf(key_id))
  })

  it("без ключа, с чужим или отозванным ключом прогон не принимается", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    expect((await call(fake, "POST", "/runs", { body: spec() })).status).toBe(401)
    expect((await startRun(fake, "cl_wrong", "a")).status).toBe(401)
    await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
    expect((await startRun(fake, key, "b")).status).toBe(401)
    expect(fake.state.started).toHaveLength(0)
  })

  it("операторские адреса закрыты ключом пользователя", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    expect((await call(fake, "GET", "/admin/keys", { token: key })).status).toBe(401)
    expect((await call(fake, "GET", "/admin/keys")).status).toBe(401)
  })

  it("ротация меняет секрет и останавливает активный прогон, но сохраняет баланс и историю", async () => {
    const fake = fakeLauncher()
    const { key: oldKey, key_id } = await issueKey(fake)
    const run = await startRun(fake, oldKey, "before-rotate")
    expect(run.status).toBe(202)

    const rotated = await call(fake, "POST", `/admin/keys/${key_id}/rotate`, { token: OPERATOR })
    expect(rotated.status).toBe(200)
    expect(rotated.body).toMatchObject({ key_id, stopped_runs: [run.body.id] })
    const newKey = rotated.body.key as string
    expect(newKey).not.toBe(oldKey)
    expect([...new Set(fake.state.destroyed)]).toEqual([run.body.id])

    // Старый секрет больше не работает.
    expect((await call(fake, "GET", "/me", { token: oldKey })).status).toBe(401)
    // Новый секрет видит тот же баланс, журнал и прошлый прогон, и может запускать новый.
    const me = await call(fake, "GET", "/me", { token: newKey })
    expect(me.status).toBe(200)
    // Остановленный прогон не успел забрать задание: возвращён целиком.
    expect(me.body.balance).toBe(10)
    expect(me.body.runs.map((r: { id: string }) => r.id)).toEqual([run.body.id])
    expect((await startRun(fake, newKey, "after-rotate")).status).toBe(202)

    // Отозванный ключ перевыпустить нельзя.
    await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
    const afterRevoke = await call(fake, "POST", `/admin/keys/${key_id}/rotate`, { token: OPERATOR })
    expect([afterRevoke.status, afterRevoke.body.error.code]).toEqual([409, "key_revoked"])
  })

  it("оператор может добавлять, удалять и заменять хосты выданного ключа, и мультидоменный прогон допускается", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { hosts: ["shop.example.com"] })

    // Мультидоменный spec (shop + api) сначала отклонён 403, т.к. api.example.com нет в ключе.
    const base = spec({ origin: "https://shop.example.com" })
    const multiSpec = {
      region: "fra",
      spec: {
        ...base.spec,
        targetBaseUrls: {
          shop: "https://shop.example.com",
          api: "https://api.example.com",
        },
        operations: [
          { id: "op_shop", deploymentId: "shop", method: "GET", path: "/home", headers: {} },
          { id: "op_api", deploymentId: "api", method: "POST", path: "/api/cart", headers: {} },
        ],
        scenarios: [{ ...base.spec.scenarios[0]!, deploymentId: "shop", operationId: "op_shop" }],
      },
    }
    const refused = await startRun(fake, key, "multi-before", multiSpec)
    expect([refused.status, refused.body.error.code]).toEqual([403, "host_not_allowed"])

    // Добавляем api.example.com к существующему ключу.
    const added = await call(fake, "POST", `/admin/keys/${key_id}/hosts`, {
      token: OPERATOR,
      body: { add: ["api.example.com", "shop.example.com"] },
    })
    expect(added.status).toBe(200)
    expect(added.body.allowed_hosts).toEqual(["shop.example.com", "api.example.com"])

    // Операция с неизвестным deploymentId отклоняется 400.
    const badDep = await startRun(fake, key, "bad-dep", {
      region: "fra",
      spec: {
        ...multiSpec.spec,
        operations: [{ id: "op_x", deploymentId: "ghost", method: "GET", path: "/", headers: {} }],
      },
    })
    expect([badDep.status, badDep.body.error.code]).toEqual([400, "invalid_request"])

    // Теперь мультидоменный прогон принимается и сохраняет оба origin.
    const accepted = await startRun(fake, key, "multi-after", multiSpec)
    expect(accepted.status).toBe(202)
    expect(accepted.body.target.origins).toEqual(["https://shop.example.com", "https://api.example.com"])

    // Удаление последнего хоста запрещено, а замена hosts и отзыв работают по правилам.
    const empty = await call(fake, "POST", `/admin/keys/${key_id}/hosts`, {
      token: OPERATOR,
      body: { remove: ["shop.example.com", "api.example.com"] },
    })
    expect([empty.status, empty.body.error.code]).toEqual([400, "invalid_request"])

    const replaced = await call(fake, "POST", `/admin/keys/${key_id}/hosts`, {
      token: OPERATOR,
      body: { hosts: ["auth.example.com"] },
    })
    expect(replaced.status).toBe(200)
    expect(replaced.body.allowed_hosts).toEqual(["auth.example.com"])

    await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
    const afterRevoke = await call(fake, "POST", `/admin/keys/${key_id}/hosts`, {
      token: OPERATOR,
      body: { add: ["new.example.com"] },
    })
    expect([afterRevoke.status, afterRevoke.body.error.code]).toEqual([409, "key_revoked"])
  })
})

describe("отказ до списания", () => {
  it("чужой хост и опасные пути/заголовки/DNS: отказ, кредит цел, машина не запускалась", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    for (const origin of [
      "https://evil.example.org",
      "https://shop.example.com.evil.org",
      "https://shop.example.com:8443",
      "https://sub.shop.example.com",
    ]) {
      const refused = await startRun(fake, key, origin, spec({ origin }))
      expect(refused.status, origin).toBe(403)
      expect(refused.body.error.code).toBe("host_not_allowed")
    }
    expect((await startRun(fake, key, "creds", spec({ origin: "https://shop.example.com@evil.org" }))).status).toBe(400)
    expect((await startRun(fake, key, "origin-path", spec({ origin: "https://shop.example.com/api" }))).status).toBe(
      400,
    )
    expect((await startRun(fake, key, "host-header", spec({ headers: { Host: "evil.org" } }))).status).toBe(400)
    expect((await startRun(fake, key, "proto-rel", spec({ path: "//evil.org/steal" }))).status).toBe(400)
    expect((await startRun(fake, key, "abs-path", spec({ path: "https://evil.org/steal" }))).status).toBe(400)
    expect((await startRun(fake, key, "dns-hosts", spec({ hosts: { "shop.example.com": "127.0.0.1" } }))).status).toBe(
      400,
    )
    expect(
      (await startRun(fake, key, "transport", spec({ extraSpec: { trustedSourceTransport: { mode: "raw" } } }))).status,
    ).toBe(400)
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
  })

  it("обязательные секреты и имена слотов проверяются до списания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const missing = await startRun(fake, key, "missing-sec", spec({ requiredSecretEnv: ["CAPACITYLAB_SECRET_0"] }))
    expect([missing.status, missing.body.error.code]).toEqual([400, "missing_secret"])
    const badSlot = await startRun(fake, key, "bad-slot", spec({ secrets: { NOT_A_SLOT: "secret" } }))
    expect([badSlot.status, badSlot.body.error.code]).toEqual([400, "invalid_request"])
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
  })

  it("частота и длительность выше потолка: 422, кредит цел", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const fast = await startRun(fake, key, "fast", spec({ rps: 51 }))
    expect([fast.status, fast.body.error.code]).toEqual([422, "rps_over_limit"])
    const long = await startRun(fake, key, "long", spec({ duration_s: 61 }))
    expect([long.status, long.body.error.code]).toEqual([422, "duration_over_limit"])
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
  })

  it("ключ нельзя выдать с потолками выше жёстких потолков сервиса", async () => {
    const fake = fakeLauncher()
    const issued = await call(fake, "POST", "/admin/keys", {
      token: OPERATOR,
      body: { label: "big", hosts: ["a.example.com"], max_rps: 1001, max_duration_s: 60 },
    })
    expect([issued.status, issued.body.error.code]).toEqual([422, "over_hard_limit"])
  })

  it("произвольный скрипт и лишние поля на верхнем уровне не принимаются", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const refused = await startRun(fake, key, "script", spec({ extraTop: { script: "export default () => {}" } }))
    expect([refused.status, refused.body.error.code]).toEqual([400, "invalid_request"])
    expect(await balanceOf(key_id)).toBe(10)
  })

  it("не хватает кредита: 402, ничего не списано", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 1, max_duration_s: 120 })
    // Две минуты performance-1x стоят 2 кредита.
    const refused = await startRun(fake, key, "big", spec({ rps: 50, duration_s: 120 }))
    expect([refused.status, refused.body.error.code]).toEqual([402, "insufficient_credit"])
    expect(refused.body.error).toMatchObject({ price: 2, balance: 1 })
    expect(await balanceOf(key_id)).toBe(1)
    expect(fake.state.started).toHaveLength(0)
    // Заявка удалена: ни прогона, ни строки charge; повтор того же запроса — снова 402.
    expect((await db.select({ n: count() }).from(runs).where(eq(runs.keyId, key_id)).get())?.n).toBe(0)
    expect((await ledgerOf(key_id)).filter((row) => row.kind === "charge")).toEqual([])
    expect((await startRun(fake, key, "big", spec({ rps: 50, duration_s: 120 }))).status).toBe(402)
  })

  it("smoke-прогон (shared-iterations 1/1) допускается и стоит 1 кредит", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 2 })
    const started = await startRun(fake, key, "smoke-1", spec({ smoke: true }))
    expect(started.status).toBe(202)
    expect(started.body.price).toBe(1)
    expect(await balanceOf(key_id)).toBe(1)
    const state = await call(fake, "GET", `/runs/${started.body.id}`, { token: key })
    expect(state.body.target).toMatchObject({
      origin: "https://shop.example.com",
      smoke: true,
      rps: 1,
      duration_s: 10,
      planned_iterations: 1,
    })
  })
})

describe("долгие и большие прогоны", () => {
  it("3-часовой прогон принимается, машина живёт длительность + 60 с и подобрана под нагрузку", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { max_rps: 200, max_duration_s: 10_800, credits: 2000 })
    const started = await startRun(fake, key, "soak", spec({ rps: 100, duration_s: 10_800, maxVUs: 600 }))
    expect(started.status).toBe(202)
    // 180 минут performance-1x: 100 rps движок держит на 1 vCPU, длительность машину не меняет.
    expect(started.body.price).toBe(180)
    expect(fake.state.started[0]).toMatchObject({
      maxSeconds: 10_860,
      guest: { cpu_kind: "performance", cpus: 1, memory_mb: 2048 },
    })
  })

  it("размер машины — по нагрузке движка, память — 2 GB на vCPU", () => {
    const g = (requestRate: number, perIterationRate = 0) =>
      selectGeneratorGuest({ engine: { requestRate, perIterationRate, sessions: 0 } })
    expect(g(20)).toEqual({ cpu_kind: "performance", cpus: 1, memory_mb: 2048 })
    expect(g(750).cpus).toBe(1)
    expect(g(751).cpus).toBe(2)
    expect(g(1500).cpus).toBe(2)
    expect(g(1501)).toEqual({ cpu_kind: "performance", cpus: 4, memory_mb: 8192 })
    expect(g(0, 300).cpus).toBe(4)
  })
})

describe("учебный магазин (6.25)", () => {
  const origin = "https://demo.capacitylab.dev"

  it("любой ключ грузит его без доказательства, второй прогон счёта ждёт и с allow_overlap", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    expect((await startRun(fake, key, "first", spec({ origin }))).status).toBe(202)
    for (const [id, body] of [
      ["second", spec({ origin })],
      ["third", { ...spec({ origin }), allow_overlap: true }],
    ] as const) {
      const busy = await startRun(fake, key, id, body)
      expect([busy.status, busy.body.error.code]).toEqual([409, "demo_limit"])
    }
    expect(await ledgerOf(key_id)).toHaveLength(2)
  })

  it("21 итерация/с и 121 с — demo_limit без списания, и для ключа со своим хостом в списке", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { hosts: ["demo.capacitylab.dev"], max_duration_s: 600 })
    for (const over of [{ rps: 21 }, { duration_s: 121 }]) {
      const refused = await startRun(fake, key, JSON.stringify(over), spec({ origin, ...over }))
      expect([refused.status, refused.body.error.code]).toEqual([422, "demo_limit"])
    }
    expect(await ledgerOf(key_id)).toHaveLength(1)
    expect(fake.state.started).toHaveLength(0)
  })

  it("чужой порт и http на том же имени — не магазин", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const other = await startRun(fake, key, "port", spec({ origin: `${origin}:8443` }))
    expect(other.status).not.toBe(202)
  })

  it("шумный стенд: такой прогон эталоном не закрепить", async () => {
    const said = (body: string) => (async () => new Response(body)) as unknown as typeof fetch
    const noisy = requireQuietDemo(said('{"noisy":true,"runs":1}'), { id: "r1" }, [origin])
    await expect(noisy).rejects.toMatchObject({ code: "baseline_not_eligible" })
    await requireQuietDemo(said('{"noisy":false,"runs":1}'), { id: "r1" }, [origin])
    await requireQuietDemo(said("<html>"), { id: "r1" }, [origin])
    await requireQuietDemo(said('{"noisy":true}'), { id: "r1" }, ["https://shop.example.com"])
  })
})

describe("параллельные прогоны, оверлап и key:limits", () => {
  it("второй прогон на тот же хост без allow_overlap: 409 host_busy и одно списание", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const first = await startRun(fake, key, "one")
    expect(first.status).toBe(202)
    const second = await startRun(fake, key, "two")
    expect([second.status, second.body.error.code]).toEqual([409, "host_busy"])
    expect(second.body.error.run_id).toBe(first.body.id)
    expect(second.body.error.message).toContain("allowOverlap")
    expect(await ledgerOf(key_id)).toHaveLength(2) // начисление и одно списание
    expect(fake.state.started).toHaveLength(1)
  })

  it("два одновременных запроса на один хост без allow_overlap: принят ровно один", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const results = await Promise.all([startRun(fake, key, "left"), startRun(fake, key, "right")])
    expect(results.map((r) => r.status).sort()).toEqual([202, 409])
    expect(await balanceOf(key_id)).toBe(9)
    expect(fake.state.started).toHaveLength(1)
  })

  it("разные хосты идут параллельно в рамках max_concurrent_runs и суммарного max_rps; smoke не блокируется", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, {
      hosts: ["a.example.com", "b.example.com", "c.example.com"],
      max_rps: 50,
      max_concurrent_runs: 3,
      credits: 20,
    })
    const a = await startRun(fake, key, "r-a", spec({ origin: "https://a.example.com", rps: 30 }))
    expect(a.status).toBe(202)
    const b = await startRun(fake, key, "r-b", spec({ origin: "https://b.example.com", rps: 20 }))
    expect(b.status).toBe(202)
    // Свободный rps ключа исчерпан (30 + 20 = 50): третий прогон на 10 rps получает 409 rps_busy.
    const rpsBusy = await startRun(fake, key, "r-c", spec({ origin: "https://c.example.com", rps: 10 }))
    expect([rpsBusy.status, rpsBusy.body.error.code]).toEqual([409, "rps_busy"])
    expect(rpsBusy.body.error).toMatchObject({ active_rps: 50, available_rps: 0, max_rps: 50 })
    // Smoke не тратит активный rps и не блокируется оверлапом.
    const smoke = await startRun(fake, key, "r-smoke", spec({ origin: "https://a.example.com", smoke: true }))
    expect(smoke.status).toBe(202)
    // Теперь все 3 слота заняты: четвёртый получает 409 too_many_active_runs.
    const slotBusy = await startRun(fake, key, "r-4", spec({ origin: "https://c.example.com", smoke: true }))
    expect([slotBusy.status, slotBusy.body.error.code]).toEqual([409, "too_many_active_runs"])
    // Отзыв ключа останавливает все три активных прогона.
    const revoked = await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
    expect(revoked.status).toBe(200)
    expect(revoked.body.stopped_runs).toHaveLength(3)
  })

  it("allow_overlap: true пускает второй прогон на тот же хост, помечает оба overlapped и не берёт в автобазу", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { max_rps: 60, credits: 20 })
    const first = await startRun(fake, key, "ov-1", spec({ rps: 20 }))
    expect(first.status).toBe(202)
    const second = await startRun(fake, key, "ov-2", { ...spec({ rps: 20 }), allow_overlap: true })
    expect(second.status).toBe(202)
    expect(second.body.target.overlapped).toBe(true)
    const firstState = await call(fake, "GET", `/runs/${first.body.id}`, { token: key })
    expect(firstState.body.target.overlapped).toBe(true)

    // Завершаем оба прогона и проверяем предупреждение в отчёте и исключение из автосравнения.
    const [j1, j2] = fake.state.started
    await claim(fake, `/runs/${first.body.id}/job`, { token: j1!.runToken })
    await call(fake, "PUT", `/runs/${first.body.id}/result`, { token: j1!.runToken, body: summary })
    await claim(fake, `/runs/${second.body.id}/job`, { token: j2!.runToken })
    await call(fake, "PUT", `/runs/${second.body.id}/result`, { token: j2!.runToken, body: summary })
    const report = await call(fake, "GET", `/reports/${second.body.id}`, { token: key })
    expect(report.body).toContain("Another run on the same address")

    // Третий чистый прогон не сравнивается с overlapped-прогонами.
    const third = await startRun(fake, key, "ov-3", spec({ rps: 20 }))
    expect(third.status).toBe(202)
    const j3 = fake.state.started[2]!
    await claim(fake, `/runs/${third.body.id}/job`, { token: j3.runToken })
    await call(fake, "PUT", `/runs/${third.body.id}/result`, { token: j3.runToken, body: summary })
    const done3 = await call(fake, "GET", `/runs/${third.body.id}`, { token: key })
    expect(done3.body.summary.previous).toBeUndefined()
  })

  it("allow_overlap: отказ Fly в запуске второго прогона не помечает первый overlapped", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { max_rps: 60, credits: 20 })
    const first = await startRun(fake, key, "ovr-1", spec({ rps: 20 }))
    expect(first.status).toBe(202)
    fake.state.outcome = "refused"
    const second = await startRun(fake, key, "ovr-2", { ...spec({ rps: 20 }), allow_overlap: true })
    expect([second.status, second.body.error.code]).toEqual([502, "launch_failed"])
    const firstState = await call(fake, "GET", `/runs/${first.body.id}`, { token: key })
    expect(firstState.body.target.overlapped).toBeUndefined()
  })

  it("оператор поднимает лимиты ключа одной командой POST /admin/keys/:id/limits (включая max_rps > HARD_MAX_RPS для параллельных прогонов)", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, {
      hosts: ["a.example.com", "b.example.com"],
      max_rps: 50,
      max_duration_s: 60,
      credits: 50,
    })
    const updated = await call(fake, "POST", `/admin/keys/${key_id}/limits`, {
      token: OPERATOR,
      body: { max_rps: 1600, max_duration_s: 600, max_concurrent_runs: 4 },
    })
    expect(updated.status).toBe(200)
    expect(updated.body).toEqual({
      key_id,
      max_rps: 1600,
      max_duration_s: 600,
      max_concurrent_runs: 4,
      static_egress: false,
      private_reports: false,
      max_request_bytes: 2_097_152,
      max_workflows: 32,
      max_machines: 8,
      max_secrets: 16,
    })
    // Одиночный прогон выше 1000 rps всё равно ограничен HARD_MAX_RPS (422), а два по 800 идут параллельно.
    const tooBig = await startRun(
      fake,
      key,
      "too-big",
      spec({ origin: "https://a.example.com", rps: 1001, maxVUs: 2500 }),
    )
    expect([tooBig.status, tooBig.body.error.code]).toEqual([422, "rps_over_limit"])
    const r1 = await startRun(fake, key, "p1", spec({ origin: "https://a.example.com", rps: 800, maxVUs: 1000 }))
    const r2 = await startRun(fake, key, "p2", spec({ origin: "https://b.example.com", rps: 800, maxVUs: 1000 }))
    expect([r1.status, r2.status]).toEqual([202, 202])
    const me = await call(fake, "GET", "/me", { token: key })
    expect(me.body).toMatchObject({
      max_rps: 1600,
      single_run_max_rps: 1000,
      max_concurrent_runs: 4,
      active_runs: 2,
      active_rps: 1600,
    })
  })
})

describe("повтор запроса", () => {
  it("тот же Idempotency-Key возвращает тот же прогон и не списывает дважды", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const first = await startRun(fake, key, "retry-1")
    const again = await startRun(fake, key, "retry-1")
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ id: first.body.id, replayed: true })
    expect(await balanceOf(key_id)).toBe(9)
    expect(fake.state.started).toHaveLength(1)
  })

  /** Модель, которая `times` раз подряд списывает, а ответ теряет. */
  const launchAnswerLost = (fake: Fake, times: number): Fake => {
    let left = times
    const launch: Fake["credits"]["launch"] = async (input) => {
      if (left-- <= 0) return fake.credits.launch(input)
      await fake.credits.launch(input)
      throw new CreditsUnavailable(null, "answer lost")
    }
    return { ...fake, credits: { ...fake.credits, launch } }
  }

  // #768
  it("ответ модели на запуск потерян один раз: запрос повторяет его сам — одно списание, один набор машин", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const run = await startRun(launchAnswerLost(fake, 1), key, "answer-lost-once")
    expect([run.status, run.body.status]).toEqual([202, "starting"])
    expect(fake.state.started).toHaveLength(1)
    expect((await runRow(run.body.id))!.launchClaimedAt).not.toBeNull()
    expect(await balanceOf(key_id)).toBe(9)
  })

  it("модель не ответила и на повтор, а прогон создан: машин нет, клиент получает тот же прогон, сверка возвращает всё", async () => {
    const t0 = 1_800_000_000_000
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    expect((await startRun(launchAnswerLost(fake, 2), key, "answer-lost", spec(), t0)).status).toBe(503)
    const again = await startRun(fake, key, "answer-lost", spec(), t0 + 1_000)
    expect([again.status, again.body.replayed]).toEqual([200, true])
    expect(fake.state.started).toEqual([])
    await reconcile(env, fake.launcher, fake.credits, t0 + START_GRACE_MS)
    expect(await balanceOf(key_id)).toBe(10)
    expect((await startRun(fake, key, "answer-lost", spec(), t0 + START_GRACE_MS + 1_000)).body).toMatchObject({
      id: again.body.id,
      status: "failed",
      replayed: true,
    })
  })

  it("одновременный повтор того же запроса: один прогон, одно списание, машины создаёт один запрос", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const [a, b] = await Promise.all([startRun(fake, key, "same"), startRun(fake, key, "same")])
    // Второй пришёл, пока первый ждал модель счёта, — или уже после: в обоих случаях это повтор того же прогона.
    expect([a.status, b.status].sort()).toEqual([200, 202])
    expect(b.body.id).toBe(a.body.id)
    expect((await startRun(fake, key, "same")).body).toMatchObject({ id: a.body.id, replayed: true })
    expect(await balanceOf(key_id)).toBe(9)
    expect(fake.state.started).toHaveLength(1)
  })

  it("тот же Idempotency-Key с другим описанием: 409", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    await startRun(fake, key, "k")
    const other = await startRun(fake, key, "k", spec({ rps: 21 }))
    expect([other.status, other.body.error.code]).toEqual([409, "idempotency_key_reused"])
    expect(await balanceOf(key_id)).toBe(9)
  })
})

describe("списание моделью счёта (account-domain)", () => {
  it("модель не ответила: 503 credits_unavailable, машины нет, прогон не виден; повтор того же ключа запускает прогон", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const down = await startRun(withCreditsDown(fake), key, "down")
    expect([down.status, down.body.error.code]).toEqual([503, "credits_unavailable"])
    expect(fake.state.started).toHaveLength(0)
    expect(await balanceOf(key_id)).toBe(10)
    expect((await call(fake, "GET", "/runs", { token: key })).body.runs).toEqual([])
    expect((await call(fake, "GET", "/me", { token: key })).body.runs ?? []).toEqual([])
    // Модель прогона не создала: повтор бросает прежнюю заявку и запускается как новый.
    const again = await startRun(fake, key, "down")
    expect([again.status, again.body.replayed]).toEqual([202, false])
    expect(await db.select().from(runs).where(eq(runs.keyId, key_id))).toHaveLength(1)
    expect(fake.state.started).toHaveLength(1)
    expect(await balanceOf(key_id)).toBe(9)
  })

  it("резерв не закрывает ни сверка, ни остановка ключа: возврата за несписанный прогон нет", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const t0 = 1_800_000_000_000
    expect((await startRun(withCreditsDown(fake), key, "down", spec(), t0)).status).toBe(503)
    await reconcile(env, fake.launcher, fake.credits, t0 + START_GRACE_MS + 60_000)
    expect(
      (await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR, now: t0 + START_GRACE_MS + 61_000 }))
        .status,
    ).toBe(200)
    expect((await ledgerOf(key_id)).filter((row) => row.kind === "refund")).toEqual([])
    expect(await balanceOf(key_id)).toBe(10)
    expect(
      await db
        .select({ status: runs.status, chargedAt: runs.chargedAt })
        .from(runs)
        .where(eq(runs.keyId, key_id))
        .get(),
    ).toEqual({ status: "starting", chargedAt: null })
  })

  // Изменение поведения 2 (run-in-model): прогон закрывается сразу, а не сверкой через 2 минуты.
  it("ключ отозван, пока модель создавала прогон: 401 key_revoked, прогон закрыт сразу с полным возвратом, машин нет", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const revokingDuringLaunch = {
      ...fake,
      credits: {
        ...fake.credits,
        launch: async (input: Parameters<typeof fake.credits.launch>[0]) => {
          expect(
            (await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })).body.stopped_runs,
          ).toEqual([])
          return fake.credits.launch(input)
        },
      },
    }
    const run = await startRun(revokingDuringLaunch, key, "revoked-mid-launch")
    expect([run.status, run.body.error.code]).toEqual([401, "key_revoked"])
    expect(fake.state.started).toHaveLength(0)
    const row = await db
      .select({ status: runs.status, error: runs.error, price: runs.price, refunded: runs.refunded })
      .from(runs)
      .where(eq(runs.keyId, key_id))
      .get()
    expect(row).toMatchObject({ status: "failed", error: "key_revoked" })
    expect(row!.refunded).toBe(row!.price)
  })

  it("два разных прогона одного ключа наперегонки при кредитах на один: один принят, другой 402, баланс не ниже нуля", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 1, max_concurrent_runs: 2 })
    const results = await Promise.all([
      startRun(fake, key, "race-a", { ...spec({ rps: 20 }), allow_overlap: true }),
      startRun(fake, key, "race-b", { ...spec({ rps: 20 }), allow_overlap: true }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([202, 402])
    expect(await balanceOf(key_id)).toBe(0)
    expect(fake.state.started).toHaveLength(1)
    expect((await call(fake, "GET", "/runs", { token: key })).body.runs).toHaveLength(1)
  })
})

describe("журнал баланса и компенсация", () => {
  it("компенсация начисляется, повтор с тем же основанием не удваивает", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const credit = { amount: 5, kind: "compensation", ref: "ticket-17", note: "цель лежала" }
    const first = await call(fake, "POST", `/admin/keys/${key_id}/credit`, { token: OPERATOR, body: credit })
    expect(first.body).toMatchObject({ applied: true, balance: 15 })
    const repeat = await call(fake, "POST", `/admin/keys/${key_id}/credit`, { token: OPERATOR, body: credit })
    expect(repeat.body).toMatchObject({ applied: false, balance: 15 })
    expect(await ledgerOf(key_id)).toEqual([
      { amount: 10, kind: "grant", ref: "issue" },
      { amount: 5, kind: "compensation", ref: "ticket-17" },
    ])
  })

  it("причины модели (charge:, refund:, compensate:, carry-over:) оператору недоступны: 400 ref_reserved, журнал прежний", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    for (const ref of ["refund:run_1", "charge:run_1", "compensate:run_1:x", "carry-over:1"]) {
      const refused = await call(fake, "POST", `/admin/keys/${key_id}/credit`, {
        token: OPERATOR,
        body: { amount: 5, kind: "compensation", ref },
      })
      expect([refused.status, refused.body.error.code]).toEqual([400, "ref_reserved"])
    }
    expect(await ledgerOf(key_id)).toEqual([{ amount: 10, kind: "grant", ref: "issue" }])
  })

  it("модель счёта не ответила: начисление 503 credits_unavailable, повтор с тем же ref начисляет один раз", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    const credit = { amount: 5, kind: "compensation", ref: "ticket-18" }
    const down = await call(withCreditsDown(fake), "POST", `/admin/keys/${key_id}/credit`, {
      token: OPERATOR,
      body: credit,
    })
    expect([down.status, down.body.error.code]).toEqual([503, "credits_unavailable"])
    expect(await balanceOf(key_id)).toBe(10)
    expect(
      (await call(fake, "POST", `/admin/keys/${key_id}/credit`, { token: OPERATOR, body: credit })).body,
    ).toMatchObject({ applied: true, balance: 15 })
    expect(
      (await call(fake, "POST", `/admin/keys/${key_id}/credit`, { token: OPERATOR, body: credit })).body,
    ).toMatchObject({ applied: false, balance: 15 })
  })

  it("выдача ключа, когда начисление не ответило: ключ выдан без кредитов, а note говорит, как их начислить", async () => {
    const fake = fakeLauncher()
    // Счёт открывает модель доступа; не ответило только начисление кредитов.
    const grantDown = { ...fake, credits: { ...withCreditsDown(fake).credits, access: fake.credits.access } }
    const issued = await call(grantDown, "POST", "/admin/keys", {
      token: OPERATOR,
      body: { label: "test", hosts: ["shop.example.com"], max_rps: 50, max_duration_s: 60, credits: 10 },
    })
    expect(issued.status).toBe(201)
    expect(issued.body.key).toMatch(/^cl_/)
    expect(issued.body.balance).toBe(0)
    expect(issued.body.note).toContain(`POST /admin/keys/${issued.body.key_id}/credit and ref "issue"`)
    const credit = await call(fake, "POST", `/admin/keys/${issued.body.key_id}/credit`, {
      token: OPERATOR,
      body: { amount: 10, kind: "grant", ref: "issue" },
    })
    expect(credit.body).toMatchObject({ applied: true, balance: 10 })
  })

  it("записи журнала нельзя изменить или удалить", async () => {
    const fake = fakeLauncher()
    const { key_id } = await issueKey(fake)
    // drizzle оборачивает ошибку D1: сообщение триггера — в cause.
    const appendOnly = { cause: expect.objectContaining({ message: expect.stringMatching(/append-only/) }) }
    await expect(db.update(ledger).set({ amount: 1000 }).where(eq(ledger.keyId, key_id))).rejects.toMatchObject(
      appendOnly,
    )
    await expect(db.delete(ledger).where(eq(ledger.keyId, key_id))).rejects.toMatchObject(appendOnly)
    expect(await balanceOf(key_id)).toBe(10)
  })
})

describe("запуск машины", () => {
  it("определённый отказ Fly: прогон failed, кредит возвращён", async () => {
    const fake = fakeLauncher("refused")
    const { key, key_id } = await issueKey(fake)
    const failed = await startRun(fake, key, "r")
    expect([failed.status, failed.body.error.code]).toEqual([502, "launch_failed"])
    expect((await ledgerOf(key_id)).map((row) => row.kind)).toEqual(["grant", "charge", "refund"])
    expect(await balanceOf(key_id)).toBe(10)
    // Повтор того же запроса не запускает машину заново и не трогает журнал.
    const again = await startRun(fake, key, "r")
    expect(again.body).toMatchObject({ status: "failed", replayed: true })
    expect(fake.state.started).toHaveLength(1)
    expect(await ledgerOf(key_id)).toHaveLength(3)
  })

  it("неизвестный исход: прогон ждёт; машина поднялась — прогон идёт и завершается отчётом", async () => {
    const fake = fakeLauncher("unknown")
    const { key, key_id } = await issueKey(fake)
    const t0 = 1_800_000_000_000
    const run = await startRun(fake, key, "u", spec(), t0)
    expect(run.body.status).toBe("starting")
    expect(await balanceOf(key_id)).toBe(9) // не возвращаем: машина могла создаться
    const token = fake.state.started[0]!.runToken

    const job = await claim(fake, `/runs/${run.body.id}/job`, { token, now: t0 + 30_000 })
    expect(job.status).toBe(200)
    expect(job.body).toMatchObject({
      run_id: run.body.id,
      plan: {
        schema: "capacitylab.load-plan/1",
        targets: { target: "https://shop.example.com" },
      },
    })
    // Задание выдаётся один раз: перезапуск машины не повторит нагрузку.
    expect((await claim(fake, `/runs/${run.body.id}/job`, { token, now: t0 + 31_000 })).status).toBe(410)

    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: summary, now: t0 + 65_000 })
    expect(put.status).toBe(200)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body).toMatchObject({ status: "done", summary: { requests: 600 } })
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    expect(report.status).toBe(200)
    expect(report.body).toContain("p95 88 ms")
    expect(await balanceOf(key_id)).toBe(9)
  })

  it("неизвестный исход: машина не объявилась — прогон закрыт, кредит возвращён один раз, опоздавшей машине отказ", async () => {
    const fake = fakeLauncher("unknown")
    const { key, key_id } = await issueKey(fake)
    const t0 = 1_800_000_000_000
    const run = await startRun(fake, key, "u", spec(), t0)
    const token = fake.state.started[0]!.runToken

    await reconcile(env, fake.launcher, fake.credits, t0 + START_GRACE_MS - 1)
    expect(await statusOf(run.body.id)).toBe("starting")
    await reconcile(env, fake.launcher, fake.credits, t0 + START_GRACE_MS)
    await reconcile(env, fake.launcher, fake.credits, t0 + START_GRACE_MS + 60_000) // повтор не возвращает второй раз
    expect((await ledgerOf(key_id)).map((row) => row.kind)).toEqual(["grant", "charge", "refund"])
    expect(fake.state.destroyed).toContain(run.body.id)

    const late = await claim(fake, `/runs/${run.body.id}/job`, { token, now: t0 + START_GRACE_MS + 5_000 })
    expect([late.status, late.body.error.code]).toEqual([410, "job_unavailable"])
    const state = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(state.body).toMatchObject({ status: "failed", error: "generator_did_not_start" })
    // Ключ снова свободен для нового прогона.
    expect((await startRun(fake, key, "next", spec(), t0 + START_GRACE_MS + 10_000)).status).toBe(202)
  })

  it("задание не выдаётся после срока, даже если reconcile ещё не прошёл", async () => {
    const fake = fakeLauncher("unknown")
    const { key } = await issueKey(fake)
    const t0 = 1_800_000_000_000
    const run = await startRun(fake, key, "u", spec(), t0)
    const late = await claim(fake, `/runs/${run.body.id}/job`, {
      token: fake.state.started[0]!.runToken,
      now: t0 + START_GRACE_MS,
    })
    expect(late.status).toBe(410)
  })

  it("чужой токен прогона задание не получает", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "t")
    expect((await claim(fake, `/runs/${run.body.id}/job`, { token: "guess" })).status).toBe(410)
    expect((await claim(fake, `/runs/${run.body.id}/job`, { token: key })).status).toBe(410)
  })

  it("генератор забрал задание и пропал: прогон закрыт по сроку и оплачен, оператор получил обращение", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const t0 = 1_800_000_000_000
    const run = await startRun(fake, key, "lost", spec(), t0)
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token, now: t0 })
    await reconcile(env, fake.launcher, fake.credits, t0 + 30_000 + FINISH_GRACE_MS - 1)
    expect(await statusOf(run.body.id)).toBe("running")
    await reconcile(env, fake.launcher, fake.credits, t0 + 30_000 + FINISH_GRACE_MS)
    expect(await statusOf(run.body.id)).toBe("failed")
    // Машина отработала свой срок: нет сводки — нет и возврата, иначе сломанная сводка давала бы бесплатный прогон.
    expect(await balanceOf(key_id)).toBe(9)
    const closed = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(closed.body).toMatchObject({ status: "failed", error: "no_result", price: 1, refunded: 0 })
    const inbox = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    const fromGenerator = inbox.body.feedback.filter((f: any) => f.run_id === run.body.id)
    expect(fromGenerator).toHaveLength(1)
    expect(fromGenerator[0]).toMatchObject({ source: "generator", status: "open" })
    expect(fromGenerator[0].message).toContain("no_result")
    const late = await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: summary })
    expect([late.status, late.body.error.code]).toEqual([409, "result_not_expected"])
    // Чужой токен отсекается до разбора тела: негодная сводка не доходит до схемы.
    const foreign = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token: "not-this-run",
      body: { junk: true },
    })
    expect([foreign.status, foreign.body.error.code]).toEqual([409, "result_not_expected"])
  })

  it("секреты и тело spec отдаются генератору один раз и сразу стираются из D1, при этом идемпотентность сохраняется", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const secretSpec = spec({
      method: "POST",
      requiredSecretEnv: ["CAPACITYLAB_SECRET_0"],
      secrets: { CAPACITYLAB_SECRET_0: "Bearer target-secret-token" },
      headers: { "x-custom": "very-secret-header" },
    })
    const started = await startRun(fake, key, "with-secrets", secretSpec)
    expect(started.status).toBe(202)
    const runId = started.body.id as string
    const token = fake.state.started[0]!.runToken

    // До выдачи задания runs.spec уже не содержит секретов.
    const payloadOf = (id: string) =>
      db.select({ spec: runs.spec, job_payload: runs.jobPayload }).from(runs).where(eq(runs.id, id)).get()
    const before = await payloadOf(runId)
    expect(before?.spec).not.toContain("target-secret-token")
    expect(before?.spec).not.toContain("very-secret-header")
    expect(before?.job_payload).toContain("target-secret-token")
    // Учёт возможностей формата: имена возможностей, без значений (shared/capabilities.ts).
    expect(JSON.parse(before!.spec).capabilities).toEqual(["secrets"])

    // Генератор получает run_id, spec и secrets, а в БД job_payload тут же обнуляется.
    const job = await claim(fake, `/runs/${runId}/job`, { token })
    expect(job.status).toBe(200)
    expect(job.body).toMatchObject({
      run_id: runId,
      secrets: { CAPACITYLAB_SECRET_0: "Bearer target-secret-token" },
    })
    const after = await payloadOf(runId)
    expect(after?.job_payload).toBeNull()
    expect(JSON.stringify(after)).not.toContain("target-secret-token")
    expect(JSON.stringify(after)).not.toContain("very-secret-header")

    // Повтор с тем же Idempotency-Key и теми же секретами проходит, а с другими — 409.
    const same = await startRun(fake, key, "with-secrets", secretSpec)
    expect(same.status).toBe(200)
    expect(same.body).toMatchObject({ id: runId, replayed: true })
    const altered = await startRun(
      fake,
      key,
      "with-secrets",
      spec({
        method: "POST",
        requiredSecretEnv: ["CAPACITYLAB_SECRET_0"],
        secrets: { CAPACITYLAB_SECRET_0: "Bearer different-token" },
        headers: { "x-custom": "very-secret-header" },
      }),
    )
    expect([altered.status, altered.body.error.code]).toEqual([409, "idempotency_key_reused"])
  })

  it("отказ Fly и остановка до claimJob тоже стирают job_payload из D1", async () => {
    const refusedFake = fakeLauncher("refused")
    const { key: k1 } = await issueKey(refusedFake)
    const secretSpec = spec({
      requiredSecretEnv: ["CAPACITYLAB_SECRET_0"],
      secrets: { CAPACITYLAB_SECRET_0: "Bearer leaked-if-kept" },
    })
    const failed = await startRun(refusedFake, k1, "refused-secret", secretSpec)
    const jobPayloadOf = (id: string) =>
      db.select({ job_payload: runs.jobPayload }).from(runs).where(eq(runs.id, id)).get()
    const failedRow = await jobPayloadOf(failed.body.error.run.id)
    expect(failedRow?.job_payload).toBeNull()

    const stopFake = fakeLauncher("started")
    const { key: k2 } = await issueKey(stopFake)
    const started = await startRun(stopFake, k2, "stop-secret", secretSpec)
    await call(stopFake, "POST", `/runs/${started.body.id}/stop`, { token: k2 })
    const stoppedRow = await jobPayloadOf(started.body.id)
    expect(stoppedRow?.job_payload).toBeNull()
  })

  it("PUT /runs/:id/result принимает сводку с business_operations и дополнительными полями генератора", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "future-gen")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })

    const richSummary = { ...summary, business_operations: 600, response_check_passed: 0.99 }
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      body: { ...richSummary, generator_version: 3, future_metric: 123 },
    })
    expect(put.status).toBe(200)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.status).toBe("done")
    // Сводка хранится и отдаётся как прислана; лишние поля генератора отброшены.
    expect(done.body.summary).toEqual(richSummary)
  })
})

describe("ошибки по шагам", () => {
  const putSummary = async (body: object) => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "failures")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: { ...summary, ...body } })
    expect(put.status).toBe(200)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    return { done, report: report.body as string }
  }

  it("output шага больше предела: сводка его хранит, отчёт называет шаг, output, размер и предел", async () => {
    const output_limit = { step: "categories", output: "list", bytes: 73_728, limit: 4096 }
    const row = { operation: "listCategories", method: "GET", path: "/categories", requests: 600, failed: 600 }
    const failures = [{ ...row, reasons: { check: 600 }, output_limit }]
    const { done, report } = await putSummary({ failed_rate: 1, failures })
    expect(done.body.summary.failures).toEqual(failures)
    expect(report).toContain("output `list` of step `categories` is 72 KB, the limit is 4 KB: select fewer fields")
  })

  it("сводка хранит шаги с причинами, отчёт говорит, что 4xx — от сценария, а не предел", async () => {
    const failures = [
      { operation: "getMe", method: "GET", path: "/api/me", requests: 10880, failed: 10499, reasons: { "401": 10499 } },
      {
        operation: "listItems",
        method: "GET",
        path: "/api/items",
        requests: 21783,
        failed: 12,
        reasons: { "502": 10, timeout: 2 },
      },
    ]
    const { done, report } = await putSummary({ failed_rate: 0.32, failures })
    expect(done.body.summary.failures).toEqual(failures)
    expect(report).toContain("Errors by step")
    expect(report).toContain("Most errors do not come from load</strong> (10499 of 10511)")
    expect(report).toContain("<code>GET /api/me</code>")
    expect(report).toContain("10499 (96.5%)")
    expect(report).toContain("<code>401</code> — the target refused the credentials")
    expect(report).toContain("<code>timeout</code> × 2")
  })

  it("ошибки от нагрузки (5xx, таймауты) — таблица без вывода про сценарий; без ошибок — без раздела", async () => {
    const failures = [
      {
        operation: "listItems",
        method: "GET",
        path: "/api/items",
        requests: 1000,
        failed: 90,
        reasons: { "503": 80, "404": 10 },
      },
    ]
    const { report } = await putSummary({ failed_rate: 0.09, failures })
    expect(report).toContain("Errors by step")
    expect(report).not.toContain("Most errors do not come from load")
    expect(report).toContain("<code>503</code> — the target fails under load")
    const clean = await putSummary({})
    expect(clean.report).not.toContain("Errors by step")
    // Лестница выдержала первую ступень: 409 на второй — от нагрузки, вывода про сценарий нет.
    const stage = (id: string, failed_rate: number, rps = 10) => ({
      id,
      duration_s: 60,
      start_rps: rps,
      target_rps: rps,
      requests: rps * 60,
      business_operations: rps * 60,
      failed_rate,
      latency_ms: { med: 10, p95: 20, p99: 30 },
    })
    const stepped = await putSummary({
      failed_rate: 0.1,
      duration_s: 120,
      stages: [stage("stage_1", 0), stage("stage_2", 0.2, 20)],
      failures: [
        {
          operation: "order",
          method: "POST",
          path: "/api/orders",
          requests: 1800,
          failed: 240,
          reasons: { "409": 240 },
        },
      ],
    })
    expect(stepped.report).toContain("Errors by step")
    expect(stepped.report).not.toContain("Most errors do not come from load")
  })
})

describe("ответы из кеша", () => {
  const putSummary = async (body: object) => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "cache")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: { ...summary, ...body } })
    expect(put.status).toBe(200)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    return { done, report: report.body as string }
  }

  it("сводка хранит шаги с источниками; больше половины ответов из кеша — отчёт говорит, что прогон мерил кеш", async () => {
    const cacheHits = [
      {
        operation: "listItems",
        method: "GET",
        path: "/api/items",
        requests: 500,
        hits: 420,
        sources: { cloudflare: 415, age: 5 },
      },
    ]
    const { done, report } = await putSummary({ requests: 600, cache_hits: cacheHits })
    expect(done.body.summary.cache_hits).toEqual(cacheHits)
    expect(report).toContain("Responses a cache answered")
    expect(report).toContain("Most responses came from a cache</strong> (420 of 600)")
    expect(report).toContain("<code>GET /api/items</code>")
    expect(report).toContain("420 (84%)")
    expect(report).toContain("Cloudflare (cf-cache-status) × 415, an HTTP cache (Age) × 5")
  })

  it("половина и меньше — таблица без вывода про кеш; без попаданий — без раздела", async () => {
    const cacheHits = [
      { operation: "home", method: "GET", path: "/", requests: 100, hits: 40, sources: { x_cache: 40 } },
    ]
    const { report } = await putSummary({ requests: 600, cache_hits: cacheHits })
    expect(report).toContain("Responses a cache answered")
    expect(report).not.toContain("Most responses came from a cache")
    expect(report).toContain("a proxy or CDN (x-cache) × 40")
    const half = await putSummary({ requests: 80, cache_hits: cacheHits })
    expect(half.report).not.toContain("Most responses came from a cache")
    const none = await putSummary({})
    expect(none.report).not.toContain("Responses a cache answered")
    // Кеш был, но не ответил ни разу: строка хранится для сравнения, раздел о ней молчит.
    const miss = { operation: "cart", method: "GET", path: "/cart", requests: 100, hits: 0, sources: {} }
    const zero = await putSummary({ cache_hits: [miss] })
    expect(zero.done.body.summary.cache_hits).toEqual([miss])
    expect(zero.report).not.toContain("Responses a cache answered")
    const mixed = await putSummary({ requests: 600, cache_hits: [...cacheHits, miss] })
    expect(mixed.report).toContain("Responses a cache answered")
    expect(mixed.report).not.toContain("<td>0 (0%)</td>")
  })
})

describe("ступенчатый прогон", () => {
  const stage = (id: string, start: number, target: number, ops: number, failed: number, p95: number) => ({
    id,
    duration_s: 60,
    start_rps: start,
    target_rps: target,
    requests: ops * 2,
    business_operations: ops,
    failed_rate: failed,
    latency_ms: { med: p95 / 2, p95, p99: p95 * 2 },
  })
  const stages = [
    stage("stage_1", 50, 50, 3000, 0, 80),
    stage("stage_2", 100, 100, 6000, 0.002, 120),
    stage("stage_3", 200, 200, 9000, 0.08, 2400),
  ]

  it("сводка по ступеням сохраняется, а отчёт показывает таблицу и вывод о пределе", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "stepped")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      body: { ...summary, duration_s: 180, stages },
    })
    expect(put.status).toBe(200)

    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.summary.stages).toEqual(stages)
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    expect(report.body).toContain("<h2>Stages</h2>")
    expect(report.body).toContain("The target held up to 100 it/s (stage stage_2, p95 120 ms)")
    expect(report.body).toContain("8.0% errors, 75% of planned iterations started")
    expect(report.body).toContain('<tr class="bad"><td>stage_3</td>')
  })

  it("одна ступень или её отсутствие — без раздела по ступеням", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "flat")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: { ...summary, stages: [stages[0]] } })
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    expect(report.body).not.toContain("<h2>Stages</h2>")
  })

  it("вывод: все выдержаны, первая не выдержана, разгон сравнивается со средней заданной частотой", () => {
    const verdict = (list: Parameters<typeof stageElapsed>[0]) =>
      capacityVerdict(
        { stages: list as never, duration_s: list.reduce((sum, st) => sum + st.duration_s, 0) },
        undefined,
      )
    expect(verdict(stages.slice(0, 2))).toContain("Every stage held")
    expect(verdict(stages.slice(0, 2))).toContain("up to 100 it/s")
    expect(verdict([stage("stage_1", 50, 50, 1500, 0.3, 900)])).toContain(
      "The first stage (stage_1, up to 50 it/s) did not hold: 30.0% errors, 50%",
    )
    // Граница ступеней: 18 из 20 итераций при 1 итер/с за 20 с — это сдвиг, а не провал.
    const slow = (id: string, ops: number) => ({ ...stage(id, 1, 1, ops, 0, 50), duration_s: 20 })
    expect(verdict([slow("stage_1", 18), slow("stage_2", 20)])).toContain("Every stage held")
    // Недобор первой ступени при той же частоте, выдержанной следом, — разгон генератора, а не предел.
    expect(verdict([slow("stage_1", 16), slow("stage_2", 20)])).toContain("a one-off spike at stage_1")
    expect(verdict([slow("stage_1", 16), { ...slow("stage_2", 20), failed_rate: 0.3 }])).toContain("The first stage")
    expect(verdict([stage("s", 0.95, 0.95, 57, 0, 50)])).toContain("up to 0.95 it/s")
    // Прогон закончился раньше плана: частота считается за то время, что ступень шла.
    const early = [stage("stage_1", 5, 5, 79, 0, 116), stage("stage_2", 5, 5, 0, 0, 0)].map((st) => ({
      ...st,
      duration_s: 120,
    }))
    expect(stageElapsed(early, 16)).toEqual([16, 0])
    expect(capacityVerdict({ stages: early, duration_s: 16 }, undefined)).toContain(
      "Every stage that ran held, up to 5 it/s, but the run ended early",
    )
    // Разгон 0→100 за 60 с, прерванный на 30-й секунде: задано 750 итераций, а не 1500.
    const ramp = { ...stage("ramp", 0, 100, 740, 0, 90), duration_s: 60 }
    expect(capacityVerdict({ stages: [ramp, stage("hold", 100, 100, 0, 0, 0)], duration_s: 30 }, undefined)).toContain(
      "Every stage that ran held",
    )
    // Разгон 0→100 за 60 с: в среднем 50 итер/с, 3000 итераций — ступень выдержана.
    expect(verdict([stage("ramp", 0, 100, 3000, 0, 90), stage("hold", 100, 100, 6000, 0, 95)])).toContain(
      "Every stage held",
    )
  })
})

describe("остановка", () => {
  it("оператор останавливает прогон: машина уничтожена, результат после этого не принимается", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const run = await startRun(fake, key, "s")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    const stopped = await call(fake, "POST", `/admin/runs/${run.body.id}/stop`, { token: OPERATOR })
    expect(stopped.body.status).toBe("stopped")
    expect([...new Set(fake.state.destroyed)]).toEqual([run.body.id])
    expect((await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: summary })).status).toBe(409)
    expect(await balanceOf(key_id)).toBe(9) // прогон на минуту: минута машины и списана
    expect((await startRun(fake, key, "after")).status).toBe(202)
  })

  it("Fly не подтвердил уничтожение: прогон остаётся идущим", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "s")
    fake.state.destroyFails = true
    const stop = await call(fake, "POST", `/runs/${run.body.id}/stop`, { token: key })
    expect([stop.status, stop.body.error.code]).toEqual([502, "stop_unconfirmed"])
    expect((await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body.status).toBe("starting")
  })

  it("отзыв ключа останавливает его прогон", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const run = await startRun(fake, key, "s")
    const revoked = await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
    expect(revoked.body).toMatchObject({ revoked: true, stopped_runs: [run.body.id] })
    expect([...new Set(fake.state.destroyed)]).toEqual([run.body.id])
  })

  it("ротация отдаёт новый секрет, даже если генератор не подтвердил остановку прогона", async () => {
    const fake = fakeLauncher()
    const { key: oldKey, key_id } = await issueKey(fake)
    const run = await startRun(fake, oldKey, "rotate-stuck")
    fake.state.destroyFails = true
    const rotated = await call(fake, "POST", `/admin/keys/${key_id}/rotate`, { token: OPERATOR })
    expect(rotated.status).toBe(200)
    expect(rotated.body).toMatchObject({ key_id, stopped_runs: [], stop_failed: [run.body.id] })
    expect((await call(fake, "GET", "/me", { token: rotated.body.key })).status).toBe(200)
  })

  it("отзыв пытается остановить все прогоны, даже если первый не остановился", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { hosts: ["a.example.com", "b.example.com"], max_concurrent_runs: 3 })
    const first = await startRun(fake, key, "revoke-a", spec({ origin: "https://a.example.com" }))
    const second = await startRun(fake, key, "revoke-b", spec({ origin: "https://b.example.com" }))
    expect([first.status, second.status]).toEqual([202, 202])
    fake.state.destroyFails = true
    const revoked = await call(fake, "POST", `/admin/keys/${key_id}/revoke`, { token: OPERATOR })
    expect(revoked.status).toBe(200)
    expect(new Set(revoked.body.stop_failed)).toEqual(new Set([first.body.id, second.body.id]))
  })

  it("чужой прогон не виден и не останавливается другим ключом", async () => {
    const fake = fakeLauncher()
    const owner = await issueKey(fake)
    const stranger = await issueKey(fake)
    const run = await startRun(fake, owner.key, "mine")
    expect((await call(fake, "GET", `/runs/${run.body.id}`, { token: stranger.key })).status).toBe(404)
    expect((await call(fake, "POST", `/runs/${run.body.id}/stop`, { token: stranger.key })).status).toBe(404)
    expect(fake.state.destroyed).toHaveLength(0)
  })
})

describe("страница ключа", () => {
  it("/me отдаёт баланс и прогоны только своего ключа", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "m")
    const me = await call(fake, "GET", "/me", { token: key })
    expect(me.body).toMatchObject({ balance: 9, allowed_hosts: ["shop.example.com"], max_rps: 50 })
    expect(me.body.host_proof.line).toBe(`capacitylab-verify=${me.body.key_id}`)
    expect(me.body.runs.map((r: { id: string }) => r.id)).toEqual([run.body.id])
  })
})

describe("метки прогонов", () => {
  const finish = async (fake: ReturnType<typeof fakeLauncher>, runId: string, index: number) => {
    const token = fake.state.started[index]!.runToken
    await claim(fake, `/runs/${runId}/job`, { token })
    expect((await call(fake, "PUT", `/runs/${runId}/result`, { token, body: summary })).status).toBe(200)
  }

  it("метки хранятся в прогоне и в отчёте, а GET /runs выбирает прогоны, у которых есть каждая метка", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const release = await startRun(fake, key, "t1", { ...spec(), tags: ["release", "v1.4.2", "release"] })
    expect(release.status).toBe(202)
    expect(release.body.tags).toEqual(["release", "v1.4.2"])
    await finish(fake, release.body.id, 0)
    const report = await call(fake, "GET", `/reports/${release.body.id}`, { token: key })
    expect(report.body).toContain("tags: release, v1.4.2")

    const nightly = await startRun(fake, key, "t2", { ...spec(), tags: ["nightly", "branch=main"] })
    await finish(fake, nightly.body.id, 1)
    const untagged = await startRun(fake, key, "t3")
    expect(untagged.body.tags).toEqual([])

    const ids = async (query: string) =>
      (await call(fake, "GET", `/runs${query}`, { token: key })).body.runs.map((run: { id: string }) => run.id)
    expect(await ids("")).toEqual([untagged.body.id, nightly.body.id, release.body.id])
    expect(await ids("?tag=release")).toEqual([release.body.id])
    expect(await ids("?tag=release&tag=v1.4.2")).toEqual([release.body.id])
    expect(await ids("?tag=branch%3Dmain")).toEqual([nightly.body.id])
    expect(await ids("?tag=release&tag=nightly")).toEqual([])
    expect(await ids("?limit=1")).toEqual([untagged.body.id])
    expect((await call(fake, "GET", `/runs/${release.body.id}`, { token: key })).body.tags).toEqual([
      "release",
      "v1.4.2",
    ])

    // Чужой ключ своих меток не видит, неверная метка или limit — 400.
    const other = await issueKey(fake)
    expect((await call(fake, "GET", "/runs?tag=release", { token: other.key })).body.runs).toEqual([])
    expect((await call(fake, "GET", "/runs?tag=-bad", { token: key })).status).toBe(400)
    expect((await call(fake, "GET", "/runs?limit=0", { token: key })).status).toBe(400)
    expect((await call(fake, "GET", "/runs?limit=101", { token: key })).status).toBe(400)
    expect((await call(fake, "GET", "/runs?limit=ten", { token: key })).status).toBe(400)
    const elevenTags = Array.from({ length: 11 }, (_, i) => `tag=t${i}`).join("&")
    expect((await call(fake, "GET", `/runs?${elevenTags}`, { token: key })).status).toBe(400)
    expect((await call(fake, "GET", "/runs")).status).toBe(401)
  })

  it("неверная метка или больше десяти меток: 400 до списания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const bad = await startRun(fake, key, "b1", { ...spec(), tags: ["-release"] })
    expect(bad.status).toBe(400)
    const many = await startRun(fake, key, "b2", { ...spec(), tags: Array.from({ length: 11 }, (_, i) => `t${i}`) })
    expect(many.status).toBe(400)
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
    // Повторы схлопываются до подсчёта: 11 записей, из них 10 разных, проходят.
    const repeated = await startRun(fake, key, "b3", {
      ...spec(),
      tags: [...Array.from({ length: 10 }, (_, i) => `t${i}`), "t0"],
    })
    expect(repeated.status).toBe(202)
    expect(repeated.body.tags).toHaveLength(10)
  })
})

describe("closed-модель", () => {
  it("closed-прогон платит минуты машины; счётчики итераций в сводке на деньги не влияют", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 20, max_duration_s: 610 })
    const t0 = 1_800_000_000_000
    // 40 пользователей не чаще 20 итер/с за 600 с и 10 с доработки итераций в полёте: 11 минут performance-1x.
    const run = await startRun(
      fake,
      key,
      "closed-1",
      spec({ closed: { users: 40, maxRateMilli: 20_000 }, duration_s: 600 }),
      t0,
    )
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(run.body.price).toBe(11)
    expect(run.body.target).toMatchObject({
      rps: 20,
      duration_s: 600,
      planned_iterations: 12_000,
      closed: { users: 40 },
    })
    expect(await balanceOf(key_id)).toBe(9)

    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token, now: t0 })
    // Сводка называет мало итераций и чужой возврат: прогон шёл все 11 минут и стоит 11 кредитов.
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      now: t0 + 610_000,
      body: { ...summary, duration_s: 600, business_operations: 0, closed_iterations: 4500, unused_refund: 999 },
    })
    expect(put.status).toBe(200)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.refunded).toBe(0)
    expect(done.body.summary.unused_refund).toBeUndefined()
    expect(await balanceOf(key_id)).toBe(9)
    expect((await ledgerOf(key_id)).map((row) => row.kind)).not.toContain("refund")
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    expect(report.body).toContain("closed: 40 users, at most 20 it/s, 600 s")
    expect(report.body).toContain("Charged 11 credits.")
  })

  it("open-прогон ничего не возвращает после обычного завершения", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const run = await startRun(fake, key, "open-1")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: { ...summary, business_operations: 10 } })
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.summary.unused_refund).toBeUndefined()
    expect(await balanceOf(key_id)).toBe(9)
  })

  it("потолок выше потолка ключа, пользователи сверх maxVUs, нет closed, смешение с open: отказ до списания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { max_rps: 50 })
    const over = await startRun(fake, key, "c1", spec({ closed: { users: 10, maxRateMilli: 60_000 } }))
    expect(over.status).toBe(422)
    expect(over.body.error.code).toBe("rps_over_limit")
    const base = spec({ closed: { users: 10, maxRateMilli: 5_000 } })
    const scenario = (base.spec.scenarios as Array<Record<string, unknown>>)[0]!
    const openScenario = (spec().spec.scenarios as Array<Record<string, unknown>>)[0]!
    const variants: Array<[string, Record<string, unknown>[]]> = [
      // Формы прежнего формата, которых план не выражает (пользователи сверх maxVUs, startVUs, качели ступеней, closed у
      // open-сценария), с задачи 13b не доходят до Worker: на проводе только план.
      ["c4", [{ ...scenario, closed: { maxRateMilli: 5000, thinkMinMs: 2000, thinkMaxMs: 1000 } }]],
      ["c5", [scenario, { ...openScenario, id: "open" }]],
      ["c8", [{ ...scenario, gracefulStopSeconds: 31 }]],
      // Без businessOperation харнесс не считал бы итерации как бизнес-операции.
      ["c9", [{ ...scenario, businessOperation: undefined }]],
    ]
    for (const [idempotency, scenarios] of variants) {
      const refused = await startRun(fake, key, idempotency, { ...base, spec: { ...base.spec, scenarios } })
      expect(refused.status).toBe(400)
    }
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
  })
})

describe("setup, teardown и фоновые workflow", () => {
  const role = (id: string) => ({
    id,
    deploymentId: "target",
    businessOperation: { id, name: id, steps: [{ stepId: "s1", operationId: "op_cart" }] },
  })
  const backgroundScenario = {
    id: "refresh",
    deploymentId: "target",
    operationId: "op_cart",
    background: true,
    executor: "ramping-arrival-rate",
    timeUnit: "1000s",
    startRate: 1000,
    stages: [{ duration: "30s", target: 1000 }],
    preAllocatedVUs: 1,
    maxVUs: 4,
    businessOperation: { id: "refresh", name: "Refresh", steps: [{ stepId: "s1", operationId: "op_cart" }] },
  }

  it("setup и teardown — по минуте машине и в цене; фон считается в потолках и идёт рядом с closed", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 20 })
    const closed = spec({ closed: { users: 4, maxRateMilli: 2000 } })
    const body = {
      ...closed,
      spec: {
        ...closed.spec,
        setup: role("seed"),
        teardown: role("cleanup"),
        scenarios: [...(closed.spec.scenarios as unknown[]), backgroundScenario],
      },
    }
    const run = await startRun(fake, key, "roles-1", body)
    expect(run.status).toBe(202)
    // 2 итер/с × 30 с (closed) + 1 итер/с × 30 с (фон) + setup + teardown = 92 итерации, 1 кредит.
    expect(run.body.target.planned_iterations).toBe(92)
    expect(run.body.target.workflows).toContainEqual({ id: "refresh", name: "Refresh", steps: 1, background: true })
    // Срок машины: нагрузка, setup и teardown, доработка closed (10 с) и минута на сводку.
    expect(fake.state.started[0]!.maxSeconds).toBe(30 + 120 + 10 + 60)

    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    const background = [
      {
        workflow: "refresh",
        iterations: 30,
        requests: 30,
        failed_rate: 0.1,
        latency_ms: { med: 20, p95: 70, p99: 90 },
      },
    ]
    await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      body: { ...summary, closed_iterations: 60, setup: { ok: true }, teardown: { ok: false, step: "s1" }, background },
    })
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    expect(report.body).toContain("Background workflows")
    expect(report.body).toContain("<td>refresh</td><td>30</td><td>30</td><td>10.00%</td>")
    expect(report.body).toContain("Teardown failed</strong> at step s1")
  })

  it("сбой setup — ошибка сценария: setup бесплатный, возвращено всё, без обращения оператору, отчёт называет шаг", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 20 })
    const run = await startRun(fake, key, "roles-2", {
      ...spec({ rps: 50, duration_s: 60 }),
      spec: { ...spec({ rps: 50, duration_s: 60 }).spec, setup: role("seed") },
    })
    // Минута нагрузки и минута на setup.
    expect(run.body.price).toBe(2)
    const token = fake.state.started[0]!.runToken
    // Машина забрала задание и упала на setup: нагрузка не начиналась, снимков хода нет.
    await call(fake, "GET", `/runs/${run.body.id}/job`, { token })
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      headers: { "x-capacitylab-exit-code": "108", "x-capacitylab-error": "test aborted: capacitylab_setup_failed" },
      body: {
        ...summary,
        requests: 0,
        business_operations: 0,
        setup: { ok: false, step: "s1", status: 500 },
        background: [
          { workflow: "refresh", iterations: 0, requests: 0, failed_rate: 0, latency_ms: { med: 0, p95: 0, p99: 0 } },
        ],
        background_iterations: 0,
      },
    })
    expect(put.status).toBe(200)
    expect(await balanceOf(key_id)).toBe(20)
    expect((await ledgerOf(key_id)).map((row) => row.ref)).toContain(`refund:${run.body.id}`)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.refunded).toBe(2)
    expect(done.body.summary.generator_abort).toBeUndefined()
    expect(done.body.summary.setup).toEqual({ ok: false, step: "s1", status: 500 })
    expect(done.body.summary.previous).toBeUndefined()
    // Фон без setup тоже не шёл: его нулевых строк в сводке нет.
    expect(done.body.summary.background).toBeUndefined()
    expect(done.body.summary.background_iterations).toBeUndefined()
    const inbox = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    expect(inbox.body.feedback.filter((f: any) => f.run_id === run.body.id)).toHaveLength(0)
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    expect(report.body).toContain("Setup failed</strong> at step s1 (HTTP 500): no load ran")
    expect(report.body).toContain("Charged 0 of 2 credits, 2 refunded.")
    expect(report.body).not.toContain('<p class="big">')
    // Такой прогон не годится ни в базу, ни в сравнение.
    const pin = await call(fake, "POST", `/runs/${run.body.id}/baseline`, { token: key })
    expect(pin.status).toBe(409)
    expect(pin.body.error.message).toContain("setup failed")
  })

  it("setup, teardown и фон могут быть структурными workflow", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 20 })
    const structured = (id: string) => {
      const step = {
        stepId: "s1",
        operationId: "op_cart",
        successCriteria: [{ left: "$statusCode", op: "==", right: 200 }],
      }
      const controls = {
        maxVisits: 5,
        schedule: { kind: "sequence" },
        repetition: { kind: "once" },
        beforeSeconds: 0,
        afterSeconds: 0,
        onSuccess: [],
        onFailure: [],
      }
      return {
        id,
        name: id,
        steps: [step],
        program: {
          entry: id,
          workflows: { [id]: { steps: [{ kind: "request", request: step, controls }] } },
          limits: { maxRequests: 10 },
        },
      }
    }
    const base = spec()
    const run = await startRun(fake, key, "roles-structured", {
      ...base,
      spec: {
        ...base.spec,
        setup: { ...role("seed"), businessOperation: structured("seed") },
        teardown: { ...role("cleanup"), businessOperation: structured("cleanup") },
        scenarios: [
          ...(base.spec.scenarios as unknown[]),
          { ...backgroundScenario, businessOperation: structured("refresh") },
        ],
      },
    })
    expect(run.status).toBe(202)
    expect(run.body.target.workflows).toContainEqual({ id: "refresh", name: "refresh", steps: 1, background: true })
  })

  it("closed-прогон со сбоем setup не платит; с фоном и setup — минуты от начала нагрузки", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 40, max_duration_s: 610 })
    const closed = spec({ closed: { users: 4, maxRateMilli: 10_000 }, duration_s: 600 })
    const failing = await startRun(fake, key, "roles-c1", { ...closed, spec: { ...closed.spec, setup: role("seed") } })
    // 10 минут нагрузки, минута на setup и 10 с доработки closed: 12 минут.
    expect(failing.body.price).toBe(12)
    const token = fake.state.started[0]!.runToken
    await call(fake, "GET", `/runs/${failing.body.id}/job`, { token })
    await call(fake, "PUT", `/runs/${failing.body.id}/result`, {
      token,
      headers: { "x-capacitylab-exit-code": "108" },
      body: { ...summary, duration_s: 20, setup: { ok: false, step: "s1" } },
    })
    expect(await balanceOf(key_id)).toBe(40)

    const withBackground = {
      ...closed,
      spec: {
        ...closed.spec,
        setup: role("seed"),
        scenarios: [
          ...(closed.spec.scenarios as unknown[]),
          { ...backgroundScenario, stages: [{ duration: "600s", target: 1000 }] },
        ],
      },
    }
    const t0 = 1_800_000_000_000
    const run = await startRun(fake, key, "roles-c2", withBackground, t0)
    expect(run.body.price).toBe(12)
    expect(run.body.target.closed.users).toBe(4)
    const token2 = fake.state.started[1]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token: token2, now: t0 })
    // Прогон шёл 10 минут 40 секунд: 11 минут машины, сколько бы итераций ни назвала сводка; минута возвращена.
    await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token: token2,
      now: t0 + 640_000,
      body: { ...summary, duration_s: 600, closed_iterations: 3000, background_iterations: 600, setup: { ok: true } },
    })
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.refunded).toBe(1)
    expect(await balanceOf(key_id)).toBe(40 - 11)
  })

  it("setup с неизвестной операцией или deploymentId: 400 до списания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const base = spec()
    const steps = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ stepId: `s${i}`, operationId: "op_cart" }))
    for (const [idempotency, setup] of [
      ["r1", { ...role("seed"), deploymentId: "nope" }],
      [
        "r2",
        {
          ...role("seed"),
          businessOperation: { id: "seed", name: "seed", steps: [{ stepId: "s1", operationId: "op_nope" }] },
        },
      ],
      ["r3", { ...role("seed"), businessOperation: { id: "seed", name: "seed", steps: [] } }],
      ["r4", null],
      ["r5", { ...role("seed"), businessOperation: { id: "seed", name: "seed", steps: steps(65) } }],
    ] as const) {
      const refused = await startRun(fake, key, idempotency, { ...base, spec: { ...base.spec, setup } })
      expect(refused.status).toBe(400)
    }
    // Не больше 8 фоновых сценариев; фон — не closed.
    const nine = Array.from({ length: 9 }, (_, i) => ({ ...backgroundScenario, id: `bg${i}` }))
    expect(
      (
        await startRun(fake, key, "r6", {
          ...base,
          spec: { ...base.spec, scenarios: [...(base.spec.scenarios as unknown[]), ...nine] },
        })
      ).status,
    ).toBe(400)
    const closed = spec({ closed: { users: 4, maxRateMilli: 2000 } })
    const closedScenario = (closed.spec.scenarios as Array<Record<string, unknown>>)[0]!
    expect(
      (
        await startRun(fake, key, "r7", {
          ...closed,
          spec: { ...closed.spec, scenarios: [{ ...closedScenario, background: true }] },
        })
      ).status,
    ).toBe(400)
    // Фон без businessOperation не считал бы свои итерации: их бы вернули как неиспользованные.
    const bare = { ...backgroundScenario, businessOperation: undefined }
    expect(
      (
        await startRun(fake, key, "r8", {
          ...base,
          spec: { ...base.spec, scenarios: [...(base.spec.scenarios as unknown[]), bare] },
        })
      ).status,
    ).toBe(400)
    expect(await balanceOf(key_id)).toBe(10)
  })
})

describe("непубличные инвайт-ссылки (/i/:token)", () => {
  /** Инвайт формой кабинета от имени вошедшего `user_<name>`: ключ — из окна подключения, счёт — из D1. */
  const claimAs = async (
    fake: ReturnType<typeof fakeLauncher>,
    name: string,
    token: string,
    now: number,
    opts: { ip?: string } = {},
  ) => {
    const form = new FormData()
    form.set("invite", token)
    const res = await handle(
      new Request(`${ORIGIN}/account/claim`, {
        method: "POST",
        body: form,
        headers: {
          cookie: await signedIn(name),
          origin: ORIGIN,
          ...(opts.ip === undefined ? {} : { "cf-connecting-ip": opts.ip }),
        },
      }),
      env,
      fake,
      now,
      fake.prove,
    )
    const html = await res.text()
    const row = await db
      .select({ id: keys.id })
      .from(keys)
      .where(eq(keys.clerkUserId, `user_${name}`))
      .get()
    return { status: res.status, html, keyId: row?.id, secret: /CAPACITYLAB_KEY=(cl_[A-Za-z0-9_-]+)/.exec(html)?.[1] }
  }

  it("агент получает Markdown (noindex/no-referrer), вошедший человек получает счёт с кредитами инвайта и сразу может запускать прогон", async () => {
    const fake = fakeLauncher()
    const t0 = 1_800_000_000_000
    // Инвайт без почты, как до #256: его берут несколько людей; инвайт с почтой — test/invite-email.test.ts.
    const open = await issueOpenInvite(
      fake,
      { label: "friends-1", maxRps: 30, maxDurationS: 60, credits: 50, maxUses: 2 },
      t0,
    )
    const created = { body: { invite_id: open.inviteId } }
    const inviteUrl = new URL(`${ORIGIN}/i/${open.token}`)
    const invitePath = inviteUrl.pathname
    const token = open.token

    // В БД хранится только хэш токена, не сам токен.
    const row = await db.select().from(invites).where(eq(invites.id, created.body.invite_id)).get()
    expect(JSON.stringify(row)).not.toContain(token)

    // Без Accept: text/html (curl / агент) и по .md — отдаётся чистый Markdown с noindex и no-referrer.
    const md = await call(fake, "GET", invitePath, { now: t0 })
    expect(md.status).toBe(200)
    expect(md.headers.get("content-type")).toContain("text/markdown")
    expect(md.headers.get("x-robots-tag")).toBe("noindex, nofollow")
    expect(md.headers.get("referrer-policy")).toBe("no-referrer")
    expect(md.headers.get("cache-control")).toBe("no-store, no-transform")
    // Инвайт забирает человек после входа: агент лишь просит открыть ссылку и сохранить .client.env.
    expect(md.body).toContain(`${inviteUrl.origin}${invitePath} in a browser.`)
    expect(md.body).toContain(".client.env")
    expect(md.body).toContain("capacitylab-load login")
    // Инвайт говорит только о себе и ключе; инструкции агенту живут в одном месте — llms.txt.
    expect(md.body).toContain("https://capacitylab.dev/llms.txt")
    expect(md.body).toContain("https://capacitylab.dev/docs/onboard.md")
    expect(md.body).toContain("Never print, repeat or commit it")
    expect(md.body).not.toContain("--stages")
    expect(md.body).not.toContain("x-capacitylab-load.stop")

    // Браузер получает HTML-страницу с noindex.
    const html = await call(fake, "GET", invitePath, { headers: { accept: "text/html" }, now: t0 })
    expect(html.status).toBe(200)
    expect(html.headers.get("content-type")).toContain("text/html")
    expect(html.body).toContain('name="robots" content="noindex, nofollow"')
    expect(html.headers.get("content-security-policy")).toContain("script-src 'none'")

    // Ключа без аккаунта больше нет: выдачи из CLI (`POST /i/:token/claim`) не существует.
    expect(
      (
        await call(fake, "POST", `${invitePath}/claim`, {
          body: { label: "cli" },
          now: t0,
          headers: { cookie: await signedIn("cli") },
        })
      ).status,
    ).toBe(404)

    // Три новичка на инвайт с max_uses=2 одновременно: двое получают кредиты, третий — 404, а его счёт остаётся с 0 кредитов и пределами инвайта.
    const claims = await Promise.all(["inva", "invb", "invc"].map((name) => claimAs(fake, name, token, t0)))
    expect(claims.map((c) => c.status).sort()).toEqual([200, 200, 404])
    for (const loser of claims.filter((c) => c.status === 404)) {
      const row = await db
        .select({ maxRps: keys.maxRps, maxDurationS: keys.maxDurationS })
        .from(keys)
        .where(eq(keys.id, loser.keyId!))
        .get()
      expect(row).toEqual({ maxRps: 30, maxDurationS: 60 })
      expect(await balanceOf(loser.keyId!)).toBe(0)
    }

    // Счёт привязан к вошедшему и хранит его почту: оператор видит её в списке ключей, сам человек — счёт по сессии.
    const listed = (await call(fake, "GET", "/admin/keys", { token: OPERATOR, now: t0 })).body.keys as Array<{
      key_id: string
      email: string | null
      user_id: string | null
    }>
    const winners = claims.filter((c) => c.status === 200)
    for (const claim of winners) {
      const key = listed.find((k) => k.key_id === claim.keyId)!
      const user = key.user_id!.slice("user_".length)
      expect(key.email).toBe(`${user}@example.com`)
      const own = await db.select({ id: keys.id }).from(keys).where(eq(keys.clerkUserId, key.user_id!)).get()
      expect(own?.id).toBe(claim.keyId)
    }

    // Тот же инвайт тому же счёту второй раз — 409 до траты use (иначе было бы 404 исчерпания).
    const winnerUser = listed.find((k) => k.key_id === winners[0]!.keyId)!.user_id!.slice(5)
    const again = await claimAs(fake, winnerUser, token, t0)
    expect(again.status).toBe(409)
    expect(again.html).not.toContain("cl_")

    // Исчерпанный инвайт возвращает 404 на GET.
    expect((await call(fake, "GET", invitePath, { now: t0 })).status).toBe(404)

    // Счёт из инвайта — без хостов, с кредитами инвайта; строку ключа для хоста показывает /me.
    const first = winners[0]!
    const me = await call(fake, "GET", "/me", { token: first.secret!, now: t0 })
    expect(me.body.balance).toBe(50)
    expect(me.body.allowed_hosts).toEqual([])
    expect(me.body.host_proof.line).toBe(`capacitylab-verify=${first.keyId}`)

    // До подтверждения прогон на свой хост не принимается и ничего не стоит; ответ говорит, что и куда положить.
    const target = spec({ origin: "https://api.a.example.com", rps: 10, duration_s: 10 })
    const unproved = await startRun(fake, first.secret!, "inv-run-0", target, t0)
    expect([unproved.status, unproved.body.error.code]).toEqual([403, "host_not_allowed"])
    expect(unproved.body.error.host_proof.hosts[0].file_url).toBe(
      "https://api.a.example.com/.well-known/capacitylab-verify.txt",
    )
    expect(unproved.body.error.checked).toEqual([
      {
        host: "api.a.example.com",
        file: "the file answered HTTP 404",
        dns: "no TXT record _capacitylab-verify.api.a.example.com",
      },
    ])
    expect(fake.state.started).toHaveLength(0)

    // Владелец положил строку ключа в файл — прогон принят, способ подтверждения записан в описании.
    fake.state.web.files.set(
      "https://api.a.example.com/.well-known/capacitylab-verify.txt",
      `${me.body.host_proof.line}\n`,
    )
    const runOk = await startRun(fake, first.secret!, "inv-run-1", target, t0)
    expect(runOk.status).toBe(202)
    expect(runOk.body.target.host_proofs).toEqual({ "api.a.example.com": "file" })
    expect(await balanceOf(first.keyId!)).toBe(49)
    const runForeign = await startRun(
      fake,
      first.secret!,
      "inv-run-2",
      spec({ origin: "https://evil.example.org", rps: 10, duration_s: 10 }),
      t0,
    )
    expect(runForeign.status).toBe(403)
  })

  it("отзыв и истечение срока закрывают инвайт с 404, не ломая уже созданные счета", async () => {
    const fake = fakeLauncher()
    const t0 = 1_800_000_000_000
    // Свой IP: инвайты считаются по IP (не больше 20 в минуту), а тест выше уже сделал свои.
    const ip = "203.0.113.77"
    const open = await issueOpenInvite(
      fake,
      { label: "exp", maxRps: 20, maxDurationS: 30, credits: 10, maxUses: 5, expiresInDays: 1 },
      t0,
    )
    const created = { body: { invite_id: open.inviteId } }
    const invitePath = `/i/${open.token}`
    const token = open.token

    // После истечения 1 дня — 404.
    expect((await call(fake, "GET", invitePath, { now: t0 + 86_400_001 })).status).toBe(404)
    expect((await claimAs(fake, "late", token, t0 + 86_400_001, { ip })).status).toBe(404)

    // Один счёт до отзыва, потом инвайт отзывается.
    const claimed = await claimAs(fake, "ok", token, t0, { ip })
    expect(claimed.status).toBe(200)

    const revoked = await call(fake, "POST", `/admin/invites/${created.body.invite_id}/revoke`, {
      token: OPERATOR,
      now: t0,
    })
    expect(revoked.body).toEqual({ invite_id: created.body.invite_id, revoked: true })
    expect((await call(fake, "GET", invitePath, { now: t0 })).status).toBe(404)
    expect((await claimAs(fake, "after", token, t0, { ip })).status).toBe(404)

    // Уже созданный счёт продолжает работать.
    expect((await call(fake, "GET", "/me", { token: claimed.secret!, now: t0 })).status).toBe(200)
    const keyRow = await db
      .select({ email: keys.email, clerkUserId: keys.clerkUserId })
      .from(keys)
      .where(eq(keys.id, claimed.keyId!))
      .get()
    expect(keyRow).toEqual({ email: "ok@example.com", clerkUserId: "user_ok" })
  })
})

describe("подтверждение владения хостом", () => {
  const fileOf = (origin: string) => `${origin}/.well-known/capacitylab-verify.txt`
  const lineOf = (keyId: string) => `capacitylab-verify=${keyId}`

  it("хост вне списка ключа открывается строкой ключа в файле или в DNS, и DNS подтверждает любой порт имени", async () => {
    const fake = fakeLauncher()
    const byFile = await issueKey(fake)
    fake.state.web.files.set(
      fileOf("https://app.example.net"),
      `# другие ключи\ncapacitylab-verify=k_someone\r\n${lineOf(byFile.key_id)}\n`,
    )
    const fileRun = await startRun(fake, byFile.key, "proof-file", spec({ origin: "https://app.example.net" }))
    expect(fileRun.status).toBe(202)
    expect(fileRun.body.target.host_proofs).toEqual({ "app.example.net": "file" })
    expect(await balanceOf(byFile.key_id)).toBe(9)

    const byDns = await issueKey(fake)
    fake.state.web.txt.set("_capacitylab-verify.api.example.net", ["v=spf1 -all", lineOf(byDns.key_id)])
    const dnsRun = await startRun(fake, byDns.key, "proof-dns", spec({ origin: "https://api.example.net:8443" }))
    expect(dnsRun.status).toBe(202)
    expect(dnsRun.body.target.host_proofs).toEqual({ "api.example.net:8443": "dns" })

    // Хост из списка ключа по-прежнему проходит без сетевых проверок и без host_proofs.
    const listed = await issueKey(fake)
    const before = fake.state.web.fetched.length
    const listedRun = await startRun(fake, listed.key, "proof-listed")
    expect(listedRun.status).toBe(202)
    expect(listedRun.body.target.host_proofs).toBeUndefined()
    expect(fake.state.web.fetched.length).toBe(before)
  })

  it("подтверждение проверяется перед каждым прогоном; чужая строка, редирект и внутренний адрес его не дают", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const origin = "https://shop.example.org"
    fake.state.web.files.set(fileOf(origin), lineOf(key_id))
    const first = await startRun(fake, key, "again-1", spec({ origin }))
    expect(first.status).toBe(202)
    await call(fake, "POST", `/admin/runs/${first.body.id}/stop`, { token: OPERATOR })

    // Владелец убрал строку — следующий прогон отклонён без списания.
    fake.state.web.files.delete(fileOf(origin))
    const second = await startRun(fake, key, "again-2", spec({ origin }))
    expect([second.status, second.body.error.code]).toEqual([403, "host_not_allowed"])
    expect(second.body.error.message).toContain(lineOf(key_id))

    // Строка другого ключа и редирект не подтверждают.
    fake.state.web.files.set(fileOf(origin), lineOf("k_other"))
    const foreignLine = await startRun(fake, key, "again-3", spec({ origin }))
    expect(foreignLine.body.error.checked[0].file).toBe("the file has no line for this key")
    fake.state.web.files.set(fileOf(origin), 301)
    const redirected = await startRun(fake, key, "again-4", spec({ origin }))
    expect(redirected.body.error.checked[0].file).toBe("the file answered HTTP 301, redirects are not followed")

    // Внутренние адреса не открываются и даже не запрашиваются.
    for (const internal of [
      "https://10.0.0.5",
      "http://localhost:8080",
      "http://localhost.:8080",
      "https://169.254.169.254",
      "https://app.internal",
      "https://x.local.",
    ]) {
      fake.state.web.files.set(fileOf(internal), lineOf(key_id))
      const refused = await startRun(fake, key, `internal-${internal}`, spec({ origin: internal }))
      expect([refused.status, refused.body.error.code], internal).toEqual([403, "host_not_allowed"])
      expect(
        fake.state.web.fetched.some((url) => url.startsWith(internal)),
        internal,
      ).toBe(false)
    }

    // Адреса имени Worker не спрашивает: их закрывают https с сертификатом и --blacklist-ip генератора.
    expect(fake.state.web.fetched.some((url) => /[?&]type=(A|AAAA)\b/.test(url))).toBe(false)

    // Первый прогон остановлен до выдачи задания и возвращён целиком; отказы ничего не списали.
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(1)
  })

  it("проверка: файл без редиректов и не больше 4 КБ, TXT из нескольких строк, сбой сети — отказ, а не ошибка", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const prove = hostProver((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      seen.push({ url, init })
      if (url === "https://cloudflare-dns.com/dns-query?name=_capacitylab-verify.split.example.com&type=TXT") {
        return Response.json({ Status: 0, Answer: [{ type: 16, data: '"capacitylab-verify=" "k_1"' }] })
      }
      if (url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Status: 3 })
      if (url === "https://big.example.com/.well-known/capacitylab-verify.txt") {
        return new Response(`${"#".repeat(5000)}\ncapacitylab-verify=k_1\n`)
      }
      return new Response(null, { status: 404 })
    }) as typeof fetch)
    // Строка дальше первых 4 КБ файла не засчитывается.
    expect(await prove("https://big.example.com", "k_1")).toEqual({
      ok: false,
      file: "the file has no line for this key",
      dns: "no TXT record _capacitylab-verify.big.example.com",
      // Заголовки ответа на файл — для узнавания хостинга на странице инвайта (invite-hosts-prod).
      headers: { "content-type": "text/plain;charset=UTF-8" },
    })
    const fileCall = seen.find((entry) => entry.url === "https://big.example.com/.well-known/capacitylab-verify.txt")!
    expect(fileCall.init?.redirect).toBe("manual")
    const dnsCall = seen.find((entry) => entry.url.startsWith("https://cloudflare-dns.com/"))!
    expect(new Headers(dnsCall.init?.headers).get("accept")).toBe("application/dns-json")
    // TXT, разбитая на части, склеивается; строка другого ключа не подходит.
    expect(await prove("https://split.example.com", "k_1")).toEqual({ ok: true, method: "dns", headers: {} })
    expect(await prove("https://split.example.com", "k_2")).toEqual({
      ok: false,
      file: "the file answered HTTP 404",
      dns: "the TXT record has no line for this key",
      headers: {},
    })

    const offline = hostProver((async () => {
      throw new TypeError("network down")
    }) as typeof fetch)
    expect(await offline("https://203.0.113.7", "k_1")).toEqual({
      ok: false,
      file: "the file did not open (TypeError)",
      dns: "an IP address has no DNS name for a TXT record",
      headers: {},
    })
    expect(await offline("https://down.example.com", "k_1")).toEqual({
      ok: false,
      file: "the file did not open (TypeError)",
      dns: "DNS check failed (TypeError)",
      headers: {},
    })
  })

  it("подмена адреса: только на адреса подтверждённых имён прогона", async () => {
    const addresses = async (name: string) =>
      ({ "shop.example.com": ["203.0.113.7", "2001:db8::1"], "canary.example.com": ["203.0.113.9"] })[name] ?? []
    const to = (...places: Array<{ address: string } | { name: string }>) => [{ match: "shop.example.com", to: places }]
    const names = ["shop.example.com", "canary.example.com"]
    await requireOwnAddresses(addresses, to({ address: "203.0.113.9" }, { address: "2001:DB8:0::1" }), names)
    await requireOwnAddresses(addresses, to({ name: "canary.example.com" }), names)
    for (const place of [{ address: "198.51.100.1" }, { name: "alien.example.com" }])
      await expect(requireOwnAddresses(addresses, to(place), names)).rejects.toMatchObject({
        status: 403,
        code: "hosts_not_proven",
      })
  })

  it("хост вне списка принимает нагрузку только по https с проверкой сертификата", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    // Строка ключа опубликована и по http, и по https, и в DNS: дело не в подтверждении.
    for (const scheme of ["http", "https"])
      fake.state.web.files.set(fileOf(`${scheme}://own.example.net`), lineOf(key_id))
    fake.state.web.txt.set("_capacitylab-verify.own.example.net", [lineOf(key_id)])

    const plain = await startRun(fake, key, "unlisted-http", spec({ origin: "http://own.example.net" }))
    expect([plain.status, plain.body.error.code]).toEqual([403, "host_not_allowed"])
    expect(plain.body.error.message).toContain("over https only")
    // Отказ чистый: подтверждение по http даже не запрашивалось.
    expect(fake.state.web.fetched).toEqual([])

    const insecure = await startRun(
      fake,
      key,
      "unlisted-insecure",
      spec({ origin: "https://own.example.net", extraSpec: { insecureSkipTLSVerify: true } }),
    )
    expect([insecure.status, insecure.body.error.code]).toEqual([403, "host_not_allowed"])
    expect(insecure.body.error.message).toContain("insecureSkipTLSVerify")
    expect(fake.state.web.fetched).toEqual([])

    // Один хост вне списка запрещает опцию всему прогону, хотя второй хост из списка.
    const mixed = spec({ extraSpec: { insecureSkipTLSVerify: true } })
    ;(mixed.spec.targetBaseUrls as Record<string, string>)["other"] = "https://own.example.net"
    const mixedRun = await startRun(fake, key, "mixed-insecure", mixed)
    expect([mixedRun.status, mixedRun.body.error.code]).toEqual([403, "host_not_allowed"])

    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)

    // Хосту из списка оператора http и отключённая проверка сертификата остаются.
    const listed = await issueKey(fake, { hosts: ["shop.example.com", "shop.example.com:8080"] })
    const listedRun = await startRun(
      fake,
      listed.key,
      "listed-http-insecure",
      spec({ origin: "http://shop.example.com:8080", extraSpec: { insecureSkipTLSVerify: true } }),
    )
    expect(listedRun.status).toBe(202)
    await call(fake, "POST", `/admin/runs/${listedRun.body.id}/stop`, { token: OPERATOR })
    // И по https тот же хост вне списка проходит.
    const secure = await startRun(fake, key, "unlisted-https", spec({ origin: "https://own.example.net" }))
    expect(secure.status).toBe(202)
  })

  it("внутренний хост отклоняется до списания, даже если оператор вписал его в ключ", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { hosts: ["shop.example.com", "10.0.0.5", "db.internal:5432"] })
    for (const internal of ["https://10.0.0.5", "http://10.0.0.5", "http://db.internal:5432"]) {
      const refused = await startRun(fake, key, `listed-${internal}`, spec({ origin: internal }))
      expect([refused.status, refused.body.error.code], internal).toEqual([403, "host_not_allowed"])
      expect(refused.body.error.message, internal).toContain("does not connect to internal addresses")
    }
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
    expect(fake.state.web.fetched).toEqual([])
  })

  it("генератор получает проверенный origin, а не исходную строку клиента", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "job-origin", spec({ origin: "HTTPS://Shop.Example.com:443/" }))
    expect(run.status).toBe(202)
    const job = await claim(fake, `/runs/${run.body.id}/job`, { token: fake.state.started[0]!.runToken })
    expect(job.body.plan.targets).toEqual({ target: "https://shop.example.com" })
  })
})

describe("результат уничтожает машину", () => {
  const finish = async (fake: ReturnType<typeof fakeLauncher>) => {
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "result-destroy")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    return { key, runId: run.body.id as string, token }
  }

  it("после принятого результата машина прогона уничтожена", async () => {
    const fake = fakeLauncher()
    const { key, runId, token } = await finish(fake)
    expect(fake.state.destroyed).toEqual([])
    expect((await call(fake, "PUT", `/runs/${runId}/result`, { token, body: summary })).status).toBe(200)
    expect(fake.state.destroyed).toEqual([runId])
    expect((await call(fake, "GET", `/runs/${runId}`, { token: key })).body.status).toBe("done")
  })

  it("машина уничтожается только после того, как прогон записан как done", async () => {
    const fake = fakeLauncher()
    const { runId, token } = await finish(fake)
    let statusAtDestroy: string | undefined
    const destroy = fake.launcher.destroy
    fake.launcher.destroy = async (id) => {
      statusAtDestroy = await statusOf(id)
      return destroy(id)
    }
    expect((await call(fake, "PUT", `/runs/${runId}/result`, { token, body: summary })).status).toBe(200)
    // Запрос шлёт сама машина: её смерть до записи оборвала бы его, и результат пропал бы.
    expect(statusAtDestroy).toBe("done")
  })

  it("сбой Fly при уничтожении не мешает принять результат", async () => {
    const fake = fakeLauncher()
    const { key, runId, token } = await finish(fake)
    fake.state.destroyFails = true
    expect((await call(fake, "PUT", `/runs/${runId}/result`, { token, body: summary })).status).toBe(200)
    expect((await call(fake, "GET", `/runs/${runId}`, { token: key })).body.status).toBe("done")
  })

  it("результат с чужим токеном машину не трогает", async () => {
    const fake = fakeLauncher()
    const { runId } = await finish(fake)
    expect((await call(fake, "PUT", `/runs/${runId}/result`, { token: "wrong-token", body: summary })).status).toBe(409)
    expect(fake.state.destroyed).toEqual([])
  })
})

describe("клиент Fly Machines", () => {
  const flyEnv = {
    FLY_API_BASE: "https://fly.test",
    FLY_APP: "gen",
    FLY_IMAGE: "registry.fly.io/gen:v1",
    FLY_API_TOKEN: "t",
  } as const
  const job = {
    runId: "r1",
    jobUrl: "https://e/job",
    resultUrl: "https://e/result",
    runToken: "tok",
    region: "sin",
    maxSeconds: 90,
  }
  const startWith = (fetcher: typeof fetch) => flyLauncher(flyEnv, fetcher).start(job)

  it("2xx — запущена; машина привязана к прогону и не получает ключей управляющей части", async () => {
    let sent: any
    const outcome = await startWith(async (_url, init) => {
      sent = JSON.parse(String(init?.body))
      return Response.json({ id: "m1" })
    })
    expect(outcome).toEqual({ kind: "started", machineId: "m1", launch: "cold" })
    // Машина поднимается в регионе задания, а не в зашитом в сервис.
    expect(sent).toMatchObject({
      name: "run-r1",
      region: "sin",
      config: { restart: { policy: "no" }, auto_destroy: true, metadata: { run_id: "r1" } },
    })
    expect(Object.keys(sent.config.env).sort()).toEqual(["JOB_URL", "MAX_SECONDS", "RESULT_URL", "RUN_TOKEN"])
    expect(sent.config.guest).toEqual({ cpu_kind: "performance", cpus: 1, memory_mb: 2048 })
  })

  it("размер машины берётся из задания прогона", async () => {
    let sent: any
    await flyLauncher(flyEnv, async (_url, init) => {
      sent = JSON.parse(String(init?.body))
      return Response.json({ id: "m1" })
    }).start({ ...job, guest: { cpu_kind: "performance", cpus: 4, memory_mb: 8192 } })
    expect(sent.config.guest).toEqual({ cpu_kind: "performance", cpus: 4, memory_mb: 8192 })
  })

  it("4xx — определённый отказ", async () => {
    const outcome = await startWith(async () => new Response("no capacity", { status: 422 }))
    expect(outcome.kind).toBe("refused")
  })

  it("5xx и обрыв связи — исход неизвестен", async () => {
    expect((await startWith(async () => new Response("", { status: 503 }))).kind).toBe("unknown")
    expect(
      (
        await startWith(async () => {
          throw new Error("connection reset")
        })
      ).kind,
    ).toBe("unknown")
  })

  it.effect("зависший запрос создания (TestClock 10s) прерывается — исход неизвестен", () =>
    Effect.gen(function* () {
      let aborted = false
      const hanging = (_input: RequestInfo | URL, init?: RequestInit) => {
        const answer = Promise.withResolvers<Response>()
        init?.signal?.addEventListener("abort", () => {
          aborted = true
          answer.reject(new DOMException("Aborted", "AbortError"))
        })
        return answer.promise
      }
      const fiber = yield* Effect.forkChild(
        FlyLauncher.use((fly) => fly.start(job)).pipe(Effect.provide(FlyLauncher.layer(flyEnv, hanging))),
      )
      yield* TestClock.adjust(10_000)
      // Ещё 3 с — поиск машины по имени: он тоже не ответил, второй раз не создаём.
      yield* TestClock.adjust(3_000)
      const outcome = yield* Fiber.join(fiber)
      expect(outcome.kind).toBe("unknown")
      expect(aborted).toBe(true)
    }),
  )

  it("токен FlyV1 уходит без лишнего Bearer, а destroy объединяет list с известными id, повторяет 429 и проверяет getMachine", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null }> = []
    let m1Deletes = 0
    let m3Gets = 0
    const launcher = flyLauncher({ ...flyEnv, FLY_API_TOKEN: "FlyV1 fm2_test_token" }, async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init)
      const path = new URL(req.url).pathname
      requests.push({ url: req.url, method: req.method, auth: req.headers.get("authorization") })
      if (req.method === "GET" && path === "/v1/apps/gen/machines") return Response.json([{ id: "m1" }, { id: "m2" }])
      if (req.method === "DELETE" && path.endsWith("/m1")) {
        m1Deletes += 1
        if (m1Deletes === 1) return new Response("slow down", { status: 429 })
        return Response.json({ ok: true })
      }
      if (req.method === "DELETE" && path.endsWith("/m2")) return new Response("gone", { status: 404 })
      if (req.method === "DELETE" && path.endsWith("/m3")) return Response.json({ ok: true })
      if (req.method === "GET" && path.endsWith("/m1")) return new Response("gone", { status: 404 })
      if (req.method === "GET" && path.endsWith("/m3")) {
        m3Gets += 1
        return Response.json({ id: "m3", state: m3Gets === 1 ? "destroying" : "destroyed" })
      }
      return new Response("unexpected", { status: 500 })
    })
    await launcher.destroy("r42", { machineIds: ["m3"] })
    expect(requests.every((r) => r.auth === "FlyV1 fm2_test_token")).toBe(true)
    expect(requests[0]?.url).toContain("metadata.run_id=r42")
    expect(m1Deletes).toBe(2)
    expect(m3Gets).toBe(2)
    expect(requests.some((r) => r.method === "DELETE" && r.url.includes("/m3"))).toBe(true)
    expect(requests.some((r) => r.method === "GET" && r.url.includes("/m2"))).toBe(false)
  })

  it("destroy падает, если машина остаётся живой после проверок getMachine", async () => {
    const launcher = flyLauncher(flyEnv, async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init)
      const path = new URL(req.url).pathname
      if (req.method === "GET" && path === "/v1/apps/gen/machines") return Response.json([{ id: "m-stuck" }])
      if (req.method === "DELETE") return Response.json({ ok: true })
      if (req.method === "GET" && path.endsWith("/m-stuck")) return Response.json({ id: "m-stuck", state: "started" })
      return new Response("unexpected", { status: 500 })
    })
    await expect(launcher.destroy("r-stuck")).rejects.toThrow("still started")
    await expect(launcher.destroy("r-stuck")).rejects.toMatchObject({
      _tag: "FlyDestroyUnconfirmed",
      machineId: "m-stuck",
      state: "started",
    })
  })

  it("destroy с отменённым signal прерывает вызовы Fly, а не продолжает их без присмотра", async () => {
    const controller = new AbortController()
    let aborted = false
    const launcher = flyLauncher(flyEnv, (_input, init) => {
      const answer = Promise.withResolvers<Response>()
      init?.signal?.addEventListener("abort", () => {
        aborted = true
        answer.reject(new DOMException("Aborted", "AbortError"))
      })
      controller.abort()
      return answer.promise
    })
    await expect(launcher.destroy("r-cancel", { signal: controller.signal })).rejects.toThrow()
    expect(aborted).toBe(true)
  })

  it("приложение статического egress — со своим токеном FLY_STATIC_API_TOKEN на create, list, delete и get; основное — с FLY_API_TOKEN", async () => {
    const seen: Array<{ method: string; path: string; auth: string | null }> = []
    const launcher = flyLauncher(
      { ...flyEnv, FLY_STATIC_APP: "gen-static", FLY_STATIC_API_TOKEN: "FlyV1 fm2_static" },
      async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init)
        const path = new URL(req.url).pathname
        seen.push({ method: req.method, path, auth: req.headers.get("authorization") })
        if (req.method === "POST") return Response.json({ id: "m1" })
        if (req.method === "GET" && path.endsWith("/machines")) return Response.json([{ id: "m1" }])
        if (req.method === "DELETE") return Response.json({ ok: true })
        return new Response("gone", { status: 404 })
      },
    )
    expect(await launcher.start({ ...job, appName: "gen-static" })).toEqual({
      kind: "started",
      machineId: "m1",
      launch: "cold",
    })
    await launcher.destroy("r1", { appName: "gen-static" })
    expect(seen.map((r) => r.method)).toEqual(["POST", "GET", "DELETE", "GET"])
    expect(seen.every((r) => r.path.startsWith("/v1/apps/gen-static/") && r.auth === "FlyV1 fm2_static")).toBe(true)

    seen.length = 0
    await launcher.start(job)
    expect(seen).toEqual([{ method: "POST", path: "/v1/apps/gen/machines", auth: "Bearer t" }])
  })

  it("без FLY_STATIC_API_TOKEN запуск в приложении статического egress — отказ без запроса к Fly, а не основной токен", async () => {
    let requests = 0
    const launcher = flyLauncher({ ...flyEnv, FLY_STATIC_APP: "gen-static" }, async () => {
      requests += 1
      return Response.json({ id: "m1" })
    })
    const outcome = await launcher.start({ ...job, appName: "gen-static" })
    expect(outcome).toMatchObject({ kind: "refused", status: "token_missing" })
    expect(outcome.kind === "refused" && outcome.reason).toContain("FLY_STATIC_API_TOKEN")
    await expect(launcher.destroy("r1", { appName: "gen-static" })).rejects.toThrow("FLY_STATIC_API_TOKEN")
    await expect(launcher.destroy("r1", { appName: "gen-static" })).rejects.toMatchObject({
      _tag: "FlyTokenMissing",
      appName: "gen-static",
    })
    expect(requests).toBe(0)
  })

  it("отказ Fly несёт статус: 401 — Unauthorized", async () => {
    const outcome = await startWith(
      async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    )
    expect(outcome).toMatchObject({ kind: "refused", status: "Unauthorized" })
  })

  it("destroy удаляет все машины, даже когда удаление одной из них падает, и только потом сообщает об ошибке", async () => {
    const deleted: string[] = []
    const ids = Array.from({ length: 12 }, (_, index) => `m${index}`)
    const launcher = flyLauncher(flyEnv, async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init)
      const path = new URL(req.url).pathname
      if (req.method === "GET" && path === "/v1/apps/gen/machines") return Response.json(ids.map((id) => ({ id })))
      if (req.method === "DELETE" && path.endsWith("/m0")) return new Response("boom", { status: 500 })
      if (req.method === "DELETE") {
        deleted.push(path.split("/").at(-1)!)
        return Response.json({ ok: true })
      }
      if (req.method === "GET") return new Response("gone", { status: 404 })
      return new Response("unexpected", { status: 500 })
    })
    await expect(launcher.destroy("r-partial")).rejects.toThrow()
    expect(deleted.toSorted()).toEqual(ids.slice(1).toSorted())
  })
})

describe("обращения агентов (/feedback)", () => {
  it("агент оставляет обращение по своему прогону, видит ответ оператора; чужой ключ его не видит", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const other = await issueKey(fake, { label: "other" })
    const run = await startRun(fake, key, "fb-run")

    const created = await call(fake, "POST", "/feedback", {
      token: key,
      body: { message: "Прогон оборвался на 165-й секунде, ступени 7-11 пустые", run_id: run.body.id },
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ status: "open", source: "agent", run_id: run.body.id, reply: null })
    expect(created.body.id).toMatch(/^fb_/)
    expect(created.body.status_url).toContain(`/feedback/${created.body.id}`)

    const foreignRun = await call(fake, "POST", "/feedback", {
      token: other.key,
      body: { message: "x", run_id: run.body.id },
    })
    expect([foreignRun.status, foreignRun.body.error.code]).toEqual([404, "run_not_found"])
    const foreignRead = await call(fake, "GET", `/feedback/${created.body.id}`, { token: other.key })
    expect([foreignRead.status, foreignRead.body.error.code]).toEqual([404, "feedback_not_found"])
    expect((await call(fake, "POST", "/feedback", { body: { message: "x" } })).status).toBe(401)

    const open = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    expect(open.body.feedback.map((f: any) => f.id)).toContain(created.body.id)
    const replied = await call(fake, "POST", `/admin/feedback/${created.body.id}/reply`, {
      token: OPERATOR,
      body: { reply: "Это был баг генератора, исправлен в v6; кредиты возвращены." },
    })
    expect(replied.body).toMatchObject({
      status: "answered",
      reply: "Это был баг генератора, исправлен в v6; кредиты возвращены.",
    })

    const read = await call(fake, "GET", `/feedback/${created.body.id}`, { token: key })
    expect(read.body).toMatchObject({ status: "answered", reply: replied.body.reply })
    const listed = await call(fake, "GET", "/feedback", { token: key })
    expect(listed.body.feedback.map((f: any) => f.id)).toEqual([created.body.id])
    const stillOpen = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    expect(stillOpen.body.feedback.map((f: any) => f.id)).not.toContain(created.body.id)
  })
})

describe("обрыв прогона на генераторе", () => {
  it("ненулевой код генератора: сводка помечена, оплачены минуты до обрыва, оператор получил обращение", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const t0 = 1_800_000_000_000
    const run = await startRun(fake, key, "abort", spec({ rps: 50, duration_s: 600 }), t0)
    expect(run.body.price).toBe(10)
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token, now: t0 })

    const headers = {
      "x-capacitylab-exit-code": "108",
      "x-capacitylab-error": "test aborted: harness error: x is not defined <script>",
    }
    // Оборвался через 3 минуты 20 секунд: 4 минуты машины, 6 кредитов возвращаются.
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      headers,
      now: t0 + 200_000,
      body: { ...summary, business_operations: 500, duration_s: 20 },
    })
    expect(put.status).toBe(200)
    expect(await balanceOf(key_id)).toBe(100 - 10 + 6)

    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.refunded).toBe(6)
    expect(done.body.summary.generator_abort).toEqual({
      exit_code: 108,
      reason: "test aborted: harness error: x is not defined script",
    })
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    expect(report.body).toContain("The generator cut the run short")
    expect(report.body).toContain("Charged 4 of 10 credits, 6 refunded.")
    const inbox = await call(fake, "GET", "/admin/feedback", { token: OPERATOR })
    const fromGenerator = inbox.body.feedback.filter((f: any) => f.run_id === run.body.id)
    expect(fromGenerator).toHaveLength(1)
    expect(fromGenerator[0]).toMatchObject({ source: "generator", status: "open" })
    expect(fromGenerator[0].message).toContain("code 108")
    // Клиентский агент тоже видит это обращение у своего ключа.
    expect((await call(fake, "GET", "/feedback", { token: key })).body.feedback.map((f: any) => f.run_id)).toContain(
      run.body.id,
    )

    const again = await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, headers, body: summary })
    expect([again.status, again.body.error.code]).toEqual([409, "result_not_expected"])
    expect(await balanceOf(key_id)).toBe(96)
    expect((await ledgerOf(key_id)).filter((row) => row.kind === "refund")).toHaveLength(1)
  })

  it("код 0 или старый образ без заголовка: ни пометки, ни возврата, ни обращения", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100 })
    const run = await startRun(fake, key, "clean", spec({ rps: 50, duration_s: 60 }))
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      headers: { "x-capacitylab-exit-code": "0" },
      body: { ...summary, generator_abort: { exit_code: 108, refunded_credits: 50 } },
    })
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.summary.generator_abort).toBeUndefined()
    expect(await balanceOf(key_id)).toBe(99)
    const inbox = await call(fake, "GET", "/admin/feedback?status=all", { token: OPERATOR })
    expect(inbox.body.feedback.filter((f: any) => f.run_id === run.body.id)).toHaveLength(0)
  })
})

describe("цена по минутам машины", () => {
  const t0 = 1_800_000_000_000
  /** Прогон на 10 минут performance-1x (10 кредитов), задание забрано в t0. */
  const tenMinutes = async (fake: ReturnType<typeof fakeLauncher>, idempotencyKey: string) => {
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const run = await startRun(fake, key, idempotencyKey, spec({ rps: 20, duration_s: 600 }), t0)
    expect(run.body.price).toBe(10)
    const token = fake.state.started[fake.state.started.length - 1]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token, now: t0 })
    return { key, key_id, runId: run.body.id as string, token }
  }

  it("setup бесплатный: списание идёт от начала нагрузки по первому снимку хода, а не от выдачи задания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const run = await startRun(fake, key, "load-start", spec({ rps: 20, duration_s: 600 }), t0)
    const token = fake.state.started.at(-1)!.runToken
    await call(fake, "GET", `/runs/${run.body.id}/job`, { token, now: t0 })
    // Setup шёл 4 минуты; первый снимок пришёл на 5-й, когда нагрузка шла 30 с.
    const snap = (elapsed_s: number) => ({ ...loadStarted, elapsed_s })
    expect(
      (await call(fake, "PUT", `/runs/${run.body.id}/progress`, { token, now: t0 + 270_000, body: snap(30) })).status,
    ).toBe(200)
    // Следующие снимки начало не сдвигают.
    expect(
      (await call(fake, "PUT", `/runs/${run.body.id}/progress`, { token, now: t0 + 400_000, body: snap(100) })).status,
    ).toBe(200)
    // Нагрузка с t0 + 240 с до t0 + 390 с: 2,5 минуты — 3 кредита, а не 7 от выдачи задания.
    expect(
      (await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, now: t0 + 390_000, body: summary })).status,
    ).toBe(200)
    expect((await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body).toMatchObject({
      status: "done",
      price: 10,
      refunded: 7,
    })
    expect(await balanceOf(key_id)).toBe(97)
    // Снимок с elapsed_s больше времени с выдачи задания не уводит начало раньше выдачи.
    const early = await startRun(fake, key, "load-start-early", spec({ rps: 20, duration_s: 600 }), t0 + 1_000_000)
    const earlyToken = fake.state.started.at(-1)!.runToken
    await call(fake, "GET", `/runs/${early.body.id}/job`, { token: earlyToken, now: t0 + 1_000_000 })
    await call(fake, "PUT", `/runs/${early.body.id}/progress`, {
      token: earlyToken,
      now: t0 + 1_010_000,
      body: snap(500),
    })
    await call(fake, "PUT", `/runs/${early.body.id}/result`, { token: earlyToken, now: t0 + 1_070_000, body: summary })
    expect((await call(fake, "GET", `/runs/${early.body.id}`, { token: key })).body.refunded).toBe(8)
  })

  it("цена: минуты прогона с setup, teardown и доработкой на ставку машины, минимум 1", () => {
    const load = (requestRate: number, perIterationRate = 0, sessions = 0) => ({
      engine: { requestRate, perIterationRate, sessions },
    })
    const priceOf = (analyzed: Parameters<typeof partPrice>[0] & Parameters<typeof creditsPerMinute>[0]) =>
      partPrice(analyzed, creditsPerMinute(analyzed))
    expect(priceOf({ ...load(30), durationS: 600 })).toBe(10)
    expect(priceOf({ ...load(30), durationS: 601 })).toBe(11)
    // Smoke длится 10 с; setup и teardown добавляют по минуте, доработка — свои секунды.
    expect(priceOf({ ...load(1), durationS: 10 })).toBe(1)
    expect(priceOf({ ...load(1), durationS: 10, overheadS: 120 })).toBe(3)
    expect(priceOf({ ...load(1), durationS: 10, drainS: 300 })).toBe(6)
    // Длительность машину не меняет: 3 часа на 30 rps — та же 1x.
    expect(creditsPerMinute(load(30))).toBe(1)
    expect(priceOf({ ...load(30), durationS: 10_800 })).toBe(180)
    // Частота запросов, новых соединений и сессии — 2x и 4x.
    expect(creditsPerMinute(load(751))).toBe(2)
    expect(creditsPerMinute(load(1501))).toBe(4)
    expect(creditsPerMinute(load(0, 51))).toBe(2)
    expect(creditsPerMinute(load(0, 0, 20_000))).toBe(2)
    expect(priceOf({ ...load(1501), durationS: 60 })).toBe(4)
  })

  it("поддельный ранний результат уничтожает машину и возвращает только неиспользованное время", async () => {
    const fake = fakeLauncher()
    const { key, key_id, runId, token } = await tenMinutes(fake, "forged")
    // Сценарий клиента узнал токен и через 5 с прислал «setup не прошёл» с нулевыми счётчиками.
    const put = await call(fake, "PUT", `/runs/${runId}/result`, {
      token,
      now: t0 + 5_000,
      body: { ...summary, requests: 0, business_operations: 0, setup: { ok: false, step: "s1" } },
    })
    expect(put.status).toBe(200)
    expect(fake.state.destroyed).toEqual([runId])
    expect(await balanceOf(key_id)).toBe(100 - 1)
    const done = await call(fake, "GET", `/runs/${runId}`, { token: key })
    expect(done.body).toMatchObject({ status: "done", price: 10, refunded: 9 })
    expect((await ledgerOf(key_id)).filter((row) => row.kind === "refund").map((row) => [row.ref, row.amount])).toEqual(
      [[`refund:${runId}`, 9]],
    )
  })

  it("Fly не подтвердил уничтожение машины: результат принят, возврата нет", async () => {
    const fake = fakeLauncher()
    const { key, key_id, runId, token } = await tenMinutes(fake, "undestroyed")
    fake.state.destroyFails = true
    const put = await call(fake, "PUT", `/runs/${runId}/result`, { token, now: t0 + 5_000, body: summary })
    expect(put.status).toBe(200)
    // Машина, возможно, стреляет до MAX_SECONDS: возвращать за это время нечего.
    expect(await balanceOf(key_id)).toBe(100 - 10)
    const done = await call(fake, "GET", `/runs/${runId}`, { token: key })
    expect(done.body).toMatchObject({ status: "done", refunded: 0 })
    expect((await call(fake, "GET", `/reports/${runId}`, { token: key })).body).toContain("Charged 10 credits.")
    // Отчёт рендерится из строки прогона при чтении: в R2 при приёме результата ничего не пишется.
    expect(await env.REPORTS.get(`reports/${runId}.html`)).toBeNull()
    // Возврат доводит cron; оператор узнаёт о нём, только если за час cron не справился, и один раз.
    const withheld = async () =>
      (await call(fake, "GET", "/admin/feedback", { token: OPERATOR })).body.feedback.filter(
        (f: any) => f.run_id === runId,
      )
    const cron = (at: number) => releaseMachines(env, fake.launcher, fake.credits, at)
    await cron(t0 + 60_000)
    expect(await withheld()).toEqual([])
    await cron(t0 + 5_000 + 3_600_000)
    await cron(t0 + 5_000 + 3_660_000)
    expect((await withheld()).map((f: any) => f.message)).toEqual([expect.stringContaining("refund of 9 credits")])
  })

  it("оператор останавливает прогон на performance-2x: минуты по ставке 2, остаток возвращён", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600, max_rps: 1000 })
    // 800 запросов/с — машина 2x: 10 минут по 2 кредита.
    const run = await startRun(fake, key, "stopped-2x", spec({ rps: 800, duration_s: 600, maxVUs: 600 }), t0)
    expect(run.body.price).toBe(20)
    expect(fake.state.started[0]!.guest).toMatchObject({ cpus: 2 })
    await claim(fake, `/runs/${run.body.id}/job`, { token: fake.state.started[0]!.runToken, now: t0 })
    const stopped = await call(fake, "POST", `/admin/runs/${run.body.id}/stop`, { token: OPERATOR, now: t0 + 90_000 })
    expect(stopped.body).toMatchObject({ status: "stopped", price: 20, refunded: 16 })
    expect(await balanceOf(key_id)).toBe(100 - 4)
  })

  it("reconcile: Fly молчит при закрытии не стартовавшего прогона — возврат ждёт, машину добивает cron", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const idle = await startRun(fake, key, "reconcile-idle", spec({ rps: 20, duration_s: 60 }), t0)
    const price = idle.body.price as number
    const now = t0 + START_GRACE_MS
    fake.state.destroyFails = true
    await reconcile(env, fake.launcher, fake.credits, now)
    const read = async () => (await call(fake, "GET", `/runs/${idle.body.id}`, { token: key })).body
    expect(await read()).toMatchObject({ status: "failed", error: "generator_did_not_start", refunded: 0 })
    expect((await runRow(idle.body.id))!.machinesGoneAt).toBeNull()
    expect(await balanceOf(key_id)).toBe(100 - price)
    // Fly снова отвечает: следующий проход cron удаляет машину и возвращает всю цену один раз.
    fake.state.destroyFails = false
    for (const tick of [60_000, 120_000]) await releaseMachines(env, fake.launcher, fake.credits, now + tick)
    expect(fake.state.destroyed).toContain(idle.body.id)
    expect(await read()).toMatchObject({ refunded: price })
    expect(await balanceOf(key_id)).toBe(100)
  })

  it("reconcile: генератор пропал посреди нагрузки — машина уничтожена, прогон оплачен по сроку", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const run = await startRun(fake, key, "reconcile-lost", spec({ rps: 20, duration_s: 60 }), t0)
    await claim(fake, `/runs/${run.body.id}/job`, { token: fake.state.started.at(-1)!.runToken, now: t0 })
    await reconcile(env, fake.launcher, fake.credits, t0 + 120_000 + FINISH_GRACE_MS)
    expect(fake.state.destroyed).toContain(run.body.id)
    expect((await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body).toMatchObject({
      status: "failed",
      error: "no_result",
      refunded: 0,
    })
  })

  it("закрытие без подтверждения Fly придерживает возврат: refunded 0, причитающееся возвращает cron", async () => {
    const fake = fakeLauncher()
    const { key, key_id, runId } = await tenMinutes(fake, "withheld")
    const run = (await db.select().from(runs).where(eq(runs.id, runId)).get())!
    fake.state.destroyFails = true
    expect(await closeRun(env, fake.launcher, fake.credits, run, { path: "no_result", now: t0 + 90_000 })).toBe(true)
    fake.state.destroyFails = false
    expect((await call(fake, "GET", `/runs/${runId}`, { token: key })).body).toMatchObject({
      status: "failed",
      refunded: 0,
    })
    expect(await balanceOf(key_id)).toBe(90)
    // Дальше — cron: Fly ответил, и модель вернула причитающееся.
    expect(await releaseMachines(env, fake.launcher, fake.credits, t0 + 120_000)).toBe(1)
    expect(await balanceOf(key_id)).toBe(98)
  })

  it("закрытие считает списание по свежему началу нагрузки: первый снимок пришёл после чтения прогона", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const started = await startRun(fake, key, "stale-t0", spec({ rps: 20, duration_s: 600 }), t0)
    const token = fake.state.started.at(-1)!.runToken
    await call(fake, "GET", `/runs/${started.body.id}/job`, { token, now: t0 })
    const read = (await db.select().from(runs).where(eq(runs.id, started.body.id)).get())!
    // Пока закрывающий уничтожал машины, пришёл первый снимок: нагрузка началась.
    await call(fake, "PUT", `/runs/${started.body.id}/progress`, { token, now: t0 + 30_000, body: loadStarted })
    expect(await closeRun(env, fake.launcher, fake.credits, read, { path: "stop", now: t0 + 60_000 })).toBe(true)
    expect((await call(fake, "GET", `/runs/${started.body.id}`, { token: key })).body).toMatchObject({
      status: "stopped",
      refunded: 9,
    })
  })

  it("снимков хода не было, а нагрузка шла (короткий smoke): начало — выдача задания, минимум 1 кредит", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const smoke = await startRun(fake, key, "smoke-no-progress", spec({ rps: 20, duration_s: 600 }), t0)
    const token = fake.state.started.at(-1)!.runToken
    await call(fake, "GET", `/runs/${smoke.body.id}/job`, { token, now: t0 })
    expect(
      (await call(fake, "PUT", `/runs/${smoke.body.id}/result`, { token, now: t0 + 2_000, body: summary })).status,
    ).toBe(200)
    expect((await call(fake, "GET", `/runs/${smoke.body.id}`, { token: key })).body).toMatchObject({
      status: "done",
      price: 10,
      refunded: 9,
    })
    expect(await balanceOf(key_id)).toBe(99)
  })

  it("остановка возвращает неиспользованное время; до выдачи задания — всё; без подтверждения Fly — ничего", async () => {
    const fake = fakeLauncher()
    const { key, key_id, runId } = await tenMinutes(fake, "stopped")
    fake.state.destroyFails = true
    // Идущий прогон сначала просят остановиться с результатом; сводки нет 25 с — повторный stop останавливает сразу.
    const asked = await call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 })
    expect([asked.status, asked.body.status]).toEqual([200, "stopping"])
    const unconfirmed = await call(fake, "POST", `/runs/${runId}/stop`, {
      token: key,
      now: t0 + 90_000 + STOP_RESULT_MS,
    })
    expect(unconfirmed.status).toBe(502)
    expect(await balanceOf(key_id)).toBe(90)
    fake.state.destroyFails = false
    // Без малого две минуты машины — 2 кредита, 8 возвращаются.
    const stopped = await call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 + STOP_RESULT_MS })
    expect(stopped.body).toMatchObject({ status: "stopped", price: 10, refunded: 8 })
    expect(await balanceOf(key_id)).toBe(98)
    // Повторная остановка ничего не возвращает второй раз.
    await call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 120_000 })
    expect(await balanceOf(key_id)).toBe(98)
    expect((await call(fake, "GET", `/reports/${runId}`, { token: key })).body).toContain(
      "Charged 2 of 10 credits, 8 refunded.",
    )

    const early = await startRun(fake, key, "stopped-early", spec({ rps: 20, duration_s: 600 }), t0 + 100_000)
    expect(await balanceOf(key_id)).toBe(88)
    const stoppedEarly = await call(fake, "POST", `/runs/${early.body.id}/stop`, { token: key, now: t0 + 101_000 })
    expect(stoppedEarly.body).toMatchObject({ status: "stopped", refunded: 10 })
    expect(await balanceOf(key_id)).toBe(98)
  })

  describe("возвраты через модель счёта (account-domain)", () => {
    const refundOf = async (keyId: string, runId: string) =>
      (await ledgerOf(keyId))
        .filter((row) => row.kind === "refund" && row.ref === `refund:${runId}`)
        .map((row) => row.amount)

    it("возврат — один, в решении закрытия: повторная остановка ничего не платит", async () => {
      const fake = fakeLauncher()
      const counted = fake
      const { key, key_id, runId } = await tenMinutes(counted, "refund-once")
      await call(counted, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 })
      await call(counted, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 + STOP_RESULT_MS })
      await call(counted, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 120_000 })
      expect(await refundOf(key_id, runId)).toEqual([8])
    })

    it("модель не ответила при закрытии: прогон не закрыт, повтор остановки закрывает и возвращает один раз", async () => {
      const fake = fakeLauncher()
      const closeDown = {
        ...fake,
        credits: {
          ...fake.credits,
          closeRun: async () => {
            throw new CreditsUnavailable(null, "the model is down in this test")
          },
        },
      }
      const { key, key_id, runId } = await tenMinutes(fake, "close-down")
      await call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 })
      const down = await call(closeDown, "POST", `/runs/${runId}/stop`, {
        token: key,
        now: t0 + 90_000 + STOP_RESULT_MS,
      })
      expect([down.status, down.body.error.code]).toEqual([503, "credits_unavailable"])
      expect((await call(fake, "GET", `/runs/${runId}`, { token: key })).body.status).toBe("stopping")
      const stopped = await call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 + STOP_RESULT_MS })
      expect(stopped.body).toMatchObject({ status: "stopped", refunded: 8 })
      expect(await refundOf(key_id, runId)).toEqual([8])
      expect(await balanceOf(key_id)).toBe(98)
    })

    it("результат против остановки: прогон закрывает один из них, возврат — один", async () => {
      const fake = fakeLauncher()
      const { key, key_id, runId, token } = await tenMinutes(fake, "result-vs-stop")
      await call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 })
      // Сводка и окончательная остановка приходят в один момент: оба закрывают прогон каждый своим путём.
      await Promise.all([
        call(fake, "PUT", `/runs/${runId}/result`, { token, now: t0 + 90_000 + STOP_RESULT_MS, body: summary }),
        call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 + STOP_RESULT_MS }),
      ])
      expect((await call(fake, "GET", `/runs/${runId}`, { token: key })).body).toMatchObject({
        status: "stopped",
        price: 10,
        refunded: 8,
      })
      expect(await refundOf(key_id, runId)).toEqual([8])
      expect(await balanceOf(key_id)).toBe(98)
    })

    it("оператор после возврата при закрытии ничего не платит", async () => {
      const fake = fakeLauncher()
      const { key, key_id, runId } = await tenMinutes(fake, "refunded-at-close")
      await call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 })
      await call(fake, "POST", `/runs/${runId}/stop`, { token: key, now: t0 + 90_000 + STOP_RESULT_MS })
      const again = await call(fake, "POST", `/admin/runs/${runId}/refund`, { token: OPERATOR, body: {} })
      expect([again.status, again.body.refunded]).toEqual([200, 8])
      expect(await refundOf(key_id, runId)).toEqual([8])
      expect(await balanceOf(key_id)).toBe(98)
    })

    it("оператор выпускает придержанный возврат: refunded, строка журнала, повтор не возвращает дважды", async () => {
      const fake = fakeLauncher()
      const { key, key_id, runId, token } = await tenMinutes(fake, "withheld-release")
      const going = await call(fake, "POST", `/admin/runs/${runId}/refund`, { token: OPERATOR, body: {} })
      expect([going.status, going.body.error.code]).toEqual([409, "run_active"])
      fake.state.destroyFails = true
      await call(fake, "PUT", `/runs/${runId}/result`, { token, now: t0 + 5_000, body: summary })
      expect(await balanceOf(key_id)).toBe(90)
      // Сумму знает модель: оператор только подтверждает, что машины нет; повтор ничего не платит.
      const released = await call(fake, "POST", `/admin/runs/${runId}/refund`, { token: OPERATOR, body: {} })
      expect(released.body).toMatchObject({ status: "done", refunded: 9 })
      expect((await call(fake, "POST", `/admin/runs/${runId}/refund`, { token: OPERATOR, body: {} })).status).toBe(200)
      expect(await refundOf(key_id, runId)).toEqual([9])
      expect(await balanceOf(key_id)).toBe(99)
      expect((await call(fake, "GET", `/reports/${runId}`, { token: key })).body).toContain("9 refunded")
    })
  })
})

describe("остановка по SLO", () => {
  const stop = {
    windowSeconds: 20,
    conditions: [
      {
        label: "checkout",
        bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }],
        errorRatio: 0.05,
        workflows: ["browse"],
      },
    ],
  }
  const stage = (id: string, rps: number, ops: number, p95: number) => ({
    id,
    duration_s: 60,
    start_rps: rps,
    target_rps: rps,
    requests: ops,
    business_operations: ops,
    failed_rate: 0,
    latency_ms: { med: p95 / 2, p95, p99: p95 * 2 },
  })

  it("границы Apdex из запроса доходят до описания прогона, вердикта и отчёта", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const apdex = { satisfied_ms: 100, tolerated_ms: 400, at_least: 0.95 }
    const { id } = (await startRun(fake, key, "apdex", { ...spec(), apdex })).body
    const token = fake.state.started[0]!.runToken
    expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body.target.apdex).toEqual(apdex)
    await claim(fake, `/runs/${id}/job`, { token })
    const measured = {
      ...summary,
      requests: 100,
      failed_rate: 0,
      latency_hist: histogramOf(
        [
          [50_000, 80],
          [200_000, 20],
        ],
        7,
      ), // prettier-ignore
    }
    expect((await call(fake, "PUT", `/runs/${id}/result`, { token, body: measured })).status).toBe(200)
    const verdict = await call(fake, "GET", `/runs/${id}/verdict`, { token: key })
    expect(verdict.body).toMatchObject({ outcome: "fail", reason: "gate_failed" })
    expect(verdict.body.gate).toContainEqual({
      rule: "apdex",
      limit: 0.95,
      value: 0.9,
      outcome: "fail",
      reason: "Apdex 0.9 against at least 0.95",
    })
    expect((await call(fake, "GET", `/reports/${id}`, { token: key })).body).toContain("80 % within 100 ms")
    const wrong = await startRun(fake, key, "apdex-bad", { ...spec(), apdex: { satisfied_ms: 0, tolerated_ms: 1 } })
    expect(wrong.status).toBe(400)
  })

  it("условия остановки принимаются и видны в описании прогона; неполное условие — 400", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const ok = await startRun(fake, key, "stop-ok", spec({ extraSpec: { stopConditions: stop } }))
    expect(ok.status).toBe(202)
    const run = await call(fake, "GET", `/runs/${ok.body.id}`, { token: key })
    expect(run.body.target.stop_conditions).toEqual(stop)
    const p95 = { metric: "latency", percentile: 95, maxMs: 800 }
    for (const [i, condition] of [
      { label: "former format", latencyPercentile: 95, latencyMaxMs: 800 },
      { label: "former format with bounds", bounds: [p95], latencyPercentile: 95, latencyMaxMs: 800 },
      { label: "nothing to judge", bounds: [] },
      { label: "a metric twice", bounds: [p95, { ...p95, percentile: 99 }] },
      { label: "no maxMs", bounds: [{ metric: "latency", percentile: 95 }] },
    ].entries()) {
      const bad = await startRun(
        fake,
        key,
        `stop-bad-${i}`,
        spec({ extraSpec: { stopConditions: { windowSeconds: 20, conditions: [condition] } } }),
      )
      expect([condition.label, bad.status, bad.body.error?.code]).toEqual([condition.label, 400, "invalid_request"])
    }
  })

  it("код 99 со slo_stop: оплачены минуты до остановки, отчёт называет предел, без пометки обрыва и обращения", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const t0 = 1_800_000_000_000
    const run = await startRun(
      fake,
      key,
      "slo",
      spec({ rps: 50, duration_s: 600, extraSpec: { stopConditions: stop } }),
      t0,
    )
    expect(run.body.price).toBe(10)
    const token = fake.state.started[0]!.runToken
    await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    await claim(fake, `/runs/${run.body.id}/job`, { token, now: t0 })
    // Метка условия клиента бывает до 400 символов, генератор дописывает к ней измеренное.
    const breached = ["checkout: p95 1192 ms >= 800 ms", `${"x".repeat(400)}: p95 1192 ms >= 800 ms`]
    // Остановился через 3 минуты 30 секунд из 10: списано 4 кредита, 6 возвращаются.
    const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      now: t0 + 210_000,
      headers: { "x-capacitylab-exit-code": "99", "x-capacitylab-error": "thresholds on metrics have been crossed" },
      body: {
        ...summary,
        business_operations: 900,
        duration_s: 120,
        stages: [stage("stage_1", 5, 300, 300), stage("stage_2", 10, 600, 1192), stage("stage_3", 20, 0, 0)],
        slo_stop: { stage_id: "stage_2", breached, refunded_credits: 999 },
      },
    })
    expect(put.status).toBe(200)
    expect(await balanceOf(key_id)).toBe(100 - 10 + 6)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.refunded).toBe(6)
    expect(done.body.summary.slo_stop).toEqual({ stage_id: "stage_2", breached })
    expect(done.body.summary.generator_abort).toBeUndefined()
    const report = await call(fake, "GET", `/reports/${run.body.id}`, { token: key })
    expect(report.body).toContain("The run stopped on its SLO")
    expect(report.body).toContain("Charged 4 of 10 credits, 6 refunded.")
    // stage_3 не запускалась: прогон остановился на stage_2 (длительность 120 с из 180).
    expect(report.body).toContain('<td colspan="6">did not run</td>')
    expect(report.body).toContain("The target met the SLO up to 5 it/s (stage stage_1")
    expect(report.body).toContain("SLO stop: checkout: p95 ≥ 800 ms or errors ≥ 5%")
    const inbox = await call(fake, "GET", "/admin/feedback?status=all", { token: OPERATOR })
    expect(inbox.body.feedback.filter((f: any) => f.run_id === run.body.id)).toHaveLength(0)
  })

  it("код 99 с target_stop: цель не отвечала — не обрыв генератора, без обращения, оплачены минуты", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100, max_duration_s: 600 })
    const t0 = 1_800_000_000_000
    const start = async (idempotencyKey: string, at: number) => {
      const run = await startRun(fake, key, idempotencyKey, spec({ rps: 20, duration_s: 600 }), at)
      const token = fake.state.started[fake.state.started.length - 1]!.runToken
      await claim(fake, `/runs/${run.body.id}/job`, { token, now: at })
      return { id: run.body.id as string, token }
    }
    const headers = {
      "x-capacitylab-exit-code": "99",
      "x-capacitylab-error": "thresholds on metrics capacitylab_no_response_streaks were crossed",
    }
    const dead = await start("target-dead", t0)
    const put = await call(fake, "PUT", `/runs/${dead.id}/result`, {
      token: dead.token,
      headers,
      now: t0 + 20_000,
      body: { ...summary, requests: 40, failed_rate: 1, target_stop: { reason: "no_response" } },
    })
    expect(put.status).toBe(200)
    const done = await call(fake, "GET", `/runs/${dead.id}`, { token: key })
    expect(done.body.summary.target_stop).toEqual({ reason: "no_response" })
    expect(done.body.summary.generator_abort).toBeUndefined()
    expect(done.body.summary.previous).toBeUndefined()
    // Двадцать секунд машины из десяти минут: списан 1 кредит, 9 возвращены.
    expect(done.body).toMatchObject({ status: "done", price: 10, refunded: 9 })
    expect(await balanceOf(key_id)).toBe(99)
    expect(fake.state.destroyed).toContain(dead.id)
    const inbox = await call(fake, "GET", "/admin/feedback?status=all", { token: OPERATOR })
    expect(inbox.body.feedback.filter((f: any) => f.run_id === dead.id)).toHaveLength(0)
    const report = await call(fake, "GET", `/reports/${dead.id}`, { token: key })
    expect(report.body).toContain("the target gave no HTTP response to ten requests in a row")
    expect(report.body).not.toContain("The generator cut the run short")
    const pin = await call(fake, "POST", `/runs/${dead.id}/baseline`, { token: key })
    expect([pin.status, pin.body.error.code]).toEqual([409, "baseline_not_eligible"])

    const cert = await start("target-cert", t0 + 30_000)
    await call(fake, "PUT", `/runs/${cert.id}/result`, {
      token: cert.token,
      headers,
      now: t0 + 40_000,
      body: { ...summary, failed_rate: 1, target_stop: { reason: "certificate" } },
    })
    expect((await call(fake, "GET", `/reports/${cert.id}`, { token: key })).body).toContain(
      "a certificate that is not valid for its name",
    )

    // У мёртвой цели проваливается и стоп-условие клиента по ошибкам: сводка хранит оба поля,
    // а прогон остаётся несравнимым.
    const both = await start("target-both", t0 + 42_000)
    await call(fake, "PUT", `/runs/${both.id}/result`, {
      token: both.token,
      headers,
      now: t0 + 45_000,
      body: {
        ...summary,
        failed_rate: 1,
        slo_stop: { breached: ["all requests: errors 100.0% >= 5%"] },
        target_stop: { reason: "no_response" },
      },
    })
    const bothDone = await call(fake, "GET", `/runs/${both.id}`, { token: key })
    expect(bothDone.body.summary.slo_stop).toEqual({ breached: ["all requests: errors 100.0% >= 5%"] })
    expect(bothDone.body.summary.target_stop).toEqual({ reason: "no_response" })
    expect(bothDone.body.summary.previous).toBeUndefined()
    expect((await call(fake, "POST", `/runs/${both.id}/baseline`, { token: key })).status).toBe(409)

    // Без кода 99 поле из тела ничего не значит: обычный прогон им не пометить, обрыв им не скрыть.
    const clean = await start("target-clean", t0 + 50_000)
    await call(fake, "PUT", `/runs/${clean.id}/result`, {
      token: clean.token,
      now: t0 + 60_000,
      body: { ...summary, target_stop: { reason: "no_response" } },
    })
    expect((await call(fake, "GET", `/runs/${clean.id}`, { token: key })).body.summary.target_stop).toBeUndefined()
    const broken = await start("target-broken", t0 + 70_000)
    await call(fake, "PUT", `/runs/${broken.id}/result`, {
      token: broken.token,
      headers: { "x-capacitylab-exit-code": "108" },
      now: t0 + 80_000,
      body: { ...summary, target_stop: { reason: "no_response" } },
    })
    const aborted = await call(fake, "GET", `/runs/${broken.id}`, { token: key })
    expect(aborted.body.summary.target_stop).toBeUndefined()
    expect(aborted.body.summary.generator_abort).toEqual({ exit_code: 108 })
    // Неизвестная причина отклоняется схемой, как любая другая неверная сводка.
    const unknown = await start("target-unknown", t0 + 90_000)
    const refused = await call(fake, "PUT", `/runs/${unknown.id}/result`, {
      token: unknown.token,
      headers,
      now: t0 + 95_000,
      body: { ...summary, target_stop: { reason: "whatever" } },
    })
    expect(refused.status).toBe(400)
  })

  it("код 99 без slo_stop считается обрывом генератора", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const run = await startRun(fake, key, "slo-missing", spec({ rps: 50, duration_s: 60 }))
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      headers: { "x-capacitylab-exit-code": "99" },
      body: { ...summary, business_operations: 500 },
    })
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.summary.generator_abort?.exit_code).toBe(99)
    expect(done.body.summary.slo_stop).toBeUndefined()
  })
})

describe("регион генератора", () => {
  const finish = async (
    fake: ReturnType<typeof fakeLauncher>,
    key: string,
    idempotencyKey: string,
    body: unknown,
    at: number,
  ) => {
    const run = await startRun(fake, key, idempotencyKey, body, at)
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    const token = fake.state.started[fake.state.started.length - 1]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token, now: at })
    await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, now: at + 30_000, body: summary })
    return (await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body
  }

  it("умолчания нет: без региона и с неизвестным регионом — отказ до списания со списком регионов", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const { region: _region, ...withoutRegion } = spec()
    const missing = await startRun(fake, key, "region-missing", withoutRegion)
    expect([missing.status, missing.body.error.code]).toEqual([400, "region_required"])
    expect(missing.body.error.regions).toContain("fra")
    const unknown = await startRun(fake, key, "region-unknown", spec({ extraTop: { region: "xxx" } }))
    expect([unknown.status, unknown.body.error.code]).toEqual([400, "invalid_region"])
    expect(unknown.body.error.regions).toEqual([...env.FLY_REGIONS.split(","), "mow"])
    expect(await balanceOf(key_id)).toBe(10)
    expect(fake.state.started).toHaveLength(0)
    // Список регионов виден без ключа.
    expect((await call(fake, "GET", "/cli")).body.regions).toEqual([...env.FLY_REGIONS.split(","), "mow"])
    expect((await call(fake, "GET", "/cli")).body.region_list).toContainEqual({
      code: "mow",
      city: "Moscow",
      static_egress: false,
    })
  })

  it("машина создаётся в названном регионе; регион виден в прогоне и в отчёте", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const done = await finish(fake, key, "region-sin", spec({ extraTop: { region: "sin" } }), 1_800_000_000_000)
    expect(fake.state.started[0]!.region).toBe("sin")
    expect(done.target.region).toBe("sin")
    expect((await call(fake, "GET", `/reports/${done.id}`, { token: key })).body).toContain("in region sin")
  })

  it("прогон сам сравнивается только с прогоном из того же региона; явную базу из другого сравнивает с пометкой", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const t0 = 1_800_000_000_000
    const fromFra = await finish(fake, key, "cmp-fra", spec(), t0)
    // Первый прогон из Сингапура: прошлый шёл из Франкфурта, задержка оттуда другая — не сравниваем.
    const fromSin = await finish(fake, key, "cmp-sin-1", spec({ extraTop: { region: "sin" } }), t0 + 60_000)
    expect(fromSin.summary.previous).toBeUndefined()
    // Второй из Сингапура сравнивается с первым оттуда же.
    const again = await finish(fake, key, "cmp-sin-2", spec({ extraTop: { region: "sin" } }), t0 + 120_000)
    expect(again.summary.previous.run_id).toBe(fromSin.id)
    expect(again.summary.previous.other_region).toBeUndefined()
    // Клиент сам назвал базу из Франкфурта: сравниваем, но говорим, что регион другой.
    const explicit = await finish(
      fake,
      key,
      "cmp-sin-3",
      spec({ extraTop: { region: "sin", baseline_run_id: fromFra.id } }),
      t0 + 180_000,
    )
    expect(explicit.summary.previous).toMatchObject({ run_id: fromFra.id, explicit: true, other_region: "fra" })
    expect((await call(fake, "GET", `/reports/${explicit.id}`, { token: key })).body).toContain(
      "the baseline ran from another generator region (fra)",
    )
  })

  it("прогон без региона в описании (принят до выбора региона) считается прогоном из Франкфурта", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const t0 = 1_800_000_000_000
    const old = await finish(fake, key, "legacy-region", spec(), t0)
    await db
      .update(runs)
      .set({ spec: await specPatched(old.id, ({ region: _, ...spec }) => spec) })
      .where(eq(runs.id, old.id))
    expect((await call(fake, "GET", `/runs/${old.id}`, { token: key })).body.target.region).toBe("fra")
    const next = await finish(fake, key, "after-legacy", spec(), t0 + 60_000)
    expect(next.summary.previous.run_id).toBe(old.id)
  })
})

describe("ограничение частоты", () => {
  it("21-й запуск ключа за минуту получает 429; другой ключ, чтение и оператор не задеты", async () => {
    const fake = fakeLauncher()
    const noisy = await issueKey(fake)
    const quiet = await issueKey(fake)
    // Тело не важно: счётчик стоит раньше разбора запроса и списаний.
    const post = (key: string, n: number, path = "/runs", headers: Record<string, string> = {}) =>
      call(fake, "POST", path, { token: key, headers: { "idempotency-key": `rate-${n}`, ...headers }, body: {} })
    const statuses: number[] = []
    for (let n = 0; n < 20; n++) statuses.push((await post(noisy.key, n)).status)
    expect(statuses.every((status) => status !== 429)).toBe(true)
    const refused = await post(noisy.key, 20)
    expect([refused.status, refused.body.error.code, refused.body.error.retry_after_s]).toEqual([
      429,
      "rate_limited",
      60,
    ])
    expect(refused.body.error.message).toContain("20 a minute")
    // Другое написание того же запуска и того же ключа — тот же счётчик.
    expect((await post(noisy.key, 21, "/runs/")).status).toBe(429)
    expect((await post(noisy.key, 22, "/runs", { authorization: `Bearer   ${noisy.key}  ` })).status).toBe(429)
    expect(fake.state.started).toHaveLength(0)
    // Обычные запросы того же ключа идут по своему, большему счётчику.
    expect((await call(fake, "GET", "/me", { token: noisy.key })).status).toBe(200)
    expect((await post(quiet.key, 0)).status).not.toBe(429)
    expect((await call(fake, "GET", "/admin/keys", { token: OPERATOR })).status).toBe(200)
  })

  it("инвайт к счёту (/account/claim) считается по IP, какой бы заголовок ни прислали; генератор не ограничен", async () => {
    const fake = fakeLauncher()
    const claim = (n: number) =>
      call(fake, "POST", "/account/claim", {
        headers: {
          "cf-connecting-ip": "203.0.113.50",
          authorization: `Bearer random-${n}`,
          cookie: `__Host-capacitylab.session_token=random-${n}`,
          origin: ORIGIN,
        },
      })
    const statuses: number[] = []
    for (let n = 0; n < 21; n++) statuses.push((await claim(n)).status)
    expect(statuses.slice(0, 20).every((status) => status !== 429)).toBe(true)
    expect(statuses[20]).toBe(429)
    // Запросы генератора (токен прогона) счётчиком не считаются: их два на прогон.
    for (let n = 0; n < 25; n++)
      expect((await call(fake, "GET", "/runs/no-such-run/job", { token: "run-token" })).status).toBe(410)
  })
})

describe("версии CLI", () => {
  it("GET /cli без ключа; каждый ответ, и ошибка тоже, называет последнюю версию", async () => {
    const fake = fakeLauncher()
    const cli = await call(fake, "GET", "/cli")
    expect(cli.status).toBe(200)
    expect(cli.body).toMatchObject({ latest: env.CLI_LATEST_VERSION, minimum: env.CLI_MIN_VERSION })
    // Установка и обновление — одна команда: скрипт сайта ставит архив текущей версии.
    expect(cli.body.install).toBe("curl -fsSL https://capacitylab.dev/install.sh | sh")
    expect(cli.body.update).toBe(cli.body.install)
    expect(cli.headers.get("x-capacitylab-cli-latest")).toBe(env.CLI_LATEST_VERSION)
    const refused = await call(fake, "GET", "/me")
    expect(refused.status).toBe(401)
    expect(refused.headers.get("x-capacitylab-cli-latest")).toBe(env.CLI_LATEST_VERSION)
  })

  it("CLI ниже минимальной версии получает 426 с командой обновления; новый CLI и curl без заголовка проходят", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const old = await call(fake, "GET", "/me", { token: key, headers: { "x-capacitylab-cli": "0.0.9" } })
    expect([old.status, old.body.error.code]).toEqual([426, "cli_outdated"])
    // 0.36.1 — последний CLI, читавший прежнюю сводку: с summary/2 в API он получает 426, а не молча неверные числа.
    expect((await call(fake, "GET", "/me", { token: key, headers: { "x-capacitylab-cli": "0.36.1" } })).status).toBe(
      426,
    )
    // 0.38.708 — последний CLI с числом в ledger[].created_at: ISO-строку он не разобрал бы.
    expect((await call(fake, "GET", "/me", { token: key, headers: { "x-capacitylab-cli": "0.38.708" } })).status).toBe(
      426,
    )
    // 0.38.917 — последний CLI с границами SLO парами полей.
    expect((await call(fake, "GET", "/me", { token: key, headers: { "x-capacitylab-cli": "0.38.917" } })).status).toBe(
      426,
    )
    expect(old.body.error.message).toContain("curl -fsSL https://capacitylab.dev/install.sh | sh")
    expect(old.body.error.update).toBe(old.body.error.message.split("Update: ")[1])
    expect(
      (await call(fake, "GET", "/me", { token: key, headers: { "x-capacitylab-cli": env.CLI_LATEST_VERSION } })).status,
    ).toBe(200)
    expect((await call(fake, "GET", "/me", { token: key })).status).toBe(200)
    expect((await call(fake, "GET", "/me", { token: key, headers: { "x-capacitylab-cli": "dev" } })).status).toBe(200)
  })
})

describe("сравнение с прошлым прогоном", () => {
  const finish = async (fake: ReturnType<typeof fakeLauncher>, key: string, idem: string, body: any, result: any) => {
    const started = await startRun(fake, key, idem, body)
    expect(started.status).toBe(202)
    const token = fake.state.started[fake.state.started.length - 1]!.runToken
    await claim(fake, `/runs/${started.body.id}/job`, { token })
    expect((await call(fake, "PUT", `/runs/${started.body.id}/result`, { token, body: result })).status).toBe(200)
    return started.body.id as string
  }
  const faster = { ...summary, latency_ms: { ...summary.latency_ms, med: 30, p95: 60, p99: 90 } }

  it("второй прогон сам сравнивается с прошлым того же ключа и адреса; отчёт показывает «было → стало»", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const first = await finish(fake, key, "cmp-1", spec(), summary)
    expect((await call(fake, "GET", `/runs/${first}`, { token: key })).body.summary.previous).toBeUndefined()
    const second = await finish(fake, key, "cmp-2", spec(), faster)
    const done = await call(fake, "GET", `/runs/${second}`, { token: key })
    expect(done.body.summary.previous).toMatchObject({
      run_id: first,
      explicit: false,
      same_scenario: true,
      same_schedule: true,
      latency_ms: { med: 38, p95: 88, p99: 130 },
    })
    const report = await call(fake, "GET", `/reports/${second}`, { token: key })
    expect(report.body).toContain("Compared with an earlier run")
    expect(report.body).toContain('<span class="better">−32%</span>')
    expect(report.body).toContain(`/reports/${first}`)
  })

  it("предел поиска без провалившейся ступени (holds_to) — нижняя граница: база помечена, отчёт не считает процент", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const search = { from: 10, to: 100, precision: 0.1, last_pass: 100, end: "holds_to", decisions: [] }
    const v2 = summary
    const first = await finish(fake, key, "lb-1", spec(), { ...v2, search })
    const second = await finish(fake, key, "lb-2", spec(), {
      ...v2,
      latency_ms: faster.latency_ms,
      search: { ...search, last_pass: 190, first_fail: 200, end: "precision" },
    })
    const done = await call(fake, "GET", `/runs/${second}`, { token: key })
    expect(done.body.summary.previous).toMatchObject({ run_id: first, held_rps: 100, held_lower_bound: true })
    const report = await call(fake, "GET", `/reports/${second}`, { token: key })
    expect(report.body).toContain("≥ 100 it/s")
    expect(report.body).toContain("lower bound, not compared")
    expect(report.body).not.toContain('<span class="better">+90%</span>')
  })

  it("явный базовый прогон берётся как есть; чужой или несуществующий — 404 без списания", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100 })
    const base = await finish(fake, key, "base-1", spec(), summary)
    await finish(fake, key, "base-2", spec({ rps: 10 }), summary)
    const third = await finish(fake, key, "base-3", { ...spec(), baseline_run_id: base }, faster)
    const done = await call(fake, "GET", `/runs/${third}`, { token: key })
    expect(done.body.summary.previous).toMatchObject({ run_id: base, explicit: true })
    const balance = await balanceOf(key_id)
    const missing = await startRun(fake, key, "base-4", { ...spec(), baseline_run_id: "no-such-run" })
    expect([missing.status, missing.body.error.code]).toEqual([404, "baseline_not_found"])
    expect(await balanceOf(key_id)).toBe(balance)
  })

  it("прогон на другой адрес не сравнивается; smoke не сравнивается", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100, hosts: ["shop.example.com", "api.example.com"] })
    await finish(fake, key, "addr-1", spec(), summary)
    const other = await finish(fake, key, "addr-2", spec({ origin: "https://api.example.com" }), summary)
    expect((await call(fake, "GET", `/runs/${other}`, { token: key })).body.summary.previous).toBeUndefined()
    const smoke = await finish(fake, key, "addr-3", spec({ smoke: true }), summary)
    expect((await call(fake, "GET", `/runs/${smoke}`, { token: key })).body.summary.previous).toBeUndefined()
  })

  it("закреплённая база: следующие прогоны сравниваются с ней, а не с предыдущим; --baseline важнее", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const release = await finish(fake, key, "pin-1", spec(), summary)
    const slower = { ...summary, latency_ms: { ...summary.latency_ms, p95: 120 } }
    const pin = await call(fake, "POST", `/runs/${release}/baseline`, { token: key })
    expect(pin.status).toBe(200)
    expect(pin.body).toMatchObject({ run_id: release, target: "https://shop.example.com" })
    await finish(fake, key, "pin-2", spec(), slower)
    const third = await finish(fake, key, "pin-3", spec(), slower)
    const done = await call(fake, "GET", `/runs/${third}`, { token: key })
    // Без закрепления сравнение шло бы с pin-2 (такой же медленный) и деградация была бы не видна.
    expect(done.body.summary.previous).toMatchObject({ run_id: release, explicit: false, pinned: true })
    const report = await call(fake, "GET", `/reports/${third}`, { token: key })
    expect(report.body).toContain("this key's pinned baseline for this address")
    const explicit = await finish(fake, key, "pin-4", { ...spec(), baseline_run_id: third }, summary)
    const explicitDone = await call(fake, "GET", `/runs/${explicit}`, { token: key })
    expect(explicitDone.body.summary.previous).toMatchObject({ run_id: third, explicit: true })
    expect(explicitDone.body.summary.previous.pinned).toBeUndefined()
    // Перезакрепление заменяет базу; /me показывает её.
    expect((await call(fake, "POST", `/runs/${third}/baseline`, { token: key })).status).toBe(200)
    const me = await call(fake, "GET", "/me", { token: key })
    expect(me.body.baselines).toEqual([expect.objectContaining({ target: "https://shop.example.com", run_id: third })])
  })

  it("разброс p95 по истории сравнимых прогонов — у каждого шага свой; база отдаёт p95 по шагам", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const withSteps = (p95: number, cart: number, browse: number) => ({
      ...summary,
      latency_ms: { ...summary.latency_ms, p95 },
      operations: [
        {
          operation: "view_cart",
          method: "GET",
          path: "/api/cart",
          requests: 100,
          latency_ms: { med: 20, p95: cart, p99: cart * 1.5 },
        },
        {
          operation: "browse",
          method: "GET",
          path: "/api/catalog",
          requests: 300,
          latency_ms: { med: 10, p95: browse, p99: browse * 1.5 },
        },
      ],
      workflows: [
        { workflow: "cart", iterations: 100, duration_ms: { med: 30, p95: cart * 2, p99: cart * 3 } },
        { workflow: "browse", iterations: 300, duration_ms: { med: 10, p95: browse, p99: browse * 1.5 } },
      ],
    })
    await finish(fake, key, "noise-1", spec(), withSteps(100, 80, 40))
    await finish(fake, key, "noise-2", spec(), withSteps(110, 100, 41))
    const third = await finish(fake, key, "noise-3", spec(), withSteps(105, 120, 40))
    // Третий прогон: истории только два прогона — разброса ещё нет.
    expect((await call(fake, "GET", `/runs/${third}`, { token: key })).body.summary.noise).toBeUndefined()
    // Прогон с другим расписанием в историю разброса не попадает.
    await finish(fake, key, "noise-x", spec({ rps: 10 }), withSteps(500, 500, 500))
    // Перегруженный прогон того же расписания (цель не успевала, 20 % итераций не начаты) мерил
    // перегрузку, а не шум: в окно не попадает, иначе разброс раздувается и гейт пропускает регрессию.
    const overloaded = withSteps(8000, 8000, 8000)
    await finish(fake, key, "noise-d", spec(), { ...overloaded, unsent_slot: Math.ceil(overloaded.requests / 4) })
    const fourth = await finish(fake, key, "noise-4", spec(), withSteps(100, 90, 40))
    const done = await call(fake, "GET", `/runs/${fourth}`, { token: key })
    expect(done.body.summary.noise).toEqual({
      runs: 3,
      p95: 0.095,
      operations: { view_cart: 0.4, browse: 0.025 },
      workflows: { cart: 0.4, browse: 0.025 },
      // Разброс p99 и частоты — для правил gate.regression.
      items: expect.objectContaining({ "latency.p99:view_cart": 0.4, "iteration.p99:browse": 0.025 }),
    })
    expect(done.body.summary.previous.operations_p95).toEqual({ view_cart: 120, browse: 40 })
    expect(done.body.summary.previous.operations_p99).toEqual({ view_cart: 180, browse: 60 })
    const report = await call(fake, "GET", `/reports/${fourth}`, { token: key })
    expect(report.body).toContain("Response time by step and workflow")
    expect(report.body).toContain("±40%")
    // База закреплена на третьем прогоне: провальный прогон после неё допуск не расширяет.
    expect((await call(fake, "POST", `/runs/${third}/baseline`, { token: key })).status).toBe(200)
    await finish(fake, key, "noise-5", spec(), withSteps(300, 300, 300))
    const sixth = await finish(fake, key, "noise-6", spec(), withSteps(100, 90, 40))
    expect((await call(fake, "GET", `/runs/${sixth}`, { token: key })).body.summary.noise).toEqual({
      runs: 3,
      p95: 0.095,
      operations: { view_cart: 0.4, browse: 0.025 },
      workflows: { cart: 0.4, browse: 0.025 },
      // Разброс p99 и частоты — для правил gate.regression.
      items: expect.objectContaining({ "latency.p99:view_cart": 0.4, "iteration.p99:browse": 0.025 }),
    })
  })

  it("закрепить нельзя smoke, оборванный и чужой прогон", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 100 })
    const smoke = await finish(fake, key, "nopin-1", spec({ smoke: true }), summary)
    const smokePin = await call(fake, "POST", `/runs/${smoke}/baseline`, { token: key })
    expect([smokePin.status, smokePin.body.error.code]).toEqual([409, "baseline_not_eligible"])
    const started = await startRun(fake, key, "nopin-2", spec())
    const token = fake.state.started[fake.state.started.length - 1]!.runToken
    await claim(fake, `/runs/${started.body.id}/job`, { token })
    const running = await call(fake, "POST", `/runs/${started.body.id}/baseline`, { token: key })
    expect([running.status, running.body.error.code]).toEqual([409, "baseline_not_eligible"])
    const { key: other } = await issueKey(fake, { credits: 10 })
    const foreign = await call(fake, "POST", `/runs/${smoke}/baseline`, { token: other })
    expect([foreign.status, foreign.body.error.code]).toEqual([404, "run_not_found"])
  })

  it("предел ступенчатого прогона: последняя выдержанная ступень, до остановки по SLO", () => {
    const st = (id: string, rps: number, ops: number, failed = 0) => ({
      id,
      duration_s: 60,
      start_rps: rps,
      target_rps: rps,
      requests: ops,
      business_operations: ops,
      failed_rate: failed,
      latency_ms: { med: 1, p95: 1, p99: 1 },
    })
    const stages = [st("s1", 10, 600), st("s2", 20, 1200), st("s3", 40, 2400, 0.05)]
    expect(heldTargetRps({ ...summary, duration_s: 180, stages }, undefined)).toBe(20)
    expect(
      heldTargetRps({ ...summary, duration_s: 130, stages, slo_stop: { stage_id: "s2", breached: ["x"] } }, undefined),
    ).toBe(10)
    expect(heldTargetRps(summary, undefined)).toBeUndefined()
  })
})

describe("окна тестирования", () => {
  // Пятница 2026-12-04; понедельник 2026-12-07.
  const at = (iso: string) => Date.parse(iso)
  const minutes = (n: number) => n * 60_000

  it("без tz окна декодируются в DEFAULT_WINDOW_TZ", () => {
    expect(Schema.decodeUnknownSync(WindowInput)({ windows: [{ days: "daily", from: "01:00", to: "02:00" }] }).tz).toBe(
      DEFAULT_WINDOW_TZ,
    )
  })

  it("будни ночью, через полночь, часовой пояс, стыкующиеся окна; ближайшее начало", () => {
    const weekdays = parseWindows({ tz: "UTC", windows: [{ days: "mon-fri", from: "01:00", to: "05:00" }] })
    expect(checkWindow(weekdays, at("2026-12-07T02:00:00Z"), minutes(60))).toEqual({ fits: true })
    // Не помещается в остаток окна — следующее начало во вторник в 01:00.
    expect(checkWindow(weekdays, at("2026-12-07T04:30:00Z"), minutes(60))).toEqual({
      fits: false,
      nextStart: at("2026-12-08T01:00:00Z"),
    })
    // Суббота — ближайшее в понедельник.
    expect(checkWindow(weekdays, at("2026-12-05T12:00:00Z"), minutes(30))).toEqual({
      fits: false,
      nextStart: at("2026-12-07T01:00:00Z"),
    })
    // Ночное окно в Москве (UTC+3): 23:00–01:00 MSK помещается в 22:00–06:00.
    const night = parseWindows({ tz: "Europe/Moscow", windows: [{ days: "daily", from: "22:00", to: "06:00" }] })
    expect(checkWindow(night, at("2026-12-04T20:00:00Z"), minutes(120))).toEqual({ fits: true })
    expect(checkWindow(night, at("2026-12-04T12:00:00Z"), minutes(60))).toEqual({
      fits: false,
      nextStart: at("2026-12-04T19:00:00Z"),
    })
    // Два окна встык через полночь — один прогон.
    const stitched = parseWindows({
      tz: "UTC",
      windows: [
        { days: "mon", from: "22:00", to: "24:00" },
        { days: "tue", from: "00:00", to: "02:00" },
      ],
    })
    expect(checkWindow(stitched, at("2026-12-07T23:00:00Z"), minutes(120))).toEqual({ fits: true })
    // Прогон длиннее любого окна — ближайшего начала нет.
    expect(checkWindow(weekdays, at("2026-12-07T01:00:00Z"), minutes(300))).toEqual({ fits: false })
    // Открыто до последней минуты окна включительно; ночное окно принадлежит дню начала.
    expect(isOpen(weekdays, at("2026-12-07T04:59:30Z"))).toBe(true)
    expect(isOpen(weekdays, at("2026-12-07T05:00:00Z"))).toBe(false)
    const fridayNights = parseWindows({ tz: "UTC", windows: [{ days: "fri", from: "22:00", to: "06:00" }] })
    expect(isOpen(fridayNights, at("2026-12-05T03:00:00Z"))).toBe(true) // ночь с пятницы на субботу
    expect(isOpen(fridayNights, at("2026-12-04T03:00:00Z"))).toBe(false) // ночь с четверга на пятницу
    // Переход на летнее время в Берлине (2027-03-28): окно 01:00–05:00 короче на час.
    const berlin = parseWindows({ tz: "Europe/Berlin", windows: [{ days: "sun", from: "01:00", to: "05:00" }] })
    expect(checkWindow(berlin, at("2027-03-28T00:00:00Z"), minutes(180))).toEqual({ fits: true })
    expect(checkWindow(berlin, at("2027-03-28T00:00:00Z"), minutes(181)).fits).toBe(false)
    // Ближайшее начало — с запасом на минуту, чтобы повтор чуть позже начала окна тоже прошёл.
    const tight = parseWindows({ tz: "UTC", windows: [{ days: "daily", from: "01:00", to: "02:00" }] })
    const next = checkWindow(tight, at("2026-12-07T00:30:00.500Z"), 3477_000)
    expect(next).toEqual({ fits: false, nextStart: at("2026-12-07T01:00:00Z") })
    expect(checkWindow(tight, at("2026-12-07T01:00:05Z"), 3477_000)).toEqual({ fits: true })
    // Хост как в URL цели: регистр, точка в конце, IPv6; битый % — отказ, а не 500.
    expect(windowHost("Prod.Example.COM.")).toBe("prod.example.com")
    expect(windowHost("%5B2001%3Adb8%3A%3A1%5D")).toBe("[2001:db8::1]")
    expect(() => windowHost("%E0%A4%A")).toThrow("is not a host name")
    expect(() =>
      parseWindows({ tz: "Mars/Olympus", windows: [{ days: "daily", from: "01:00", to: "02:00" }] }),
    ).toThrow("time zone")
    expect(() => parseWindows({ tz: "UTC", windows: [{ days: "weekdays", from: "01:00", to: "02:00" }] })).toThrow(
      "Days",
    )
    expect(() => parseWindows({ tz: "UTC", windows: [{ days: "mon", from: "25:00", to: "02:00" }] })).toThrow("Time")
  })

  it("вне окна прогон отклоняется без списания и с ближайшим началом; smoke идёт; в окне идёт; окна можно снять", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { credits: 100 })
    const saturday = at("2026-12-05T12:00:00Z")
    const put = await call(fake, "PUT", "/me/windows/shop.example.com", {
      token: key,
      body: { tz: "UTC", windows: [{ days: "mon-fri", from: "01:00", to: "05:00" }] },
      now: saturday,
    })
    expect(put.status).toBe(200)
    expect(put.body).toEqual({
      host: "shop.example.com",
      tz: "UTC",
      windows: [{ days: "mon,tue,wed,thu,fri", from: "01:00", to: "05:00" }],
      open_now: false,
    })
    const balance = await balanceOf(key_id)
    const refused = await startRun(fake, key, "win-1", spec(), saturday)
    expect([refused.status, refused.body.error.code]).toEqual([403, "outside_test_window"])
    expect(refused.body.error.next_window_start).toBe("2026-12-07T01:00:00.000Z")
    expect(refused.body.error.message).toContain("shop.example.com cannot take load now")
    expect(await balanceOf(key_id)).toBe(balance)
    const smoke = await startRun(fake, key, "win-2", spec({ smoke: true }), saturday)
    expect(smoke.status).toBe(202)
    await call(fake, "POST", `/runs/${smoke.body.id}/stop`, { token: key, now: saturday })
    const monday = await startRun(fake, key, "win-3", spec(), at("2026-12-07T01:30:00Z"))
    expect(monday.status).toBe(202)
    await call(fake, "POST", `/runs/${monday.body.id}/stop`, { token: key, now: at("2026-12-07T01:31:00Z") })
    const me = await call(fake, "GET", "/me", { token: key, now: saturday })
    expect(me.body.windows).toEqual([expect.objectContaining({ host: "shop.example.com", tz: "UTC", open_now: false })])
    expect((await call(fake, "DELETE", "/me/windows/shop.example.com", { token: key })).body).toEqual({
      host: "shop.example.com",
      removed: true,
    })
    expect((await startRun(fake, key, "win-4", spec(), saturday)).status).toBe(202)
    const bad = await call(fake, "PUT", "/me/windows/shop.example.com", {
      token: key,
      body: { tz: "Nowhere", windows: [{ days: "mon", from: "01:00", to: "02:00" }] },
    })
    expect([bad.status, bad.body.error.code]).toEqual([400, "invalid_window"])
  })
})

describe("гистограмма времени ответа", () => {
  it("гистограмма OTel: корзина по масштабу, перцентиль — середина корзины, пустая — undefined", async () => {
    const { bucketIndex, downscale, histogramOf, histogramQuantile, histogramTotal } = await import(
      "../shared/analysis/histogram"
    )
    // Корзина i держит (2^(i/2^scale), 2^((i+1)/2^scale)]: ровно 2^k попадает в корзину ниже.
    expect([bucketIndex(1024, 0), bucketIndex(1025, 0), bucketIndex(2048, 0)]).toEqual([9, 10, 10])
    expect(bucketIndex(1024, 7)).toBe(10 * 128 - 1)
    expect(histogramQuantile({ scale: 7, offset: 0, counts: [] }, 0.95)).toBeUndefined()
    expect(histogramQuantile({ scale: 7, offset: 5, counts: [0, 0] }, 0.5)).toBeUndefined()
    // Ошибка scale 7 — не больше половины корзины (2^(1/256) − 1 ≈ 0,27%).
    for (const ms of [0.8, 3.3, 47, 912, 15_000]) {
      const one = histogramOf([[ms * 1000, 10]], 7)
      expect(Math.abs(histogramQuantile(one, 0.5)! - ms) / ms, String(ms)).toBeLessThan(0.0028)
    }
    expect(
      histogramQuantile(
        histogramOf(
          [
            [0, 3],
            [5000, 1],
          ],
          7,
        ),
        0.5,
      ),
    ).toBe(0)
    // Понижение масштаба сливает корзины по степени двойки и не теряет счётчиков.
    const fine = histogramOf(
      [
        [3000, 4],
        [3010, 6],
        [90_000, 1],
      ],
      7,
    )
    const coarse = downscale(fine, 2)
    expect([coarse.scale, histogramTotal(coarse)]).toEqual([2, 11])
    expect(coarse.counts.filter((count) => count > 0)).toEqual([10, 1])
  })

  it("перцентиль суммы двух машин — не среднее их перцентилей; разные масштабы складываются по меньшему", async () => {
    const { addHistograms, histogramOf, histogramQuantile } = await import("../shared/analysis/histogram")
    const hist = (samples: number[], scale = 7) =>
      histogramOf(
        samples.map((ms) => [ms * 1000, 1] as const),
        scale,
      )
    // Франкфурт: 900 ответов около 5 мс. Сингапур: 100 ответов около 170 мс.
    const near = Array.from({ length: 900 }, (_, i) => 4 + (i % 20) / 10)
    const far = Array.from({ length: 100 }, (_, i) => 160 + (i % 20))
    const exact = (samples: number[], q: number) =>
      [...samples].sort((a, b) => a - b)[Math.ceil(q * samples.length) - 1]!
    const merged = addHistograms([hist(near), hist(far)])!
    for (const q of [0.5, 0.95, 0.99]) {
      const truth = exact([...near, ...far], q)
      expect(Math.abs(histogramQuantile(merged, q)! - truth) / truth, `q=${q}`).toBeLessThan(0.003)
    }
    // p95 общей нагрузки — это медленный регион; среднее p95 двух машин занизило бы его на треть.
    const mergedP95 = histogramQuantile(merged, 0.95)!
    expect(mergedP95).toBeGreaterThan(140)
    const averaged = (histogramQuantile(hist(near), 0.95)! + histogramQuantile(hist(far), 0.95)!) / 2
    expect(averaged).toBeLessThan(mergedP95 * 0.7)
    // Точная машина и переведённая из прежней сводки (scale 3) складываются при scale 3.
    const mixed = addHistograms([hist(near), hist(far, 3)])!
    expect(mixed.scale).toBe(3)
    expect(Math.abs(histogramQuantile(mixed, 0.95)! - exact([...near, ...far], 0.95)) / 170).toBeLessThan(0.05)
  })

  it("сводка не summary/2 (прежний формат) — 400, прогон ждёт верную", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "hist-1")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    const { schema: _schema, precision: _precision, unsent_dispatch: _dispatch, unsent_slot: _slot, ...old } = summary
    const refused = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
      token,
      body: { ...old, dropped: 7, latency_hist: [0, 0, 5, 590, 5] },
    })
    expect(refused.status).toBe(400)
    expect((await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: summary })).status).toBe(200)
  })

  it("summary/2 своего генератора хранится как прислана", async () => {
    const { histogramOf } = await import("../shared/analysis/histogram")
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "hist-2")
    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    const latency_hist = histogramOf([[42_000, 600]], 7)
    const v2 = { ...summary, planned: 600, latency_hist }
    expect((await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: v2 })).status).toBe(200)
    const stored = (await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body.summary
    expect([stored.precision, stored.planned, stored.latency_hist]).toEqual(["exact", 600, latency_hist])
  })
})

describe("Enterprise Variant A: static_egress и private_reports", () => {
  it("static_egress: режет соединения до 1000, запускает и уничтожает машины в capacitylab-gen-static", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { static_egress: true, credits: 100 })
    const me = await call(fake, "GET", "/me", { token: key })
    expect(me.status).toBe(200)
    expect(me.body.static_egress).toBe(true)
    expect(me.body.static_egress_regions).toEqual(["fra"])
    expect(me.body.region_access).toContainEqual({ code: "fra", available: true })
    expect(me.body.region_access.filter((region: { available: boolean }) => region.available)).toHaveLength(1)
    expect(me.body.private_reports).toBe(false)

    // 1001 одновременная итерация для static_egress ключа отклоняется 422 static_egress_capacity без списания.
    const tooManyVUs = spec({ maxVUs: 1001 })
    const refused = await startRun(fake, key, "static-vus-over", tooManyVUs)
    expect(refused.status).toBe(422)
    expect(refused.body.error.code).toBe("static_egress_capacity")
    expect(await balanceOf(key_id)).toBe(100)

    // 1000 проходит и едет в capacitylab-gen-static.
    const okRun = await startRun(fake, key, "static-ok", spec({ maxVUs: 1000 }))
    expect(okRun.status).toBe(202)
    expect(okRun.body.target.static_egress).toBe(true)
    expect(fake.state.started[0]!.appName).toBe("capacitylab-gen-static")
    // Образ того же generator/ под тегом FLY_IMAGE: деплой собирает оба под одним тегом.
    expect(fake.state.started[0]!.image).toBe(
      `registry.fly.io/capacitylab-gen-static:${env.FLY_IMAGE.split(":").at(-1)}`,
    )
    expect(fake.state.started[0]!.image).toMatch(/:v\d+$/)

    // Даже если флаг на ключе выключить до завершения прогона, destroy всё равно удалит из static app.
    const toggled = await call(fake, "POST", `/admin/keys/${key_id}/limits`, {
      token: OPERATOR,
      body: { static_egress: false },
    })
    expect(toggled.status).toBe(200)
    expect(toggled.body.static_egress).toBe(false)

    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${okRun.body.id}/job`, { token })
    await call(fake, "PUT", `/runs/${okRun.body.id}/result`, { token, body: summary })
    expect(fake.state.destroyedOptions[0]?.options?.appName).toBe("capacitylab-gen-static")
  })

  it("static_egress: только регионы STATIC_EGRESS_REGIONS (422 без списания), без региона — первый из них", async () => {
    expect(env.STATIC_EGRESS_REGIONS).toBe("fra")
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { static_egress: true, credits: 100 })
    const elsewhere = await startRun(fake, key, "static-iad", { ...spec(), region: "iad" })
    expect([elsewhere.status, elsewhere.body.error.code]).toEqual([422, "region_unsupported"])
    expect(elsewhere.body.error.message).toContain("runs only from fra")
    const split = await startRun(fake, key, "static-split", {
      ...spec(),
      region: undefined,
      regions: { fra: 1, lhr: 1 },
    })
    expect([split.status, split.body.error.code]).toEqual([422, "region_unsupported"])
    expect(split.body.error.message).toContain("lhr")
    expect(await balanceOf(key_id)).toBe(100)
    expect(fake.state.started).toHaveLength(0)

    const defaulted = await startRun(fake, key, "static-default", { ...spec(), region: undefined })
    expect(defaulted.status).toBe(202)
    expect(fake.state.started[0]).toMatchObject({ region: "fra", appName: "capacitylab-gen-static" })

    // Обычный ключ без региона по-прежнему получает 400 region_required: умолчания нет.
    const plain = await issueKey(fake, { label: "plain", credits: 10 })
    expect((await call(fake, "GET", "/me", { token: plain.key })).body.static_egress_regions).toBeUndefined()
    expect((await startRun(fake, plain.key, "plain-default", { ...spec(), region: undefined })).body.error.code).toBe(
      "region_required",
    )
  })

  it("static_egress: известный регион вне STATIC_EGRESS_REGIONS — 422, неизвестный код — 400, регион egress вне FLY_REGIONS годится", () => {
    const regionEnv = {
      FLY_REGIONS: "fra,iad",
      AGENT_REGIONS: "mow",
      STATIC_EGRESS_REGIONS: "ams,fra",
    } as unknown as Env
    const staticKey = { staticEgress: true }
    const codeOf = (run: () => unknown) => {
      try {
        run()
      } catch (error) {
        const failure = error as { status: number; code: string }
        return [failure.status, failure.code]
      }
      return "ok"
    }
    expect(planRegions({}, regionEnv, staticKey)).toEqual([{ region: "ams", weight: 1 }])
    expect(planRegions({ region: "ams" }, regionEnv, staticKey)).toEqual([{ region: "ams", weight: 1 }])
    expect(planRegions({ regions: { ams: 1, fra: 1 } }, regionEnv, staticKey)).toHaveLength(2)
    for (const region of ["iad", "mow"])
      expect(codeOf(() => planRegions({ region }, regionEnv, staticKey))).toEqual([422, "region_unsupported"])
    expect(codeOf(() => planRegions({ regions: { fra: 1, iad: 1 } }, regionEnv, staticKey))).toEqual([
      422,
      "region_unsupported",
    ])
    expect(codeOf(() => planRegions({ region: "zzz" }, regionEnv, staticKey))).toEqual([400, "invalid_region"])
    expect(codeOf(() => planRegions({ regions: { fra: 1, zzz: 1 } }, regionEnv, staticKey))).toEqual([
      400,
      "invalid_region",
    ])
    // Обычному ключу регион egress вне FLY_REGIONS/AGENT_REGIONS неизвестен.
    expect(codeOf(() => planRegions({ region: "ams" }, regionEnv, {}))).toEqual([400, "invalid_region"])
    expect(
      codeOf(() => planRegions({}, { ...regionEnv, STATIC_EGRESS_REGIONS: "" } as unknown as Env, staticKey)),
    ).toEqual([422, "region_unsupported"])
  })

  it("отказ Fly пишет в лог событие launch_refused с прогоном, приложением и статусом", async () => {
    const fake = fakeLauncher("refused")
    const { key } = await issueKey(fake, { static_egress: true, credits: 100 })
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "))
    }
    try {
      await startRun(fake, key, "static-refused", spec())
    } finally {
      console.log = original
    }
    const event = logs
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return undefined
        }
      })
      .find((entry) => entry?.event === "launch_refused")
    expect(event).toMatchObject({ app: "capacitylab-gen-static", region: "fra", status: "refused", reason: "fake" })
    expect(event.run_id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it("private_reports: не пишет HTML в R2, отдаёт report_url: null и 404 на GET /reports/:id", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { private_reports: true, credits: 50 })
    const run = await startRun(fake, key, "priv-1")
    expect(run.status).toBe(202)
    expect(run.body.report_url).toBeNull()
    expect(run.body.target.private_reports).toBe(true)

    // Пока прогон идёт, GET /reports/:id отвечает 404 (не показывает даже страницу ожидания).
    expect((await call(fake, "GET", `/reports/${run.body.id}`, { token: key })).status).toBe(404)

    const token = fake.state.started[0]!.runToken
    await claim(fake, `/runs/${run.body.id}/job`, { token })
    expect((await call(fake, "PUT", `/runs/${run.body.id}/result`, { token, body: summary })).status).toBe(200)

    // После завершения HTML в R2 не создан, GET /reports/:id остаётся 404, но GET /runs/:id отдаёт сводку.
    expect(await env.REPORTS.get(`reports/${run.body.id}.html`)).toBeNull()
    expect((await call(fake, "GET", `/reports/${run.body.id}`, { token: key })).status).toBe(404)
    const got = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(got.status).toBe(200)
    expect(got.body.report_url).toBeNull()
    expect(got.body.summary.requests).toBe(summary.requests)
  })
})

describe("--adaptive-hold admission", () => {
  const refused = expect.objectContaining({ status: 400, code: "regions_unsupported" })

  it("несколько регионов принимаются для --adaptive-hold и rate-поиска; поиск комнат — только одна машина", () => {
    const search = { fromMilli: 1000, toMilli: 8000, precision: 0.1 }
    expect(() => requireSearchSplits({}, true)).not.toThrow()
    expect(() => requireSearchSplits({ search }, true)).not.toThrow()
    expect(() => requireSearchSplits({ search: { ...search, unit: "rooms" } }, false)).not.toThrow()
    expect(() => requireSearchSplits({ search: { ...search, unit: "rooms" } }, true)).toThrow(refused)
  })
})
