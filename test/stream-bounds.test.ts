import { LoadPlan } from "../shared/load-plan"
import { describe, expect, it } from "vitest"
import { admit, creditsPerMinute, partPrice } from "../src/rules"

/** A structured streaming workflow: one chat stream step visited maxVisits times, timeout timeoutMs. */
function structuredStreamPlan(maxVisits: number, timeoutMs: number): LoadPlan {
  const request = {
    stepId: "main_chat_1",
    operationId: "chat",
    maxExecutions: maxVisits,
    timeoutMilliseconds: timeoutMs,
    stream: "sse",
    parameters: [],
    replacements: [],
    successCriteria: [{ kind: "simple", left: "$statusCode", op: "==", right: 200 }],
    outputs: {},
  }
  const controls = {
    maxVisits,
    schedule: { kind: "sequence" },
    repetition: { kind: "once" },
    beforeSeconds: 0,
    afterSeconds: 0,
    onSuccess: [],
    onFailure: [],
  }
  return {
    schema: "capacitylab.load-plan/1",
    compilerVersion: "test",
    loadPlanDigest: "digest-stream",
    targets: { target: "https://api.example.com" },
    operations: [
      {
        id: "chat",
        method: "POST",
        path: "/chat",
        headers: { "content-type": "application/json" },
        body: { kind: "json", value: { stream: true } },
        expectedStatuses: [200],
        responseChecks: [],
        businessRefusals: [],
      },
    ],
    requiredSecretEnv: [],
    secrets: [],
    correlation: {
      profile: "capacitylab_target_telemetry",
      traceContext: "w3c",
      loadRunIdHeader: "x-capacitylab-load-run-id",
    },
    workflows: [
      {
        id: "main",
        deploymentId: "target",
        operationId: "chat",
        program: {
          id: "main",
          name: "main",
          steps: [request],
          program: {
            entry: "main",
            workflows: {
              main: {
                inputs: {},
                inputSchema: { type: "object", properties: {} },
                outputs: {},
                steps: [{ kind: "request", request, successCriteria: [], controls }],
              },
            },
            limits: {
              maxRequests: 1000,
              maxTransitions: 12,
              maxDepth: 16,
              maxConcurrency: 8,
              maxDurationSeconds: 300,
              maxValueBytes: 65536,
              maxDataBytes: 1048576,
            },
          },
        },
        role: "load",
        arrivals: { kind: "open" },
        phases: [
          {
            id: "s1",
            startsAfterSeconds: 0,
            durationSeconds: 60,
            startRateMilli: 1000,
            rateMilli: 1000,
          },
        ],
        maxInFlight: 10,
        drainSeconds: 10,
      },
    ],
  } as unknown as LoadPlan
}

const key = { maxRps: 100, maxDurationS: 10800, allowedHosts: ["api.example.com"] }
const hard = { maxRps: 1000, maxDurationS: 10800 }

describe("structured streaming bounds admission and price", () => {
  it("accounts for maxVisits × timeout in drain, price and in-flight sessions", () => {
    // 4 visits × 30 s = 120 s held, not one linear 30 s chat.
    const admitted = admit({ spec: structuredStreamPlan(4, 30_000), region: "fra" }, key, hard)
    expect(admitted.drainS).toBe(120)
    expect(admitted.engine.sessions).toBeGreaterThanOrEqual(120)
    expect(partPrice(admitted, creditsPerMinute(admitted))).toBeGreaterThanOrEqual(3)
  })

  it("refuses default unbounded-looking loops before charging; tightening limits admits them", () => {
    let code: string | undefined
    try {
      admit({ spec: structuredStreamPlan(100, 300_000), region: "fra" }, key, hard)
    } catch (error) {
      code = (error as { code?: string }).code
    }
    expect(["drain_over_limit", "sessions_over_limit", "duration_over_limit"]).toContain(code)
    // 2 visits × 20 s = 40 s held: admitted.
    expect(admit({ spec: structuredStreamPlan(2, 20_000), region: "fra" }, key, hard).drainS).toBe(40)
  })
})
