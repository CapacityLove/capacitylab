import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { CreditsUnavailable } from "../shared/credits"
import { coordinatorStub } from "../src/coordinator"
import { reconcile, STOP_RESULT_MS } from "../src/runs"
import { balanceOf, call, fakeLauncher, issueKey, runRow, summary, type Fake, storedSummaryOf } from "./helpers"

// Канал снимков и остановка с результатом.
const go = env
const t0 = 1_800_000_000_000

const plan = () => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-stop-v1",
  targets: { target: "https://shop.example.com/" },
  operations: [{ id: "op_cart", method: "GET", path: "/api/cart", headers: {} }],
  requiredSecretEnv: [],
  secrets: [],
  correlation: {
    profile: "capacitylab_target_telemetry",
    traceContext: "w3c",
    loadRunIdHeader: "x-capacitylab-load-run-id",
  },
  workflows: [
    {
      id: "browse",
      deploymentId: "target",
      operationId: "op_cart",
      program: { id: "browse", name: "Browse cart", steps: [{ stepId: "step1", operationId: "op_cart" }] },
      role: "load",
      arrivals: { kind: "open" },
      phases: [
        {
          id: "stage_1",
          startsAfterSeconds: 0,
          durationSeconds: 30,
          startRateMilli: 20_000,
          rateMilli: 20_000,
        },
      ],
      maxInFlight: 40,
      drainSeconds: 10,
    },
  ],
})

const at = (
  fake: Fake,
  method: string,
  path: string,
  token: string,
  now: number,
  body?: unknown,
  runEnv: typeof env = go,
) => call(fake, method, path, { token, now, env: runEnv, ...(body === undefined ? {} : { body }) })
const snapshot = { schema: "capacitylab.progress/2", elapsed_s: 5, iterations: 100, in_flight: 2 }

const live = (id: string) => coordinatorStub(go, id).getLiveState(id)

/** Прогон движка из одной машины, забравший задание в t0. */
async function engineRun(fake: Fake) {
  const issued = await issueKey(fake)
  const run = await call(fake, "POST", "/runs", {
    token: issued.key,
    body: { spec: plan(), region: "fra" },
    headers: { "idempotency-key": `go-${Math.random()}` },
    env: go,
    now: t0 - 1_000,
  })
  expect(run.status, JSON.stringify(run.body)).toBe(202)
  const token = fake.state.started.at(-1)!.runToken
  expect((await at(fake, "GET", `/runs/${run.body.id}/job`, token, t0)).status).toBe(200)
  return { ...issued, id: run.body.id as string, token }
}

describe("канал снимков", () => {
  it("хранит последний снимок; без остановки команды нет; чужой токен и закрытый прогон — отказ", async () => {
    const fake = fakeLauncher()
    const { id, token } = await engineRun(fake)
    expect(await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 1_000, { elapsed_s: 1 })).toMatchObject({
      status: 200,
      body: {},
    })
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 2_000, snapshot)).body).toEqual({})
    expect(await live(id)).toMatchObject({ points: [], stages: [], snapshot: { elapsed_s: 5, in_flight: 2 } })
    expect((await at(fake, "PUT", `/runs/${id}/progress`, "wrong-token", t0 + 3_000, snapshot)).status).toBe(409)
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 3_000, { pad: "x".repeat(17_000) })).status).toBe(
      413,
    )
    expect((await at(fake, "PUT", `/runs/${id}/result`, token, t0 + 31_000, summary)).status).toBe(200)
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 32_000, snapshot)).body.error.code).toBe(
      "progress_not_expected",
    )
  })
})

