// Общий корпус вердикта ступени (design.md own-generator, «Общий корпус»): входы в
// generator/engine/testdata/golden/stage-verdicts.json пишет человек, ожидаемое — движок
// (`go test ./internal/verdict -update`). Здесь stageVerdict из shared/analysis/verdict.ts обязан дать то же.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { overloadAdvice, overloadText, retransmitText } from "../../shared/analysis/self-check.js"
import {
  DEFAULT_ERRORS_LABEL,
  roomStageVerdict,
  stageMinAnswers,
  stageVerdict,
  type SharedStageSummary,
  type SharedStopCondition,
} from "../../shared/analysis/verdict.js"

type CorpusCase = {
  readonly name: string
  readonly stage: SharedStageSummary
  readonly conditions?: ReadonlyArray<SharedStopCondition>
  readonly elapsed?: number
  readonly invalidSeconds?: number
  readonly expect: unknown
}

const corpus = JSON.parse(
  readFileSync(new URL("../../generator/engine/testdata/golden/stage-verdicts.json", import.meta.url), "utf8"),
) as { readonly cases: ReadonlyArray<CorpusCase> }

test("the corpus covers every stage outcome", () => {
  const outcomes = new Set(corpus.cases.map((c) => (c.expect as { outcome: string }).outcome))
  expect([...outcomes].sort()).toEqual(["fail", "inconclusive", "not_delivered", "pass", "too_few", "unmeasured"])
})

for (const c of corpus.cases) {
  test(`stage verdict equals the engine: ${c.name}`, () => {
    const verdict = stageVerdict(c.stage, {
      ...(c.elapsed === undefined ? {} : { elapsed: c.elapsed }),
      ...(c.invalidSeconds === undefined ? {} : { invalidSeconds: c.invalidSeconds }),
      ...(c.conditions === undefined ? {} : { conditions: c.conditions }),
    })
    const { outcome, conditions, notDelivered } = verdict
    // The Go engine does not know the default error threshold yet: its corpus is compared without that condition.
    const asked = conditions.filter((condition) => condition.label !== DEFAULT_ERRORS_LABEL)
    expect({ outcome, conditions: asked, ...(notDelivered === undefined ? {} : { notDelivered }) }).toEqual(
      c.expect as never,
    )
  })
}

// The minimum answers of a stage (`verdict.MinAnswers` of the engine): the same corpus, written by a human.
const minAnswers = JSON.parse(
  readFileSync(new URL("../../generator/engine/testdata/golden/min-answers.json", import.meta.url), "utf8"),
) as {
  readonly cases: ReadonlyArray<{
    readonly name: string
    readonly conditions: ReadonlyArray<SharedStopCondition>
    readonly minAnswers: number
  }>
}

for (const c of minAnswers.cases) {
  test(`stage minimum answers equal the engine: ${c.name}`, () => {
    expect(stageMinAnswers(c.conditions).answers).toBe(c.minAnswers)
  })
}

// The stage verdict of a search of rooms (`verdict.RoomStage` of the engine): inputs by a human, expect by the engine.
const roomCorpus = JSON.parse(
  readFileSync(new URL("../../generator/engine/testdata/golden/room-stage-verdicts.json", import.meta.url), "utf8"),
) as {
  readonly cases: ReadonlyArray<{
    readonly name: string
    readonly stage: never
    readonly conditions: ReadonlyArray<SharedStopCondition>
    readonly expect: unknown
  }>
}

for (const c of roomCorpus.cases) {
  test(`room stage verdict equals the engine: ${c.name}`, () => {
    const { outcome, conditions } = roomStageVerdict(c.stage, c.conditions)
    const asked = conditions.filter((condition) => condition.label !== DEFAULT_ERRORS_LABEL)
    expect({ outcome, conditions: asked } as never).toEqual(c.expect as never)
  })
}

// The default error threshold: the corpus is shared with the Blood engine (testdata/rules/default-errors.json).
const defaults = JSON.parse(
  readFileSync(new URL("../../test/fixtures/default-errors.json", import.meta.url), "utf8"),
) as typeof corpus

for (const c of defaults.cases) {
  test(`default error threshold: ${c.name}`, () => {
    const { outcome, conditions, notDelivered } = stageVerdict(c.stage, { conditions: c.conditions ?? [] })
    expect({ outcome, conditions, ...(notDelivered === undefined ? {} : { notDelivered }) }).toEqual(c.expect as never)
  })
}

// Why the generator did not deliver (`causes`): shared with the Blood engine (testdata/rules/overload-verdicts.json).
const overloads = JSON.parse(
  readFileSync(new URL("../../test/fixtures/overload-verdicts.json", import.meta.url), "utf8"),
) as typeof corpus

for (const c of overloads.cases) {
  test(`overload: ${c.name}`, () => {
    const { outcome, conditions, notDelivered } = stageVerdict(c.stage, {
      invalidSeconds: c.invalidSeconds ?? 0,
      conditions: c.conditions ?? [],
    })
    expect({ outcome, conditions, ...(notDelivered === undefined ? {} : { notDelivered }) }).toEqual(c.expect as never)
  })
}

// Limits, workflows, labels and iterations: shared with the Blood engine (testdata/rules/limit-verdicts.json).
const limits = JSON.parse(
  readFileSync(new URL("../../test/fixtures/limit-verdicts.json", import.meta.url), "utf8"),
) as typeof corpus

for (const c of limits.cases) {
  test(`limits: ${c.name}`, () => {
    const { outcome, conditions, notDelivered } = stageVerdict(c.stage, { conditions: c.conditions ?? [] })
    const got = { outcome, conditions, ...(notDelivered === undefined ? {} : { notDelivered }) }
    expect(JSON.parse(JSON.stringify(got, (_, value) => (value === "" ? undefined : value)))).toEqual(c.expect)
  })
}

test("overload: words and advice", () => {
  const busy = { causes: [{ code: "thread", seconds: 24, worst: 97 }] }
  expect(overloadText(busy)).toBe("busiest thread 97% of a core, busy for 24 s")
  expect(overloadAdvice(busy, 600)).toBe("use 2 machines for each one of this run, or drop to 600/s")
  const lossy = { causes: [{ code: "network", seconds: 60, worst: 5 }] }
  expect(overloadText(lossy) + overloadAdvice(lossy)).toBe("")
  expect(retransmitText(lossy)).toContain("5% of TCP segments")
})
