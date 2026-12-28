// Циклы (`repeat`, `while`, `until`, `during`), break и continue: поля плана, номер прохода, отказы `check`.
import { afterEach, describe, expect, test } from "bun:test"
import { block, flowNodes, flowPlan, flowRefusal, removeFlowFolders, request } from "./flow-folder.js"

afterEach(removeFlowFolders)

const poll = request("poll", { outputs: { state: "$response.body#/state" } })
const loop = (load: Readonly<Record<string, unknown>>, steps = [poll]) => block("wait", steps, {}, load)
const repetition = (load: Readonly<Record<string, unknown>>) =>
  flowNodes({ steps: [loop(load)] })?.[0]?.controls.repetition
const refusal = (load: Readonly<Record<string, unknown>>) => flowRefusal({ steps: [loop(load)] })
const done = "$steps.poll.outputs.state == 'done'"

describe("циклы", () => {
  test("until с пределами", () => {
    expect(repetition({ until: done, maxTimes: 30, maxDuration: "1m", pace: "2s", onLimit: "continue" })).toMatchObject(
      {
        kind: "while",
        test: "after",
        // За минуту при шаге 2 с начнётся не больше 30 проходов.
        maxItems: 30,
        maxSeconds: 60,
        onLimit: "continue",
        paceMinMs: 2000,
        paceMaxMs: 2000,
      },
    )
    expect(repetition({ while: done, maxDuration: 1.5 })).toMatchObject({
      test: "before",
      maxItems: 10_000,
      maxSeconds: 1.5,
    })
  })

  test("repeat: число, выражение, collect; номер прохода — вход, только если его читают", () => {
    expect(repetition({ repeat: 3 })).toEqual({ kind: "times", times: 3, maxItems: 3 })
    expect(repetition({ repeat: 0 })).toEqual({ kind: "times", times: 0, maxItems: 1 })
    const nodes = flowNodes({
      steps: [
        request("home", { outputs: { n: "$response.body#/n" } }),
        block(
          "a",
          [
            block(
              "b",
              [
                request("item", {
                  parameters: [
                    { name: "a", in: "query", value: "$loop.a.index" },
                    { name: "b", in: "query", value: "$loop.index" },
                    { name: "c", in: "query", value: "n-{$loop.page.index}" },
                  ],
                }),
              ],
              {},
              { repeat: { times: 4, as: "page" } },
            ),
          ],
          {},
          { repeat: { times: "$steps.home.outputs.n", max: 10 } },
        ),
      ],
    })!
    const [, a] = nodes
    if (a?.kind !== "block") throw new Error("не блок")
    expect(a.controls.repetition).toEqual({
      kind: "times",
      timesFrom: "$steps.home.outputs.n",
      maxItems: 10,
      indexInput: "loop_index_1",
    })
    const [b] = a.steps
    if (b?.kind !== "block") throw new Error("не блок")
    expect(b.controls.repetition).toMatchObject({ indexInput: "loop_index_2" })
    const [item] = b.steps
    if (item?.kind !== "request") throw new Error("не запрос")
    expect(item.request.parameters.map(({ value }) => value)).toEqual([
      "$inputs.loop_index_1",
      "$inputs.loop_index_2",
      "n-{$inputs.loop_index_2}",
    ])
  })

  test("during: оценка проходов из pace; цикл на обычном шаге", () => {
    expect(repetition({ during: "30s", pace: "1s-2s", cut: true })).toEqual({
      kind: "during",
      seconds: 30,
      cut: true,
      maxItems: 30,
      paceMinMs: 1000,
      paceMaxMs: 2000,
    })
    const [step] = flowNodes({ steps: [request("home", { "x-capacitylab-load": { repeat: 5 } })] })!
    expect(step?.kind).toBe("request")
    expect(step?.controls.repetition).toEqual({ kind: "times", times: 5, maxItems: 5 })
  })

  test("break и continue называют цикл; план просит возможности", () => {
    const step = (load: Readonly<Record<string, unknown>>) => ({
      ...poll,
      onSuccess: [
        {
          name: "gone",
          type: "end",
          criteria: [{ condition: "$response.body#/state == 'gone'" }],
          "x-capacitylab-load": load,
        },
      ],
    })
    const plan = flowPlan({ steps: [loop({ until: done, maxTimes: 5 }, [step({ break: "wait" })])] })
    expect(plan.requires).toEqual(["flow.block", "flow.loop-control", "flow.while"])
    const [outer] = flowNodes({ steps: [loop({ repeat: { times: 2, as: "w" } }, [step({ continue: true })])] })!
    if (outer?.kind !== "block") throw new Error("не блок")
    expect(outer.steps[0]?.controls.onSuccess[0]).toMatchObject({
      kind: "continue",
      name: "gone",
      target: { kind: "step", stepId: "wait" },
    })
    expect(flowRefusal({ steps: [step({ break: true })] })).toContain("No such loop around this step")
    expect(flowRefusal({ steps: [loop({ repeat: 2 }, [step({ break: "other" })])] })).toContain(
      "No such loop around this step",
    )
  })

  test("отказы", () => {
    expect(refusal({ repeat: 2, during: "5s" })).toContain("A step has one loop")
    expect(refusal({ until: done })).toContain("needs a limit")
    expect(refusal({ repeat: "$inputs.n" })).toContain("needs `max`")
    expect(refusal({ repeat: 2, maxTimes: 3 })).toContain("does not go with `repeat`")
    expect(refusal({ collect: ["x"] })).toContain("belongs to a loop")
    expect(refusal({ repeat: -1 })).not.toBe("accepted")
    expect(refusal({ repeat: 1.5 })).not.toBe("accepted")
    expect(refusal({ until: "$steps.nope.outputs.x == 1", maxTimes: 2 })).toContain("nope")
    expect(refusal({ during: "2h" })).not.toBe("accepted")
    expect(refusal({ repeat: 1000, pace: "1s" })).toContain("maxDurationSeconds")
    expect(
      flowRefusal({ steps: [request("home", { parameters: [{ name: "a", in: "query", value: "$loop.index" }] })] }),
    ).toContain("no such loop")
  })
})
