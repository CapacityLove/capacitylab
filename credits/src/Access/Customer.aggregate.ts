import * as Domain from "@alchemy.run/domain"
import { AccountId } from "../Account/Account.id.ts"
import { sameTerms, termsValid } from "./AccessTerms.ts"
import { AccountRevoked } from "./AccountRevoked.rejection.ts"
import { BadTerms } from "./BadTerms.rejection.ts"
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
import { customerFieldsOf, CustomerState } from "./CustomerState.ts"
import { NotCarried } from "./NotCarried.rejection.ts"
import { RestateCustomer } from "./RestateCustomer.command.ts"
import { RevokeAccount } from "./RevokeAccount.command.ts"
import { SetHosts } from "./SetHosts.command.ts"
import { SetTerms } from "./SetTerms.command.ts"

/**
 * An account as the holder of access: its terms, hosts, flags, Clerk user and how many keys it holds. Its id is the
 * money account's (`keys.id`); money stays on `Account`, whose decisions this stream would only slow down. Opening,
 * binding a guest, keys and links come through decisions that also record on the keys and users they change.
 */
export class Customer extends Domain.Aggregate("Customer", {
  id: AccountId,
  state: CustomerState,
  initial: { _tag: "None" },
  commands: [SetTerms, SetHosts, RevokeAccount, RestateCustomer],
  events: [
    CustomerOpened,
    CustomerBound,
    KeysCounted,
    MainHintSet,
    MainRestored,
    TermsRaised,
    ClerkRelinked,
    CustomerClosed,
    CustomerCarriedOver,
  ],
  keyOf: (command) => command.accountId,
  decide: {
    SetTerms: (customer, command) => {
      if (customer._tag === "None") return new NotCarried()
      if (customer._tag === "Revoked") return new AccountRevoked()
      if (!termsValid(command.terms)) return new BadTerms()
      if (sameTerms(customer.terms, command.terms)) return []
      return [new TermsSet({ terms: command.terms, at: command.at, by: command.by })]
    },
    SetHosts: (customer, command) => {
      if (customer._tag === "None") return new NotCarried()
      if (customer._tag === "Revoked") return new AccountRevoked()
      if (customer.hosts === command.hosts) return []
      return [new HostsSet({ hosts: command.hosts, at: command.at, by: command.by })]
    },
    RevokeAccount: (customer, command) => {
      if (customer._tag === "None") return new NotCarried()
      if (customer._tag === "Revoked") return []
      return [new CustomerRevoked({ at: command.at, by: command.by })]
    },
    RestateCustomer: (customer, command) => {
      if (customer._tag === "None") return new NotCarried()
      return [new CustomerRestated({ state: customer, at: command.at, by: command.by })]
    },
  },
  evolve: {
    CustomerOpened: (_, event) => ({ _tag: "Open" as const, ...customerFieldsOf(event) }),
    CustomerBound: (customer, event) =>
      customer._tag === "Open"
        ? { ...customer, clerk: event.clerk, label: event.label, email: event.email, held: event.heldAfter }
        : customer,
    KeysCounted: (customer, event) => (customer._tag === "None" ? customer : { ...customer, held: event.heldAfter }),
    MainHintSet: (customer, event) => (customer._tag === "None" ? customer : { ...customer, mainHint: event.hint }),
    MainRestored: (customer, event) =>
      customer._tag === "None" ? customer : { ...customer, mainHint: event.hint, held: event.heldAfter },
    TermsSet: (customer, event) => (customer._tag === "Open" ? { ...customer, terms: event.terms } : customer),
    TermsRaised: (customer, event) =>
      customer._tag === "Open"
        ? {
            ...customer,
            terms: {
              ...customer.terms,
              maxRps: event.maxRps,
              maxDurationS: event.maxDurationS,
              maxConcurrentRuns: event.maxConcurrentRuns,
            },
          }
        : customer,
    HostsSet: (customer, event) => (customer._tag === "Open" ? { ...customer, hosts: event.hosts } : customer),
    ClerkRelinked: (customer, event) => (customer._tag === "Open" ? { ...customer, clerk: event.clerk } : customer),
    CustomerRevoked: (customer, event) =>
      customer._tag === "Open"
        ? { _tag: "Revoked" as const, ...customerFieldsOf(customer), at: event.at, closed: false }
        : customer,
    CustomerClosed: (customer, event) =>
      customer._tag === "None"
        ? customer
        : {
            _tag: "Revoked" as const,
            ...customerFieldsOf(customer),
            email: null,
            clerk: null,
            mainHint: null,
            at: customer._tag === "Revoked" ? customer.at : event.at,
            closed: true,
          },
    CustomerCarriedOver: (_, event) =>
      event.revokedAt === null
        ? { _tag: "Open" as const, ...customerFieldsOf(event) }
        : { _tag: "Revoked" as const, ...customerFieldsOf(event), at: event.revokedAt, closed: false },
    CustomerRestated: (customer) => customer,
  },
  invariants: {
    // Every limit of an account is at least 1, open or revoked.
    TermsAtLeastOne: (customer) => customer._tag === "None" || termsValid(customer.terms),
    HeldNotNegative: (customer) => customer._tag === "None" || customer.held >= 0,
    // A closed account keeps no person: no email, no user.
    ClosedForgets: (customer) =>
      customer._tag !== "Revoked" || !customer.closed || (customer.email === null && customer.clerk === null),
  },
  transitions: {
    // A revoked account is never open again, and a closed one stays closed.
    RevokedStaysRevoked: ({ before, after }) => before._tag !== "Revoked" || after._tag === "Revoked",
    ClosedStaysClosed: ({ before, after }) =>
      before._tag !== "Revoked" || !before.closed || (after._tag === "Revoked" && after.closed),
  },
}) {}
