// Чистые переходы координатора: без Durable Object, D1 и часов.
import { describe, expect, it } from "vitest"
import { addHistograms, histogramOf, histogramQuantile } from "../shared/analysis/histogram"
import type { BucketFrame } from "../shared/bucket"
import { liveStateOf } from "../src/coordinator/live"
import { newPart, type Stored } from "../src/coordinator/state"
import { takeCommands } from "../src/coordinator/stages"
import {
  nextAlarm,
  step,
  type CoordinatorEffect,
  type CoordinatorEvent,
  type PartEvent,
  partialsOf,
} from "../src/coordinator/step"
import { STOP_RESULT_MS, type PublicRunSpec } from "../src/runs"

const T = 1_800_000_000_000
const runSpec = { duration_s: 60 } as PublicRunSpec

const fresh = (parts: number): Stored => ({
  meta: { runId: "r1", status: "starting", createdAt: T, sealedK: -1, stages: [] },
  parts: Object.fromEntries(
    Array.from({ length: parts }, (_, i) => [
      String(i),
      newPart({ label: `region${i}`, weight: i === 1 ? 2 : 1, status: "starting", lastSeen: T }),
    ]),
  ),
  open: {},
  timeline: [],
  evidence: [],
})

const frame = (part: number, seq: number, media?: Record<string, number>): PartEvent => ({
  type: "frame",
  frame: {
    schema: "capacitylab.bucket/1",
    part,
    seq,
    watermark: seq - 1,
    health: { cpu_pct: 1, rss_mb: 1, sched_p99_ms: 0 },
    buckets: [
      {
        k: seq - 1,
        stage_id: "main",
        sent: 10,
        failed: 0,
        ...(media === undefined ? {} : { media_failed: media }),
      },
    ],
  } satisfies BucketFrame,
})

const closing = (effects: ReadonlyArray<CoordinatorEffect>) =>
  effects.some(({ type }) => type === "finalize" || type === "close_unstarted" || type === "close_failed_setup")

/** Прогон от барьера до нагрузки: лидер — часть 1. */
function running(parts = 2, spec = runSpec) {
  let state = fresh(parts)
  let now = T
  const send = (event: CoordinatorEvent, wait = 0) => {
    now += wait
    const result = step(state, event, now)
    state = result.state
    return result.effects
  }
  const say = (part: number, message: PartEvent, wait = 0) => send({ type: "part", part, message }, wait)
  for (let part = 0; part < parts; part++) for (const _ of [1, 2]) say(part, { type: "sync", clientSendMs: 0 })
  const asked = say(1, { type: "setup_done", ok: true, outputs: {} })
  const ask = asked.find((effect) => effect.type === "ask_start")!
  send({ type: "started", t0: ask.t0, spec })
  for (const p of Object.values(state.parts)) p.commands = []
  return { send, say, state: () => state, now: () => now }
}

