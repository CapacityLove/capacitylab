// Память пользователя закрытой модели: настройка `user` в плане, отказы check и строка отчёта.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { visitorLines } from "../../shared/analysis/run-notes.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { flowFolder, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterAll(removeFlowFolders)
const compiled = (parts: FlowParts) => {
  const read = flowFolder(parts)
  if (Result.isFailure(read)) return Result.fail(formatLoadFolderRefusal(read.failure))
  return Result.map(compileExecutionSpec(read.success, { target: "https://shop.example.com" }), ({ plan }) => plan)
}
const compileFlow = (parts: FlowParts) => Result.getOrThrow(compiled(parts))
const CLOSED = { model: { kind: "closed", users: 10, maxRate: 100, think: "100ms" } }
const user = { keep: ["cookies"], values: { token: null, seen: 0 }, returning: 0.5 }
const keeps = (fields: object, extra: object = {}) => ({ "x-capacitylab-load": { user: fields }, ...extra })
const login = request("login", {
  outputs: { token: "$response.body#/token" },
  ...keeps({ set: { token: "$steps.login.outputs.token" } }),
})
const cart = request("cart", {
  parameters: [
    { name: "u", in: "query", value: "$user.id" },
    { name: "X-Session", in: "header", value: "Bearer {$user.token}" },
  ],
  ...keeps([{ on: "failure", reset: ["token"] }, { set: { seen: "$user.iteration" } }]),
})
const steps = [login, cart]

test("память и действия доходят до плана, без настройки план прежний", () => {
  const plan = compileFlow({ steps, workflow: keeps(user), load: CLOSED })
  expect(plan.requires).toEqual(["data.user-state"])
  const [workflow] = plan.workflows
  expect(workflow!.user).toEqual(user as never)
  expect(workflow!.program.steps.map(({ effects }) => effects)).toEqual([
    [{ do: "user", set: { token: "$steps.login.outputs.token" } }],
    [
      { do: "user", on: "failure", reset: ["token"] },
      { do: "user", set: { seen: "$user.iteration" } },
    ],
  ] as never)
  const plain = compileFlow({ steps: [request("home")], load: CLOSED })
  expect(plain.requires).toBeUndefined()
  expect(JSON.stringify(plain)).not.toMatch(/"user"|effects/u)
})

test("условие шага читает память", () => {
  const known = { name: "known", type: "goto", stepId: "cart", criteria: [{ condition: "$user.token != null" }] }
  const plan = compileFlow({
    steps: [request("home", { onSuccess: [known] }), login, cart],
    workflow: keeps(user),
    load: CLOSED,
  })
  expect(plan.requires).toContain("data.user-state")
  const program = Object.values(plan.workflows[0]!.program.program!.workflows)[0]!
  expect(JSON.stringify(program.steps)).toContain('"effects":[{"do":"user","set":{"token"')
})

test("отказы: открытая модель, свои соединения, незнакомое имя, занятое имя, чужой выход", () => {
  const refusal = (parts: FlowParts) => {
    const result = compiled({ steps, workflow: keeps(user), load: CLOSED, ...parts })
    return Result.isFailure(result) ? result.failure : "accepted"
  }
  expect(refusal({ load: {} })).toContain("an open model has no users")
  expect(refusal({ workflow: keeps({ values: { token: null } }) })).toContain("changes `$user.seen` in step `cart`")
  expect(refusal({ workflow: {} })).toContain("declares no `user` block")
  expect(refusal({ workflow: keeps({ values: { ...user.values, id: 1 } }) })).toContain("`$user.id` always exists")
  expect(
    refusal({ steps: [request("home", { parameters: [{ name: "q", in: "query", value: "$user.nope" }] })] }),
  ).toContain("reads `$user.nope`")
  expect(refusal({ steps: [request("home", keeps({ set: { token: "$steps.home.outputs.no" } }))] })).toContain(
    "declares no output `no`",
  )
  expect(refusal({ steps: [request("home", keeps({ on: "always" }))] })).toContain("Expected `set` or `reset`")
})

test("отчёт: доля вернувшихся посетителей", () => {
  const users = { mode: "persistent" as const, keep: ["cookies"], started: 80, returned: 920, state_bytes_max: 40 }
  expect(visitorLines({ workflows: [{ workflow: "buy", users } as never] })).toEqual([
    "buy  92% of iterations were returning visitors (80 new)",
  ])
  expect(visitorLines({ workflows: [{ workflow: "buy" } as never] })).toEqual([])
})
