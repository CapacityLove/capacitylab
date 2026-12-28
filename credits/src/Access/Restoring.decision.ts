import * as Domain from "@alchemy.run/domain"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyRestored } from "./AccessKey.events.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { Customer } from "./Customer.aggregate.ts"
import { MainRestored } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { RestoreMain } from "./RestoreMain.command.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"

/** The operator's restore of an open account's main key: live without expiry, with a new secret, held again. */
export class Restoring extends Domain.Decision(RestoreMain, {
  reads: { customer: Customer, key: AccessKey },
  keyOf: (command) => ({ customer: command.accountId, key: command.keyId }),
  decide: ({ customer, key }, command) => {
    if (customer.state._tag === "None" || key.state._tag === "None") return new NotCarried()
    if (customer.state._tag === "Revoked") return new AccountRevoked()
    if (command.keyId !== customer.state.main || key.state.accountId !== command.accountId || !key.state.main)
      return new StaleKeys()
    return [
      key.record(
        new AccessKeyRestored({
          accountId: command.accountId,
          secretHash: command.secretHash,
          hint: command.hint,
          at: command.at,
          by: command.by,
        }),
      ),
      customer.record(
        new MainRestored({ hint: command.hint, heldAfter: customer.state.held + (key.state._tag === "Live" ? 0 : 1) }),
      ),
    ]
  },
  transitions: {
    // Only an open account's main key is restored.
    MainOfOpenOnly: ({ before, events }) =>
      events.length === 0 || (before.customer._tag === "Open" && before.key._tag !== "None" && before.key.main),
  },
}) {}