describe("переходы координатора", () => {
  it("событие не меняет прежнее состояние", () => {
    const before = fresh(2)
    const copy = structuredClone(before)
    step(before, { type: "part", part: 0, message: { type: "sync", clientSendMs: 1 } }, T + 1)
    expect(before).toEqual(copy)
  })

  it("опоздание генератора дольше 5 мс три секунды из пяти видно в ходе", () => {
    const run = running()
    const late = (seq: number, delay: number) => {
      const message = frame(1, seq)
      if (message.type !== "frame") throw new Error(message.type)
      const buckets = message.frame.buckets.map((bucket) => ({ ...bucket, dispatch_delay_p99_ms: delay }))
      run.say(1, { ...message, frame: { ...message.frame, buckets } })
    }
    for (const [i, delay] of [8, 0.4, 8].entries()) late(i + 1, delay)
    expect(liveStateOf(run.state()).signals).toBeUndefined()
    late(4, 9)
    expect(liveStateOf(run.state()).signals?.generator_degraded).toMatchObject([
      { reasons: ["dispatch"], dispatch_delay_p99_ms: 9 },
    ])
  })

  it("ранний будильник посреди teardown ничего не меняет, срок остаётся", () => {
    const run = running()
    run.send({ type: "stop" }, 1_000)
    run.say(0, { type: "drained", selfStop: false }, 100)
    run.say(1, { type: "drained", selfStop: false }, 100)
    const before = run.state()
    const due = nextAlarm(before)
    expect(due).toBe(before.meta.teardownDeadline)
    expect(run.send({ type: "alarm" }, 10)).toEqual([])
    expect(run.state()).toEqual(before)
    expect(nextAlarm(run.state())).toBe(due)
  })

  it.each<[string, (run: ReturnType<typeof running>) => CoordinatorEffect[]]>([
    [
      "все сдали сводки, пока координатор ждал drained",
      (run) => [...run.send({ type: "submitted", part: 0 }), ...run.send({ type: "submitted", part: 1 })],
    ],
    [
      "срок сводок вышел",
      (run) => {
        run.send({ type: "stop" })
        for (;;) {
          const effects = run.send({ type: "alarm" }, Math.max(0, nextAlarm(run.state())! - run.now()))
          if (closing(effects)) return effects
        }
      },
    ],
  ])("закрытие упало (%s): будильник повторяет его с растущей паузой", (_, close) => {
    const run = running()
    expect(close(run).filter((effect) => effect.type !== "end_part")).toEqual([{ type: "finalize" }])
    const pauses = [1, 2, 3, 4, 5].map(() => {
      const pause = nextAlarm(run.state())! - run.now()
      expect(run.send({ type: "alarm" }, pause - 1)).toEqual([])
      expect(run.send({ type: "alarm" }, 1)).toEqual([{ type: "finalize" }])
      return pause
    })
    expect(pauses).toEqual([5_000, 10_000, 20_000, 40_000, 60_000])
  })

  it("закрытие после сбоя setup повторяется тем же: ни остановка, ни ответ модели его не подменяют", () => {
    let state = fresh(2)
    const send = (event: CoordinatorEvent, now: number) => {
      const result = step(state, event, now)
      state = result.state
      return result.effects
    }
    const failed: PartEvent = { type: "setup_done", ok: false, summary: undefined }
    const effect = { type: "close_failed_setup", summary: undefined }
    expect(send({ type: "part", part: 1, message: failed }, T)).toEqual([effect])
    expect(send({ type: "stop" }, T + 1)).toEqual([])
    for (const part of [0, 0, 1, 1])
      expect(send({ type: "part", part, message: { type: "sync", clientSendMs: 0 } }, T + 2)).toEqual([])
    expect(send({ type: "alarm" }, nextAlarm(state)!)).toEqual([effect])
  })

  it("setup выполняет часть наибольшего веса", () => {
    let state = fresh(2)
    for (const part of [0, 0, 1, 1])
      state = step(state, { type: "part", part, message: { type: "sync", clientSendMs: 0 } }, T).state
    const setup = Object.entries(state.parts).filter(([, p]) => p.commands.some(({ type }) => type === "run_setup"))
    expect(setup.map(([key]) => key)).toEqual(["1"])
  })

  it("часть заканчивается в модели один раз: сдала сводку — done, замолчала — lost", () => {
    const run = running()
    expect(run.send({ type: "submitted", part: 0 })).toEqual([{ type: "end_part", part: 0, outcome: "done" }])
    expect(run.send({ type: "alarm" }, 10_000)).toEqual([{ type: "end_part", part: 1, outcome: "lost" }])
    expect(run.state().meta).toMatchObject({ status: "draining", drainReason: "part_lost" })
  })

  it("потерянной части — отказ, её кадры не в счёт, а сводку до закрытия принимают", () => {
    const run = running()
    run.say(0, frame(0, 1))
    run.say(1, frame(1, 1), 1_000)
    run.say(1, frame(1, 2), 9_500)
    expect(run.send({ type: "alarm" })).toEqual([{ type: "end_part", part: 0, outcome: "lost" }])
    const sealed = run.state().timeline
    run.say(0, frame(0, 2), 100)
    const state = structuredClone(run.state())
    expect(takeCommands(state, 0)).toEqual([{ type: "refused", reason: "part_lost" }])
    expect(state.timeline).toEqual(sealed)
    expect(partialsOf(state).get(0)).toMatchObject({ until_s: 1, requests: 10 })
    // Конец потерянной модель уже знает: второго нет.
    expect(run.send({ type: "submitted", part: 0 }, 100)).toEqual([])
    expect(run.state().parts["0"]!.status).toBe("submitted")
  })

  it("счёт потерянной части — ровно её кадры: дубль не входит, перцентиль — по сложенной гистограмме", () => {
    const run = running()
    const hists = Array.from({ length: 100 }, (_, k) => histogramOf([[(10 + k) * 1000, 10]], 5))
    const send = (seq: number) => {
      const message = frame(0, seq)
      if (message.type !== "frame") throw new Error(message.type)
      const buckets = message.frame.buckets.map((bucket) => ({
        ...bucket,
        stage_id: seq <= 40 ? "low" : "high",
        failed: seq % 10 === 0 ? 1 : 0,
        latency_hist: hists[seq - 1]!,
      }))
      run.say(0, { type: "frame", frame: { ...message.frame, buckets } })
    }
    for (let seq = 1; seq <= 100; seq++) {
      send(seq)
      if (seq === 50) send(50)
    }
    const p95 = histogramQuantile(addHistograms(hists)!, 0.95)
    expect(partialsOf(run.state()).get(0)).toMatchObject({
      until_s: 100,
      requests: 1000,
      failed: 10,
      latency_ms: { p95 },
      stages: [
        { id: "low", requests: 400, failed: 4 },
        { id: "high", requests: 600, failed: 6 },
      ],
    })
    // Счёт не растёт с длиной прогона.
    expect(JSON.stringify(run.state().parts["0"]!.tally).length).toBeLessThan(4_000)
  })

  it("onPartLost: continue — без одной из трёх идём дальше; без ведущей или без двух — остановка", () => {
    const after = (lost: readonly number[]) => {
      const run = running(3)
      run.state().meta.keepGoing = true
      for (let seq = 1; seq <= 12; seq++)
        for (const part of [0, 1, 2]) if (!lost.includes(part)) run.say(part, frame(part, seq), 1_000)
      const effects = run.send({ type: "alarm" }, 100)
      return { meta: run.state().meta, effects }
    }
    // Вес ведущей (часть 1) — 2 из 4.
    expect(after([0]).meta).toMatchObject({ status: "running" })
    expect(after([0]).meta.sealedK).toBe(11)
    expect(after([0, 2]).meta.status).toBe("running")
    expect(after([1]).meta).toMatchObject({ status: "draining", drainReason: "part_lost" })
  })

  // 2.72 cli.stop
  it("остановка со сроком: части слышат остаток, повтор только сокращает, сводку ждут на срок дольше", () => {
    const run = running()
    run.send({ type: "stop", grace_ms: 30_000 }, 1_000)
    const asked = run.now()
    const drains = () => Object.values(run.state().parts).map((p) => p.commands.filter((c) => c.type === "drain"))
    const drain = (deadline_ms: number, grace_ms: number) => [{ type: "drain", reason: "stop", deadline_ms, grace_ms }]
    expect(drains()).toEqual([drain(33_000, 30_000), drain(33_000, 30_000)])
    run.send({ type: "stop", grace_ms: 60_000 }, 1_000)
    expect(run.state().meta.stoppedAt).toBe(asked)
    expect(drains()).toEqual([drain(33_000, 30_000), drain(33_000, 30_000)])
    // Часть, потерявшая ответ, получает остаток, а не весь срок.
    run.say(0, { type: "poll", again: true }, 1_000)
    expect(drains()[0]).toEqual(drain(31_000, 28_000))
    run.send({ type: "stop", grace_ms: 10_000 })
    expect(drains()).toEqual([drain(13_000, 10_000), drain(13_000, 10_000)])
    run.send({ type: "stop" }, 1_000)
    const hurried = run.now()
    expect(drains()).toEqual([drain(5_000, 2_000), drain(5_000, 2_000)])
    for (const part of [0, 1]) run.say(part, { type: "drained", selfStop: false })
    run.say(1, { type: "teardown_done" })
    expect(run.state().meta).toMatchObject({ status: "submitting", submitDeadline: hurried + STOP_RESULT_MS })
  })

  it("сводок ждут от просьбы остановить, а не от конца teardown", () => {
    const run = running()
    run.send({ type: "stop" }, 1_000)
    const stopped = run.now()
    for (const part of [0, 1]) run.say(part, { type: "drained", selfStop: false }, 1_000)
    run.say(1, { type: "teardown_done" }, 1_000)
    expect(run.state().meta).toMatchObject({ status: "submitting", submitDeadline: stopped + STOP_RESULT_MS })
  })

  it("остановка посреди teardown законченного прогона сокращает его, и сводок ещё есть когда ждать", () => {
    const run = running()
    for (const part of [0, 1]) run.say(part, { type: "drained", selfStop: false }, 1_000)
    expect(run.state().meta.teardownDeadline).toBe(run.now() + 60_000)
    run.state().parts["1"]!.commands = []
    run.send({ type: "stop" }, 5_000)
    const stopped = run.now()
    expect(run.state().meta.teardownDeadline).toBe(stopped + 3_000)
    expect(run.state().parts["1"]!.commands).toMatchObject([{ type: "run_teardown", budget_ms: 3_000 }])
    run.send({ type: "alarm" }, 3_000)
    expect(run.state().meta).toMatchObject({ status: "submitting", submitDeadline: stopped + STOP_RESULT_MS })
  })

  /** Кадр ведущей части (она — часть 1) с её решением или подтверждением. */
  const lead = (seq: number, over: Partial<BucketFrame>, part = 1): PartEvent => {
    const message = frame(part, seq)
    return message.type === "frame" ? { type: "frame", frame: { ...message.frame, ...over } } : message
  }

  it("решение ведущей: команды обеим частям одни и те же, срок — целая секунда от t0 через 2–3 с", () => {
    const order = { cut: "s1", end: "pass", last: false, next: { index: 1, rate_milli: 20_000 } }
    for (const wait of [3_000, 3_001, 3_999]) {
      const run = running()
      const { t0Ms } = run.state().meta
      run.say(1, lead(1, { order }), wait)
      const [first, second] = Object.values(run.state().parts).map((p) => p.commands)
      expect(first).toEqual(second)
      const at = first!.flatMap((command) => ("effective_at_ms" in command ? [command.effective_at_ms] : []))
      expect(first).toEqual([
        { type: "cut_stage", stage_id: "s1", end: "pass", effective_at_ms: at[0] },
        { type: "stage", index: 1, total_rate_milli: 20_000, effective_at_ms: at[0] },
      ])
      const ahead = at[0]! - run.now()
      expect([ahead >= 2_000, ahead < 3_000, (at[0]! - t0Ms!) % 1000]).toEqual([true, true, 0])
    }
  })

  it("решение неведущей части или пришедшее после остановки не исполняется", () => {
    const order = { cut: "s1", end: "fail", cancel_streams: true, last: true }
    const run = running()
    run.say(0, lead(1, { order }, 0))
    run.send({ type: "stop" })
    run.say(1, lead(1, { order }))
    expect(run.state().meta.steps).toBeUndefined()
  })

  it("замеры секунды получает только ведущая, когда их прислали все; потерянный ответ повторяется до подтверждения", () => {
    const run = running()
    const measured = (part: number, seq: number, judged?: number) => {
      const message = frame(part, seq)
      if (message.type !== "frame") throw new Error(message.type)
      const buckets = message.frame.buckets.map((bucket) => ({ ...bucket, evidence: { k: bucket.k, busy: part + 1 } }))
      return lead(seq, { buckets, ...(judged === undefined ? {} : { judged }) }, part)
    }
    const evidence = (part: number) => takeCommands(run.state(), part).filter(({ type }) => type === "evidence")
    const second = (k: number) => ({
      type: "evidence",
      k,
      parts: [{ k, busy: 3 }], // сумма обеих частей
    })
    run.say(0, measured(0, 1))
    expect(evidence(1)).toEqual([])
    run.say(1, measured(1, 1, -1))
    run.say(0, measured(0, 2))
    run.say(1, measured(1, 2, -1))
    // Ответ мог пропасть: пока секунда не подтверждена, она идёт с каждым ответом и всегда раньше следующих.
    expect([evidence(0), evidence(1), evidence(1)]).toEqual([[], [second(0), second(1)], [second(0), second(1)]])
    run.say(0, measured(0, 3))
    run.say(1, measured(1, 3, 0))
    expect(evidence(1)).toEqual([second(1), second(2)])
    // Ведущая закончила: ни остаток, ни новые замеры ей не нужны — непустой ответ она переспрашивала бы без паузы.
    run.say(1, { type: "drained", selfStop: false })
    run.say(0, measured(0, 4))
    run.say(0, measured(0, 5))
    expect([run.state().evidence, evidence(1)]).toEqual([[], []])
    // В истории части и в ходе замеров нет: они нужны одной ведущей.
    expect(JSON.stringify([run.state().parts, run.state().timeline])).not.toContain("evidence")
  })

  /** Замеры машины за секунду, как их шлёт движок. */
  const figures = (part: number, k: number) => {
    const hist = (n: number, from: number) => ({
      n,
      s: n * 1.1 * from,
      lo: from,
      hi: from + n,
      o: from,
      b: Array(n).fill(1),
    })
    return {
      k,
      in_flight: part + 1,
      in_flight_avg: 0.1 * (part + 1),
      ...(part === 0 ? {} : { busy: part }),
      ...(part % 3 === 2 ? { strain: { n: part, cause: "cpu" } } : {}),
      totals: [part, 1, 0.1],
      stages: {
        s1: {
          begin_ms: 10 - (part % 5),
          steps: {
            [String(part % 4)]: {
              r: 3,
              f: 1,
              s: [{ h: hist(3, 100 + part) }, {}, {}, {}, {}, {}, {}],
              i: hist(2, 90 - part),
              c: [2, 1],
            },
            "-1": { r: 1, w: { h: hist(1, 50), m: 1 }, fw: hist(1, 7) },
          },
          planned: 4,
          started: 4,
          win: hist(4, 100 + part * 2),
          post: true,
          sent: 4,
          answered: 3,
          any_answer: true,
          ...(part === 5 ? { invalid: true, lateness_ms: 12.5 } : {}),
          cpu: 10.5 + part,
          ports: 1,
          scopes: [
            {},
            {
              r: 2,
              f: 1,
              k: [{ n: 2, s: 0.3, lo: 0.1, hi: 0.2 + part, l: part, at: 100 - part, h: hist(2, 3) }, { m: 1 }],
            },
          ],
        },
        ...(part === 1 ? { s2: { begin_ms: 7, planned: 1 } } : {}),
      },
    }
  }
  const measuredFrame = (part: number, k: number, over: Partial<BucketFrame> = {}): PartEvent => ({
    type: "frame",
    frame: {
      schema: "capacitylab.bucket/1",
      part,
      seq: k + 1,
      watermark: k,
      health: { cpu_pct: 1, rss_mb: 1, sched_p99_ms: 0 },
      buckets: [{ k, stage_id: "s1", sent: 4, failed: 1, evidence: figures(part, k) }],
      ...over,
    },
  })
  const sums = (run: ReturnType<typeof running>) =>
    takeCommands(run.state(), 1).flatMap((command) => (command.type === "evidence" ? [command] : []))

  it("50 частей: ведущей приходит одна сумма, гистограммы сложены, каждая часть вошла один раз", () => {
    const run = running(50)
    const starts = Array.from({ length: 50 }, (_, part) => part)
    for (const k of [0, 1])
      for (const part of starts) {
        run.say(part, measuredFrame(part, k), 5)
        run.say(part, measuredFrame(part, k)) // повтор после потерянного ответа
      }
    const got = sums(run)
    expect(got.map(({ k, parts }) => [k, parts.length])).toEqual([
      [0, 1],
      [1, 1],
    ])
    const [sum] = got[0]!.parts as [any]
    expect(sum).not.toHaveProperty("missing")
    expect(sum).toMatchObject({ k: 0, in_flight: 1275, busy: 1225, strain: { n: 47, cause: "cpu" } })
    expect(sum.stages.s1).toMatchObject({ begin_ms: 6, planned: 200, sent: 200, invalid: true, cpu: 59.5, ports: 50 })
    expect(sum.stages.s1.win.b.reduce((n: number, x: number) => n + x, 0)).toBe(200)
    expect(sum.stages.s1.win.n).toBe(200)
    expect(sum.stages.s1.steps["-1"].w.m).toBe(50)
    expect(sum.stages.s1.scopes[1].k[0]).toMatchObject({ n: 100, lo: 0.1, hi: 49.2, l: 0, at: 100 })
    expect(run.state().timeline.map(({ sent }) => sent)).toEqual([200, 200])
    // Состояние не растёт с числом частей: замеры каждой не хранятся.
    expect(JSON.stringify(run.state().open).length).toBeLessThan(10)
  })

  it("отставшую на 3 с часть ждут секунду: решение не позже двух, в сумме названо, скольких не хватает", () => {
    const run = running(3)
    const t0 = run.state().meta.t0Ms!
    run.send({ type: "alarm" }, t0 - run.now()) // время дошло до начала нагрузки
    const closedAt = new Map<number, number>()
    for (let tick = 0; tick < 100; tick++) {
      const at = t0 + tick * 100
      const wait = at - run.now()
      if (wait > 0) run.send({ type: "part", part: 1, message: { type: "poll", again: false } }, wait)
      for (const part of [0, 1, 2]) {
        // Кадр секунды k уходит через 100 мс после неё, у части 2 — ещё через 3 с.
        const k = (tick * 100 - 100 - (part === 2 ? 3_000 : 0)) / 1000 - 1
        if (Number.isInteger(k) && k >= 0) run.say(part, measuredFrame(part, k))
      }
      for (const { k } of run.state().evidence) if (!closedAt.has(k)) closedAt.set(k, run.now())
    }
    expect(closedAt.size).toBeGreaterThanOrEqual(8)
    for (const [k, at] of closedAt) expect(at - (t0 + (k + 1) * 1000)).toBeLessThanOrEqual(1_100)
    expect(sums(run).map(({ parts }) => (parts[0] as any).missing)).toEqual(Array(closedAt.size).fill(1))
    // Опоздавшее в ход не вошло, но в счёте самой части оно есть.
    expect(run.state().meta.counts).toMatchObject({ framesLate: 6, framesDropped: 0, gapsTotal: closedAt.size })
    expect(partialsOf(run.state()).get(2)?.requests).toBe(24)
  })

  it("больше восьми частей опрашивают раз в 500 мс", () => {
    const start = (parts: number) => {
      const run = running(parts)
      run.say(0, { type: "poll", again: true })
      return run.state().parts["0"]!.commands.find(({ type }) => type === "start")
    }
    expect(start(8)).not.toHaveProperty("poll_ms")
    expect(start(9)).toMatchObject({ poll_ms: 500 })
  })

  it("ступень обычной лестницы закрывается в ходе счётом всех частей, без вердикта", () => {
    const run = running()
    for (const [i, stage_id] of ["a", "a", "b"].entries())
      for (const part of [0, 1]) {
        const buckets = [{ k: i, stage_id, sent: 10, failed: 1, latency_hist: { scale: 4, offset: 10, counts: [9] } }]
        run.say(part, lead(i + 1, { buckets }, part))
      }
    expect(liveStateOf(run.state()).stages).toMatchObject([
      { id: "a", start_s: 0, duration_s: 2, rps: 20, requests: 40, failed: 4, end: "done" },
    ])
    expect(liveStateOf(run.state()).stages[0]!.verdict).toBeUndefined()
  })

  it("вердикт ступени хода — от ведущей части", () => {
    const run = running()
    const stage = { id: "s1", start_s: 0, duration_s: 20, rps: 10, requests: 200, failed: 0, p95_ms: 20, end: "pass" }
    run.say(1, lead(1, { stages: [stage] }))
    run.say(0, lead(1, { stages: [{ ...stage, id: "s2" }] }, 0))
    expect(liveStateOf(run.state()).stages).toEqual([stage])
  })

  it("провалы медиа частей складываются в живых провалах", () => {
    const run = running()
    run.say(0, frame(0, 1, { ice: 2 }))
    run.say(1, frame(1, 1, { ice: 1, token: 1 }))
    expect(liveStateOf(run.state()).failures).toEqual({ operations: [], media_failed: { ice: 3, token: 1 } })
  })

  it("все машины замолчали: из любого состояния будильник сам доводит прогон до закрытия", () => {
    let seed = 7
    const random = (n: number) => {
      // mulberry32: у линейного генератора соседние числа связаны, и часть состояний не встречается вовсе.
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * n)
    }
    const reached = new Set<string>()
    for (let round = 0; round < 3_000; round++) {
      const parts = 1 + random(3)
      let state = fresh(parts)
      let now = T
      let asked: number | undefined
      let closed = false
      const seqs = Array.from({ length: parts }, () => 0)
      const send = (event: CoordinatorEvent) => {
        const result = step(state, event, now)
        state = result.state
        for (const effect of result.effects) if (effect.type === "ask_start") asked = effect.t0
        closed ||= closing(result.effects)
      }
      for (let i = random(40); i > 0 && !closed; i--) {
        now += random(4_000)
        const part = random(parts)
        const events: Array<() => CoordinatorEvent | undefined> = [
          () => ({ type: "part", part, message: { type: "sync", clientSendMs: 0 } }),
          () => ({ type: "part", part, message: { type: "sync", clientSendMs: 0 } }),
          () => ({ type: "part", part, message: { type: "setup_done", ok: true, outputs: {} } }),
          () => (asked === undefined ? undefined : { type: "started", t0: asked, spec: runSpec }),
          () => (asked === undefined ? undefined : { type: "not_started", t0: asked, refused: random(8) === 0 }),
          () => ({ type: "part", part, message: frame(part, ++seqs[part]!) }),
          () => ({ type: "part", part, message: { type: "poll", again: random(2) === 0 } }),
          () => ({ type: "part", part, message: { type: "drained", selfStop: random(4) === 0 } }),
          () => ({ type: "part", part, message: { type: "teardown_done" } }),
          () => (state.meta.status === "starting" ? undefined : { type: "submitted", part }),
          () => (random(6) === 0 ? { type: "stop" } : undefined),
          () => ({ type: "alarm" }),
        ]
        const event = events[random(events.length)]!()
        if (event !== undefined) send(event)
      }
      reached.add(closed ? "closed" : state.meta.status)
      for (let ticks = 0; !closed; ticks++) {
        const due = nextAlarm(state)
        if (due === undefined) {
          // Единственное состояние без срока: лидер выполняет setup.
          expect([state.meta.status, state.meta.setupStartedAt !== undefined, state.meta.setupDone]).toEqual([
            "starting",
            true,
            undefined,
          ])
          break
        }
        expect(ticks, JSON.stringify(state.meta)).toBeLessThan(8)
        now = Math.max(now, due)
        send({ type: "alarm" })
      }
      // Закрытие могло упасть: пока состояние не стёрто, срок повтора есть.
      if (closed) expect(nextAlarm(state)).toBeGreaterThan(now)
    }
    expect([...reached].sort()).toEqual(["closed", "draining", "running", "starting", "submitting"])
  })
})
