// Сообщение шага `log`: путь в план, отказы check и вид журнала для человека.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { debugView } from "../debug-view.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { flowFolder, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterAll(removeFlowFolders)
const compiled = (parts: FlowParts) => {
  const read = flowFolder(parts)
  if (Result.isFailure(read)) return Result.fail(formatLoadFolderRefusal(read.failure))
  return Result.map(compileExecutionSpec(read.success, { target: "https://shop.example.com" }), ({ plan }) => plan)
}
const says = (log: string) => request("cart", { outputs: { id: "$response.body#/id" }, "x-capacitylab-load": { log } })

test("log доходит до плана и просит debug.step-message; без него план прежний", () => {
  const log =
    "cart {$steps.cart.outputs.id}: {$statusCode}, {$response.body#/sum}, {$fn.fixed($steps.cart.outputs.id, 2)}"
  const plan = Result.getOrThrow(compiled({ steps: [says(log)] }))
  expect(plan.workflows[0]!.program.steps[0]!.log).toBe(log)
  expect(plan.requires).toContain("debug.step-message")
  const plain = Result.getOrThrow(compiled({ steps: [request("cart")] }))
  expect(plain.requires).toBeUndefined()
  expect(JSON.stringify(plain)).not.toContain('"log"')
})

test("ссылка на несуществующее и незакрытая вставка — отказ", () => {
  expect(String(Result.getFailure(compiled({ steps: [says("{$steps.pay.outputs.id}")] })))).toContain("pay")
  expect(Result.isFailure(compiled({ steps: [says("cart {$steps.cart.outputs.id")] }))).toBe(true)
  expect(Result.isFailure(compiled({ steps: [says("x".repeat(1025))] }))).toBe(true)
})

test("журнал: строка таблицы и сообщение стоят под своим шагом", () => {
  const rows = [
    { type: "iteration_start", iter: 1, workflow: "checkout", role: "load" },
    { type: "vars", iter: 1, set: [], unset: [] },
    {
      type: "request",
      iter: 1,
      step: "cart",
      method: "GET",
      url: "http://a/",
      status: 200,
      timing: { total: 5 },
      outcome: "ok",
    },
    { type: "log", iter: 1, step: "cart", text: "id 7" },
    { type: "step_end", iter: 1, step: "cart", outcome: "ok", outputs: { id: 7 } },
    {
      type: "vars",
      iter: 1,
      step: "cart",
      set: [
        { name: "$inputs.user", type: "object", value: { n: "ann" }, origin: "row", row: 3 },
        { name: "$steps.cart.outputs.id", type: "number", value: 7, origin: "output" },
      ],
      unset: [],
    },
  ]
  expect(debugView(rows.map((row) => JSON.stringify(row)).join("\n"))).toEqual([
    "checkout #1",
    "  1 cart  GET http://a/  200  5 ms  outputs: id=7",
    "      log      id 7",
    '      $inputs.user = {"n":"ann"} (row 3)',
  ])
})
