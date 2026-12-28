import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Ledger } from "./Ledger.projection.ts"
import { LedgerRow, LedgerStore } from "./LedgerStore.ts"

/** One ledger row by its reason. With `atLeast` it waits until the projection has written the command's events. */
export class LedgerEntry extends Domain.Query("LedgerEntry", {
  input: { keyId: Schema.String, ref: Schema.String },
  success: Schema.NullOr(LedgerRow),
  waitsFor: [Ledger],
}) {}

export const LedgerEntryLive = LedgerEntry.toLayer(
  Effect.gen(function* () {
    const store = yield* LedgerStore
    return Effect.fn("LedgerEntry")(function* ({ keyId, ref }) {
      return yield* store.find(keyId, ref)
    })
  }),
)
