import { env } from "cloudflare:workers"
import { describe, expect, it, vi } from "vitest"
import { flyLauncher, type WarmPool } from "../src/fly"
import {
  d1WarmPoolStore,
  drainWarmPool,
  parseWarmPool,
  poolEntriesOf,
  warmPoolTick,
  type PoolFly,
  type WarmClaim,
} from "../src/warm-pool"
import { eq, isNull } from "drizzle-orm"
import { warmMachines } from "../src/db"
import { db } from "./helpers"

const flyEnv = {
  FLY_API_BASE: "https://fly.test",
  FLY_APP: "gen",
  FLY_IMAGE: "registry.fly.io/gen:v2",
  FLY_API_TOKEN: "t",
} as const
const job = {
  runId: "r1",
  jobUrl: "https://e/job",
  resultUrl: "https://e/result",
  runToken: "tok",
  region: "fra",
  maxSeconds: 90,
}

type Call = { method: string; path: string; body: any }
/** Фейковый Fly: ответ по методу и пути, все вызовы записаны. */
function fakeFly(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const call = {
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      path: url.pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }
    calls.push(call)
    return answer(call)
  }) as typeof fetch
  return { calls, fetcher }
}

const poolWith = (claim: WarmClaim | null, failed: string[] = []): WarmPool => ({
  entries: [{ region: "fra", size: "1x", count: 1, image: flyEnv.FLY_IMAGE }],
  store: { claim: async () => claim, markFailed: async (id) => void failed.push(id) },
})

describe("FLY_WARM_POOL", () => {
  it("разбирает пары и отказывает чужим регионам, регионам агента, размерам и повторам", () => {
    expect(parseWarmPool("fra:1x=2, iad:2x=1,sin:1x=0", ["fra", "iad", "sin"], [])).toEqual([
      { region: "fra", size: "1x", count: 2 },
      { region: "iad", size: "2x", count: 1 },
    ])
    expect(parseWarmPool("", ["fra"], [])).toEqual([])
    expect(() => parseWarmPool("ams:1x=1", ["fra"], [])).toThrow(/FLY_REGIONS/)
    expect(() => parseWarmPool("fra:1x=1", ["fra"], ["fra"])).toThrow(/agent/)
    expect(() => parseWarmPool("fra:3x=1", ["fra"], [])).toThrow(/size/)
    expect(() => parseWarmPool("fra:1x=1,fra:1x=2", ["fra"], [])).toThrow(/twice/)
    expect(() => parseWarmPool("fra=1", ["fra"], [])).toThrow()
  })
})

describe("пулы двух образов", () => {
  const vars = { ...flyEnv, FLY_WARM_POOL: "fra:1x=2", FLY_REGIONS: "fra,iad" }
  const go = { region: "fra", size: "1x", count: 2, image: flyEnv.FLY_IMAGE }
  it("без образа Blood его пула нет, с образом — свой", () => {
    expect(poolEntriesOf({ ...vars, BLOOD_IMAGE: "", BLOOD_WARM_POOL: "iad:2x=1" })).toEqual([go])
    expect(poolEntriesOf({ ...vars, BLOOD_IMAGE: "gen:blood", BLOOD_WARM_POOL: "iad:2x=1" })).toEqual([
      go,
      { region: "iad", size: "2x", count: 1, image: "gen:blood" },
    ])
  })
  it("задание с образом Blood машину Go не берёт", async () => {
    const claimed: string[] = []
    const pool: WarmPool = {
      entries: [go],
      store: { claim: async (_region, _size, image) => (claimed.push(image), null), markFailed: async () => {} },
    }
    const fly = fakeFly(() => Response.json({ id: "m1" }))
    await flyLauncher(flyEnv, fly.fetcher, pool).start({ ...job, image: "gen:blood" })
    expect(claimed).toEqual([])
    const both = { ...pool, entries: [go, { ...go, image: "gen:blood" }] }
    await flyLauncher(flyEnv, fly.fetcher, both).start({ ...job, image: "gen:blood" })
    expect(claimed).toEqual(["gen:blood"])
    expect(fly.calls.filter(({ method }) => method === "POST").map(({ body }) => body.config.image)).toEqual([
      "gen:blood",
      "gen:blood",
    ])
  })
})

