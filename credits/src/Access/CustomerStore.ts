import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { AccountId } from "../Account/Account.id.ts"
import type { AccessKeyId } from "./AccessKey.id.ts"
import type { AccessTerms } from "./AccessTerms.ts"

/** An `access_keys` row as the Customers projection writes it: every column but `last_used_at`, the edge's. */
export interface KeyRow {
  readonly keyId: AccessKeyId
  readonly accountId: AccountId
  readonly keyHash: string
  readonly hint: string | null
  readonly label: string
  readonly scopes: string
  readonly main: boolean
  readonly expiresAt: number | null
  readonly revokedAt: number | null
  readonly createdBy: string | null
  readonly createdAt: number
}

/** A `keys` row's columns the projection writes: all but `first_used_at` and `last_plan_*`, the edge's. */
export interface AccountRow {
  readonly accountId: AccountId
  readonly label: string
  readonly email: string | null
  readonly clerkUserId: string | null
  readonly hosts: string
  readonly terms: AccessTerms
  readonly mainHint: string | null
  readonly createdAt: number
  readonly revokedAt: number | null
}

/** The label a closed account's row keeps: `keys.label` is never empty, and the person's is gone. */
export const CLOSED_LABEL = "deleted account"

/** One change to `keys` or `access_keys`, as the Customers projection writes it. The sealed values come opened. */
export type CustomerChange =
  | { readonly _tag: "Opened"; readonly account: AccountRow; readonly keys: ReadonlyArray<KeyRow> }
  | { readonly _tag: "KeyIssued"; readonly key: KeyRow }
  | {
      readonly _tag: "Bound"
      readonly accountId: AccountId
      readonly label: string
      readonly email: string | null
      readonly clerkUserId: string | null
    }
  | { readonly _tag: "KeyRevoked"; readonly keyId: AccessKeyId; readonly at: number }
  | { readonly _tag: "KeyRotated"; readonly keyId: AccessKeyId; readonly keyHash: string; readonly hint: string | null }
  | { readonly _tag: "MainHint"; readonly accountId: AccountId; readonly hint: string | null }
  | { readonly _tag: "KeyExtended"; readonly keyId: AccessKeyId; readonly expiresAt: number | null }
  | {
      readonly _tag: "KeyRestored"
      readonly keyId: AccessKeyId
      readonly keyHash: string
      readonly hint: string | null
    }
  | { readonly _tag: "Terms"; readonly accountId: AccountId; readonly terms: AccessTerms }
  | {
      readonly _tag: "Raised"
      readonly accountId: AccountId
      readonly maxRps: number
      readonly maxDurationS: number
      readonly maxConcurrentRuns: number
    }
  | { readonly _tag: "Hosts"; readonly accountId: AccountId; readonly hosts: string }
  | { readonly _tag: "Clerk"; readonly accountId: AccountId; readonly clerkUserId: string | null }
  | { readonly _tag: "Revoked"; readonly accountId: AccountId; readonly at: number }
  | { readonly _tag: "Closed"; readonly accountId: AccountId; readonly at: number }
  | { readonly _tag: "AccountRestated"; readonly account: AccountRow }
  | { readonly _tag: "KeyRestated"; readonly key: KeyRow }
  | {
      readonly _tag: "KeyLimits"
      readonly keyId: AccessKeyId
      readonly run: number | null
      readonly day: number | null
      readonly month: number | null
      readonly maxRps: number | null
      readonly hosts: string | null
    }

/**
 * Where the Customers and KeyLimits projections write: `keys`, `access_keys` and `key_limits` in D1, a list in memory for
 * tests. A failed write is a defect.
 *
 * @effect-expect-leaking RuntimeContext
 */
export class CustomerStore extends Context.Service<
  CustomerStore,
  {
    /** Apply each change in order. A redelivered change writes what it wrote before. */
    readonly apply: (changes: ReadonlyArray<CustomerChange>) => Effect.Effect<void, never, RuntimeContext>
  }
>()("capacitylab-edge/credits/src/Access/CustomerStore") {}

/** The changes in memory, appended to `written` in the order applied: what the model's tests read. */
export const memoryCustomerStore = (written: Array<CustomerChange> = []) =>
  Layer.succeed(
    CustomerStore,
    CustomerStore.of({ apply: (changes) => Effect.sync(() => void written.push(...changes)) }),
  )

export const MemoryCustomerStore = memoryCustomerStore()
