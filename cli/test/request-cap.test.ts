// Потолок запросов: из `requestCap` в план и отказы.
import { afterEach, expect, test } from "bun:test"
import { flowPlan, flowRefusal, removeFlowFolders } from "./flow-folder.js"
import { throttleLines } from "../../shared/analysis/run-notes.js"

afterEach(removeFlowFolders)

const folder = (requestCap: unknown) => ({ load: { requestCap } })
const refusal = (requestCap: unknown) => {
  try {
    const text = flowRefusal(folder(requestCap))
    if (text !== "accepted") return text
    flowPlan(folder(requestCap))
    return "accepted"
  } catch (error) {
    return String(error)
  }
}

test("доходит до плана", () => {
  const built = flowPlan(
    folder([{ rps: 500 }, { rps: 50, host: "api.example.com", queue: 10 }, { stages: ["=100:5m", "200:1m"] }]),
  )
  expect(built.requires).toContain("load-model.request-rate-cap")
  expect(built.requestCaps).toEqual([
    {
      scope: { kind: "run" },
      phases: [{ id: "cap_1", startsAfterSeconds: 0, durationSeconds: 1, startRateMilli: 500_000, rateMilli: 500_000 }],
    },
    {
      scope: { kind: "host", id: "api.example.com" },
      phases: [{ id: "cap_1", startsAfterSeconds: 0, durationSeconds: 1, startRateMilli: 50_000, rateMilli: 50_000 }],
      queue: 10,
    },
    {
      scope: { kind: "run" },
      phases: [
        { id: "cap_1", startsAfterSeconds: 0, durationSeconds: 300, startRateMilli: 100_000, rateMilli: 100_000 },
        { id: "cap_2", startsAfterSeconds: 300, durationSeconds: 60, startRateMilli: 100_000, rateMilli: 200_000 },
      ],
    },
  ])
})

test("отказы", () => {
  expect(refusal([{ rps: 5, stages: ["5:1m"] }])).toContain("either `rps` or `stages`")
  expect(refusal([{ rps: 0 }])).toContain("requestCap")
  expect(refusal([{ rps: 5, host: "a.example.com", workflow: "buy" }])).toContain("one `host`, one `workflow`")
  expect(refusal([{ rps: 5, host: "https://a.example.com" }])).toContain("without a scheme")
  expect(refusal([{ stages: ["=100:5m", "=0:1m"] }])).toContain("above 0 all the time")
  expect(refusal([{ rps: 5, workflow: "nope" }])).toContain('no workflow "nope"')
  expect(refusal([{ rps: 5, queue: 0 }])).toContain("queue")
})

test("строка отчёта", () => {
  const row = { scope: "run", waited: 5, throttled: 0, wait_ms: { med: 1, p95: 2, p99: 3 }, queue_max: 2 }
  expect(throttleLines({ requests: 1000, throttle: [row] })).toEqual(["run  the cap did not hold the load back"])
  expect(throttleLines({ requests: 1000, throttle: [{ ...row, waited: 400, throttled: 7 }] })[0]).toBe(
    "run  the cap held the load back: 400 requests waited (40%), 1 ms in the middle and 2 ms at p95, up to 2 at once, 7 not sent: the queue was full",
  )
})
