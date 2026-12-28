// Подготовка пользователя: `userSetup` и `userTeardown` в плане, места отказов, строка отчёта.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { admitPlan } from "../../shared/admission.js"
import { userSetupLines } from "../../shared/analysis/run-notes.js"
import { engineCpus, shareOf } from "../../shared/generator-size.js"
import type { LoadPlan } from "../../shared/load-plan.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { flowFolder, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterAll(removeFlowFolders)
const compiled = (parts: FlowParts, smoke = false) => {
  const read = flowFolder(parts)
  if (Result.isFailure(read)) return Result.fail(formatLoadFolderRefusal(read.failure))
  return Result.map(
    compileExecutionSpec(read.success, { target: "https://shop.example.com", smoke }),
    ({ plan }) => plan,
  )
}
const CLOSED = { model: { kind: "closed", users: 10, maxRate: 100, think: "100ms" } }
const login = request("login", {
  parameters: [{ name: "n", in: "query", value: "$inputs.n" }],
  outputs: { token: "$response.body#/token" },
  "x-capacitylab-load": { user: { set: { token: "$steps.login.outputs.token" } } },
})
const cart = request("cart", { parameters: [{ name: "X-Session", in: "header", value: "Bearer {$user.token}" }] })
const block = (setup: object, teardown?: object) => ({
  inputs: { type: "object", properties: { n: { type: "integer" } } },
  "x-capacitylab-load": {
    user: { values: { token: null } },
    userSetup: { steps: [login], ...setup },
    ...(teardown === undefined ? {} : { userTeardown: teardown }),
  },
})
const base = { steps: [cart], load: { ...CLOSED, inputs: { buy: { n: { kind: "user" } } } } }

test("подготовка и прощание — свои программы, числа готовы", () => {
  const plan = Result.getOrThrow(
    compiled({
      ...base,
      workflow: block(
        { timeout: "30s", retry: { times: 2, delay: "1s" }, renewOn: [401] },
        { steps: [request("logout")] },
      ),
    }),
  )
  expect(plan.requires).toEqual(["data.iteration-number", "data.user-state", "flow.user-setup"])
  expect(plan.workflows).toHaveLength(1)
  const [workflow] = plan.workflows
  expect(workflow!.userOptions).toEqual({ timeoutSeconds: 30, retryTimes: 2, retryDelayMs: 1000, renewStatuses: [401] })
  expect(workflow!.userSetup!.steps.map(({ stepId }) => String(stepId))).toEqual(["login"])
  expect(Object.keys(workflow!.userSetup!.inputs)).toEqual(["n"])
  expect(workflow!.userTeardown!.steps.map(({ stepId }) => String(stepId))).toEqual(["logout"])
  expect(workflow!.program.steps.map(({ stepId }) => String(stepId))).toEqual(["cart"])
  expect(Result.getOrThrow(compiled({ ...base, workflow: block({}) }, true)).workflows[0]!.userSetup).toBeDefined()
})

test("вход получает и те входы workflow, которые читают его соединения и cookie", () => {
  const own = block({})
  const plan = Result.getOrThrow(
    compiled({
      steps: [cart],
      load: { ...CLOSED, inputs: { buy: { n: { kind: "user" }, from: { kind: "user" }, lone: { kind: "user" } } } },
      workflow: {
        inputs: { type: "object", properties: { n: {}, from: {}, lone: {} } },
        "x-capacitylab-load": {
          ...own["x-capacitylab-load"],
          cookies: { initial: [{ name: "origin", value: "$inputs.from" }] },
        },
      },
    }),
  )
  expect(Object.keys(plan.workflows[0]!.userSetup!.inputs).toSorted()).toEqual(["from", "n"])
})

test("пул открытой модели", () => {
  const pool = { ...base, load: { inputs: base.load.inputs }, workflow: block({ pool: 20, over: "1m" }) }
  expect(Result.getOrThrow(compiled(pool)).workflows[0]!.userOptions).toMatchObject({ pool: 20, poolOverSeconds: 60 })
})

