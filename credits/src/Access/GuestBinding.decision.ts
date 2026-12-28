import * as Domain from "@alchemy.run/domain"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyRevoked } from "./AccessKey.events.ts"
import { BindGuest, NotBindable } from "./BindGuest.command.ts"
import { ClerkUser } from "./ClerkUser.aggregate.ts"
import { ClerkUserLinked } from "./ClerkUser.events.ts"
import { Customer } from "./Customer.aggregate.ts"
import { CustomerBound } from "./Customer.events.ts"
import { UserLinked } from "./UserLinked.rejection.ts"

/** A signed-in person takes their browser's guest account: the user, label and email on it; the guest key revoked. */
export class GuestBinding extends Domain.Decision(BindGuest, {
  reads: { customer: Customer, user: ClerkUser, guest: AccessKey },
  keyOf: (command) => ({ customer: command.accountId, user: command.clerk.key, guest: command.guest }),
  decide: ({ customer, user, guest }, command) => {
    if (customer.state._tag !== "Open" || customer.state.clerk !== null) return new NotBindable()
    if (guest.state._tag !== "Live" || guest.state.accountId !== command.accountId || guest.state.main)
      return new NotBindable()
    if (user.state._tag === "Linked") return new UserLinked({ accountId: user.state.accountId })
    return [
      customer.record(
        new CustomerBound({
          clerk: command.clerk,
          label: command.label,
          email: command.email,
          heldAfter: Math.max(0, customer.state.held - 1),
          at: command.at,
          by: command.by,
        }),
      ),
      guest.record(new AccessKeyRevoked({ accountId: command.accountId, at: command.at, by: command.by })),
      user.record(new ClerkUserLinked({ accountId: command.accountId })),
    ]
  },
  transitions: {
    // The account and its user are linked together, and the revoked guest key leaves the held count.
    BindsBoth: ({ before, after, events }) =>
      events.length === 0 ||
      (after.customer._tag === "Open" &&
        after.customer.clerk !== null &&
        after.user._tag === "Linked" &&
        before.customer._tag === "Open" &&
        after.customer.held === Math.max(0, before.customer.held - 1)),
  },
}) {}
