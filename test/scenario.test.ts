import { describe, expect, it } from "vitest"
import corpus from "../generator/engine/testdata/golden/workflows.json"
import { scenarioGraphOf, stepsOf, type ProgramSkeleton, type ScenarioPlan } from "../shared/views/scenario"

// scenario-funnel, задача 1: модель графа сценария.

const controls = (extra: Record<string, unknown> = {}) => ({
  maxVisits: 100,
  schedule: { kind: "sequence" },
  repetition: { kind: "once" },
  beforeSeconds: 0,
  afterSeconds: 0,
  onSuccess: [],
  onFailure: [],
  ...extra,
})
const request = (stepId: string, extra: Record<string, unknown> = {}) => ({
  kind: "request",
  request: { stepId, operationId: `op_${stepId}` },
  successCriteria: [],
  controls: controls(extra),
})
const structured = (name: string, workflows: Record<string, unknown[]>, entry = Object.keys(workflows)[0]!) =>
  ({
    id: entry,
    name,
    program: {
      entry,
      workflows: Object.fromEntries(Object.entries(workflows).map(([id, steps]) => [id, { steps }])),
      limits: { maxRequests: 10_000 },
    },
  }) as ProgramSkeleton
const simple = (name: string, ...steps: string[]) => ({
  id: "w",
  name,
  steps: steps.map((s) => ({ stepId: s, operationId: `op_${s}` })),
})
const workflow = (id: string, rate: number, program: ProgramSkeleton, role: "load" | "background" = "load") => ({
  id,
  role,
  arrivals: { kind: "open" },
  phases: [{ startRateMilli: 0, rateMilli: rate * 1000 }],
  program,
})
const plan = (...workflows: ScenarioPlan["workflows"]): ScenarioPlan => ({ workflows })

