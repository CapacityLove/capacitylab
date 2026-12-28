import { and, eq, sql } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import type { DrizzleD1Database } from "drizzle-orm/d1"
import { accessKeys, keyLimits, keys } from "../../src/db/schema.ts"
import { type AccountRow, CLOSED_LABEL, type CustomerChange, type KeyRow } from "../src/Access/CustomerStore.ts"

const accountValues = (row: AccountRow) => ({
  id: row.accountId,
  label: row.label,
  email: row.email,
  clerkUserId: row.clerkUserId,
  allowedHosts: row.hosts,
  ...row.terms,
  keyHint: row.mainHint,
  createdAt: row.createdAt,
  revokedAt: row.revokedAt,
})

const keyValues = (row: KeyRow) => ({
  id: row.keyId,
  keyId: row.accountId,
  keyHash: row.keyHash,
  keyHint: row.hint,
  label: row.label,
  scopes: row.scopes,
  isMain: row.main,
  expiresAt: row.expiresAt,
  revokedAt: row.revokedAt,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
})

/**
 * A key's row, once its account's row is there: an account's keys may come before the account in one commit, and
 * the account's change writes them itself. A key already written writes nothing.
 */
const insertKey = (db: DrizzleD1Database, row: KeyRow) => {
  const values = keyValues(row)
  return db
    .insert(accessKeys)
    .select(
      db
        .select({
          id: sql`${values.id}`.as("id"),
          keyId: keys.id,
          keyHash: sql`${values.keyHash}`.as("key_hash"),
          keyHint: sql`${values.keyHint}`.as("key_hint"),
          label: sql`${values.label}`.as("label"),
          scopes: sql`${values.scopes}`.as("scopes"),
          isMain: sql`${values.isMain ? 1 : 0}`.as("is_main"),
          expiresAt: sql`${values.expiresAt}`.as("expires_at"),
          revokedAt: sql`${values.revokedAt}`.as("revoked_at"),
          lastUsedAt: sql`null`.as("last_used_at"),
          createdBy: sql`${values.createdBy}`.as("created_by"),
          createdAt: sql`${values.createdAt}`.as("created_at"),
        })
        .from(keys)
        .where(eq(keys.id, values.keyId)),
    )
    .onConflictDoNothing()
}

/**
 * The statements of one change into `keys` and `access_keys`: the model's columns only, never `first_used_at`,
 * `last_plan_*` or `last_used_at`. Each sets what the model holds, so a redelivered change writes the same.
 */
export const customerStatements = (
  db: DrizzleD1Database,
  change: CustomerChange,
): ReadonlyArray<BatchItem<"sqlite">> => {
  switch (change._tag) {
    case "Opened":
      return [
        db.insert(keys).values(accountValues(change.account)).onConflictDoNothing(),
        ...change.keys.map((key) => insertKey(db, key)),
      ]
    case "KeyIssued":
      return [insertKey(db, change.key)]
    case "Bound":
      return [
        db
          .update(keys)
          .set({ label: change.label, email: change.email, clerkUserId: change.clerkUserId })
          .where(eq(keys.id, change.accountId)),
      ]
    case "KeyRevoked":
      return [db.update(accessKeys).set({ revokedAt: change.at }).where(eq(accessKeys.id, change.keyId))]
    case "KeyRotated":
      return [
        db
          .update(accessKeys)
          .set({ keyHash: change.keyHash, keyHint: change.hint })
          .where(eq(accessKeys.id, change.keyId)),
      ]
    // Восстановленный main — живой и без срока, как в модели.
    case "KeyRestored":
      return [
        db
          .update(accessKeys)
          .set({ keyHash: change.keyHash, keyHint: change.hint, revokedAt: null, expiresAt: null })
          .where(eq(accessKeys.id, change.keyId)),
      ]
    case "MainHint":
      return [db.update(keys).set({ keyHint: change.hint }).where(eq(keys.id, change.accountId))]
    case "KeyExtended":
      return [db.update(accessKeys).set({ expiresAt: change.expiresAt }).where(eq(accessKeys.id, change.keyId))]
    case "Terms":
      return [db.update(keys).set(change.terms).where(eq(keys.id, change.accountId))]
    case "Raised":
      return [
        db
          .update(keys)
          .set({
            maxRps: change.maxRps,
            maxDurationS: change.maxDurationS,
            maxConcurrentRuns: change.maxConcurrentRuns,
          })
          .where(eq(keys.id, change.accountId)),
      ]
    case "Hosts":
      return [db.update(keys).set({ allowedHosts: change.hosts }).where(eq(keys.id, change.accountId))]
    case "Clerk":
      return [db.update(keys).set({ clerkUserId: change.clerkUserId }).where(eq(keys.id, change.accountId))]
    case "Revoked":
      return [db.update(keys).set({ revokedAt: change.at }).where(eq(keys.id, change.accountId))]
    case "Closed":
      // The person is gone from the rows; their keys stop working, the run history stays with the account.
      return [
        db
          .update(keys)
          .set({
            label: CLOSED_LABEL,
            email: null,
            clerkUserId: null,
            keyHint: null,
            revokedAt: sql`coalesce(${keys.revokedAt}, ${change.at})`,
          })
          .where(eq(keys.id, change.accountId)),
        db
          .update(accessKeys)
          .set({ keyHint: null, revokedAt: sql`coalesce(${accessKeys.revokedAt}, ${change.at})` })
          .where(eq(accessKeys.keyId, change.accountId)),
      ]
    case "AccountRestated": {
      const { id, ...values } = accountValues(change.account)
      return [
        db
          .insert(keys)
          .values({ id, ...values })
          .onConflictDoUpdate({ target: keys.id, set: values }),
      ]
    }
    // Своя таблица: пределы нового ключа модель записывает раньше самого ключа.
    case "KeyLimits": {
      const values = {
        maxRunCredits: change.run,
        maxDayCredits: change.day,
        maxMonthCredits: change.month,
        maxRps: change.maxRps,
        allowedHosts: change.hosts,
      }
      return [
        db
          .insert(keyLimits)
          .values({ accessKeyId: change.keyId, ...values })
          .onConflictDoUpdate({ target: keyLimits.accessKeyId, set: values }),
      ]
    }
    case "KeyRestated": {
      const { id, ...values } = keyValues(change.key)
      return [
        db
          .update(accessKeys)
          .set(values)
          .where(and(eq(accessKeys.id, id), eq(accessKeys.keyId, values.keyId))),
        insertKey(db, change.key),
      ]
    }
  }
}
