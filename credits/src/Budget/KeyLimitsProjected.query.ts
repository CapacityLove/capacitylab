import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { KeyLimits } from "./KeyLimits.projection.ts"

/**
 * Whether the KeyLimits projection has written a command's events into `key_limits`: asked with `atLeast`, it answers
 * once it has.
 */
export class KeyLimitsProjected extends Domain.Query("KeyLimitsProjected", {
  input: { accountId: AccountId },
  success: Schema.Boolean,
  waitsFor: [KeyLimits],
}) {}

export const KeyLimitsProjectedLive = KeyLimitsProjected.toLayer(
  Effect.succeed(
    Effect.fn("KeyLimitsProjected")(function* () {
      return true
    }),
  ),
)