describe("scenarioGraphOf", () => {
  it("линейный workflow: каждый шаг раз за итерацию, частота шага = частоте итераций", () => {
    const graph = scenarioGraphOf(plan(workflow("browse", 10, simple("Browse", "home", "search"))))
    expect(graph.rate).toBe(10)
    expect(graph.workflows[0]).toMatchObject({ name: "Browse", share: 1, rate: 10 })
    expect(graph.workflows[0]!.steps.map((s) => [s.operation, s.rate])).toEqual([
      ["op_home", { min: 10, max: 10 }],
      ["op_search", { min: 10, max: 10 }],
    ])
    expect(graph.actual).toBe(false)
  })

  it("смесь 70/30 и фоновый workflow отдельно; общая операция складывается", () => {
    const graph = scenarioGraphOf(
      plan(
        workflow("a", 7, simple("A", "home", "cart")),
        workflow("b", 3, simple("B", "home")),
        workflow("bg", 1, simple("Bg", "ping"), "background"),
      ),
    )
    expect(graph.rate).toBe(10)
    expect(graph.workflows.map((w) => [w.id, w.share, w.background])).toEqual([
      ["a", 0.7, false],
      ["b", 0.3, false],
      ["bg", 0, true],
    ])
    const home = graph.operations.find((o) => o.operation === "op_home")!
    expect(home.rate).toEqual({ min: 10, max: 10 })
    expect(home.share).toBeCloseTo(10 / 18)
  })

  it("развилка goto вперёд: шаги после неё — неизвестная доля", () => {
    const graph = scenarioGraphOf(
      plan(
        workflow(
          "w",
          10,
          structured("W", {
            w: [
              request("login", {
                onSuccess: [
                  {
                    kind: "goto",
                    name: "skip",
                    target: { kind: "step", stepId: "pay" },
                    criteria: [{ left: "$statusCode", op: "==", right: 204 }],
                  },
                ],
              }),
              request("cart"),
              request("pay"),
            ],
          }),
        ),
      ),
    )
    const [login, cart, pay] = graph.workflows[0]!.steps
    expect(login!.rate).toEqual({ min: 10, max: 10 })
    expect(cart).toMatchObject({ note: "branch", rate: { min: 0, max: 10, unknown: true } })
    expect(pay!.rate.unknown).toBe(true)
  })

  it("foreach, retry и возврат goto: верхняя граница", () => {
    const steps = stepsOf(
      structured("W", {
        w: [
          request("list", { repetition: { kind: "foreach", from: "$x", input: "item", maxItems: 5 } }),
          request("pay", {
            onFailure: [{ kind: "retry", name: "again", target: { kind: "self" }, retryLimit: 3, criteria: [] }],
          }),
          request("poll", {
            maxVisits: 20,
            onSuccess: [{ kind: "goto", name: "wait", target: { kind: "step", stepId: "poll" }, criteria: [] }],
          }),
        ],
      }),
    )
    expect(steps.map((s) => [s.stepId, s.visits.max, s.note])).toEqual([
      ["list", 5, "foreach"],
      ["pay", 4, "retry"],
      ["poll", 20, "retry"],
    ])
  })

  it("вызов workflow раскрывается на месте с пометкой", () => {
    const steps = stepsOf(
      structured("Checkout", {
        checkout: [{ kind: "call", stepId: "auth", workflowId: "login", controls: controls() }, request("pay")],
        login: [request("signin")],
      }),
    )
    expect(steps.map((s) => [s.stepId, s.via])).toEqual([
      ["signin", "login"],
      ["pay", undefined],
    ])
  })

  it("с фактом smoke: доля развилки из сводки, верхняя граница — средним", () => {
    const graph = scenarioGraphOf(
      plan(
        workflow(
          "w",
          10,
          structured("W", {
            w: [
              request("login", {
                onSuccess: [{ kind: "end", name: "done", criteria: [{ left: "$statusCode", op: "==", right: 204 }] }],
              }),
              request("pay", {
                onFailure: [{ kind: "retry", name: "again", target: { kind: "self" }, retryLimit: 3, criteria: [] }],
              }),
            ],
          }),
        ),
      ),
      {
        workflows: [{ workflow: "w", iterations: 10 }],
        operations: [
          { operation: "op_login", requests: 10 },
          { operation: "op_pay", requests: 6 },
        ],
      },
    )
    expect(graph.actual).toBe(true)
    const [login, pay] = graph.workflows[0]!.steps
    expect(login!.rate).toEqual({ min: 10, max: 10 })
    expect(pay!.rate).toEqual({ min: 6, max: 6 })
    expect(pay!.note).toBeUndefined()
  })

  it("сверка с компилятором: шаги графа — те же операции, верхняя граница не выше maxExecutions", () => {
    for (const c of (
      corpus as { cases: Array<{ name: string; plan: { workflows: Array<{ program: Record<string, unknown> }> } }> }
    ).cases) {
      for (const w of c.plan.workflows) {
        if (w.program.program === undefined) continue
        const compiled = w.program.steps as Array<{ operationId: string; maxExecutions: number }>
        const graph = stepsOf(w.program)
        expect(new Set(graph.map((s) => s.operation)), c.name).toEqual(new Set(compiled.map((s) => s.operationId)))
        for (const step of graph) {
          const bound = compiled
            .filter((s) => s.operationId === step.operation)
            .reduce((sum, s) => sum + s.maxExecutions, 0)
          expect(step.visits.max, `${c.name}/${step.stepId}`).toBeLessThanOrEqual(bound)
        }
      }
    }
  })
})

describe("skeletonOf", () => {
  it("скелет даёт тот же граф и не несёт выражений, параметров и подстановок", async () => {
    const { scenarioPlanOf } = await import("../shared/views/scenario")
    for (const c of (
      corpus as { cases: Array<{ name: string; plan: ScenarioPlan & { workflows: Array<{ program: unknown }> } }> }
    ).cases) {
      const plan = {
        workflows: c.plan.workflows.map((w) => ({
          ...w,
          arrivals: { kind: "open" },
          phases: [{ startRateMilli: 1000, rateMilli: 1000 }],
        })),
      } as ScenarioPlan
      const skeleton = scenarioPlanOf(plan)
      expect(scenarioGraphOf(skeleton), c.name).toEqual(scenarioGraphOf(plan))
      const text = JSON.stringify(skeleton)
      expect(text, c.name).not.toContain("$statusCode")
      expect(text, c.name).not.toContain("$response")
      expect(text, c.name).not.toContain("replacements")
      expect(text, c.name).not.toContain("parameters")
    }
  })
})