describe("остановка с результатом", () => {
  it("одна часть: stopping, команда stop, сводка закрывает прогон как stopped с возвратом", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, token } = await engineRun(fake)
    expect(await balanceOf(key_id)).toBe(9)

    const stopping = await at(fake, "POST", `/runs/${id}/stop`, key, t0 + 5_000)
    expect(stopping.body).toMatchObject({ status: "stopping", summary: null })
    // Машину не трогают, пока она досылает сводку; повторный stop до срока — тот же stopping.
    expect(fake.state.destroyed).not.toContain(id)
    expect((await at(fake, "POST", `/runs/${id}/stop`, key, t0 + 6_000)).body.status).toBe("stopping")
    expect((await at(fake, "GET", `/runs/${id}`, key, t0 + 6_000)).body.status).toBe("stopping")

    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 6_000, snapshot)).body).toEqual({
      command: "stop",
    })
    expect((await at(fake, "PUT", `/runs/${id}/result`, token, t0 + 9_000, summary)).status).toBe(200)

    const stopped = await at(fake, "GET", `/runs/${id}`, key, t0 + 10_000)
    expect(stopped.body).toMatchObject({ status: "stopped", summary: { requests: 600 }, refunded: 0 })
    expect(fake.state.destroyed).toContain(id)
    // Цена 1 кредит, минута машины — 1 кредит: возвращать нечего, но и лишнего не списано.
    expect(await balanceOf(key_id)).toBe(9)
  })

  // 2.72 cli.stop
  it("остановка со сроком: машине отдают остаток срока, меньший срок сокращает, больший нет, сводку ждут дольше", async () => {
    const fake = fakeLauncher()
    const { key, id, token } = await engineRun(fake)
    const stop = (after: number, body?: unknown) => at(fake, "POST", `/runs/${id}/stop`, key, t0 + after, body)
    const told = async (after: number) =>
      (await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + after, { ...snapshot, elapsed_s: after / 1000 })).body
    expect((await stop(4_000, { grace_s: 121 })).status).toBe(400)
    expect((await stop(4_000, { grace_s: -1 })).status).toBe(400)
    expect(await told(4_500)).toEqual({})
    expect((await stop(5_000, { grace_s: 30 })).body.status).toBe("stopping")
    expect(await told(6_000)).toEqual({ command: "stop", grace_ms: 29_000 })
    // Больший срок ничего не продлевает, меньший сокращает.
    await stop(7_000, { grace_s: 60 })
    expect(await told(8_000)).toEqual({ command: "stop", grace_ms: 27_000 })
    await stop(9_000, { grace_s: 20 })
    expect(await told(10_000)).toEqual({ command: "stop", grace_ms: 19_000 })
    // Прежние 25 s прошли, а срок с запасом — нет: машину не трогают.
    const due = 9_000 + 20_000 - 2_000 + STOP_RESULT_MS
    await reconcile(go, fake.launcher, fake.credits, t0 + due - 1)
    expect(fake.state.destroyed).not.toContain(id)
    await reconcile(go, fake.launcher, fake.credits, t0 + due)
    expect(fake.state.destroyed).toContain(id)
  })

  it("срок не выходит за оплаченные минуты машины", async () => {
    const fake = fakeLauncher()
    const { key, id, token } = await engineRun(fake)
    await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 1_000, { ...snapshot, elapsed_s: 1 })
    await at(fake, "POST", `/runs/${id}/stop`, key, t0 + 40_000, { grace_s: 120 })
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 41_000, snapshot)).body).toEqual({
      command: "stop",
      grace_ms: 19_000,
    })
  })

  it("одна часть: нагрузка началась после просьбы остановить — прогон бесплатный, хоть сводка и пришла", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, token } = await engineRun(fake)
    expect((await at(fake, "POST", `/runs/${id}/stop`, key, t0 + 5_000)).body.status).toBe("stopping")
    // Первый снимок после stop, и нагрузка по нему началась уже после: модель старт не даёт.
    expect(
      (await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 6_000, { ...snapshot, elapsed_s: 0 })).body,
    ).toEqual({ command: "stop" })
    expect((await at(fake, "PUT", `/runs/${id}/result`, token, t0 + 9_000, summary)).status).toBe(200)
    expect((await at(fake, "GET", `/runs/${id}`, key, t0 + 10_000)).body).toMatchObject({
      status: "stopped",
      price: 1,
      refunded: 1,
    })
    expect(await balanceOf(key_id)).toBe(10)
  })

  it("без сводки за 15 s: повторный stop и сверка останавливают сразу, без сводки", async () => {
    const fake = fakeLauncher()
    const first = await engineRun(fake)
    await at(fake, "POST", `/runs/${first.id}/stop`, first.key, t0 + 5_000)
    const again = await at(fake, "POST", `/runs/${first.id}/stop`, first.key, t0 + 5_000 + STOP_RESULT_MS)
    expect(again.body).toMatchObject({ status: "stopped", summary: null })
    expect(fake.state.destroyed).toContain(first.id)

    const second = await engineRun(fake)
    await at(fake, "POST", `/runs/${second.id}/stop`, second.key, t0 + 5_000)
    await reconcile(go, fake.launcher, fake.credits, t0 + 5_000 + STOP_RESULT_MS - 1)
    expect((await at(fake, "GET", `/runs/${second.id}`, second.key, t0 + 20_000)).body.status).toBe("stopping")
    await reconcile(go, fake.launcher, fake.credits, t0 + 5_000 + STOP_RESULT_MS)
    expect((await at(fake, "GET", `/runs/${second.id}`, second.key, t0 + 21_000)).body).toMatchObject({
      status: "stopped",
      summary: null,
    })
    expect(fake.state.destroyed).toContain(second.id)
    // Опоздавшую сводку уже не принимают.
    expect((await at(fake, "PUT", `/runs/${second.id}/result`, second.token, t0 + 22_000, summary)).status).toBe(409)
  })
})

