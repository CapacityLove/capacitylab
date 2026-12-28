import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { Credits } from "../Credits.ts"
import { AccountId } from "./Account.id.ts"
import {
  BalanceCarriedOver,
  CreditsCharged,
  CreditsCompensated,
  CreditsGranted,
  CreditsRefunded,
  CreditsReturned,
} from "./Account.events.ts"

/**
 * One account's credits. Every change comes through a decision that also records on its reason, invite or run: a grant,
 * a run's launch (its charge), its close or release (its refund), its compensation, and a
 * purchase's return.
 */
export class Account extends Domain.Aggregate("Account", {
  id: AccountId,
  state: Schema.Struct({ balance: Credits }),
  initial: { balance: 0 },
  events: [CreditsGranted, CreditsCharged, CreditsRefunded, CreditsCompensated, CreditsReturned, BalanceCarriedOver],
  evolve: {
    CreditsGranted: (account, event) => ({ balance: account.balance + event.amount }),
    CreditsCharged: (account, event) => ({ balance: account.balance - event.price }),
    CreditsRefunded: (account, event) => ({ balance: account.balance + event.amount }),
    CreditsCompensated: (account, event) => ({ balance: account.balance + event.amount }),
    CreditsReturned: (account, event) => ({ balance: account.balance - event.amount }),
    BalanceCarriedOver: (account, event) => ({ balance: account.balance + event.delta }),
  },
  invariants: { NeverOverdrawn: (account) => account.balance >= 0 },
}) {}