test("машине хватает памяти на состояние подготовленных пользователей: 64 КиБ на каждого", () => {
  const closed = Result.getOrThrow(compiled({ ...base, workflow: block({}) }))
  const open = { ...base, load: { inputs: base.load.inputs }, workflow: block({ pool: 10_000, over: "1m" }) }
  const pool = Result.getOrThrow(compiled(open))
  const engine = (plan: LoadPlan) => Result.getOrThrow(admitPlan(plan)).engine
  expect(engine(closed).userBytes).toBe(10 * 65_536)
  expect(engine(pool).userBytes).toBe(10_000 * 65_536)
  expect(engine(Result.getOrThrow(compiled({ steps: [request("home")] }))).userBytes).toBeUndefined()
  // Таблица в 1 ГиБ и пул 10 000 порознь помещаются в 1536 МиБ машины 1x, вместе — нет.
  const table = { bytes: 1000, unpackedBytes: 2 ** 30, sha256: "0".repeat(64), format: "csv", rows: 1, columns: ["id"] }
  const files = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`t${index}`, table])) as unknown as NonNullable<
      LoadPlan["dataFiles"]
    >
  const both = engine({ ...pool, dataFiles: files(1) })
  expect([engine(pool), engine({ ...closed, dataFiles: files(1) }), both].map(engineCpus)).toEqual([1, 1, 2])
  // Пользователи делятся между машинами, таблица — нет.
  expect(engineCpus(shareOf(both, 0.5))).toBe(1)
  const over = admitPlan({ ...pool, dataFiles: files(6) })
  expect(Result.isFailure(over) ? [over.failure.code, over.failure.message] : "admitted").toEqual([
    "data_over_limit",
    // Пользователей делят восемь машин, таблицы целиком лежат на каждой.
    expect.stringContaining("and the state of the users 79 MiB"),
  ])
})

test("машине хватает памяти на кеш браузера: 8 МиБ на пользователя, как в движке", () => {
  const read = (
    users: number,
    workflow: object,
    model: object = { kind: "closed", users, maxRate: 100, think: "100ms" },
  ) => compiled({ load: { model }, workflow: { "x-capacitylab-load": { cache: "browser", ...workflow } } })
  const cached = (...of: Parameters<typeof read>) => Result.getOrThrow(read(...of))
  const keep = { user: { keep: ["cookies", "cache"] } }
  const engine = (plan: LoadPlan) => Result.getOrThrow(admitPlan(plan)).engine
  const kept = [100, 300, 700].map((users) => engine(cached(users, keep)))
  expect(kept.map(({ userBytes }) => userBytes)).toEqual([100, 300, 700].map((users) => users * 8 * 2 ** 20))
  expect(kept.map(engineCpus)).toEqual([1, 2, 4])
  expect(engineCpus(shareOf(kept[2]!, 0.1))).toBe(1)
  // Без памяти между итерациями в кеше не больше ответов одной итерации, каждый — до 1 МиБ.
  expect(engine(cached(100, {})).userBytes).toBe(100 * 2 ** 20)
  // Открытая модель: сколько итераций в полёте разом, а не предел с запасом.
  const open = engine(cached(0, {}, { kind: "open", nominalRate: 50 }))
  expect(open.userBytes).toBe(50 * 2 ** 20)
  expect(engine(cached(100, { cache: "off" })).userBytes).toBeUndefined()
  // План, которому не хватит и самой большой машины, отвергает уже компилятор.
  const over = read(800, keep)
  expect(Result.isFailure(over) ? over.failure : "accepted").toMatch(
    /^data_over_limit: The state of the users takes 6400 MiB .*browser cache.*lower the users/u,
  )
})

test("отказы называют место в написанном документе", () => {
  const refusal = (parts: FlowParts) => {
    const result = compiled({ ...base, ...parts })
    return Result.isFailure(result) ? result.failure : "accepted"
  }
  expect(refusal({ load: { inputs: base.load.inputs }, workflow: block({}) })).toContain("add `pool` to `userSetup`")
  expect(refusal({ workflow: block({ pool: 5 }) })).toContain("a pool belongs to the open model")
  expect(refusal({ workflow: block({ steps: [] }) })).toContain("/workflows/0/x-capacitylab-load/userSetup/steps")
  expect(refusal({ workflow: block({ timeout: "10m" }) })).toContain("From 1s to 300s")
  expect(
    refusal({ workflow: block({ steps: [request("login", { outputs: { token: "$steps.none.outputs.x" } })] }) }),
  ).toContain("/workflows/0/x-capacitylab-load/userSetup/steps/0")
})

test("отчёт: подготовка стоит отдельно", () => {
  const row = { workflow: "work", iterations: 8, duration_ms: { med: 1, p95: 1, p99: 1 } }
  const lines = userSetupLines({
    workflows: [
      {
        ...row,
        user_setup: {
          runs: 12,
          failed: 4,
          users_lost: 2,
          renewed: 0,
          duration_ms: { med: 20, p95: 40, p99: 40 },
          requests: 12,
          failed_requests: 4,
          failed_at: [{ step: "login", count: 4 }],
        },
        user_teardown: { runs: 7, failed: 0, missed: 1 },
      },
    ],
  } as never)
  expect(lines[0]).toContain("work  user setup: 12 runs")
  expect(lines[0]).toContain("4 failed (most at login) · 2 users gave up · 12 requests not counted in the load")
  expect(lines[1]).toBe("work  user teardown: 7 runs · 1 not reached before the run ended")
})