describe("закрытие сорвалось, когда сводка уже принята", () => {
  /** Модель кредитов не отвечает на первые `times` закрытий. */
  const closeFails = (fake: Fake, times: number) => {
    const { closeRun } = fake.credits
    let left = times
    const failing: typeof closeRun = (input) => {
      if (left-- > 0) return Promise.reject(new CreditsUnavailable(null, "credits are down once"))
      return closeRun(input)
    }
    Object.assign(fake.credits, { closeRun: failing })
  }
  const sloStopped = { ...summary, slo_stop: { stage_id: "stage_1", breached: ["p95 900 ms >= 500 ms"] } }

  it("повтор результата закрывает прогон сразу и списывает один раз", async () => {
    const fake = fakeLauncher()
    const { key, key_id, id, token } = await engineRun(fake)
    closeFails(fake, 1)
    const result = (now: number) =>
      call(fake, "PUT", `/runs/${id}/result`, {
        token,
        now,
        body: sloStopped,
        headers: { "x-capacitylab-exit-code": "99" },
      })
    expect((await result(t0 + 9_000)).status).toBe(503)
    expect((await at(fake, "GET", `/runs/${id}`, key, t0 + 9_500)).body.status).toBe("running")
    expect((await result(t0 + 11_000)).status).toBe(200)
    expect((await at(fake, "GET", `/runs/${id}`, key, t0 + 12_000)).body).toMatchObject({
      status: "done",
      summary: { requests: 600, slo_stop: { stage_id: "stage_1" } },
    })
    expect(await balanceOf(key_id)).toBe(9)
    // Прогон закрыт: ещё один повтор — отказ.
    expect((await result(t0 + 13_000)).status).toBe(409)
  })

  it("остановленный клиентом прогон сверка закрывает с принятой сводкой", async () => {
    const fake = fakeLauncher()
    const { key, id, token } = await engineRun(fake)
    await at(fake, "POST", `/runs/${id}/stop`, key, t0 + 5_000)
    // Сводка части записана, а её конец до модели не дошёл: до сводки прогона дело не дошло.
    const { endPart } = fake.credits
    Object.assign(fake.credits, {
      endPart: () => Promise.reject(new CreditsUnavailable(null, "credits are down once")),
    })
    expect((await at(fake, "PUT", `/runs/${id}/result`, token, t0 + 9_000, summary)).status).toBe(503)
    Object.assign(fake.credits, { endPart })
    await reconcile(go, fake.launcher, fake.credits, t0 + 5_000 + STOP_RESULT_MS)
    expect((await at(fake, "GET", `/runs/${id}`, key, t0 + 40_000)).body).toMatchObject({
      status: "stopped",
      summary: { requests: 600 },
    })
    expect(fake.state.destroyed).toContain(id)
  })
})

describe("ход прогона progress/2", () => {
  it("Worker дописывает точки разницей снимков; закрытый прогон — 409", async () => {
    const fake = fakeLauncher()
    const { id, token } = await engineRun(fake)
    const s = (elapsed_s: number, sent: number) => ({
      schema: "capacitylab.progress/2",
      elapsed_s,
      iterations: sent,
      in_flight: 1,
      sent,
      failed: 0,
      p99_ms: 20,
    })
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 2_000, s(2, 20))).status).toBe(200)
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 6_000, s(6, 60))).status).toBe(200)
    const { points, snapshot: last } = await live(id)
    expect(last).toMatchObject({ elapsed_s: 6 })
    expect(points.map((p) => [p.seconds, p.sent])).toEqual([
      [2, 20],
      [4, 40],
    ])
    expect((await at(fake, "PUT", `/runs/${id}/result`, token, t0 + 31_000, summary)).status).toBe(200)
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 32_000, s(7, 70))).status).toBe(409)
  })
})