describe("тёплый старт", () => {
  it("готовая машина: update с конфигом прогона, без skip_launch и создания; started → warm", async () => {
    const fly = fakeFly(({ path }) =>
      Response.json(
        path.endsWith("/wait") ? { ok: true } : { id: "w1", state: "started", config: { metadata: { run_id: "r1" } } },
      ),
    )
    const outcome = await flyLauncher(flyEnv, fly.fetcher, poolWith({ machineId: "w1", version: "v-1" })).start(job)
    expect(outcome).toEqual({ kind: "started", machineId: "w1", launch: "warm" })
    const update = fly.calls.find((call) => call.method === "POST" && call.path === "/v1/apps/gen/machines/w1")!
    expect(update.body).toMatchObject({
      config: { image: flyEnv.FLY_IMAGE, auto_destroy: false, metadata: { run_id: "r1" }, env: { RUN_TOKEN: "tok" } },
    })
    expect(update.body.config.metadata).toEqual({ run_id: "r1" })
    expect(update.body.skip_launch).toBeUndefined()
    expect(fly.calls.some((call) => call.method === "POST" && call.path === "/v1/apps/gen/machines")).toBe(false)
  })

  it("сбой D1 при пометке тёплой машины не мешает старту, но попадает в лог", async () => {
    const logged = vi.spyOn(console, "log")
    try {
      const fly = fakeFly(() => new Response("", { status: 503 }))
      const pool: WarmPool = {
        ...poolWith({ machineId: "w1", version: null }),
        store: {
          claim: async () => ({ machineId: "w1", version: null }),
          markFailed: async () => Promise.reject(new Error("D1 is down")),
        },
      }
      expect(await flyLauncher(flyEnv, fly.fetcher, pool).start(job)).toMatchObject({
        kind: "unknown",
        machineId: "w1",
      })
      expect(logged.mock.calls.some((args) => args.join(" ").includes("warm_mark_failed"))).toBe(true)
    } finally {
      logged.mockRestore()
    }
  })

  it("5xx на update — unknown с id машины, вторая машина не создаётся", async () => {
    const failed: string[] = []
    const fly = fakeFly(() => new Response("", { status: 503 }))
    const outcome = await flyLauncher(flyEnv, fly.fetcher, poolWith({ machineId: "w1", version: null }, failed)).start(
      job,
    )
    expect(outcome).toMatchObject({ kind: "unknown", machineId: "w1" })
    expect(fly.calls.filter((call) => call.method === "POST")).toHaveLength(1)
    expect(failed).toEqual(["w1"])
  })

  it("update применился, а машина осталась stopped — явный start, и она тёплая", async () => {
    let started = false
    const fly = fakeFly(({ method, path }) => {
      if (path.endsWith("/start")) return ((started = true), Response.json({ ok: true }))
      if (path.endsWith("/wait"))
        return started ? Response.json({ ok: true }) : new Response("timeout", { status: 408 })
      if (method === "GET")
        return Response.json({
          id: "w1",
          state: started ? "started" : "stopped",
          config: { metadata: { run_id: "r1" } },
        })
      return Response.json({ id: "w1" })
    })
    expect(await flyLauncher(flyEnv, fly.fetcher, poolWith({ machineId: "w1", version: null })).start(job)).toEqual({
      kind: "started",
      machineId: "w1",
      launch: "warm",
    })
    expect(started).toBe(true)
  })

  it("сразу после start машина ещё stopped — ждём started, а не уничтожаем её", async () => {
    let started = 0
    const fly = fakeFly(({ method, path }) => {
      if (path.endsWith("/start")) return ((started = 1), Response.json({ ok: true }))
      if (method === "DELETE") throw new Error("a starting machine must not be destroyed")
      if (method === "GET")
        return Response.json({
          id: "w1",
          state: started > 0 && started++ > 3 ? "started" : "stopped",
          config: { metadata: { run_id: "r1" } },
        })
      return Response.json({ id: "w1" })
    })
    expect(await flyLauncher(flyEnv, fly.fetcher, poolWith({ machineId: "w1", version: null })).start(job)).toEqual({
      kind: "started",
      machineId: "w1",
      launch: "warm",
    })
  })

  it("пока Fly показывает прежний конфиг (replacing), start не зовётся", async () => {
    let reads = 0
    const fly = fakeFly(({ method, path }) => {
      if (path.endsWith("/wait")) return Response.json({ ok: true })
      if (method === "GET")
        return ++reads < 3
          ? Response.json({ id: "w1", state: "replacing", config: { metadata: { warm_pool: "1" } } })
          : Response.json({ id: "w1", state: "started", config: { metadata: { run_id: "r1" } } })
      return Response.json({ id: "w1" })
    })
    expect(await flyLauncher(flyEnv, fly.fetcher, poolWith({ machineId: "w1", version: null })).start(job)).toEqual({
      kind: "started",
      machineId: "w1",
      launch: "warm",
    })
    expect(fly.calls.some((call) => call.path.endsWith("/start"))).toBe(false)
  })

  it("start определённо отказан — машина уничтожается, часть стартует холодной", async () => {
    let deleted = false
    const fly = fakeFly(({ method, path }) => {
      if (path.endsWith("/start")) return new Response("no capacity", { status: 422 })
      if (method === "DELETE") return ((deleted = true), Response.json({ ok: true }))
      if (method === "GET" && path === "/v1/apps/gen/machines/w1")
        return deleted
          ? new Response("", { status: 404 })
          : Response.json({ id: "w1", state: "stopped", config: { metadata: { run_id: "r1" } } })
      if (method === "POST" && path === "/v1/apps/gen/machines") return Response.json({ id: "c1" })
      return Response.json({ id: "w1" })
    })
    const outcome = await flyLauncher(flyEnv, fly.fetcher, poolWith({ machineId: "w1", version: null })).start(job)
    expect(outcome).toEqual({ kind: "started", machineId: "c1", launch: "cold" })
    expect(deleted).toBe(true)
  })

  it("нет готовой машины, нестандартный размер или чужой образ — холодный путь", async () => {
    const fly = fakeFly(() => Response.json({ id: "c1" }))
    expect(await flyLauncher(flyEnv, fly.fetcher, poolWith(null)).start(job)).toEqual({
      kind: "started",
      machineId: "c1",
      launch: "cold",
    })
    let asked = 0
    const counting: WarmPool = {
      ...poolWith({ machineId: "w1", version: null }),
      store: { claim: async () => (asked++, null), markFailed: async () => {} },
    }
    await flyLauncher(flyEnv, fly.fetcher, counting).start({
      ...job,
      guest: { cpu_kind: "performance", cpus: 2, memory_mb: 4096 },
    })
    await flyLauncher(flyEnv, fly.fetcher, counting).start({
      ...job,
      image: "registry.fly.io/gen-static:v2",
      appName: "gen",
    })
    await flyLauncher(flyEnv, fly.fetcher, counting).start({ ...job, region: "iad" })
    expect(asked).toBe(0)
  })
})

