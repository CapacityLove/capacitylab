import * as Domain from "@alchemy.run/domain"
import { ClerkUser } from "./ClerkUser.aggregate.ts"
import { ClerkUserUnlinked } from "./ClerkUser.events.ts"
import { CloseAccount } from "./CloseAccount.command.ts"
import { Customer } from "./Customer.aggregate.ts"
import { CustomerClosed } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { StaleLink } from "./StaleLink.rejection.ts"

/**
 * Its person deletes the account, open or revoked: closed for good, its user let go, both or none. Its keys are not
 * read: a closed account is never open again, and every decision that brings a key back reads the account. The
 * `Forgetting` policy shreds the account's sealed values after.
 */
export class AccountClosing extends Domain.Decision(CloseAccount, {
  reads: { customer: Customer, users: ClerkUser },
  keyOf: (command) => ({ customer: command.accountId, users: command.clerk === null ? [] : [command.clerk] }),
  decide: ({ customer, users }, command) => {
    if (customer.state._tag === "None") return new NotCarried()
    if (customer.state._tag === "Revoked" && customer.state.closed) return []
    const current = customer.state.clerk === null ? null : customer.state.clerk.key
    if (current !== command.clerk) return new StaleLink()
    return [
      customer.record(new CustomerClosed({ at: command.at, by: command.by })),
      ...users.map((user) => user.record(new ClerkUserUnlinked())),
    ]
  },
  transitions: {
    // A closed account's user is let go with it.
    LetsGo: ({ after, events }) => events.length === 0 || after.users.every((user) => user._tag === "None"),
  },
}) {}
