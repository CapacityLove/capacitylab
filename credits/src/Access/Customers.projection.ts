import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AccountId } from "../Account/Account.id.ts"
import { AccessKey } from "./AccessKey.aggregate.ts"
import {
  AccessKeyCarriedOver,
  AccessKeyExtended,
  AccessKeyIssued,
  AccessKeyLapsed,
  AccessKeyRestated,
  AccessKeyRestored,
  AccessKeyRevoked,
  AccessKeyRotated,
} from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import type { AccessKeyState } from "./AccessKeyState.ts"
import { Customer } from "./Customer.aggregate.ts"
import {
  ClerkRelinked,
  CustomerBound,
  CustomerCarriedOver,
  CustomerClosed,
  CustomerOpened,
  CustomerRestated,
  CustomerRevoked,
  HostsSet,
  KeysCounted,
  MainHintSet,
  MainRestored,
  TermsRaised,
  TermsSet,
} from "./Customer.events.ts"
import type { CustomerState } from "./CustomerState.ts"
import { type AccountRow, CLOSED_LABEL, type CustomerChange, CustomerStore, type KeyRow } from "./CustomerStore.ts"
import type { NewKey } from "./NewKey.ts"
import { Personal } from "./Personal.ts"

/** How many instances the projection writes from: few, so a new account's first write meets one already listed. */
const SHARDS = 16

/** The instance an account's changes, and its keys', go to. */
export const customerShardOf = (accountId: string): string =>
  `customers-${[...accountId].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % SHARDS}`

/**
 * Writes accounts and their keys into `keys` and `access_keys`. A key goes to its account's instance, so an account's
 * row and its keys' rows are written by one instance in order. Counting, lapses and the move to the model write nothing: the
 * rows show them already.
 */
export class Customers extends Domain.Projection("Customers", {
  from: [Customer, AccessKey],
  key: Schema.String,
  keyOf: {
    Customer: ({ source }) => customerShardOf(source.id),
    AccessKey: ({ event }) => customerShardOf(event.accountId),
  },
  on: [
    CustomerOpened,
    CustomerBound,
    KeysCounted,
    MainHintSet,
    MainRestored,
    TermsSet,
    TermsRaised,
    HostsSet,
    ClerkRelinked,
    CustomerRevoked,
    CustomerClosed,
    CustomerCarriedOver,
    CustomerRestated,
    AccessKeyIssued,
    AccessKeyRotated,
    AccessKeyRevoked,
    AccessKeyLapsed,
    AccessKeyExtended,
    AccessKeyRestored,
    AccessKeyCarriedOver,
    AccessKeyRestated,
  ],
}) {}

