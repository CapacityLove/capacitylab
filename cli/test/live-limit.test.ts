// Разовый проход с машины пользователя отправляет не больше LIVE_REQUESTS запросов, что бы ни было в сценарии.
import { afterEach, expect, test } from "bun:test"
import { Result } from "effect"
import type { LoadPlan } from "../../shared/load-plan.js"
import { LIVE_REQUESTS, limitReached, limitRequests } from "../live-limit.js"
import { block, flowPlan, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const limitOf = ({ program }: { program: LoadPlan["workflows"][number]["program"] }) =>
  program.program?.limits.maxRequests
const cut = (plan: LoadPlan, total = LIVE_REQUESTS) => Result.getOrThrow(limitRequests(plan, total))
const loop = (load: Readonly<Record<string, unknown>>) => [block("wait", [request("poll")], {}, load)]

test("during и большой repeat получают предел, меньший предел сценария остаётся", () => {
  const plan = flowPlan({ steps: loop({ during: "60s" }) })
  expect(limitOf(plan.workflows[0]!)).toBe(10_000)
  expect(limitOf(cut(plan).workflows[0]!)).toBe(1_000)
  expect(limitOf(cut(plan, 500).workflows[0]!)).toBe(500)
  const own = flowPlan({
    steps: loop({ during: "60s" }),
    load: { execution: { limits: { buy: { maxRequests: 40 } } } },
  })
  expect(cut(own)).toEqual(own)
})

test("предел общий для setup, teardown и всех workflow; переходы его уменьшают", () => {
  const same = (workflowId: string) => ({ workflowId, summary: workflowId, steps: loop({ during: "60s" }) })
  const plan = flowPlan({
    steps: loop({ during: "60s" }),
    others: [same("prep"), same("end")],
    load: { setup: "prep", teardown: "end" },
  })
  const { setup, teardown, workflows } = cut(plan)
  expect([setup!, teardown!, ...workflows].map(limitOf)).toEqual([333, 333, 334])
  const hops = flowPlan({ steps: loop({ during: "60s" }), load: { redirects: { max: 4 } } })
  expect(limitOf(cut(hops).workflows[0]!)).toBe(200)
})

test("простые шаги идут как были, сверх предела урезаются только повторы", () => {
  const retry = { retry: { maxAttempts: 10, on: ["5xx"] } }
  const plan = flowPlan({ steps: [request("a"), request("b")], load: { client: retry } })
  const attempts = (total: number) =>
    cut(plan, total).workflows[0]!.program.steps.map(({ client }) => client?.retry?.maxAttempts)
  expect(cut(plan)).toEqual(plan)
  expect(attempts(9)).toEqual([4, 4])
  expect(attempts(2)).toEqual([undefined, undefined])
  expect(limitRequests(plan, 1)).toMatchObject({ failure: expect.stringContaining("at most 1 requests") })
})

test("о пределе говорим, только если остановил он, а не предел сценария", () => {
  const plan = flowPlan({ steps: loop({ during: "60s" }) })
  const journal = '{"type":"step_end","reason":"workflow_requests_exhausted"}'
  expect(limitReached(plan, cut(plan), journal, 1_000)).toContain("limited to 1000 requests: a load goes through `run`")
  expect(limitReached(plan, plan, journal, 1_000)).toBeUndefined()
  expect(limitReached(plan, cut(plan), "", 1_000)).toBeUndefined()
})