const insert = (
  id: string,
  fields: {
    region?: string
    size?: string
    image?: string
    created?: number
    ready?: number | null
    run?: string | null
    taken?: number | null
    failed?: number | null
  } = {},
) =>
  db.insert(warmMachines).values({
    machineId: id,
    region: fields.region ?? "fra",
    size: fields.size ?? "1x",
    image: fields.image ?? flyEnv.FLY_IMAGE,
    createdAt: fields.created ?? 0,
    readyAt: fields.ready === undefined ? 1 : fields.ready,
    runId: fields.run ?? null,
    takenAt: fields.taken ?? null,
    failedAt: fields.failed ?? null,
  })
const clear = () => db.delete(warmMachines)

/** Фейковый Fly для cron: машины по id и их состояние. */
function poolFly(states: Record<string, string> = {}) {
  const log = { created: [] as string[], destroyed: [] as string[], states }
  let seq = 0
  const fly: PoolFly = {
    async create(region, size) {
      const id = `n${++seq}-${region}-${size}`
      log.created.push(id)
      return { kind: "created", id, version: "v" }
    },
    async state(id) {
      return log.states[id] ?? "absent"
    },
    async destroy(id) {
      log.destroyed.push(id)
    },
    async listWarm() {
      return []
    },
  }
  return { fly, log }
}

