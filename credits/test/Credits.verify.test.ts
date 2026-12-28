import * as Verify from "@alchemy.run/domain/Verify"
import { NodeServices } from "@effect/platform-node"
import * as Effect from "effect/Effect"
import { it } from "vitest"
import * as Domain from "@alchemy.run/domain"
import { CreditsModel } from "../src/Credits.model.ts"

// Money and runs only: with the access commands every sequence of two would not end in minutes. Those have their
// own pass in Access.verify.test.ts; the rules of both are proved for any number of commands by `bun run prove`.
class MoneyApi extends Domain.Api(
  "MoneyApi",
  {
    model: CreditsModel,
    commands: [
      "GrantCredits",
      "ReturnPurchase",
      "IssueInvite",
      "RevokeInvite",
      "ClaimInvite",
      "SetKeyBudget",
      "LaunchRun",
      "AbandonLaunch",
      "ClaimPart",
      "EndPart",
      "StartRun",
      "RequestStop",
      "CloseRun",
      "ConfirmMachinesGone",
      "CompensateRun",
    ],
    views: [],
    queries: [],
  },
  { description: "The money and run commands of CreditsApi, for Verify." },
) {}

// Every sequence of commands through the Api, each event delivered twice, and random longer ones.
it(
  "the credits model keeps its rules",
  () =>
    Verify.model(CreditsModel, {
      apis: [MoneyApi],
      require: {
        proved: [
          "Account.NeverOverdrawn",
          "GrantCredits.ReasonUsedOnce",
          "ReturnPurchase.ReturnOnlyTakes",
          "ReturnPurchase.ReturnedOnlyGrows",
          "Invite.UsedWithinMax",
          "ClaimInvite.ClaimedOnce",
          "Run.PriceIsPositive",
          "Run.PartsAddUp",
          "Run.ChargeAddsUp",
          "LaunchRun.LaunchedOnce",
          "KeyBudget.SpentNotNegative",
          "LaunchRun.WithinBudget",
          "CloseRun.ClosedOnce",
          "ConfirmMachinesGone.RefundedOnce",
          "Run.CompensationBounded",
          "CompensateRun.CompensationOnlyGrows",
        ],
      },
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise),
  600_000,
)
