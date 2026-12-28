// Файлы из полученных значений: блок `captures`, действие `save`, `requires`, отказы и строки отчёта.
import { afterAll, expect, test } from "bun:test"
import { captureLines } from "../../shared/analysis/run-notes.js"
import { requirementsOf } from "../../shared/requirements.js"
import { Result } from "effect"
import { formatLoadFolderRefusal } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { flowFolder, flowPlan, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

afterAll(removeFlowFolders)

const L = "x-capacitylab-load"
type Fields = Readonly<Record<string, unknown>>
const shop = (saves: readonly Fields[], captures: Fields = { orders: { format: "csv" } }): FlowParts => ({
  steps: saves.map((save, index) =>
    request(`make${index}`, { outputs: { id: "$response.body#/id" }, [L]: { save } }, "post"),
  ),
  load: { captures },
})
const SAVE = { file: "orders", fields: { id: "$steps.make0.outputs.id", run: "$run.id" } }

test("файл и действие шага в плане", () => {
  const plan = flowPlan(shop([SAVE]))
  expect(plan.captures).toEqual({ orders: { format: "csv" } })
  expect(JSON.stringify(plan.workflows)).toContain(
    '"effects":[{"do":"save","file":"orders","fields":{"id":"$steps.make0.outputs.id","run":"$run.id"}}]',
  )
  expect([...requirementsOf(plan).keys()]).toContain("data.capture-file")
})

test("отказы: файла нет, никто не пишет, столбцы разошлись, секрет", () => {
  const refused = (...given: Parameters<typeof shop>) => {
    const read = flowFolder(shop(...given))
    if (Result.isFailure(read)) return formatLoadFolderRefusal(read.failure)
    const plan = compileExecutionSpec(read.success, {
      targets: { shop: "https://shop.example.com" },
      rps: 2,
      durationSeconds: 60,
    })
    return Result.isFailure(plan) ? JSON.stringify(plan.failure) : "accepted"
  }
  expect(refused([{ ...SAVE, file: "other" }])).toContain("no file `other` in `captures`: orders")
  expect(refused([SAVE], { orders: { format: "csv" }, spare: { format: "jsonl" } })).toContain(
    "Nothing writes the file `spare`",
  )
  const other = { file: "orders", fields: { run: "$run.id", id: 1 } }
  expect(refused([SAVE, other])).toContain("the same fields in the same order: id,run")
  expect(flowPlan(shop([SAVE, other], { orders: { format: "jsonl" } })).captures).toBeDefined()
  expect(refused([{ file: "orders", fields: { api_key: "$steps.make0.outputs.id" } }])).toContain(
    "data_secret_like_column",
  )
  expect(refused([{ file: "orders", fields: { "Order Id": 1 } }])).toContain("is not ^[a-z]")
})

test("строка отчёта", () => {
  expect(
    captureLines({
      captures: [
        { name: "orders", format: "csv", rows: 3000, bytes: 1200, dropped: 0 },
        { name: "log", format: "jsonl", rows: 1, bytes: 9, dropped: 2, error: "not delivered: HTTP 503" },
      ],
    }),
  ).toEqual([
    "orders.csv  3 000 rows · 1 200 bytes",
    "log.jsonl  1 rows · 9 bytes · 2 rows over the limit were not written · the file was not saved: not delivered: HTTP 503",
  ])
})
