// 6.30 cli.preview-features: пробная возможность работает только в папке, которая её назвала.
import { afterEach, expect, test } from "bun:test"
import { Result } from "effect"
import { FEATURES, type Feature } from "../../shared/features.js"
import { REQUIREMENTS } from "../../shared/requirements.js"
import bloodCapabilities from "../../shared/blood-capabilities.json" with { type: "json" }
import { graduatedWarning, parsePreview, previewRefusal } from "../preview.js"
import { compileExecutionSpec, planRefusals } from "../spec.js"
import { flowFolder, flowRefusal, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

const ID = "tls-net.proxy-protocol"
const steps = [request("list")]
afterEach(removeFlowFolders)
const connections = { proxyProtocol: { version: 1, source: "203.0.113.7" } }
const at = { targets: { shop: "https://shop.example.com" }, rps: 2, durationSeconds: 60 }
const opened = (parts: FlowParts) => Result.getOrThrow(flowFolder(parts))
const failure = (raw: unknown, table?: readonly Feature[]) => {
  const parsed = parsePreview(raw, table)
  return Result.isFailure(parsed) ? parsed.failure.map(({ message }) => message).join("\n") : "accepted"
}

test("поле без имени отказано одной строкой, вставленная подсказка проходит", () => {
  const folder = opened({ steps, load: { connections } })
  const refused = planRefusals(folder, "blood")
  expect(refused).toHaveLength(1)
  expect(refused[0]).toStartWith("preview_required: ")
  const line = refused[0]!.split("\n").at(-1)!.trim()
  expect(line).toBe(`preview: [${ID}]`)
  const agreed = opened({ steps, load: { connections, preview: [ID] } })
  expect(planRefusals(agreed, "blood")).toEqual([])
  // Согласие — не сценарий.
  expect(agreed.digest).toBe(folder.digest)
  const plan = Result.getOrThrow(compileExecutionSpec(agreed, { ...at, engine: "blood" })).plan
  expect(plan.preview).toEqual([ID])
  expect(plan.requires).toEqual(["cli.preview-features", ID])
})

test("незнакомое имя — ближайшее, `all` нет, повтор и больше двадцати — ошибка", () => {
  expect(flowRefusal({ steps, load: { preview: ["tls-net.proxy-protocl"] } })).toContain(`did you mean ${ID}?`)
  expect(failure(["grcp"])).toMatch(/preview_unknown: .*did you mean .*grpc/u)
  expect(failure(["all"])).toContain("preview_unknown")
  expect(failure([ID, ID])).toContain("once")
  expect(failure(Object.keys(REQUIREMENTS).slice(0, 21))).not.toBe("accepted")
  expect(failure("all")).not.toBe("accepted")
})

test("общая стадия не ломает папку, убранная называет замену", () => {
  const plan = Result.getOrThrow(compileExecutionSpec(opened({ steps, load: { connections, preview: [ID] } }), at)).plan
  const stable = [{ ...FEATURES[0]!, id: ID, stage: "stable" as const }]
  expect(failure([ID], stable)).toBe("accepted")
  expect(previewRefusal(plan, [], stable)).toBeUndefined()
  expect(graduatedWarning([ID], stable)).toContain(ID)
  expect(graduatedWarning([ID], FEATURES)).toBeUndefined()
  const removed: Feature[] = [
    { id: "old.thing", stage: "removed", since: "0.1.0", removedIn: "0.2.0", replacement: "new.thing", summary: "x" },
  ]
  expect(failure(["old.thing"], removed)).toBe("preview_removed: old.thing was removed in 0.2.0; use new.thing instead")
})

test("таблица: id реестра движка без повторов", () => {
  expect(new Set(FEATURES.map(({ id }) => id)).size).toBe(FEATURES.length)
  for (const { id, stage } of FEATURES)
    if (stage !== "removed")
      expect([id in REQUIREMENTS, (bloodCapabilities as string[]).includes(id)]).toEqual([true, true])
})
