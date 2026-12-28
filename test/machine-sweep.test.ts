// Машины без хозяина и потерянный ответ создания: поддельный Fly Machines API с состоянием, лаунчер и D1 настоящие.
import { env } from "cloudflare:workers"
import { ManagedRuntime } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { FlyLauncher, flyLauncher, flySweepOf } from "../src/fly"
import { sweepMachines } from "../src/machine-sweep"
import { eq } from "drizzle-orm"
import { runs } from "../src/db"
import { db, fakeLauncher, issueKey, spec, startRun } from "./helpers"

const flyEnv = {
  FLY_API_BASE: "https://fly.test",
  FLY_APP: "gen",
  FLY_IMAGE: "registry.fly.io/gen:v1",
  FLY_API_TOKEN: "t",
  FLY_STATIC_APP: "gen-static",
  FLY_STATIC_API_TOKEN: "s",
} as const
const now = Date.now()
const minutes = (n: number) => new Date(now - n * 60_000).toISOString()

type Machine = {
  id: string
  name: string
  app: string
  created_at: string
  config: { metadata: Record<string, string> }
}

/** Fly с машинами в памяти; `before` вмешивается в запрос: ответ вместо настоящего или undefined. */
function statefulFly(before: (method: string, app: string, n: number) => Response | undefined = () => undefined) {
  const machines = new Map<string, Machine>()
  const calls: string[] = []
  const add = (id: string, runId: string | undefined, age: number, app = "gen") =>
    machines.set(id, {
      id,
      app,
      name: `m-${id}`,
      created_at: minutes(age),
      config: { metadata: runId === undefined ? {} : { run_id: runId } },
    })
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const [, , , app, , id] = url.pathname.split("/")
    calls.push(request.method)
    const n = calls.filter((method) => method === request.method).length
    if (request.method === "POST") {
      const body = (await request.json()) as Pick<Machine, "name" | "config">
      const lost = before("POST", app!, n)
      // Отказ приходит до создания, 5xx — после него.
      if (lost !== undefined && lost.status < 500) return lost
      const made = { ...body, id: `new-${n}`, app: app!, created_at: minutes(0) }
      if (lost?.headers.get("x-created") !== "no") machines.set(made.id, made)
      return lost ?? Response.json(made)
    }
    const answer = before(request.method, app!, n)
    if (answer !== undefined) return answer
    if (id === undefined) {
      const runId = url.searchParams.get("metadata.run_id")
      return Response.json(
        [...machines.values()].filter(
          (m) => m.app === app && (runId === null || m.config.metadata["run_id"] === runId),
        ),
      )
    }
    if (request.method === "DELETE") machines.delete(id)
    return machines.has(id) ? Response.json(machines.get(id)) : new Response("{}", { status: 404 })
  }) as typeof fetch
  return { machines, calls, fetcher, add }
}

const sweep = (fetcher: typeof fetch) =>
  sweepMachines(env.DB, flySweepOf(ManagedRuntime.make(FlyLauncher.layer(flyEnv, fetcher))), now)

afterEach(() => void vi.restoreAllMocks())

