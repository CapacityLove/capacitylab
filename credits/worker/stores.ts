// The model's projections write into the edge's D1: the ledger, the invites' directory and the model's columns of
// `runs`. Each store is drizzle over a D1 its caller resolves (the Worker's binding in D1Stores.ts, a test's env.DB),
// so `typecheck` checks the columns against src/db/schema.ts. A failed call is a defect: a projection cannot fail.
import type { D1Database } from "@cloudflare/workers-types"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { and, eq, sql } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { drizzle } from "drizzle-orm/d1"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { feedback, invites, ledger } from "../../src/db/schema.ts"
import type { InviteKey } from "../src/Invite/Invite.id.ts"
import { type InviteChange, InviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { conflictMessage, LedgerRow, LedgerStore, logConflict, sameRow } from "../src/Ledger/LedgerStore.ts"
import { CustomerStore } from "../src/Access/CustomerStore.ts"
import { RunStore } from "../src/Run/RunStore.ts"
import { ScheduleStore } from "../src/Schedule/ScheduleStore.ts"
import { customerStatements } from "./customerStatement.ts"
import { runStatements } from "./runStatement.ts"
import { scheduleStatement } from "./scheduleStatement.ts"

/** The D1 the stores write to, resolved per call: a Worker's binding is read in its request's runtime. */
export type D1Of = Effect.Effect<D1Database, never, RuntimeContext>

const ormOf = (d1: D1Of) => Effect.map(d1, (database) => drizzle(database))
type Orm = Effect.Success<ReturnType<typeof ormOf>>

/** A row the ledger cannot read is a broken store: a defect, as a failed D1 call is. */
const decodeRow = (row: unknown) => Schema.decodeUnknownEffect(Schema.NullOr(LedgerRow))(row).pipe(Effect.orDie)

const ledgerColumns = {
  keyId: ledger.keyId,
  amount: ledger.amount,
  kind: ledger.kind,
  ref: ledger.ref,
  runId: ledger.runId,
  note: ledger.note,
  createdAt: ledger.createdAt,
}

/** The Ledger projection's rows in the `ledger` table that every reader sums. */
export const ledgerStoreOver = (d1: D1Of) => {
  const orm = ormOf(d1)
  const find = (keyId: string, ref: string) =>
    Effect.flatMap(orm, (db) =>
      Effect.promise(() =>
        db
          .select(ledgerColumns)
          .from(ledger)
          .where(and(eq(ledger.keyId, keyId), eq(ledger.ref, ref)))
          .limit(1),
      ),
    ).pipe(Effect.flatMap(([row]) => decodeRow(row ?? null)))
  const insert = (db: Orm, row: LedgerRow) =>
    db
      .insert(ledger)
      .values({
        keyId: row.keyId,
        amount: row.amount,
        kind: row.kind,
        ref: row.ref,
        runId: row.runId,
        note: row.note,
        createdAt: row.createdAt,
      })
      .onConflictDoNothing({ target: [ledger.keyId, ledger.ref] })
  return LedgerStore.of({
    record: Effect.fnUntraced(function* (rows) {
      const db = yield* orm
      const [first, ...rest] = rows.map((row) => insert(db, row))
      if (first === undefined) return
      const results = yield* Effect.promise(() => db.batch([first, ...rest]))
      // A redelivered event finds its own row; another row under the same reason is the operator's to look at.
      for (const [index, row] of rows.entries()) {
        if (results[index]?.meta.changes) continue
        const existing = yield* find(row.keyId, row.ref)
        if (!existing || sameRow(row, existing)) continue
        yield* logConflict(row, existing)
        // An open appeal in GET /admin/feedback, as the edge raises for its own faults.
        yield* Effect.promise(() =>
          db.insert(feedback).values({
            id: `fb_${crypto.randomUUID()}`,
            keyId: row.keyId,
            runId: row.runId,
            source: "generator",
            message: conflictMessage(row, existing),
            status: "open",
            createdAt: row.createdAt,
            updatedAt: row.createdAt,
          }),
        )
      }
    }),
    find,
  })
}

/** The InviteDirectory projection's rows: `invites`, which the edge lists for the operator. */
export const inviteDirectoryStoreOver = (d1: D1Of) => {
  const orm = ormOf(d1)
  const byKey = (key: InviteKey) => eq(invites.tokenHash, key)
  const statements = (db: Orm, change: InviteChange): Array<BatchItem<"sqlite">> => {
    switch (change._tag) {
      case "Issued":
        return [
          db
            .insert(invites)
            .values({
              id: change.inviteId,
              tokenHash: change.key,
              label: change.label,
              maxRps: change.maxRps,
              maxDurationS: change.maxDurationS,
              maxConcurrentRuns: change.maxConcurrentRuns,
              credits: change.credits,
              maxUses: change.maxUses,
              usedCount: 0,
              expiresAt: change.expiresAt,
              createdAt: change.at,
            })
            .onConflictDoNothing(),
        ]
      case "Bound":
        return [db.update(invites).set({ emailKey: change.emailKey }).where(byKey(change.key))]
      case "Claimed":
        return [
          db
            .update(invites)
            .set({ usedCount: sql`MAX(${invites.usedCount}, ${change.usedAfter})` })
            .where(byKey(change.key)),
        ]
      case "Revoked":
        return [
          db
            .update(invites)
            .set({ revokedAt: sql`COALESCE(${invites.revokedAt}, ${change.at})` })
            .where(byKey(change.key)),
        ]
    }
  }
  return InviteDirectoryStore.of({
    apply: Effect.fnUntraced(function* (changes) {
      const db = yield* orm
      const [first, ...rest] = changes.flatMap((change) => statements(db, change))
      if (first !== undefined) yield* Effect.promise(() => db.batch([first, ...rest]))
    }),
    find: Effect.fnUntraced(function* (key) {
      const db = yield* orm
      const [row] = yield* Effect.promise(() => db.select().from(invites).where(byKey(key)).limit(1))
      if (row === undefined) return null
      return {
        key,
        inviteId: row.id,
        label: row.label,
        maxRps: row.maxRps,
        maxDurationS: row.maxDurationS,
        maxConcurrentRuns: row.maxConcurrentRuns,
        credits: row.credits,
        maxUses: row.maxUses,
        expiresAt: row.expiresAt,
        used: row.usedCount,
        revokedAt: row.revokedAt,
        createdAt: row.createdAt,
        emailKey: row.emailKey,
      }
    }),
  })
}

/** The Runs projection's writes into the edge's `runs` and `run_parts`. */
export const runStoreOver = (d1: D1Of) => {
  const orm = ormOf(d1)
  return RunStore.of({
    apply: (changes) =>
      Effect.flatMap(orm, (db) => {
        const [first, ...rest] = changes.flatMap((change) => runStatements(db, change))
        return first === undefined ? Effect.void : Effect.promise(() => db.batch([first, ...rest]))
      }).pipe(Effect.asVoid),
  })
}

/** The Customers projection's writes into the edge's `keys` and `access_keys`, in one batch. */
export const customerStoreOver = (d1: D1Of) => {
  const orm = ormOf(d1)
  return CustomerStore.of({
    apply: (changes) =>
      Effect.flatMap(orm, (db) => {
        const [first, ...rest] = changes.flatMap((change) => customerStatements(db, change))
        return first === undefined ? Effect.void : Effect.promise(() => db.batch([first, ...rest]))
      }).pipe(Effect.asVoid),
  })
}

/** The Schedules projection's writes into the edge's `scheduled_runs`. */
export const scheduleStoreOver = (d1: D1Of) => {
  const orm = ormOf(d1)
  return ScheduleStore.of({
    apply: (changes) =>
      Effect.flatMap(orm, (db) => {
        const [first, ...rest] = changes.map((change) => scheduleStatement(db, change))
        return first === undefined ? Effect.void : Effect.promise(() => db.batch([first, ...rest]))
      }).pipe(Effect.asVoid),
  })
}

/** The stores over one D1. */
export const storesOver = (d1: D1Of) =>
  Layer.mergeAll(
    Layer.succeed(LedgerStore, ledgerStoreOver(d1)),
    Layer.succeed(InviteDirectoryStore, inviteDirectoryStoreOver(d1)),
    Layer.succeed(RunStore, runStoreOver(d1)),
    Layer.succeed(CustomerStore, customerStoreOver(d1)),
    Layer.succeed(ScheduleStore, scheduleStoreOver(d1)),
  )