describe("живой ход: закрытые ступени (задача 20)", () => {
  const stage = (id: string, start_s: number, extra: Record<string, unknown> = {}) => ({
    id,
    start_s,
    duration_s: 20,
    rps: 10,
    requests: 150,
    failed: 0,
    p95_ms: 21.5,
    verdict: "pass",
    end: "pass",
    ...extra,
  })
  const s = (elapsed_s: number, stages?: unknown[]) => ({
    schema: "capacitylab.progress/2",
    elapsed_s,
    iterations: 1,
    in_flight: 1,
    sent: elapsed_s,
    failed: 0,
    p99_ms: 20,
    ...(stages === undefined ? {} : { stages }),
  })

  it("копит ступени снимков по id, отдаёт их в GET /runs/:id, пока прогон идёт; после сводки — нет", async () => {
    const fake = fakeLauncher()
    const { id, token, key } = await engineRun(fake)
    // id полки — до 128 символов, как у фазы плана.
    const s1 = stage("h".repeat(128), 0)
    const s2 = stage("s2", 20, {
      rps: 20,
      verdict: "fail",
      end: "fail",
      decision: { stage: "s2", start_s: 20, rps: 20, outcome: "fail", next_rps: 15, pause_s: 10 },
    })
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 2_000, s(2))).status).toBe(200)
    expect(
      (await call(fake, "GET", `/runs/${id}`, { token: key, now: t0 + 2_500, env: go })).body.stages,
    ).toBeUndefined()
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 21_000, s(21, [s1]))).status).toBe(200)
    // Снимок несёт только последние: s1 уже нет, есть s2 и испорченные записи (без полей, id длиннее 128), которые Worker отбрасывает.
    expect(
      (
        await at(
          fake,
          "PUT",
          `/runs/${id}/progress`,
          token,
          t0 + 41_000,
          s(41, [s2, { id: "bad" }, stage("x".repeat(129), 30)]),
        )
      ).status,
    ).toBe(200)
    expect((await live(id)).stages).toEqual([s1, s2])
    const running = await call(fake, "GET", `/runs/${id}`, { token: key, now: t0 + 41_500, env: go })
    expect(running.body).toMatchObject({ status: "running", stages: [s1, s2] })
    // Снимок без ступеней их не стирает.
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 42_000, s(42))).status).toBe(200)
    expect((await call(fake, "GET", `/runs/${id}`, { token: key, now: t0 + 42_500, env: go })).body.stages).toEqual([
      s1,
      s2,
    ])
    expect((await at(fake, "PUT", `/runs/${id}/result`, token, t0 + 43_000, summary)).status).toBe(200)
    const done = await call(fake, "GET", `/runs/${id}`, { token: key, now: t0 + 44_000, env: go })
    expect(done.body.status).toBe("done")
    expect(done.body.stages).toBeUndefined()
  })
})

