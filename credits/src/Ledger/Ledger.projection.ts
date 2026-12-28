import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import { Account } from "../Account/Account.aggregate.ts"
import {
  CreditsCharged,
  CreditsCompensated,
  CreditsGranted,
  CreditsRefunded,
  CreditsReturned,
} from "../Account/Account.events.ts"
import { type LedgerRow, LedgerStore } from "./LedgerStore.ts"

/** The ledger row of a run's compensation by the operator's reason. */
export const compensationRef = (runId: string, ref: string): string => `compensate:${runId}:${ref}`

/** The ledger row of a purchase's return, once its refunds cover `total` credits. */
export const returnRef = (ref: string, total: number): string => `${ref}:returned:${total}`

/**
 * Writes the account's events into the `ledger` table, which every reader sums. The move to the model wrote nothing: its
 * rows are in the ledger already.
 */
export class Ledger extends Domain.Projection("Ledger", {
  from: [Account],
  key: Account,
  on: [CreditsGranted, CreditsCharged, CreditsRefunded, CreditsCompensated, CreditsReturned],
}) {}

export const LedgerLive = Ledger.toLayer(
  Effect.gen(function* () {
    const store = yield* LedgerStore
    return Effect.fn("Ledger")(function* (batch) {
      yield* store.record(
        batch.map(({ key, event, envelope }): LedgerRow => {
          const createdAt = DateTime.toEpochMillis(envelope.at)
          switch (event._tag) {
            case "CreditsGranted":
              return {
                keyId: key.id,
                amount: event.amount,
                kind: event.kind,
                ref: event.ref,
                runId: null,
                note: event.note,
                createdAt,
              }
            case "CreditsCharged":
              return {
                keyId: key.id,
                amount: -event.price,
                kind: "charge",
                ref: `charge:${event.runId}`,
                runId: event.runId,
                note: null,
                createdAt,
              }
            case "CreditsRefunded":
              return {
                keyId: key.id,
                amount: event.amount,
                kind: "refund",
                ref: `refund:${event.runId}`,
                runId: event.runId,
                note: null,
                createdAt,
              }
            case "CreditsReturned":
              // The purchase's grant, taken back: a kind of its own would need the ledger's table rebuilt.
              return {
                keyId: key.id,
                amount: -event.amount,
                kind: "grant",
                ref: returnRef(event.ref, event.total),
                runId: null,
                note: null,
                createdAt,
              }
            case "CreditsCompensated":
              return {
                keyId: key.id,
                amount: event.amount,
                kind: "compensation",
                ref: compensationRef(event.runId, event.ref),
                runId: event.runId,
                note: null,
                createdAt,
              }
          }
        }),
      )
    })
  }),
  { batch: { size: 100, wait: "50 millis" } },
)
