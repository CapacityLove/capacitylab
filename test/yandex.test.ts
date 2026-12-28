import { env } from "cloudflare:workers"
import { Effect, Fiber, type Context } from "effect"
import { TestClock } from "effect/testing"
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest"
import { agentLauncher, routedLauncher, wakeAgentVms } from "../src/agent"
import {
  agentVmsOf,
  resetIamTokenCache,
  serviceAccountJwt,
  YandexAgent,
  yandexWaker,
  type VmWaker,
  type WakeOutcome,
} from "../src/yandex"
import { eq, inArray } from "drizzle-orm"
import { agentJobs, runs } from "../src/db"
import { db, fakeLauncher, issueKey, spec, startRun } from "./helpers"

// Ключ сервисного аккаунта в том виде, в каком его отдаёт `yc iam key create` (строка-предупреждение перед PEM).
async function serviceAccountKey() {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSA-PSS", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer)
  const pem = btoa(String.fromCharCode(...der))
    .match(/.{1,64}/g)!
    .join("\n")
  const key = {
    id: "key-1",
    service_account_id: "sa-1",
    private_key: `PLEASE DO NOT REMOVE THIS LINE! Yandex.Cloud SA Key ID <key-1>\n-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----\n`,
  }
  return { key, publicKey: pair.publicKey }
}

/**
 * Фальшивое облако: ВМ с заданным статусом; пишет, какие вызовы пришли. `slow` — ответ на GET
 * приходит через столько мс тестовых часов (их сервисы передаёт `clockOf`).
 */
function fakeCloud(...statuses: string[]) {
  const calls: string[] = []
  let gets = 0
  let slow: { ms: number; services: Context.Context<never> } | undefined
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    calls.push(`${method} ${url.replace(/^https:\/\/[^/]+/, "")}`)
    if (url.endsWith("/iam/v1/tokens")) return Response.json({ iamToken: "iam-1" })
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer iam-1")
    if (method === "GET") {
      if (slow !== undefined) await Effect.runPromiseWith(slow.services)(Effect.sleep(slow.ms))
      return Response.json({ id: "vm-1", status: statuses[Math.min(gets++, statuses.length - 1)] })
    }
    return Response.json({ done: false })
  }) as typeof fetch
  const slowOn = (ms: number) => Effect.map(Effect.context<never>(), (services) => void (slow = { ms, services }))
  return { calls, fetcher, slowOn }
}

/** Пробуждение на TestClock (`it.effect`): часы идут по секунде, пока оно не закончится (ответы облака — настоящие промисы). */
const wakeOnTestClock = (env: any, cloud: ReturnType<typeof fakeCloud>, region = "mow", getMs = 0) =>
  Effect.gen(function* () {
    if (getMs > 0) yield* cloud.slowOn(getMs)
    const fiber = yield* Effect.forkChild(YandexAgent.use((agent) => agent.wake(region)))
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.withLive(Effect.sleep(1))
      yield* TestClock.adjust(1_000)
    }
    return yield* Fiber.join(fiber)
  }).pipe(Effect.provide(YandexAgent.layer(env, cloud.fetcher)))

/** Окружение Worker с одной ВМ региона mow и ключом сервисного аккаунта (строка секрета — вне Effect). */
const vmEnvOf = (key: object) => ({ AGENT_VMS: "mow=vm-1", YC_SA_KEY: JSON.stringify(key) }) as any

/** Promise-будильник внутри `it.effect`. */
const wakeWith = (waker: VmWaker, region: string) => Effect.promise(() => waker(region))

