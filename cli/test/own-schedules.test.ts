// Свои расписания сценариев и варианты смеси: план, общая кривая, допуск, отказы.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { admitPlan } from "../../shared/admission.js"
import { stageElapsed } from "../../shared/analysis/stages.js"
import { endLines } from "../../shared/analysis/run-notes.js"
import type { StageSummary, Summary } from "../../shared/analysis/summary.js"
import { budgetRules } from "../../shared/analysis/verdict-file.js"
import { multiMachineRefusal } from "../../shared/multi-machine.js"
import { capabilityRefusal, ENGINE } from "../../shared/requirements.js"
import { curveText } from "../commands/print.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec, profilePlan } from "../spec.js"
import { flowFolder, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterAll(removeFlowFolders)
const search = {
  workflowId: "search",
  summary: "search",
  inputs: { type: "object", properties: { q: { type: "string" } } },
  steps: [request("find", { parameters: [{ name: "q", in: "query", value: "$inputs.q" }] })],
}
const units = { buy: { one: "order", many: "orders" }, search: { one: "search", many: "searches" } }
const parts = (schedules: unknown, load: object = {}, run: object = { rps: 100, duration: "30m" }): FlowParts => ({
  others: [search],
  load: {
    mix: {
      buy: 70,
      search_short: { workflow: "search", weight: 20, inputs: { q: { kind: "template", parts: ["tea"] } } },
      search_long: { workflow: "search", weight: 10, inputs: { q: { kind: "template", parts: ["honey"] } } },
    },
    units,
    runs: { evening: { ...run, ...(schedules === undefined ? {} : { schedules }) } },
    ...load,
  },
})
const read = (from: FlowParts) => Result.mapError(flowFolder(from), formatLoadFolderRefusal)
const plan = (from: FlowParts) => {
  const folder = Result.getOrThrow(read(from))
  const found = profilePlan(folder, folder.profiles!["evening"]!)
  if (found === undefined) throw new Error("profile does not compile")
  return found
}
const refusal = (from: FlowParts) => {
  const folder = read(from)
  if (Result.isFailure(folder)) return folder.failure
  const compiled = compileExecutionSpec(folder.success, {
    target: "https://shop.example.com",
    schedules: folder.success.profiles!["evening"]!.schedules!,
    rps: 1,
  })
  return Result.isFailure(compiled) ? compiled.failure : "accepted"
}
const evening = {
  buy: { stages: ["20:5m", "80:20m"] },
  search_long: { users: 30, maxRate: 10, think: "5s", duration: "10m", startAfter: "5m" },
}

test("свои расписания выходят из общей доли и сохраняют начало", () => {
  const built = plan(parts(evening))
  const [buy, short, long] = built.workflows
  expect(built.workflows.map(({ id }) => id)).toEqual(["buy", "search_short", "search_long"])
  expect(buy!.phases.map(({ id, startsAfterSeconds, rateMilli }) => [id, startsAfterSeconds, rateMilli])).toEqual([
    ["0.stage_1", 0, 20_000],
    ["0.stage_2", 300, 80_000],
  ])
  // Вся частота профиля — единственному оставшемуся.
  expect(short!.phases).toMatchObject([{ id: "stage_1", rateMilli: 100_000, durationSeconds: 1800 }])
  expect(long!.arrivals).toMatchObject({ kind: "closed", startAfterSeconds: 300, thinkMinMs: 5000, holdSeconds: 600 })
  expect(long!.phases).toMatchObject([{ id: "2.stage_1", startsAfterSeconds: 300, durationSeconds: 600 }])
  expect(long!.maxInFlight).toBe(30)
  expect(built.requires).toEqual(["load-model.independent-schedules"])
  const admitted = Result.getOrThrow(admitPlan(built))
  // 80 + 100 на полке; люди уходят на 900-й секунде, когда рампа дошла до 50.
  expect(admitted.rps).toBe(180)
  expect(admitted.durationS).toBe(1800)
  expect(admitted).toMatchObject({ closedUsers: 30, closedMaxRate: 10 })
  expect(curveText(built)).toContain("5m 120, 5m 130")
  expect(curveText(built)).toContain("peak 180 at 25m, ends at 30m")
})

test("открытый и закрытый workflow вместе — только со своими расписаниями и названной возможностью", () => {
  const built = plan(parts(evening))
  expect(built.workflows.map(({ arrivals }) => arrivals.kind)).toContain("closed")
  expect(Result.isSuccess(admitPlan(built))).toBe(true)
  // Те же workflow на общих ступенях: своего расписания нет, отказ прежний.
  const shared = {
    ...built,
    requires: [],
    workflows: built.workflows.map((workflow) => ({
      ...workflow,
      phases: workflow.phases.map((phase) => ({ ...phase, id: phase.id.replace(/^\d+\./u, "") })),
    })),
  }
  expect(Result.merge(admitPlan(shared))).toMatchObject({
    message: "Closed and open workflows cannot be mixed in one run.",
  })
  // Движок без расписаний: отказ и тогда, когда план возможность не назвал.
  expect(capabilityRefusal({ ...built, requires: [] }, { name: "An older engine", capabilities: [] })?.missing).toEqual(
    ["load-model.independent-schedules"],
  )
  expect(capabilityRefusal(built, ENGINE)).toBeUndefined()
})

test("варианты — свои сценарии с одинаковыми шагами", () => {
  const built = plan(parts(undefined))
  const [, short, long] = built.workflows
  expect(short!.program.steps).toEqual(long!.program.steps)
  expect(short!.program.inputs).not.toEqual(long!.program.inputs)
  expect(built.requires).toBeUndefined()
  expect(built.workflows.map(({ phases }) => phases[0]!.id)).toEqual(["stage_1", "stage_1", "stage_1"])
})

test("отказы называют место", () => {
  expect(refusal(parts({ search_lon: { rps: 1 } }))).toContain("did you mean `search_long`")
  expect(refusal(parts({ buy: { rps: 1, startAfter: "x" } }))).toContain("runs/evening/schedules/buy/startAfter")
  expect(refusal(parts({ buy: { users: 3 } }))).toContain("users need both users and maxRate")
  expect(refusal(parts({ buy: { startAfter: "5m" } }))).toContain("write a rate")
  expect(refusal(parts({ buy: { rps: 1, search: {} } }))).toContain("runs/evening/schedules/buy")
  const own = { rps: 1, duration: "1m" }
  expect(refusal(parts({ buy: own, search_short: own, search_long: own }))).toContain("has its own schedule")
  expect(
    refusal(parts(undefined, { mix: { buy: 1, x: { workflow: "serch", weight: 1 } }, runs: undefined })),
  ).toContain("did you mean `search`")
  expect(
    refusal(
      parts(undefined, { mix: { buy: 1, x: { workflow: "search", weight: 1, inputs: { p: 1 } } }, runs: undefined }),
    ),
  ).toContain("/mix/x/inputs/p")
})

test("все сценарии со своими расписаниями; smoke их не видит", () => {
  const own = { rps: 1, duration: "1m" }
  const built = plan(parts({ buy: own, search_short: own, search_long: { ...own, startAfter: "2m" } }, {}, {}))
  expect(Result.getOrThrow(admitPlan(built))).toMatchObject({ rps: 2, durationS: 180 })
  const folder = Result.getOrThrow(read(parts(evening)))
  const smoke = Result.getOrThrow(compileExecutionSpec(folder, { target: "https://a.example.com", smoke: true }))
  expect(smoke.plan.workflows.map(({ arrivals }) => arrivals.kind)).toEqual(["once", "once", "once"])
})

test("ступени рядом: сколько шла каждая", () => {
  const row = (id: string, start_s: number, duration_s: number) =>
    ({ id, workflow: id, start_s, duration_s, requests: 9, start_rps: 1, target_rps: 1 }) as StageSummary
  expect(stageElapsed([row("a", 0, 100), row("b", 50, 100)], 120)).toEqual([100, 70])
})

const chain = {
  buy: { iterations: 6000, over: "5m" },
  search_short: { after: "buy", maxWait: "3m", rps: 200, duration: "10m" },
  search_long: { after: "search_short", maxWait: "1m", rps: 5, duration: "1m", startAfter: "10s" },
}

test("друг за другом: план, допуск, цена и кривая", () => {
  const built = plan(parts(chain, {}, {}))
  expect(built.workflows.map(({ after }) => after)).toEqual([
    undefined,
    { workflow: "buy", maxWaitSeconds: 180 },
    { workflow: "search_short", maxWaitSeconds: 60 },
  ])
  expect(built.workflows[2]!.phases).toMatchObject([{ id: "2.stage_1", startsAfterSeconds: 10 }])
  expect(built.requires).toContain("load-model.sequential-scenarios")
  const admitted = Result.getOrThrow(admitPlan(built))
  // Никогда не идут разом: пик — самый частый, длительность — с полным ожиданием.
  expect(admitted.rps).toBe(200)
  expect(admitted.durationS).toBe(300 + 180 + 600 + 60 + 70)
  expect(curveText(built)).toContain("peak 200 at 5m, ends at 16m10s")
  expect(multiMachineRefusal({ chained: true })).toContain("one region only")
  const circle = {
    ...built,
    workflows: built.workflows.map((w) => ({ ...w, after: w.after ?? { workflow: "search_long", maxWaitSeconds: 1 } })),
  }
  expect(Result.isFailure(admitPlan(circle))).toBe(true)
})

test("отказы очереди называют место", () => {
  const own = { rps: 1, duration: "1m" }
  const after = (workflow: string, maxWait: string | undefined = "1m") => ({
    ...own,
    after: workflow,
    ...(maxWait === "" ? {} : { maxWait }),
  })
  expect(refusal(parts({ buy: after("search_long"), search_long: after("buy") }))).toMatch(
    /schedules\/buy\/after.*buy after search_long after buy/u,
  )
  expect(refusal(parts({ buy: after("serch_long") }))).toContain("did you mean `search_long`")
  expect(refusal(parts({ buy: after("search_long", "") }))).toContain("runs/evening/schedules/buy/maxWait")
  expect(refusal(parts({ buy: after("search_long", "2h") }))).toContain("maxWait is 1s to 1h")
  expect(refusal(parts({ buy: { ...own, maxWait: "1m" } }))).toContain("maxWait goes with `after`")
})

test("сценарий не начался: вердикт не проходной, причина названа", () => {
  const row = { workflow: "read", iterations: 0, not_started: "after_timeout" } as unknown as NonNullable<
    Summary["workflows"]
  >[number]
  expect(budgetRules({ workflows: [row] } as unknown as Summary)).toMatchObject([
    { rule: "started", scope: "read", outcome: "inconclusive" },
  ])
  expect(endLines({ workflows: [row] })[0]).toContain("did not end within maxWait")
})
