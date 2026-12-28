import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Credits } from "../Credits.ts"
import { Account } from "./Account.aggregate.ts"
import { AccountId } from "./Account.id.ts"

/** The account's balance as the model holds it: for a grant it does not send, and for the reconciliation. */
export class AccountBalance extends Domain.Query("AccountBalance", {
  input: { keyId: Schema.String },
  success: Credits,
}) {}

export const AccountBalanceLive = AccountBalance.toLayer(
  Effect.gen(function* () {
    const accounts = yield* Account
    return Effect.fn("AccountBalance")(function* ({ keyId }) {
      return (yield* accounts.get(Account.ref(AccountId.make(keyId)))).balance
    })
  }),
)
