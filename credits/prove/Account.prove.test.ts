import * as Prove from "@alchemy.run/domain/Prove"
import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { Account } from "../src/Account/Account.aggregate.ts"
import { GrantReason } from "../src/Grant/GrantReason.aggregate.ts"
import { Invite } from "../src/Invite/Invite.aggregate.ts"
import {
  claiming,
  closing,
  compensating,
  granting,
  launching,
  proved,
  releasing,
  returning,
  source,
} from "./decisions.ts"

// Proved for every state and input, after any number of commands: the balance never goes below zero, a reason adds
// credits once, an invite is never used past its uses and an account takes it once.
it.effect("the rules of accounts, grants and invites are proved", () =>
  Effect.gen(function* () {
    const reports = [
      // Granting goes first: listed after a decision whose file reaches the same modules, the prover misses it.
      yield* Prove.report(Account, {
        source: source("../src/Account/Account.aggregate.ts"),
        decisions: [granting, returning, claiming, launching, closing, releasing, compensating],
      }),
      yield* Prove.report(GrantReason, {
        source: source("../src/Grant/GrantReason.aggregate.ts"),
        decisions: [granting, returning, claiming],
      }),
      yield* Prove.report(Invite, { source: source("../src/Invite/Invite.aggregate.ts"), decisions: [claiming] }),
    ]
    for (const report of reports) expect(proved(report), Prove.render(report)).toBe(true)
    for (const { decision, source } of [granting, returning, claiming]) {
      const report = yield* Prove.decisionReport(decision, { source })
      expect(Prove.decisionProved(report), Prove.renderDecision(report)).toBe(true)
    }
  }).pipe(Effect.provide(NodeServices.layer)),
)