export const CustomersLive = Customers.toLayer(
  Effect.gen(function* () {
    const store = yield* CustomerStore
    const vault = yield* Domain.Vault
    // A shredded value opens to nothing: its account was closed.
    const open = (value: Personal) => vault.open(Personal, value).pipe(Effect.map(Option.getOrNull), Effect.orDie)
    const openOrNull = (value: Personal | null) => (value === null ? Effect.succeed(null) : open(value))
    const accountRow = Effect.fnUntraced(function* (
      accountId: AccountId,
      state: Exclude<CustomerState, { _tag: "None" }>,
    ) {
      const closed = state._tag === "Revoked" && state.closed
      return {
        accountId,
        label: closed ? CLOSED_LABEL : ((yield* open(state.label)) ?? CLOSED_LABEL),
        email: yield* openOrNull(state.email),
        clerkUserId: state.clerk === null ? null : yield* open(state.clerk.id),
        hosts: state.hosts,
        terms: state.terms,
        mainHint: state.mainHint,
        createdAt: state.createdAt,
        revokedAt: state._tag === "Revoked" ? state.at : null,
      } satisfies AccountRow
    })
    const keyRow = (keyId: AccessKeyId, state: Exclude<AccessKeyState, { _tag: "None" }>): KeyRow => ({
      keyId,
      accountId: state.accountId,
      keyHash: state.secretHash,
      hint: state.hint,
      label: state.label,
      scopes: state.scopes,
      main: state.main,
      expiresAt: state.expiresAt,
      revokedAt: state._tag === "Revoked" ? state.at : null,
      createdBy: state.createdBy,
      createdAt: state.createdAt,
    })
    const newKeyRow = (accountId: AccountId, key: NewKey, main: boolean, at: number): KeyRow => ({
      keyId: key.id,
      accountId,
      keyHash: key.secretHash,
      hint: key.hint,
      label: key.label,
      scopes: key.scopes,
      main,
      expiresAt: null,
      revokedAt: null,
      createdBy: null,
      createdAt: at,
    })
    return Effect.fn("Customers")(function* (batch) {
      const changes: Array<CustomerChange> = []
      for (const { source, event } of batch) {
        switch (event._tag) {
          case "CustomerOpened": {
            const accountId = AccountId.make(source.id)
            changes.push({
              _tag: "Opened",
              account: yield* accountRow(accountId, { ...event, _tag: "Open" }),
              keys: [
                newKeyRow(accountId, event.mainKey, true, event.createdAt),
                ...(event.guestKey === null ? [] : [newKeyRow(accountId, event.guestKey, false, event.createdAt)]),
              ],
            })
            break
          }
          case "CustomerBound":
            changes.push({
              _tag: "Bound",
              accountId: AccountId.make(source.id),
              label: (yield* open(event.label)) ?? CLOSED_LABEL,
              email: yield* openOrNull(event.email),
              clerkUserId: yield* open(event.clerk.id),
            })
            break
          case "MainHintSet":
          case "MainRestored":
            changes.push({ _tag: "MainHint", accountId: AccountId.make(source.id), hint: event.hint })
            break
          case "TermsSet":
            changes.push({ _tag: "Terms", accountId: AccountId.make(source.id), terms: event.terms })
            break
          case "TermsRaised":
            changes.push({
              _tag: "Raised",
              accountId: AccountId.make(source.id),
              maxRps: event.maxRps,
              maxDurationS: event.maxDurationS,
              maxConcurrentRuns: event.maxConcurrentRuns,
            })
            break
          case "HostsSet":
            changes.push({ _tag: "Hosts", accountId: AccountId.make(source.id), hosts: event.hosts })
            break
          case "ClerkRelinked":
            changes.push({
              _tag: "Clerk",
              accountId: AccountId.make(source.id),
              clerkUserId: event.clerk === null ? null : yield* open(event.clerk.id),
            })
            break
          case "CustomerRevoked":
            changes.push({ _tag: "Revoked", accountId: AccountId.make(source.id), at: event.at })
            break
          case "CustomerClosed":
            changes.push({ _tag: "Closed", accountId: AccountId.make(source.id), at: event.at })
            break
          case "CustomerRestated":
            if (event.state._tag !== "None")
              changes.push({
                _tag: "AccountRestated",
                account: yield* accountRow(AccountId.make(source.id), event.state),
              })
            break
          case "AccessKeyIssued":
            changes.push({ _tag: "KeyIssued", key: keyRow(AccessKeyId.make(source.id), { ...event, _tag: "Live" }) })
            break
          case "AccessKeyRotated":
            changes.push({
              _tag: "KeyRotated",
              keyId: AccessKeyId.make(source.id),
              keyHash: event.secretHash,
              hint: event.hint,
            })
            break
          case "AccessKeyRevoked":
            changes.push({ _tag: "KeyRevoked", keyId: AccessKeyId.make(source.id), at: event.at })
            break
          case "AccessKeyExtended":
            changes.push({ _tag: "KeyExtended", keyId: AccessKeyId.make(source.id), expiresAt: event.expiresAt })
            break
          case "AccessKeyRestored":
            changes.push({
              _tag: "KeyRestored",
              keyId: AccessKeyId.make(source.id),
              keyHash: event.secretHash,
              hint: event.hint,
            })
            break
          case "AccessKeyRestated":
            if (event.state._tag !== "None")
              changes.push({ _tag: "KeyRestated", key: keyRow(AccessKeyId.make(source.id), event.state) })
            break
          // The count, a lapse and the move to the model change nothing a row shows.
          case "KeysCounted":
          case "CustomerCarriedOver":
          case "AccessKeyLapsed":
          case "AccessKeyCarriedOver":
            break
        }
      }
      yield* store.apply(changes)
    })
  }),
  { batch: { size: 100, wait: "50 millis" } },
)
