// Управление нагрузкой на ходу: какой план это позволяет, до какого предела, и что говорит гейт.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { comparabilityColumnsOf } from "../../shared/analysis/comparability.js"
import type { Summary } from "../../shared/analysis/summary.js"
import { liveControlOf } from "../../shared/live-control.js"
import { parseOver } from "../commands/control.js"
import { evaluateGate } from "../gate.js"
import { parseStages } from "../schedule-forms.js"
import { compileExecutionSpec } from "../spec.js"
import { flowFolder, removeFlowFolders } from "./flow-folder.js"

afterAll(removeFlowFolders)
const plan = (run: Omit<Parameters<typeof compileExecutionSpec>[1], "target">, load: object = {}) =>
  Result.getOrThrow(
    Result.mapError(
      compileExecutionSpec(Result.getOrThrow(flowFolder({ load: { ...load } })), {
        target: "https://shop.example.com",
        ...run,
      }),
      (failure) => new Error(JSON.stringify(failure)),
    ),
  ).plan

const people = { model: { kind: "closed", users: 1, maxRate: 1, think: "1s" } }

test("предел управления — пик плана; у закрытой модели — людей", () => {
  expect(liveControlOf(plan({ stages: Result.getOrThrow(parseStages("20:5m,80:10m")) }), true)).toEqual({ peak: 80 })
  expect(liveControlOf(plan({ users: 30, maxRate: 10, durationSeconds: 300 }, people), true)).toEqual({
    peak: 30,
    closed: true,
  })
  expect(liveControlOf(plan({ rps: 20, durationSeconds: 300 }), false)).toEqual({
    refused: "its generator does not take commands",
  })
})

test("срок рампы", () => {
  expect(["30s", "2m", "1h", "24h", "25h", "1.5s", "30"].map(parseOver)).toEqual([
    30,
    120,
    3600,
    86_400,
    undefined,
    undefined,
    undefined,
  ])
})

test("пороги такого прогона не судят, базой он не бывает, а остановка по SLO действует", () => {
  const summary = {
    schema: "capacitylab.summary/2",
    requests: 1000,
    business_operations: 1000,
    failed_rate: 0.5,
    unsent_dispatch: 0,
    unsent_slot: 0,
    duration_s: 60,
    stages: [],
    control: [
      { at_s: 5, command: "rate", rate: 50 },
      { at_s: 20, command: "pause" },
    ],
  } as unknown as Summary
  const gate = evaluateGate(summary)
  expect(gate.ending.reason).toBe("not_measured")
  expect(gate.failures).toEqual([
    "The load was changed while it ran: rate 50 at 5 s, pause at 20 s: its limits are shown, not judged",
  ])
  expect(comparabilityColumnsOf(summary).sloStopped).toBe(true)
  const stopped = { ...summary, slo_stop: { at_s: 30, breached: ["p95<500"] } } as unknown as Summary
  expect(evaluateGate(stopped).ending.reason).toBe("gate_failed")
})
