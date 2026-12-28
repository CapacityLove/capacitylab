import * as Domain from "@alchemy.run/domain"
import * as Verify from "@alchemy.run/domain/Verify"
import { NodeServices } from "@effect/platform-node"
import * as Effect from "effect/Effect"
import { it } from "vitest"
import { CreditsModel } from "../src/Credits.model.ts"

// Accounts and keys, apart from money and runs (Credits.verify.test.ts): together every sequence of two does not end
// in minutes. One instance of each aggregate: the decisions that read two (a relink, a guest binding) have their
// stories in AccessRules.story.test.ts.
class AccessApi extends Domain.Api(
  "AccessApi",
  {
    model: CreditsModel,
    commands: [
      "OpenAccount",
      "BindGuest",
      "IssueAccessKey",
      "LapseAccessKey",
      "RotateAccessKey",
      "RevokeAccessKey",
      "ExtendAccessKey",
      "RestoreMain",
      "SetTerms",
      "SetHosts",
      "Relink",
      "RevokeAccount",
      "CloseAccount",
      "RestateCustomer",
      "RestateAccessKey",
    ],
    views: [],
    queries: [],
  },
  { description: "The access commands of CreditsApi, for Verify." },
) {}

it(
  "the access model keeps its rules",
  () =>
    Verify.model(CreditsModel, {
      apis: [AccessApi],
      instances: 1,
      // Forgetting shreds a closed account's personal data in the Vault: the explorer does not run a Vault, so the
      // sequences cannot follow it. That a closed account's data stays shredded is checked by AccountCheck.
      allow: { skipped: ["Forgetting"] },
      require: {
        proved: [
          "Customer.HeldNotNegative",
          "Customer.ClosedForgets",
          "Customer.RevokedStaysRevoked",
          "Customer.ClosedStaysClosed",
          "AccessKey.KeepsAccount",
          "ClerkUser.NeverMovesDirectly",
          "IssueAccessKey.WithinLimit",
          "IssueAccessKey.CountsHeld",
          "Relink.BothOrNone",
        ],
      },
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise),
  600_000,
)
