import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { engineDrainS } from "../src/rules"
import { call, fakeLauncher, issueKey, type Fake } from "./helpers"

// Допуск поиска комнат: длительность —
// ступени × (рассадка 3 минуты + hold.max + пауза), без доработки сессий; уровень — комнаты, не частота.
const start = (fake: Fake, key: string, idem: string, body: unknown) =>
  call(fake, "POST", "/runs", { token: key, body, headers: { "idempotency-key": idem }, env })

/** Партия на `size` мест с ожиданием конца игры до 40 минут; поиск комнат `from..to`, hold.max `holdMaxS`. */
const roomPlan = (from: number, to: number, holdMaxS: number, size = 10) => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-rooms-v1",
  targets: { target: "https://shop.example.com/" },
  operations: [{ id: "op_ws", method: "GET", path: "/ws", headers: {}, websocket: true }],
  requiredSecretEnv: [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  stopConditions: {
    windowSeconds: 30,
    conditions: [{ label: "SLO", bounds: [{ metric: "reply", percentile: 95, maxMs: 800 }], errorRatio: 0.05 }],
  },
  adaptiveHold: { minSeconds: 120 },
  search: { fromMilli: from * 1000, toMilli: to * 1000, precision: 0.1, unit: "rooms" as const },
  workflows: [
    {
      id: "game",
      deploymentId: "target",
      operationId: "op_ws",
      program: {
        id: "game",
        name: "Game",
        steps: [
          {
            stepId: "play",
            operationId: "op_ws",
            websocket: {
              messages: [
                { reply: { contains: "ok" }, timeoutMs: 5000 },
                { expect: { contains: "end" }, timeoutMs: 2_400_000 },
              ],
            },
          },
        ],
      },
      role: "load" as const,
      arrivals: { kind: "open" as const },
      room: { size },
      phases: [
        {
          id: "stage_1",
          startsAfterSeconds: 0,
          durationSeconds: holdMaxS,
          startRateMilli: 4000,
          rateMilli: 4000,
        },
      ],
      maxInFlight: to * size,
      drainSeconds: 10,
    },
  ],
})

describe("поиск комнат: допуск и цена", () => {
  it("A search that would outlive the key's ceiling: 2..32 по 5 минут не влезает в час — 422 search_too_long до списания", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { max_rps: 10, credits: 500, max_duration_s: 3600 })
    const refused = await start(fake, key, "rooms-long", { spec: roomPlan(2, 32, 300), region: "fra" })
    expect(refused.status, JSON.stringify(refused.body)).toBe(422)
    expect(refused.body.error.code).toBe("search_too_long")
    // 1 + ⌈log2 16⌉ + ⌈log2 32⌉ = 10 ступеней.
    expect(refused.body.error.message).toContain("10 stages")
    expect(fake.state.started).toHaveLength(0)
  })

  it("2..16 по 5 минут с потолком 4200 s принимается: без доработки игры, частота ключа к уровню не применяется, в полёте — to × size", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { max_rps: 1, credits: 500, max_duration_s: 4200 })
    const plan = roomPlan(2, 16, 300)
    expect(engineDrainS(plan as never)).toBe(0)
    const accepted = await start(fake, key, "rooms-ok", { spec: plan, region: "fra" })
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202)
    const started = fake.state.started[0]!
    // 8 ступеней × (180 + 300 + 11) s и минута на сводку; 40 минут ожидания конца игры в срок машины не входят.
    expect(started.maxSeconds).toBeLessThan(8 * 491 + 600)
    const job = await call(fake, "GET", `/runs/${accepted.body.id}/job`, { token: started.runToken, env })
    expect(job.body.plan.workflows[0].maxInFlight).toBe(160)
  })
})
