import * as Domain from "@alchemy.run/domain"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyLapsed } from "./AccessKey.events.ts"
import { Customer } from "./Customer.aggregate.ts"
import { KeysCounted } from "./Customer.events.ts"
import { LapseAccessKey } from "./LapseAccessKey.command.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/**
 * A live key expired by `at` lapses and leaves its account's count (never below zero). Any other key records nothing:
 * not yet expired, lapsed already or revoked.
 */
export class Lapsing extends Domain.Decision(LapseAccessKey, {
  reads: { customer: Customer, key: AccessKey },
  keyOf: (command) => ({ customer: command.accountId, key: command.keyId }),
  decide: ({ customer, key }, command) => {
    if (customer.state._tag === "None" || key.state._tag === "None") return new NotCarried()
    if (key.state.accountId !== command.accountId) return new StaleKeys()
    if (key.state._tag !== "Live" || key.state.expiresAt === null || key.state.expiresAt > command.at) return []
    return [
      key.record(new AccessKeyLapsed({ accountId: command.accountId })),
      customer.record(new KeysCounted({ heldAfter: Math.max(0, customer.state.held - 1) })),
    ]
  },
  transitions: {
    // Only an expired live key lapses, and it leaves the count by one.
    ExpiredOnly: ({ before, after, command, events }) =>
      events.length === 0 ||
      (before.key._tag === "Live" &&
        before.key.expiresAt !== null &&
        before.key.expiresAt <= command.at &&
        after.key._tag === "Lapsed" &&
        before.customer._tag !== "None" &&
        after.customer._tag !== "None" &&
        after.customer.held === Math.max(0, before.customer.held - 1)),
  },
}) {}