describe("сборщик машин", () => {
  it("удаляет машины закрытого и неизвестного прогона, живой прогон и машину моложе 5 минут не трогает", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { credits: 10 })
    const live = (await startRun(fake, key, "sweep-live", spec(), now)).body.id as string
    fake.state.outcome = "refused"
    const other = await issueKey(fake, { credits: 10 })
    await startRun(fake, other.key, "sweep-closed", spec(), now)
    const closed = (await db.select().from(runs).where(eq(runs.keyId, other.key_id)).get())!
    expect(closed.status).toBe("failed")
    const fly = statefulFly()
    fly.add("live", live, 60)
    fly.add("closed", closed.id, 6)
    fly.add("forgotten", "no-such-run", 6)
    fly.add("static", "no-such-run", 6, "gen-static")
    fly.add("fresh", "no-such-run", 4)
    fly.add("pool", undefined, 600)
    expect(await sweep(fly.fetcher)).toBe(3)
    expect([...fly.machines.keys()].sort()).toEqual(["fresh", "live", "pool"])
  })

  it("список одного из приложений не прочитался — не удалено ничего", async () => {
    const fly = statefulFly((method, app) =>
      method === "GET" && app === "gen-static" ? new Response("", { status: 503 }) : undefined,
    )
    fly.add("forgotten", "no-such-run", 60)
    await expect(sweep(fly.fetcher)).rejects.toThrow()
    expect(fly.calls).not.toContain("DELETE")
  })

  it("100 сирот — по 20 за проход, старшие первыми, и запись оператору", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const fly = statefulFly()
    for (let i = 0; i < 100; i++) fly.add(`o${i}`, `gone-${i}`, 10 + i)
    expect(await sweep(fly.fetcher)).toBe(20)
    expect([...fly.machines.keys()]).toEqual(Array.from({ length: 80 }, (_, i) => `o${i}`))
    expect(log.mock.calls.map(([line]) => String(line)).find((line) => line.includes("machine_orphans_many"))).toBe(
      '{"event":"machine_orphans_many","count":100,"limit":20}',
    )
    expect(await sweep(fly.fetcher)).toBe(20)
    expect(fly.machines.size).toBe(60)
  })

  it("одна машина не удалилась — остальные удалены, она ждёт следующего прохода", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    let refused = false
    const fly = statefulFly((method) => {
      if (method !== "DELETE" || refused) return undefined
      refused = true
      return new Response("", { status: 500 })
    })
    for (const id of ["a", "b", "c"]) fly.add(id, "no-such-run", 60)
    expect(await sweep(fly.fetcher)).toBe(2)
    expect(await sweep(fly.fetcher)).toBe(1)
  })
})

describe("создание с потерянным ответом", () => {
  const job = {
    runId: "r1",
    part: 0,
    jobUrl: "https://e/job",
    resultUrl: "https://e/result",
    runToken: "tok",
    region: "fra",
    maxSeconds: 90,
  }
  const lost = (created: "yes" | "no") => new Response("", { status: 504, headers: { "x-created": created } })

  it("машина создалась — найдена по имени, вторая не создаётся", async () => {
    const fly = statefulFly((method) => (method === "POST" ? lost("yes") : undefined))
    expect(await flyLauncher(flyEnv, fly.fetcher).start(job)).toMatchObject({ kind: "started", machineId: "new-1" })
    expect(fly.calls).toEqual(["POST", "GET"])
    expect(fly.machines.size).toBe(1)
  })

  it("машины нет — создаётся ещё раз, но один", async () => {
    const once = statefulFly((method, _app, n) => (method === "POST" && n === 1 ? lost("no") : undefined))
    expect(await flyLauncher(flyEnv, once.fetcher).start(job)).toMatchObject({ kind: "started", machineId: "new-2" })
    expect(once.machines.size).toBe(1)
    const never = statefulFly((method) => (method === "POST" ? lost("no") : undefined))
    expect((await flyLauncher(flyEnv, never.fetcher).start(job)).kind).toBe("unknown")
    expect(never.calls).toEqual(["POST", "GET", "POST"])
  })

  it("список опоздал, а имя занято — машина найдена вторым поиском", async () => {
    const fly = statefulFly((method, _app, n) => {
      if (method === "POST") return n === 1 ? lost("yes") : new Response("already_exists", { status: 409 })
      return n === 1 ? Response.json([]) : undefined
    })
    expect(await flyLauncher(flyEnv, fly.fetcher).start(job)).toMatchObject({ kind: "started", machineId: "new-1" })
    expect(fly.machines.size).toBe(1)
  })

  it("список не прочитался — исход неизвестен, повтора нет", async () => {
    const fly = statefulFly((method) => (method === "POST" ? lost("yes") : new Response("", { status: 503 })))
    expect((await flyLauncher(flyEnv, fly.fetcher).start(job)).kind).toBe("unknown")
    expect(fly.calls).toEqual(["POST", "GET"])
  })
})
