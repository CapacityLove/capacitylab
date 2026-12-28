import * as Prove from "@alchemy.run/domain/Prove"
import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { Schedule } from "../src/Schedule/Schedule.aggregate.ts"
import { planningStep, source } from "./decisions.ts"

// Proved for every state and input, after any number of commands: an ended schedule stays ended with its own run, a
// program has no more steps than it may have, they never grow back, and it goes on to one next step.
it.effect("the rules of a schedule are proved", () =>
  Effect.gen(function* () {
    const report = yield* Prove.report(Schedule, {
      source: source("../src/Schedule/Schedule.aggregate.ts"),
      decisions: [planningStep],
    })
    expect(Prove.proved(report), Prove.render(report)).toBe(true)
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.effect("the decision about a program's next step is proved", () =>
  Effect.gen(function* () {
    const report = yield* Prove.decisionReport(planningStep.decision, { source: planningStep.source })
    expect(Prove.decisionProved(report), Prove.renderDecision(report)).toBe(true)
  }).pipe(Effect.provide(NodeServices.layer)),
)
