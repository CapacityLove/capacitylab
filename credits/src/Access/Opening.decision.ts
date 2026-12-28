import * as Domain from "@alchemy.run/domain"
import { AccessKey } from "./AccessKey.aggregate.ts"
import { AccessKeyIssued } from "./AccessKey.events.ts"
import { termsValid } from "./AccessTerms.ts"
import { BadTerms } from "./BadTerms.rejection.ts"
import { ClerkUser } from "./ClerkUser.aggregate.ts"
import { ClerkUserLinked } from "./ClerkUser.events.ts"
import { Customer } from "./Customer.aggregate.ts"
import { CustomerOpened } from "./Customer.events.ts"
import { type NewKey } from "./NewKey.ts"
import { OpenAccount } from "./OpenAccount.command.ts"
import { StaleKeys } from "./StaleKeys.rejection.ts"
import { UserLinked } from "./UserLinked.rejection.ts"

/**
 * Open an account, its main key (and a guest's key) and its user's link, all or none. A user linked to another account
 * already is refused with that account: two first sign-ins of one user make one account.
 */
export class Opening extends Domain.Decision(OpenAccount, {
  reads: { customer: Customer, keys: AccessKey, users: ClerkUser },
  keyOf: (command) => ({
    customer: command.accountId,
    keys: command.guest === null ? [command.main.id] : [command.main.id, command.guest.id],
    users: command.clerk === null ? [] : [command.clerk.key],
  }),
  decide: ({ customer, keys, users }, command) => {
    // The account's id is new at each request: an open one is this request's, answered before by its receipt.
    if (customer.state._tag !== "None") return []
    if (!termsValid(command.terms)) return new BadTerms()
    const taken = users.find((user) => user.state._tag === "Linked")
    if (taken !== undefined && taken.state._tag === "Linked")
      return new UserLinked({ accountId: taken.state.accountId })
    if (keys.some((key) => key.state._tag !== "None")) return new StaleKeys()
    const issued = (key: NewKey, main: boolean) =>
      new AccessKeyIssued({
        accountId: command.accountId,
        scopes: key.scopes,
        expiresAt: null,
        main,
        label: key.label,
        secretHash: key.secretHash,
        hint: key.hint,
        createdBy: null,
        createdAt: command.at,
        by: command.by,
      })
    return [
      customer.record(
        new CustomerOpened({
          terms: command.terms,
          hosts: command.hosts,
          label: command.label,
          email: command.email,
          clerk: command.clerk,
          held: keys.length,
          main: command.main.id,
          mainHint: command.main.hint,
          createdAt: command.at,
          mainKey: command.main,
          guestKey: command.guest,
          by: command.by,
        }),
      ),
      ...keys.map((key) =>
        key.record(
          issued(
            command.guest !== null && key.id === command.guest.id ? command.guest : command.main,
            key.id === command.main.id,
          ),
        ),
      ),
      ...users.map((user) => user.record(new ClerkUserLinked({ accountId: command.accountId }))),
    ]
  },
  transitions: {
    // An opened account holds the keys it opened with, and its user points at it.
    OpensWhole: ({ after, events }) =>
      events.length === 0 ||
      (after.customer._tag === "Open" &&
        after.customer.held === after.keys.length &&
        after.users.every((user) => user._tag === "Linked")),
  },
}) {}
