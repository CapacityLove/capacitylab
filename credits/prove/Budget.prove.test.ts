import * as Prove from "@alchemy.run/domain/Prove"
import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { KeyBudget } from "../src/Budget/KeyBudget.aggregate.ts"
import { launching, proved, releasing, source } from "./decisions.ts"

// Proved for every state and input: what a key spent never goes below zero, and no launch takes it over its day or month.
it.effect("the rules of a key's budget are proved", () =>
  Effect.gen(function* () {
    const report = yield* Prove.report(KeyBudget, {
      source: source("../src/Budget/KeyBudget.aggregate.ts"),
      decisions: [launching, releasing],
    })
    expect(proved(report), Prove.render(report)).toBe(true)
  }).pipe(Effect.provide(NodeServices.layer)),
)
