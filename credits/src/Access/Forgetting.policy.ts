import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import { Customer } from "./Customer.aggregate.ts"
import { CustomerClosed } from "./Customer.events.ts"

/** Whenever an account is closed, shred its key: its email, label and Clerk id stop opening everywhere in its history. */
export class Forgetting extends Domain.Policy("Forgetting", { from: Customer, on: [CustomerClosed] }) {}

export const ForgettingLive = Forgetting.toLayer(
  Effect.gen(function* () {
    const vault = yield* Domain.Vault
    // Shredding twice shreds nothing more: a redelivery is safe. A Vault that fails is retried by the delivery.
    return Effect.fn("Forgetting")(function* ({ source }) {
      yield* vault.shred(source.id).pipe(Effect.orDie)
    })
  }),
)