describe("live-series, задача 1: Worker принимает ряды", () => {
  const stage = (id: string, start_s: number, extra: Record<string, unknown> = {}) => ({
    id,
    start_s,
    duration_s: 20,
    rps: 10,
    requests: 150,
    failed: 0,
    p95_ms: 21.5,
    verdict: "pass",
    end: "pass",
    ...extra,
  })
  const s = (elapsed_s: number, extra: Record<string, unknown> = {}) => ({
    schema: "capacitylab.progress/2",
    elapsed_s,
    iterations: 1,
    in_flight: 3,
    sent: elapsed_s,
    failed: 0,
    p99_ms: 20,
    ...extra,
  })

  it("снимок 16 КБ принят: 16 операций с id по 128 символов и ступени со steps", async () => {
    const fake = fakeLauncher()
    const { id, token } = await engineRun(fake)
    const operations = Array.from({ length: 16 }, (_, i) => ({
      operation: `${i}`.padEnd(128, "o"),
      sent: 1000,
      failed: 1,
      recent_p95_ms: 310.5,
      p50_ms: 120,
      p95_ms: 310,
      p99_ms: 780,
      max_ms: 1900,
    }))
    const steps = Array.from({ length: 16 }, () => [1000, 1, 310.5])
    const stages = Array.from({ length: 12 }, (_, i) => stage(`s${i}`, i * 20, { steps }))
    const body = s(240, {
      transactions_total: 2731,
      transactions: [{ workflow: "browse", iterations: 2731 }],
      operations,
      stages,
    })
    const size = JSON.stringify(body).length
    expect(size).toBeGreaterThan(8_192)
    expect(size).toBeLessThanOrEqual(16_384)
    expect((await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 2_000, body)).status).toBe(200)
  })

  it("ступень без steps сохраняет прежние; испорченные steps не выбрасывают ступень; GET /runs/:id — без steps", async () => {
    const fake = fakeLauncher()
    const { id, token, key } = await engineRun(fake)
    const steps = [[150, 0, 21.5]]
    expect(
      (
        await at(
          fake,
          "PUT",
          `/runs/${id}/progress`,
          token,
          t0 + 21_000,
          s(21, { stages: [stage("s1", 0, { steps })] }),
        )
      ).status,
    ).toBe(200)
    // Движок срезал steps старой ступени, чтобы снимок влез; у новой steps испорчены (не тройки).
    const s2Clean = stage("s2", 20)
    const s2 = { ...s2Clean, steps: [[1, 2]] }
    expect(
      (await at(fake, "PUT", `/runs/${id}/progress`, token, t0 + 41_000, s(41, { stages: [stage("s1", 0), s2] })))
        .status,
    ).toBe(200)
    expect((await live(id)).stages).toEqual([stage("s1", 0, { steps }), s2Clean])
    const running = await call(fake, "GET", `/runs/${id}`, { token: key, now: t0 + 41_500, env: go })
    expect(running.body.stages).toEqual([stage("s1", 0), s2Clean])
  })

  it("A misaligned series: сводка с 6 значениями op_sent на 7 операций принята без рядов", async () => {
    const fake = fakeLauncher()
    const { id, token } = await engineRun(fake)
    const point = { t_s: 0, seconds: 30, sent: 600, failed: 6, rps: 20, med_ms: 38, p99_ms: 130, in_flight: 2 }
    const series = { workflows: ["browse"], operations: ["a", "b", "c", "d", "e", "f", "g"] }
    const bad = {
      ...summary,
      timeline_series: series,
      timeline: [
        {
          ...point,
          tx_total: 300,
          tx: [300],
          op_sent: [1, 2, 3, 4, 5, 6],
          op_failed: [0, 0, 0, 0, 0, 0, 0],
          op_p95_ms: [1, 1, 1, 1, 1, 1, 1],
        },
      ],
    }
    expect((await at(fake, "PUT", `/runs/${id}/result`, token, t0 + 31_000, bad)).status).toBe(200)
    const stored = await storedSummaryOf(id)
    expect(stored.timeline_series).toBeUndefined()
    expect(stored.timeline).toEqual([point])
  })

  it("целые ряды сводки хранятся как есть", async () => {
    const fake = fakeLauncher()
    const { id, token } = await engineRun(fake)
    const point = {
      t_s: 0,
      seconds: 30,
      sent: 600,
      failed: 6,
      rps: 20,
      med_ms: 38,
      p99_ms: 130,
      in_flight: 2,
      tx_total: 300,
      tx: [300],
      op_sent: [600],
      op_failed: [6],
      op_p95_ms: [88],
    }
    const good = { ...summary, timeline_series: { workflows: ["browse"], operations: ["op_cart"] }, timeline: [point] }
    expect((await at(fake, "PUT", `/runs/${id}/result`, token, t0 + 31_000, good)).status).toBe(200)
    const stored = await storedSummaryOf(id)
    expect(stored).toMatchObject({ timeline_series: good.timeline_series, timeline: [point] })
  })

  it("спека нового прогона несёт method и path операций", async () => {
    const fake = fakeLauncher()
    const { id } = await engineRun(fake)
    const row = await runRow(id)
    expect(JSON.parse(row!.spec).operations).toEqual([
      { id: "op_cart", name: "op_cart", workflow: "browse", method: "GET", path: "/api/cart" },
    ])
  })
})
