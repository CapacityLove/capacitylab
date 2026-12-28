import * as Prove from "@alchemy.run/domain/Prove"
import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { Run } from "../src/Run/Run.aggregate.ts"
import { closing, compensating, launching, proved, releasing, source } from "./decisions.ts"

// Proved for every state and input, after any number of commands: a run is launched and closed once; its plan adds up;
// its parts claim and end within the plan's rates, and what they pay stays within their rates for the plan's minutes;
// its charge and refund add up to its price, and its refund goes back once its machines are gone; the operator gives
// back at most its charge.
it.effect("the rules of a run are proved", () =>
  Effect.gen(function* () {
    const report = yield* Prove.report(Run, {
      source: source("../src/Run/Run.aggregate.ts"),
      decisions: [launching, closing, releasing, compensating],
    })
    expect(proved(report), Prove.render(report)).toBe(true)
  }).pipe(Effect.provide(NodeServices.layer)),
)

// Each decision about a run's money, on its own: what it reads and records keeps every rule.
it.effect("the decisions about a run are proved", () =>
  Effect.gen(function* () {
    for (const { decision, source } of [launching, closing, releasing, compensating]) {
      const report = yield* Prove.decisionReport(decision, { source })
      expect(Prove.decisionProved(report), Prove.renderDecision(report)).toBe(true)
    }
  }).pipe(Effect.provide(NodeServices.layer)),
)
