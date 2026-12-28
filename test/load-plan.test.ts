// POST /runs принимает только план capacitylab.load-plan/1 (задача 13b own-generator): Worker проверяет сам план,
// машина движка получает его же (задача 22).
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { LoadPlan } from "../shared/load-plan"
import { admit } from "../src/rules"
import { call, fakeLauncher, issueKey, runRow, spec, startRun } from "./helpers"

type WirePlan = typeof LoadPlan.Encoded
const STATUS_OK = [{ left: "$statusCode", op: "==" as const, right: 200 }] as const
const plan = (over: Partial<WirePlan> = {}): WirePlan => ({
  schema: "capacitylab.load-plan/1",
  compilerVersion: "test-1",
  loadPlanDigest: "digest-cart-v1",
  targets: { target: "https://shop.example.com" },
  operations: [
    {
      id: "op_cart",
      method: "GET",
      path: "/api/cart",
      headers: { "x-test": "hv-plan-secret" },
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
      id: "browse",
      deploymentId: "target",
      operationId: "op_cart",
      program: {
        id: "browse",
        name: "Browse cart",
        steps: [{ stepId: "step1", operationId: "op_cart", successCriteria: STATUS_OK }],
      },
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
  ...over,
})

describe("план нагрузки на POST /runs", () => {
  it("план принимается, машина получает план, цена — как у того же прогона из тестовой заготовки", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const started = await startRun(fake, key, "plan-1", { spec: plan(), region: "fra" })
    expect(started.status).toBe(202)
    const job = await call(fake, "GET", `/runs/${started.body.id}/job`, { token: fake.state.started[0]!.runToken })
    expect(job.status).toBe(200)
    expect(job.body.spec).toBeUndefined()
    expect(job.body.plan).toMatchObject({
      schema: "capacitylab.load-plan/1",
      workflows: [{ id: "browse", maxInFlight: 40 }],
    })

    // Тот же прогон из тестовой заготовки (тесты переводят её в план): 20 it/s, 30 s — та же цена.
    const second = await issueKey(fake)
    const old = await startRun(fake, second.key, "spec-1", spec({ rps: 20, duration_s: 30, maxVUs: 40 }))
    expect(old.status).toBe(202)
    expect(started.body.price).toBe(old.body.price)
  })

  it("runs.spec хранит расписание плана: фазы без программ, заголовков и тел", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const started = await startRun(fake, key, "plan-schedule", { spec: plan(), region: "fra" })
    expect(started.status).toBe(202)
    const row = await runRow(started.body.id)
    const stored = JSON.parse(row!.spec) as { schedule: unknown; operations?: unknown }
    expect(stored.schedule).toEqual([
      {
        id: "browse",
        role: "load",
        phases: [{ startsAfterSeconds: 0, durationSeconds: 30, startRateMilli: 20_000, rateMilli: 20_000 }],
      },
    ])
    // Программа плана в spec не попадает; операции — id, имя, workflow, метод и путь (ручки хода, live-series), без заголовков и тел.
    expect(JSON.stringify(stored.schedule)).not.toContain("op_cart")
    expect((stored as { operations?: unknown }).operations).toEqual([
      { id: "op_cart", name: "op_cart", workflow: "browse", method: "GET", path: "/api/cart" },
    ])
    expect(row!.spec).not.toContain("hv-plan-secret")
    // Скелет графа (scenario-funnel) несёт id шагов и операций, но не параметры, тела и выражения; вне его шагов нет.
    const { graph, ...rest } = stored as { graph?: unknown }
    expect(JSON.stringify(rest)).not.toContain("step1")
    expect(JSON.stringify(graph)).toContain("step1")
    expect(JSON.stringify(graph)).not.toContain("parameters")
  })

  it("план с неизвестным видом прихода итераций — 400 invalid_request до списания", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const broken = plan()
    const workflows = [{ ...broken.workflows[0]!, arrivals: { kind: "poisson" } }]
    const refused = await startRun(fake, key, "plan-bad", { spec: { ...broken, workflows }, region: "fra" })
    expect([refused.status, refused.body.error.code]).toEqual([400, "invalid_request"])
    expect(fake.state.started).toHaveLength(0)
  })

  it("цель не по HTTP — 422 local_only до списания: такой сценарий идёт только локально", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const spec = { ...plan(), endpoints: { billing: { protocol: "socket" } } }
    const refused = await startRun(fake, key, "plan-local", { spec, region: "fra" })
    expect([refused.status, refused.body.error.code]).toEqual([422, "local_only"])
    expect(refused.body.error.message).toContain("Endpoints billing speak a protocol other than HTTP")
    expect(fake.state.started).toHaveLength(0)
  })

  it("приёмник в частной сети — 400 до списания: облачная машина туда не ходит", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const otlp = { endpoint: "https://otel.corp:4318", headers: [], allowPrivateAddress: true }
    const spec = { ...plan(), telemetry: { otlp, traces: { exportRatio: 0, propagateSampled: 1 } } }
    const refused = await startRun(fake, key, "plan-private", { spec, region: "fra" })
    expect([refused.status, refused.body.error.code]).toEqual([400, "invalid_request"])
    expect(refused.body.error.message).toContain("allowPrivateAddress")
    expect(fake.state.started).toHaveLength(0)
  })

  it("requires: облачный движок возможности не умеет — 422 со всем списком, без машины и списания", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const requires = ["http.redirects", "нет.такой"]
    const refused = await startRun(fake, key, "plan-requires", { spec: { ...plan(), requires }, region: "fra" })
    expect([refused.status, refused.body.error.code]).toEqual([422, "unsupported_capability"])
    expect(refused.body.error).toMatchObject({ capabilities: requires })
    expect(refused.body.error.message).toContain("http.redirects, нет.такой. Nothing was charged")
    expect(fake.state.started).toHaveLength(0)
    // Пустой список движку Go незнаком: компилятор поля не пишет, сервис такого не принимает. Порядок — по алфавиту.
    for (const wrong of [[], ["b", "a"], ["a", "a"]])
      expect(Schema.decodeUnknownExit(LoadPlan)({ ...plan(), requires: wrong })._tag).toBe("Failure")
  })

  it("лишнее поле workflow (executor прежнего формата) — отказ", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const extra = plan()
    const workflows = [{ ...extra.workflows[0]!, executor: "ramping-arrival-rate" }]
    const refused = await startRun(fake, key, "plan-extra", { spec: { ...extra, workflows }, region: "fra" })
    expect([refused.status, refused.body.error.code]).toEqual([400, "invalid_request"])
  })

  it("программа: шаг называет операцию, узел структурной программы несёт полные controls", () => {
    const ok = (program: unknown) =>
      Schema.decodeUnknownExit(LoadPlan, { onExcessProperty: "error" })({
        ...plan(),
        workflows: [{ ...plan().workflows[0]!, program }],
      })._tag === "Success"
    const base = { id: "browse", name: "Browse cart" }
    const steps = [
      {
        stepId: "step1",
        operationId: "op_cart",
        parameters: [{ in: "query", name: "q", value: "1" }],
        replacements: [],
        successCriteria: STATUS_OK,
        outputs: {},
      },
    ]
    const controls = {
      maxVisits: 100,
      schedule: { kind: "sequence" },
      repetition: { kind: "once" },
      beforeSeconds: 0,
      afterSeconds: 0,
      onSuccess: [],
      onFailure: [],
    }
    const structured = (nodeControls: unknown) => ({
      ...base,
      steps,
      program: {
        entry: "browse",
        workflows: { browse: { steps: [{ kind: "request", request: steps[0], controls: nodeControls }] } },
        limits: { maxRequests: 10 },
      },
    })
    expect(ok({ ...base, steps })).toBe(true)
    expect(ok({ ...base, steps: [{ id: "step1", operationId: "op_cart" }] })).toBe(false)
    expect(ok({ ...base, steps: [{ stepId: "step1" }] })).toBe(false)
    expect(ok(structured(controls))).toBe(true)
    // Недостающие controls получают умолчания компилятора, незнакомое — отказ.
    expect(ok(structured({ onSuccess: [] }))).toBe(true)
    expect(ok(structured({ ...controls, maxVisits: 0 }))).toBe(false)
    expect(ok(structured({ ...controls, unknown: 1 }))).toBe(false)
    expect(
      ok(
        structured({
          ...controls,
          onFailure: [
            {
              kind: "retry",
              name: "again",
              target: { kind: "self" },
              retryLimit: 2,
              retryAfterSeconds: 0,
              criteria: [],
            },
          ],
        }),
      ),
    ).toBe(true)
    expect(ok(structured({ ...controls, onFailure: [{ kind: "goto", name: "again" }] }))).toBe(false)

    // Как при приёме (лишнее поле — отказ): поля, которые читает только движок, проходят без потерь.
    const full = {
      ...base,
      inputs: {},
      steps,
      program: {
        entry: "browse",
        workflows: {
          browse: {
            inputs: {},
            steps: [
              {
                kind: "request",
                request: steps[0],
                successCriteria: [],
                controls: {
                  ...controls,
                  repetition: { kind: "foreach", from: "$inputs.items", input: "item", maxItems: 1000 },
                },
              },
              {
                kind: "call",
                stepId: "auth",
                workflowId: "login",
                arguments: { user: "a" },
                outputs: {},
                successCriteria: [],
                controls: { ...controls, schedule: { kind: "dependencies", steps: ["step1"] } },
              },
              {
                kind: "wait",
                stepId: "pause",
                seconds: 2,
                controls: {
                  ...controls,
                  onSuccess: [
                    {
                      kind: "goto",
                      name: "again",
                      target: { kind: "workflow", workflowId: "login", arguments: { user: "b" } },
                      criteria: [{ left: "$statusCode", op: "==", right: 200 }],
                    },
                  ],
                },
              },
            ],
          },
          login: { inputs: {}, steps: [{ kind: "request", request: steps[0], successCriteria: [], controls }] },
        },
        limits: { maxRequests: 1_000_000, maxTransitions: 10_000 },
      },
    }
    const wire = {
      ...plan(),
      workflows: [{ ...plan().workflows[0]!, program: full }],
      setup: { id: "seed", deploymentId: "target", program: full },
    }
    const decode = Schema.decodeUnknownSync(LoadPlan, { onExcessProperty: "error" })
    const decoded = decode(wire)
    expect(decoded).toMatchObject(wire)
    // План компилятора уже разобран этой схемой: повторный разбор сервиса ничего в нём не меняет.
    expect(decode(decoded)).toEqual(decoded)
  })

  it("search: то же, что проверяет движок (to ≥ from, adaptiveHold, точность 0,01…0,5)", () => {
    const ok = (over: Partial<WirePlan>) => Schema.decodeUnknownExit(LoadPlan)(plan(over))._tag === "Success"
    const search = { fromMilli: 10_000, toMilli: 80_000, precision: 0.1 }
    expect(ok({ search, adaptiveHold: { minSeconds: 20 } })).toBe(true)
    expect(ok({ search })).toBe(false)
    expect(ok({ search: { ...search, toMilli: 5_000 }, adaptiveHold: { minSeconds: 20 } })).toBe(false)
    expect(ok({ search: { ...search, precision: 0.6 }, adaptiveHold: { minSeconds: 20 } })).toBe(false)
  })

  it("telemetry: https, заголовки — слоты из requiredSecretEnv, доли 0…1; Worker не теряет поле", () => {
    const ok = (over: Partial<WirePlan>) => Schema.decodeUnknownExit(LoadPlan)(plan(over))._tag === "Success"
    const telemetry = {
      otlp: { endpoint: "https://otlp.example.com", headers: [{ name: "api-key", env: "CAPACITYLAB_SECRET_0" }] },
      traces: { exportRatio: 0.01, propagateSampled: 1 },
    }
    expect(ok({ telemetry, requiredSecretEnv: ["CAPACITYLAB_SECRET_0"] })).toBe(true)
    expect(
      Schema.decodeUnknownSync(LoadPlan)(plan({ telemetry, requiredSecretEnv: ["CAPACITYLAB_SECRET_0"] })).telemetry,
    ).toEqual(telemetry)
    expect(ok({ telemetry })).toBe(false)
    expect(ok({ telemetry: { ...telemetry, otlp: { endpoint: "http://otlp.example.com", headers: [] } } })).toBe(false)
    for (const endpoint of ["https://otlp.example.com?k=v", "https://otlp.example.com/?", "https://otlp.example.com/#"])
      expect(ok({ telemetry: { ...telemetry, otlp: { endpoint, headers: [] } } })).toBe(false)
    expect(
      ok({
        telemetry: {
          otlp: { endpoint: "https://otlp.example.com", headers: [] },
          traces: { exportRatio: 1.5, propagateSampled: 1 },
        },
      }),
    ).toBe(false)
  })

  describe("поиск ёмкости: допуск по верхней границе", () => {
    const search = { fromMilli: 10_000, toMilli: 2_000_000, precision: 0.1 }
    const held = (seconds: number) =>
      plan({
        search,
        adaptiveHold: { minSeconds: 20 },
        workflows: [
          {
            ...plan().workflows[0]!,
            phases: [
              {
                ...plan().workflows[0]!.phases[0]!,
                durationSeconds: seconds,
                startRateMilli: 2_000_000,
                rateMilli: 2_000_000,
              },
            ],
            maxInFlight: 2500,
          },
        ],
      })
    const key = { allowedHosts: ["shop.example.com"], maxRps: 5000, maxDurationS: 3600 }
    const hard = { maxRps: 5000, maxDurationS: 10_800 }
    const request = (searchPlan: WirePlan) =>
      ({ spec: Schema.decodeUnknownSync(LoadPlan)(searchPlan), region: "fra", secrets: {} }) as never

    it("длительность — 14 ступеней × (hold.max + 1 s) + 6 пауз × 30 s = 1874 s для 10..2000 при 10% и hold.max 120 s", () => {
      const searchPlan = held(120)
      const analyzed = admit(request(searchPlan), key, hard)
      expect(analyzed.durationS).toBe(14 * 121 + 6 * 30)
      expect(analyzed.rps).toBe(2000)
    })

    it("граница выше maxDurationS ключа — отказ с более узким диапазоном или меньшим hold.max", () => {
      const searchPlan = held(300)
      expect(() => admit(request(searchPlan), key, hard)).toThrow(
        expect.objectContaining({
          status: 422,
          code: "duration_over_limit",
          message: expect.stringMatching(/narrow the range to 10\.\.\d+ it\/s or shorten hold\.max to \d+s/),
        }),
      )
    })

    it("первая ступень короче выборки SLO — 422 search_stage_too_short до списания: errors<1% требует 381 ответ, как p99 (живая проверка 5a2ac063)", () => {
      const slo = (errorRatio?: number) => ({
        windowSeconds: 20,
        conditions: [
          {
            label: "SLO",
            bounds: [{ metric: "latency" as const, percentile: 95 as const, maxMs: 800 }],
            ...(errorRatio === undefined ? {} : { errorRatio }),
          },
        ],
      })
      const short = { ...held(40), search: { ...search, toMilli: 100_000 } }
      // p95 alone: 10 it/s × 35 s = 350 ≥ max(73, 150) — accepted.
      expect(admit(request({ ...short, stopConditions: slo() }), key, hard).durationS).toBeGreaterThan(0)
      expect(() => admit(request({ ...short, stopConditions: slo(0.01) }), key, hard)).toThrow(
        expect.objectContaining({
          status: 422,
          code: "search_stage_too_short",
          message: expect.stringContaining(
            "errors<1% needs at least 381 answers per stage, but the first stage at 10 it/s gets about 350 in its 35 s after the transition (hold.max 40 s − 5 s): raise from to at least 11 it/s or hold.max to at least 44s",
          ),
          details: { min_answers: 381, from_needed: 11, hold_max_needed_s: 44 },
        }),
      )
      expect(
        admit(request({ ...held(44), search: { ...search, toMilli: 100_000 }, stopConditions: slo(0.01) }), key, hard)
          .durationS,
      ).toBeGreaterThan(0)
    })

    it("меньший hold.max не предлагается ниже hold.min", () => {
      const searchPlan = { ...held(300), adaptiveHold: { minSeconds: 290 } }
      expect(() => admit(request(searchPlan), key, hard)).toThrow(
        expect.objectContaining({
          code: "duration_over_limit",
          message: expect.not.stringContaining("shorten hold.max"),
        }),
      )
    })
  })
})
