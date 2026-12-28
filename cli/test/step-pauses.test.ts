// Паузы: распределения, значение, шаг-пауза, множитель прогона и отказы `check`.
import { afterEach, describe, expect, test } from "bun:test"
import { Result } from "effect"
import { compileExecutionSpec } from "../spec.js"
import { parsePause, parsePauseFactor, pauseNotes } from "../pause.js"
import { workflowPauseSecondsOf } from "../../shared/engine-load.js"
import {
  flowFolder,
  flowNodes,
  flowPlan,
  flowRefusal,
  removeFlowFolders,
  request,
  type FlowParts,
} from "./flow-folder.js"

afterEach(removeFlowFolders)

const LOAD = "x-capacitylab-load"
const paused = (before: unknown) => request("a", { "x-capacitylab-client": { pause: { before } } })
const wait = (pause: unknown, extra = {}) => ({ stepId: "queue", [LOAD]: { pause }, ...extra })
const retry = request("enter", { outputs: { retry: "$response.body#/retry" } })
const asked = { value: "$steps.enter.outputs.retry", unit: "s", default: "5s", max: "2m" }

describe("паузы", () => {
  test("формы и границы", () => {
    const shape = (raw: unknown) => Result.getOrThrow(parsePause(raw))
    expect(shape("1s-5s")).toEqual({ minMs: 1000, maxMs: 5000 })
    expect(shape({ exponential: { mean: "5s" }, max: "60s" })).toEqual({
      minMs: 0,
      maxMs: 60_000,
      shape: { kind: "exponential", a: 5000 },
    })
    expect(shape({ normal: { mean: "5s", stddev: "20%" }, min: "1s", max: "9s" }).shape).toEqual({
      kind: "normal",
      a: 5000,
      b: 1000,
    })
    expect(shape({ lognormal: { median: "4s", p95: "20s" }, max: "60s", force: true }).shape).toEqual({
      kind: "lognormal",
      a: 4000,
      b: 20_000,
      force: true,
    })
    for (const [raw, message] of [
      [{ exponential: { mean: "5s" } }, "needs `max`"],
      [{ exponential: { mean: "5s" }, max: "4s" }, "above `max`"],
      [{ lognormal: { median: "5s", p95: "5s" }, max: "1m" }, "above the median"],
      [{ exponential: { mean: "5s" }, max: "11m" }, "at most 10m"],
      [{ value: "5", unit: "s", max: "1m" }, "one expression"],
      [{ value: "$inputs.x", max: "1m" }, "`unit`"],
      [{ value: "$inputs.x", unit: "s", max: "1m", mean: "1s" }, "no field"],
      ["5", "must be"],
    ] as const)
      expect(Result.getOrThrow(Result.flip(parsePause(raw)))).toContain(message)
    expect(Result.getOrThrow(parsePauseFactor("off"))).toBe(0)
    expect(Result.isFailure(parsePauseFactor("x11"))).toBe(true)
  })

  test("шаг-пауза ждёт значение соседа и входит в расчёт", () => {
    const parts: FlowParts = { steps: [retry, wait(asked), request("home")] }
    const node = flowNodes(parts)?.[1]
    expect(node).toMatchObject({
      kind: "wait",
      pause: {
        minMs: 0,
        maxMs: 120_000,
        shape: { kind: "value", from: "$steps.enter.outputs.retry", unit: "s", defaultMs: 5000 },
      },
      controls: { schedule: { steps: ["enter"] } },
    })
    const plan = flowPlan(parts)
    expect(plan.requires).toEqual(["flow.pause-from-value"])
    expect(workflowPauseSecondsOf(plan.workflows[0]!)).toBe(120)
  })

  test("think и пометка о настоящем среднем", () => {
    const parts: FlowParts = {
      load: { model: { kind: "closed", users: 2, maxRate: 2, think: { exponential: { mean: "10s" }, max: "20s" } } },
    }
    expect(flowPlanClosed(parts).workflows[0]!.arrivals).toMatchObject({
      thinkMinMs: 0,
      thinkMaxMs: 20_000,
      thinkShape: { kind: "exponential", a: 10_000 },
    })
    expect(pauseNotes(Result.getOrThrow(flowFolder(parts)).workload)).toEqual([
      "model.think: exponential pauses of mean 10s, cut at 20s, average 8.6s",
    ])
  })

  test("множитель меняет паузы, но не force и не pace", () => {
    const parts: FlowParts = {
      steps: [
        paused({ lognormal: { median: "4s", p95: "20s" }, max: "60s" }),
        request("b", { "x-capacitylab-client": { pause: { after: { uniform: "2s", force: true } } } }),
        wait("4s"),
        { stepId: "loop", [LOAD]: { repeat: 2, pace: "3s", steps: [request("c")] } },
      ],
    }
    const plan = (pauseFactor?: number) =>
      Result.getOrThrow(
        compileExecutionSpec(Result.getOrThrow(flowFolder(parts)), {
          targets: { shop: "https://shop.example.com" },
          rps: 2,
          durationSeconds: 60,
          ...(pauseFactor === undefined ? {} : { pauseFactor }),
        }),
      ).plan
    const nodes = (value: ReturnType<typeof plan>) => value.workflows[0]!.program.program!.workflows["buy"]!.steps
    const half = plan(0.5)
    expect(half.pauseFactor).toBe(0.5)
    expect(half.requires).toContain("load-model.pause-factor")
    const [a, b, queue, loop] = nodes(half)
    if (a?.kind !== "request" || b?.kind !== "request") throw new Error("не запрос")
    expect(a.request.client?.pause).toEqual({
      beforeMinMs: 0,
      beforeMaxMs: 30_000,
      beforeShape: { kind: "lognormal", a: 2000, b: 10_000 },
    })
    expect(b.request.client?.pause).toEqual({ afterMinMs: 2000, afterMaxMs: 2000 })
    expect(queue).toMatchObject({ pause: { minMs: 2000, maxMs: 2000 } })
    expect(loop?.controls.repetition).toMatchObject({ paceMinMs: 3000 })
    expect(JSON.stringify(plan())).not.toContain("force")
    expect(plan().pauseFactor).toBeUndefined()
    expect(nodes(plan(0))[0]).toMatchObject({ request: { client: { pause: { beforeMinMs: 0, beforeMaxMs: 0 } } } })
  })

  test("отказы", () => {
    const refusal = (...steps: Parameters<typeof request>[1][]) => flowRefusal({ steps: steps as never })
    expect(refusal(paused({ exponential: { mean: "5s" } }))).toContain("steps/0/x-capacitylab-client/pause/before")
    expect(refusal(wait({ normal: { mean: "5s" }, max: "9s" }))).toContain("steps/0/x-capacitylab-load/pause")
    expect(refusal(request("a", { [LOAD]: { pause: "1s" } }))).toContain("a step of its own")
    expect(refusal(wait("1s", { timeout: 5 }), request("a"))).toContain("A pause has no `timeout`")
    expect(refusal(wait({ ...asked, value: "$steps.nope.outputs.x" }), request("a"))).toContain("nope")
    expect(refusal(wait({ value: "$inputs.nope", unit: "s", max: "1s" }), request("a"))).toContain("nope")
  })
})

const flowPlanClosed = (parts: FlowParts) =>
  Result.getOrThrow(
    compileExecutionSpec(Result.getOrThrow(flowFolder(parts)), {
      targets: { shop: "https://shop.example.com" },
      durationSeconds: 60,
    }),
  ).plan
