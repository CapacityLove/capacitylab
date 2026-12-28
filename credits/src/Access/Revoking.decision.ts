import * as Domain from "@alchemy.run/domain"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyRevoked } from "./AccessKey.events.ts"
import { Customer } from "./Customer.aggregate.ts"
import { KeysCounted } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { RevokeAccessKey } from "./RevokeAccessKey.command.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/**
 * Revoke a key; a held one leaves its account's count. A revoked key records nothing again. A count already at zero
 * stays there: a key is revoked whatever its account's count says.
 */
export class Revoking extends Domain.Decision(RevokeAccessKey, {
  reads: { customer: Customer, key: AccessKey },
  keyOf: (command) => ({ customer: command.accountId, key: command.keyId }),
  decide: ({ customer, key }, command) => {
    if (customer.state._tag === "None" || key.state._tag === "None") return new NotCarried()
    if (key.state.accountId !== command.accountId) return new StaleKeys()
    if (key.state._tag === "Revoked") return []
    const revoked = key.record(new AccessKeyRevoked({ accountId: command.accountId, at: command.at, by: command.by }))
    if (key.state._tag === "Lapsed") return [revoked]
    return [revoked, customer.record(new KeysCounted({ heldAfter: Math.max(0, customer.state.held - 1) }))]
  },
  transitions: {
    // A live key that is revoked leaves the count by one; any other leaves it as it was.
    CountsHeld: ({ before, after }) =>
      before.customer._tag === "None" ||
      after.customer._tag === "None" ||
      after.customer.held ===
        (before.key._tag === "Live" && after.key._tag === "Revoked"
          ? Math.max(0, before.customer.held - 1)
          : before.customer.held),
  },
}) {}