describe("занятие машины в D1", () => {
  it("две части одновременно — две разные машины; неготовую и чужой образ не берёт", async () => {
    await clear()
    await insert("a")
    await insert("b")
    await insert("c", { ready: null })
    await insert("d", { image: "registry.fly.io/gen:v1" })
    const store = d1WarmPoolStore(env.DB)
    const claims = await Promise.all([1, 2, 3].map((n) => store.claim("fra", "1x", flyEnv.FLY_IMAGE, `run${n}`, 10)))
    const ids = claims.flatMap((claim) => (claim === null ? [] : [claim.machineId])).sort()
    expect(ids).toEqual(["a", "b"])
    expect(claims.filter((claim) => claim === null)).toHaveLength(1)
  })
})

describe("шаг cron тёплого пула", () => {
  const entries = [{ region: "fra", size: "1x", count: 2, image: flyEnv.FLY_IMAGE }]
  const noSleep = async () => {}

  it("пустой пул без машин только сверяется с Fly и удаляет сироту старше 5 минут", async () => {
    await clear()
    const calls: string[] = []
    const fly: PoolFly = {
      create: async () => (calls.push("create"), { kind: "throttled" }),
      state: async () => (calls.push("state"), "stopped"),
      destroy: async (id) => void calls.push(`destroy ${id}`),
      listWarm: async () => (
        calls.push("list"),
        [
          { id: "lost", createdAt: 1_000_000 - 5 * 60_000 },
          { id: "fresh", createdAt: 1_000_000 - 5 * 60_000 + 1 },
        ]
      ),
    }
    expect(await warmPoolTick(env.DB, fly, [], 1_000_000, noSleep)).toEqual({
      ready: 0,
      removed: 1,
      created: 0,
      unhealthy: false,
    })
    expect(calls).toEqual(["list", "destroy lost"])
  })

  it("смена образа: свободные старые удалены, новые созданы и готовы только после stopped", async () => {
    await clear()
    await insert("old1", { image: "registry.fly.io/gen:v1" })
    await insert("old2", { image: "registry.fly.io/gen:v1" })
    await insert("busy", { image: "registry.fly.io/gen:v1", run: "r9", taken: 999_000 })
    const { fly, log } = poolFly({ old1: "stopped", old2: "stopped" })
    const report = await warmPoolTick(env.DB, fly, entries, 1_000_000, noSleep)
    expect(log.destroyed.sort()).toEqual(["old1", "old2"])
    expect(log.created).toHaveLength(2)
    expect(report).toMatchObject({ removed: 2, created: 2 })
    // Занятую машину прогона cron не трогает.
    expect(
      await db.select({ runId: warmMachines.runId }).from(warmMachines).where(eq(warmMachines.machineId, "busy")).get(),
    ).toEqual({ runId: "r9" })
    const fresh = await db
      .select({ readyAt: warmMachines.readyAt })
      .from(warmMachines)
      .where(isNull(warmMachines.runId))
    expect(fresh.every((row) => row.readyAt === null)).toBe(true)
    for (const id of log.created) log.states[id] = "stopped"
    expect((await warmPoolTick(env.DB, fly, entries, 1_060_000, noSleep)).ready).toBe(2)
  })

  it("Fly не ответил о готовящейся машине — она остаётся до следующего тика", async () => {
    await clear()
    await insert("slow", { ready: null, created: 999_000 })
    const { fly, log } = poolFly({ slow: "unknown" })
    await warmPoolTick(
      env.DB,
      fly,
      [{ region: "fra", size: "1x", count: 1, image: flyEnv.FLY_IMAGE }],
      1_000_000,
      async () => {},
    )
    expect(log.destroyed).toEqual([])
    expect(log.created).toEqual([])
  })

  it("зависшая в created дольше 10 минут и неожиданно запущенная уничтожаются", async () => {
    await clear()
    await insert("stuck", { ready: null, created: 0 })
    await insert("running", { ready: null, created: 999_000 })
    const { fly, log } = poolFly({ stuck: "created", running: "started" })
    await warmPoolTick(env.DB, fly, entries, 11 * 60_000 + 1, noSleep)
    expect(log.destroyed.sort()).toEqual(["running", "stuck"])
  })

  it("три неудачных тёплых старта подряд — пул не пополняется", async () => {
    await clear()
    for (const [n, id] of ["f1", "f2", "f3"].entries())
      await insert(id, { run: `r${n}`, taken: 1_000 + n, failed: 1_000 + n })
    const { fly, log } = poolFly()
    const report = await warmPoolTick(env.DB, fly, entries, 2_000, noSleep)
    expect(report.unhealthy).toBe(true)
    expect(log.created).toEqual([])
  })

  it("через час после неудачных стартов пул снова пополняется", async () => {
    await clear()
    for (const [n, id] of ["f1", "f2", "f3"].entries())
      await insert(id, { run: `r${n}`, taken: 1_000 + n, failed: 1_000 + n })
    const { fly, log } = poolFly()
    const report = await warmPoolTick(env.DB, fly, entries, 1_000 + 61 * 60_000, async () => {})
    expect(report.unhealthy).toBe(false)
    expect(log.created).toHaveLength(2)
  })

  it("у каждого образа свой пул: чужого не удаляет, не считает своим и не гасит", async () => {
    await clear()
    const blood = "registry.fly.io/gen:blood-1"
    await insert("go1")
    await insert("go2")
    await insert("b-old", { image: "registry.fly.io/gen:blood-0" })
    for (const [n, id] of ["f1", "f2", "f3"].entries())
      await insert(id, { image: blood, run: `r${n}`, taken: 1_000 + n, failed: 1_000 + n })
    const both = [...entries, { region: "fra", size: "1x", count: 1, image: blood }]
    const { fly, log } = poolFly({ go1: "stopped", go2: "stopped", "b-old": "stopped" })
    // Образ Blood сломан: его пул не пополняется, пул Go цел.
    expect(await warmPoolTick(env.DB, fly, both, 2_000, noSleep)).toMatchObject({ unhealthy: true, created: 0 })
    expect(log.destroyed).toEqual(["b-old"])
    // Через час оба пула полны, у машины Blood её образ.
    await warmPoolTick(env.DB, fly, both, 1_000 + 61 * 60_000, noSleep)
    const free = await db.select({ image: warmMachines.image }).from(warmMachines).where(isNull(warmMachines.runId))
    expect(free.map(({ image }) => image).sort()).toEqual([blood, flyEnv.FLY_IMAGE, flyEnv.FLY_IMAGE].sort())
    // Образ Blood убрали из настроек: его машины уходят, пул Go остаётся.
    log.destroyed.length = 0
    for (const id of log.created) log.states[id] = "stopped"
    await warmPoolTick(env.DB, fly, entries, 1_000 + 62 * 60_000, noSleep)
    expect(log.destroyed).toEqual(log.created)
  })

  it("drain удаляет только свободные машины региона", async () => {
    await clear()
    await insert("free-fra")
    await insert("free-iad", { region: "iad" })
    await insert("taken", { run: "r1", taken: 1 })
    const { fly, log } = poolFly()
    expect(await drainWarmPool(env.DB, fly, "fra")).toEqual(["free-fra"])
    expect(log.destroyed).toEqual(["free-fra"])
  })
})
