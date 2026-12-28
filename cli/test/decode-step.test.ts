// Настройка `decode`: поле плана, требование к движку, отказы и подсказки.
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import { requirementsOf } from "../../shared/requirements.js"
import { formatLoadFolderRefusal } from "../folder.js"
import { flowFolder, flowPlan, removeFlowFolders, request } from "./flow-folder.js"

afterAll(removeFlowFolders)

const parts = (decode: unknown, load: Readonly<Record<string, unknown>> = {}) => ({
  steps: [request("cart", { "x-capacitylab-load": { decode, ...load } })],
})
const refusal = (decode: unknown) => {
  const read = flowFolder(parts(decode))
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}

test("правила доходят до плана как написаны", () => {
  const rules = [
    { at: "/payload", as: ["base64", "gunzip"] },
    { at: "/token", as: ["jwt_payload"] },
  ]
  const plan = flowPlan(parts(rules))
  expect(JSON.stringify(plan)).toContain(`"decode":${JSON.stringify(rules)}`)
  expect([...requirementsOf(plan).keys()]).toContain("scripting.response-transform")
})

test("отказы", () => {
  expect(refusal([])).not.toBe("accepted")
  expect(refusal([{ at: "payload", as: ["hex"] }])).toContain("JSON Pointer")
  expect(refusal([{ as: ["rot13"] }])).not.toBe("accepted")
  expect(refusal([{ at: "/a", as: [{ protobuf: { schema: "shop", message: "A" } }] }])).toContain("shop")
})
