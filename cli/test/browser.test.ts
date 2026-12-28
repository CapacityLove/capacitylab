// Запросы браузера: блок `browser`, `requires`, отказы и строка отчёта.
import { afterAll, expect, test } from "bun:test"
import { preflightText } from "../../shared/analysis/texts.js"
import { extraRequestsOf } from "../../shared/engine-load.js"
import { requirementsOf } from "../../shared/requirements.js"
import { flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterAll(removeFlowFolders)

const L = "x-capacitylab-load"
const cors = { origin: "https://shop.example.com", credentials: "include" }
const plan = (document: object, workflow: object = {}) =>
  flowPlan({ steps: [request("home")], load: document as never, workflow: { [L]: workflow } })

test("настройка документа доходит до workflow, `off` её снимает", () => {
  const both = plan({ browser: { headers: "on", cors } })
  expect(both.workflows[0]!.browser).toEqual({ headers: true, cors } as never)
  expect([...requirementsOf(both).keys()]).toEqual(
    expect.arrayContaining(["http.browser-headers", "http.cors-preflight"]),
  )
  expect(plan({ browser: { headers: "on" } }, { browser: "off" }).workflows[0]!.browser).toBeUndefined()
  expect(plan({}).workflows[0]!.browser).toBeUndefined()
})

test("отказы: адрес вместо источника, пустой блок", () => {
  const refused = (browser: object) => flowRefusal({ steps: [request("home")], load: { browser } })
  expect(refused({ cors: { origin: "https://shop.example.com/cart" } })).toContain("the origin of the page")
  expect(refused({ cors: { origin: "https://shop.example.com:443" } })).toContain("the origin of the page")
  expect(refused({})).toContain("Name `headers` or `cors`")
})

test("OPTIONS входят в расчёт машины и в строку отчёта", () => {
  const program = { steps: [{ http: { redirects: { max: 2 } } }, {}] }
  expect([extraRequestsOf(program), extraRequestsOf(program, true)]).toEqual([2, 6])
  expect(preflightText({ sent: 10, cached: 90, refused: 2 })).toContain("10 sent, 90 not needed again, 2 refused")
})
