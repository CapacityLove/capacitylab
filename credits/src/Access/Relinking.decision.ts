import * as Domain from "@alchemy.run/domain"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { ClerkUser } from "./ClerkUser.aggregate.ts"
import { ClerkUserLinked, ClerkUserUnlinked } from "./ClerkUser.events.ts"
import { Customer } from "./Customer.aggregate.ts"
import { ClerkRelinked } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { Relink } from "./Relink.command.ts"
import { StaleLink } from "./StaleLink.rejection.ts"
import { UserLinked } from "./UserLinked.rejection.ts"

/**
 * The operator links an open account to another user, or to none: the old user let go, the new one taken, the account
 * changed, all or none. A user another account has is refused, and the account keeps its own.
 */
export class Relinking extends Domain.Decision(Relink, {
  reads: { customer: Customer, from: ClerkUser, to: ClerkUser },
  keyOf: (command) => ({
    customer: command.accountId,
    from: command.from === null ? [] : [command.from],
    to: command.to === null || command.to.key === command.from ? [] : [command.to.key],
  }),
  decide: ({ customer, from, to }, command) => {
    if (customer.state._tag === "None") return new NotCarried()
    if (customer.state._tag === "Revoked") return new AccountRevoked()
    const current = customer.state.clerk === null ? null : customer.state.clerk.key
    if (current !== command.from) return new StaleLink()
    if (command.to === null ? command.from === null : command.to.key === command.from) return []
    const taken = to.find((user) => user.state._tag === "Linked")
    if (taken !== undefined && taken.state._tag === "Linked") {
      return taken.state.accountId === command.accountId
        ? new StaleLink()
        : new UserLinked({ accountId: taken.state.accountId })
    }
    return [
      ...from.map((user) => user.record(new ClerkUserUnlinked())),
      ...to.map((user) => user.record(new ClerkUserLinked({ accountId: command.accountId }))),
      customer.record(new ClerkRelinked({ clerk: command.to, at: command.at, by: command.by })),
    ]
  },
  transitions: {
    // The account and its users change together: the old one let go, the new one linked to it.
    BothOrNone: ({ after, command, events }) =>
      events.length === 0 ||
      (after.from.every((user) => user._tag === "None") &&
        after.to.every((user) => user._tag === "Linked" && user.accountId === command.accountId)),
  },
}) {}
