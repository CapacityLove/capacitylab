// `foreach`: срез, параллельность, `$item` и видимость выходов.
import { afterEach, describe, expect, test } from "bun:test"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const page = request("page", { outputs: { images: "$response.body#/images" } })
const reads = (value: string) => ({ parameters: [{ name: "v", in: "query", value }] })
const list = { in: "$steps.page.outputs.images", max: 60 }
const img = request("img", { ...reads("$item"), outputs: { id: "$response.body#/id" } })
type Fields = Readonly<Record<string, unknown>>
const images = (foreach: object, steps: readonly Fields[] = [img], load = {}) =>
  block("images", steps, {}, { foreach, ...load })
const refusal = (...steps: readonly Fields[]) => flowRefusal({ steps: [page, ...steps] })

describe("foreach", () => {
  test("срез и параллельность доходят до плана", () => {
    const steps = [page, images({ ...list, as: "image", from: 2, to: 30, concurrency: 6, onError: "continue" })]
    const node = flowNodes({ steps })![1]!
    expect(node.controls.repetition).toEqual({
      kind: "foreach",
      from: "$steps.page.outputs.images",
      input: "image",
      maxItems: 28,
      concurrency: 6,
      offset: 2,
      end: 30,
      onItemError: "continue",
    })
    if (node.kind !== "block" || node.steps[0].kind !== "request") throw new Error("не блок")
    expect(JSON.stringify(node.steps[0].request.parameters)).toContain("$inputs.image")
    expect(flowPlan({ steps }).requires).toEqual(["flow.block", "flow.foreach-parallel"])
    expect(flowPlan({ steps: [page, images(list)] }).requires).toEqual(["flow.block"])
  })

  test("$loop.index и вложенные списки", () => {
    const inner = block(
      "inner",
      [request("img", reads("{$item}-{$loop.outer.index}"))],
      {},
      { foreach: { in: "$item", max: 3 } },
    )
    const node = flowNodes({ steps: [page, images({ ...list, as: "outer" }, [inner])] })![1]!
    expect(node.controls.repetition).toMatchObject({ input: "outer", indexInput: "loop_index_1" })
    if (node.kind !== "block") throw new Error("не блок")
    expect(node.steps[0].controls.repetition).toMatchObject({ from: "$inputs.outer", input: "loop_item_2" })
  })

  test("выходы параллельного прохода снаружи не видны", () => {
    const after = request("bill", reads("$steps.img.outputs.id"))
    expect(refusal(images({ ...list, concurrency: 2 }), after)).toContain("$steps.images.outputs.items")
    expect(refusal(images(list), after)).toBe("accepted")
    const next = request("next", reads("$steps.img.outputs.id"))
    expect(refusal(images({ ...list, concurrency: 2 }, [img, next]))).toBe("accepted")
    expect(
      refusal(images({ ...list, concurrency: 2 }), request("bill", reads("$steps.images.outputs.items#/0/img/id"))),
    ).toBe("accepted")
  })

  test("отказы", () => {
    expect(refusal(images({ in: list.in }))).toContain("needs a limit")
    expect(refusal(images({ ...list, from: 5, to: 5 }))).toContain("above `from`")
    expect(refusal(images({ ...list, concurrency: 33 }))).toContain("at most 32")
    expect(refusal(images({ ...list, max: 1001 }))).toContain("at most 1000")
    expect(refusal(images(list, [img], { pace: "1s" }))).toContain("does not go with `foreach`")
    expect(refusal(request("a", reads("$item")))).toContain("no `foreach` around")
    expect(refusal(images({ ...list, in: "$steps.nope.outputs.x" }))).toContain("nope")
  })
})
