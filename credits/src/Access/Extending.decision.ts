import * as Domain from "@alchemy.run/domain"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyExtended } from "./AccessKey.events.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { Customer } from "./Customer.aggregate.ts"
import { KeysCounted } from "./Customer.events.ts"
import { ExtendAccessKey } from "./ExtendAccessKey.command.ts"
import { KeyRevoked } from "./KeyRevoked.rejection.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** The operator's new expiry of a key of an account not closed. A lapsed key is held again, past the limit. */
export class Extending extends Domain.Decision(ExtendAccessKey, {
  reads: { customer: Customer, key: AccessKey },
  keyOf: (command) => ({ customer: command.accountId, key: command.keyId }),
  decide: ({ customer, key }, command) => {
    if (customer.state._tag === "None" || key.state._tag === "None") return new NotCarried()
    if (key.state.accountId !== command.accountId) return new StaleKeys()
    if (customer.state._tag === "Revoked" && customer.state.closed) return new AccountRevoked()
    if (key.state._tag === "Revoked") return new KeyRevoked()
    if (key.state._tag === "Live" && key.state.expiresAt === command.expiresAt) return []
    const extended = key.record(
      new AccessKeyExtended({
        accountId: command.accountId,
        expiresAt: command.expiresAt,
        at: command.at,
        by: command.by,
      }),
    )
    if (key.state._tag === "Live") return [extended]
    return [extended, customer.record(new KeysCounted({ heldAfter: customer.state.held + 1 }))]
  },
  transitions: {
    // A closed account's key is never live again.
    NotForClosed: ({ before, events }) =>
      events.length === 0 || before.customer._tag !== "Revoked" || !before.customer.closed,
  },
}) {}
