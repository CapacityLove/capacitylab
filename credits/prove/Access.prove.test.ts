import * as Prove from "@alchemy.run/domain/Prove"
import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AccessKey } from "../src/Access/AccessKey.aggregate.ts"
import { ClerkUser } from "../src/Access/ClerkUser.aggregate.ts"
import { Customer } from "../src/Access/Customer.aggregate.ts"
import {
  accountClosing,
  claiming,
  extending,
  guestBinding,
  issuing,
  lapsing,
  opening,
  proved,
  relinking,
  restoring,
  revoking,
  rotating,
  source,
} from "./decisions.ts"

const keyDecisions = [
  opening,
  guestBinding,
  issuing,
  lapsing,
  rotating,
  revoking,
  extending,
  restoring,
  relinking,
  accountClosing,
]

// Proved for every state and input, after any number of commands: an account holds at most 20 live keys and counts
// them right, its limits are at least one and an invite only raises them, a closed account forgets its person and
// never comes back, a key keeps its account, and a Clerk user moves between accounts only through no account.
it.effect("the rules of accounts, keys and Clerk users are proved", () =>
  Effect.gen(function* () {
    const reports = [
      yield* Prove.report(Customer, {
        source: source("../src/Access/Customer.aggregate.ts"),
        decisions: [...keyDecisions, claiming],
      }),
      yield* Prove.report(AccessKey, {
        source: source("../src/Access/AccessKey.aggregate.ts"),
        decisions: keyDecisions,
      }),
      yield* Prove.report(ClerkUser, {
        source: source("../src/Access/ClerkUser.aggregate.ts"),
        decisions: keyDecisions,
      }),
    ]
    const decisions = []
    for (const { decision, source } of [...keyDecisions, claiming])
      decisions.push(yield* Prove.decisionReport(decision, { source }))
    const failed = [
      ...reports.filter((report) => !proved(report)).map(Prove.render),
      ...decisions.filter((report) => !Prove.decisionProved(report)).map(Prove.renderDecision),
    ]
    expect(failed.join("\n\n")).toBe("")
  }).pipe(Effect.provide(NodeServices.layer)),
)
