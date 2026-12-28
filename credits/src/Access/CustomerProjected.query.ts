import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { Customers } from "./Customers.projection.ts"

/**
 * Whether the Customers projection has written a command's events into `keys` and `access_keys`: asked with
 * `atLeast`, it answers once it has. The edge reads the rows itself.
 */
export class CustomerProjected extends Domain.Query("CustomerProjected", {
  input: { accountId: AccountId },
  success: Schema.Boolean,
  waitsFor: [Customers],
}) {}

export const CustomerProjectedLive = CustomerProjected.toLayer(
  Effect.succeed(
    Effect.fn("CustomerProjected")(function* () {
      return true
    }),
  ),
)