describe("машина региона агента в Yandex Cloud", () => {
  beforeEach(resetIamTokenCache)

  it("AGENT_VMS: регион=id ВМ через запятую, пустые и битые пары пропускаются", () => {
    expect(agentVmsOf({ AGENT_VMS: "mow=vm-1, ovb = vm-2,,bad" } as any)).toEqual({ mow: "vm-1", ovb: "vm-2" })
    expect(agentVmsOf({ AGENT_VMS: "" } as any)).toEqual({})
  })

  it("JWT подписан ключом сервисного аккаунта (PS256) и адресован IAM", async () => {
    const { key, publicKey } = await serviceAccountKey()
    const jwt = await serviceAccountJwt(key, 1_700_000_000_000)
    const [head, body, signature] = jwt.split(".") as [string, string, string]
    const decode = (part: string) =>
      Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))
    expect(JSON.parse(new TextDecoder().decode(decode(head)))).toEqual({ typ: "JWT", alg: "PS256", kid: "key-1" })
    expect(JSON.parse(new TextDecoder().decode(decode(body)))).toEqual({
      aud: "https://iam.api.cloud.yandex.net/iam/v1/tokens",
      iss: "sa-1",
      iat: 1_700_000_000,
      exp: 1_700_000_600,
    })
    const valid = await crypto.subtle.verify(
      { name: "RSA-PSS", saltLength: 32 },
      publicKey,
      decode(signature),
      new TextEncoder().encode(`${head}.${body}`),
    )
    expect(valid).toBe(true)
  })

  it.effect("остановленную ВМ запускает, идущую и выключающуюся не трогает; токен IAM берёт один раз", () =>
    Effect.gen(function* () {
      const { key } = yield* Effect.promise(serviceAccountKey)
      const vmEnv = vmEnvOf(key)

      const stopped = fakeCloud("STOPPED")
      expect(yield* wakeWith(yandexWaker(vmEnv, stopped.fetcher), "mow")).toBe("started")
      expect(stopped.calls).toEqual([
        "POST /iam/v1/tokens",
        "GET /compute/v1/instances/vm-1",
        "POST /compute/v1/instances/vm-1:start",
      ])

      const running = fakeCloud("RUNNING")
      expect(yield* wakeWith(yandexWaker(vmEnv, running.fetcher), "mow")).toBe("awake")
      expect(running.calls).toEqual(["GET /compute/v1/instances/vm-1"])

      // Выключается: ждёт STOPPED (опрос раз в 2 с по тестовым часам) и запускает сразу.
      const settling = fakeCloud("STOPPING", "STOPPING", "STOPPED")
      expect(yield* wakeOnTestClock(vmEnv, settling)).toBe("started")
      expect(settling.calls.at(-1)).toBe("POST /compute/v1/instances/vm-1:start")

      // Выключается слишком долго (6 опросов): оставляет cron.
      const stuck = fakeCloud("STOPPING")
      expect(yield* wakeOnTestClock(vmEnv, stuck)).toBe("stopping")
      expect(stuck.calls.filter((call) => call.startsWith("GET"))).toHaveLength(7)
      expect(stuck.calls.filter((call) => call.startsWith("POST /compute"))).toEqual([])
      expect(yield* wakeWith(yandexWaker(vmEnv, stuck.fetcher), "fra")).toBe("unmanaged")
      expect(yield* wakeWith(yandexWaker({ AGENT_VMS: "mow=vm-1" } as any, stuck.fetcher), "mow")).toBe("unmanaged")
    }),
  )

  it("битый секрет не мешает собрать будильник: бросает только само пробуждение", async () => {
    const waker = yandexWaker({ AGENT_VMS: "mow=vm-1", YC_SA_KEY: "not json" } as any, fakeCloud("STOPPED").fetcher)
    expect(await waker("fra")).toBe("unmanaged")
    await expect(waker("mow")).rejects.toThrow()
  })

  it.effect("битый ключ сервисного аккаунта — ошибка облака YandexError, а не defect", () =>
    Effect.gen(function* () {
      const { key } = yield* Effect.promise(serviceAccountKey)
      const broken = { ...key, private_key: "-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5\n-----END PRIVATE KEY-----\n" }
      const env = vmEnvOf(broken)
      const error = yield* Effect.flip(YandexAgent.use((agent) => agent.wake("mow"))).pipe(
        Effect.provide(YandexAgent.layer(env, fakeCloud("STOPPED").fetcher)),
      )
      expect(error).toMatchObject({ _tag: "YandexError", message: expect.stringContaining("yandex jwt") })
    }),
  )

  it.effect(
    "пробуждение ограничено общим пределом 20 с: медленное облако (4 с на ответ) отдаёт stopping, машину разбудит cron",
    () =>
      Effect.gen(function* () {
        const { key } = yield* Effect.promise(serviceAccountKey)
        // Без предела: четыре STOPPING, затем STOPPED на 28-й секунде — и запуск.
        const slow = fakeCloud("STOPPING", "STOPPING", "STOPPING", "STOPPING", "STOPPED")
        const outcome: WakeOutcome = yield* wakeOnTestClock(vmEnvOf(key), slow, "mow", 4_000)
        expect(outcome).toBe("stopping")
        expect(slow.calls.filter((call) => call.startsWith("POST /compute"))).toEqual([])
      }),
  )

  it("сбой API облака бросает с кодом ответа", async () => {
    const { key } = await serviceAccountKey()
    const broken = (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch
    await expect(
      yandexWaker({ AGENT_VMS: "mow=vm-1", YC_SA_KEY: JSON.stringify(key) } as any, broken)("mow"),
    ).rejects.toThrow("yandex iam 403")
  })
})

describe("пробуждение машины региона агента", () => {
  afterEach(async () => {
    await db.batch([
      db
        .update(agentJobs)
        .set({ status: "finished", runToken: null })
        .where(inArray(agentJobs.status, ["queued", "running"])),
      db
        .update(runs)
        .set({ status: "stopped" })
        .where(inArray(runs.status, ["starting", "running"])),
    ])
  })

  const withWaker = (wake: VmWaker) => {
    const fake = fakeLauncher()
    return { ...fake, launcher: routedLauncher(fake.launcher, agentLauncher(env.DB, { wake }), ["mow"]) }
  }

  it("запуск прогона в регионе агента будит машину; сбой облака не отменяет прогон", async () => {
    const woken: string[] = []
    const fake = withWaker(async (region) => {
      woken.push(region)
      throw new Error("cloud is down")
    })
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "wake-1", { ...spec(), region: "mow" })
    expect(run.status).toBe(202)
    expect(run.body.status).toBe("starting")
    expect(woken).toEqual(["mow"])
  })

  it("cron будит машины только тех регионов, где ждёт задание идущего прогона", async () => {
    const fake = withWaker(async () => "awake")
    const { key } = await issueKey(fake)
    await startRun(fake, key, "wake-2", { ...spec(), region: "mow" })

    const woken: string[] = []
    const wake: VmWaker = async (region) => {
      woken.push(region)
      return "started"
    }
    expect(await wakeAgentVms(env.DB, wake)).toBe(1)
    expect(woken).toEqual(["mow"])

    // Прогон закрылся, а задание никто не забрал: будить машину ради него незачем.
    await db.update(runs).set({ status: "stopped" }).where(eq(runs.status, "starting"))
    woken.length = 0
    expect(await wakeAgentVms(env.DB, wake)).toBe(0)
    expect(woken).toEqual([])
  })
})
