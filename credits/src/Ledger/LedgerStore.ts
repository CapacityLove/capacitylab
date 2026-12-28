import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

/** One `ledger` row, as D1 keeps it. */
export const LedgerRow = Schema.Struct({
  keyId: Schema.String,
  amount: Schema.Int,
  kind: Schema.Literals(["grant", "compensation", "charge", "refund"]),
  ref: Schema.String,
  runId: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
})
export type LedgerRow = typeof LedgerRow.Type

/** A redelivered event writes the same row: anything else under the same `(key_id, ref)` is a fault. */
export const sameRow = (a: LedgerRow, b: LedgerRow) =>
  a.keyId === b.keyId &&
  a.ref === b.ref &&
  a.amount === b.amount &&
  a.kind === b.kind &&
  a.runId === b.runId &&
  a.note === b.note

/** The operator's appeal about a conflict: what the model wrote, and what the ledger already had. */
export const conflictMessage = (written: LedgerRow, existing: LedgerRow) =>
  `ledger_conflict: ${written.ref} — the model wrote ${written.kind} ${written.amount}, the ledger has ` +
  `${existing.kind} ${existing.amount}; the model's balance and SUM(ledger) differ until it is resolved`

/** Logged for the operator, not ignored: the ledger holds another row under this reason. */
export const logConflict = (written: LedgerRow, existing: LedgerRow) =>
  Effect.logError("ledger_conflict").pipe(Effect.annotateLogs({ event: "ledger_conflict", written, existing }))

/**
 * Where the Ledger projection writes. The Worker backs it with D1, tests with memory.
 *
 * Its methods need `RuntimeContext`, the runtime a D1 binding reads: a projection handler is given only that and
 * cannot fail (`Domain.Projection.Handler`), so a failed write is a defect, as a failed `Cloudflare.D1` call is.
 *
 * @effect-expect-leaking RuntimeContext
 */
export class LedgerStore extends Context.Service<
  LedgerStore,
  {
    /** Insert each row; a row already there under its `(key_id, ref)` is compared, not overwritten. */
    readonly record: (rows: ReadonlyArray<LedgerRow>) => Effect.Effect<void, never, RuntimeContext>
    readonly find: (keyId: string, ref: string) => Effect.Effect<LedgerRow | null, never, RuntimeContext>
  }
>()("capacitylab-edge/credits/src/Ledger/LedgerStore") {}

/**
 * The ledger in memory, starting with `seed`: rows written before the move to the model. `onConflict` sees what the
 * D1 store turns into an operator's appeal.
 */
export const memoryLedgerStore = (
  seed: ReadonlyArray<LedgerRow> = [],
  onConflict: (written: LedgerRow, existing: LedgerRow) => void = () => {},
) =>
  Layer.sync(LedgerStore, () => {
    const keyOf = (keyId: string, ref: string) => `${keyId}\u0000${ref}`
    const rows = new Map(seed.map((row) => [keyOf(row.keyId, row.ref), row]))
    return LedgerStore.of({
      record: Effect.fnUntraced(function* (batch) {
        for (const row of batch) {
          const existing = rows.get(keyOf(row.keyId, row.ref))
          if (!existing) rows.set(keyOf(row.keyId, row.ref), row)
          else if (!sameRow(row, existing)) {
            onConflict(row, existing)
            yield* logConflict(row, existing)
          }
        }
      }),
      find: (keyId, ref) => Effect.sync(() => rows.get(keyOf(keyId, ref)) ?? null),
    })
  })

export const MemoryLedgerStore = memoryLedgerStore()
