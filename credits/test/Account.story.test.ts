import { MemoryCustomerStore } from "../src/Access/CustomerStore.ts"
import { MemoryScheduleStore } from "../src/Schedule/ScheduleStore.ts"
import { Story } from "@alchemy.run/domain/Story"
import { it } from "@effect/vitest"
import * as Layer from "effect/Layer"
import { describe } from "vitest"
import { Account } from "../src/Account/Account.aggregate.ts"
import { BalanceCarriedOver, CreditsGranted, CreditsReturned } from "../src/Account/Account.events.ts"
import { AccountId } from "../src/Account/Account.id.ts"
import { AccountBalance } from "../src/Account/AccountBalance.query.ts"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { GrantCredits } from "../src/Grant/GrantCredits.command.ts"
import { GrantReason } from "../src/Grant/GrantReason.aggregate.ts"
import { GrantReasonUsed, PurchaseReturned, WrongReason } from "../src/Grant/GrantReason.events.ts"
import { grantReasonId } from "../src/Grant/GrantReason.id.ts"
import { NotGranted, ReturnPurchase } from "../src/Grant/ReturnPurchase.command.ts"
import { MemoryInviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { LedgerEntry } from "../src/Ledger/LedgerEntry.query.ts"
import { memoryLedgerStore } from "../src/Ledger/LedgerStore.ts"
import { NotPositive } from "../src/NotPositive.rejection.ts"
import { memoryRunStore } from "../src/Run/RunStore.ts"

// Stories of an account's credits outside runs: grants, and streams the move to the model began. Every event on the account and on the
// reason is asserted, and the ledger row through the query the edge reads it with.
const story = Story.make(CreditsModel, {
  layer: CreditsHandlers.pipe(
    Layer.provide(
      Layer.mergeAll(
        memoryLedgerStore(),
        MemoryInviteDirectoryStore,
        memoryRunStore([]),
        MemoryCustomerStore,
        MemoryScheduleStore,
      ),
    ),
  ),
})

const accountId = AccountId.make("k-1")
const account = Account.ref(accountId)
const AT = Date.parse("2026-12-20T00:00:00Z")
const reason = (ref: string) => GrantReason.ref(grantReasonId(accountId, ref))
const grant = (ref: string, amount: number, kind: "grant" | "compensation" = "grant") =>
  new GrantCredits({
    accountId,
    ref,
    reasonId: grantReasonId(accountId, ref),
    amount,
    kind,
    note: kind === "grant" ? null : "outage",
  })

describe("a grant", () => {
  it.effect("adds credits once per reason, and its ledger row is the one the edge reads", () =>
    story(
      Story.clock(AT),
      Story.when(grant("grant:1", 5)),
      Story.then(account, new CreditsGranted({ ref: "grant:1", amount: 5, kind: "grant", note: null })),
      Story.then(reason("grant:1"), new GrantReasonUsed()),
      Story.replied({ applied: true, balance: 5 }),
      Story.query(
        LedgerEntry,
        { keyId: accountId, ref: "grant:1" },
        { amount: 5, kind: "grant", runId: null, note: null, createdAt: AT },
      ),
      Story.when(grant("grant:1", 7)),
      Story.then(account),
      Story.then(reason("grant:1")),
      Story.replied({ applied: false, balance: 5 }),
      Story.when(grant("comp:1", 3, "compensation")),
      Story.then(account, new CreditsGranted({ ref: "comp:1", amount: 3, kind: "compensation", note: "outage" })),
      Story.then(reason("comp:1"), new GrantReasonUsed()),
      Story.replied({ applied: true, balance: 8 }),
      Story.query(AccountBalance, { keyId: accountId }, 8),
    ),
  )

  it.effect("refuses nothing to add and a reason that is not its account's", () =>
    story(
      Story.when(grant("grant:0", 0)),
      Story.rejected(new NotPositive({ amount: 0 })),
      Story.when(
        new GrantCredits({
          accountId,
          ref: "grant:2",
          reasonId: grantReasonId("k-2", "grant:2"),
          amount: 5,
          kind: "grant",
          note: null,
        }),
      ),
      Story.rejected(new WrongReason()),
      Story.state(account, { balance: 0 }),
    ),
  )
})

describe("a purchase's return", () => {
  const ref = "polar:order-1"
  const giveBack = (total: number) =>
    new ReturnPurchase({ accountId, ref, reasonId: grantReasonId(accountId, ref), total })

  it.effect("takes what each refund newly covers, never below zero, and a repeat takes nothing", () =>
    story(
      Story.clock(AT),
      Story.given(account, new CreditsGranted({ ref, amount: 300, kind: "grant", note: null })),
      Story.given(reason(ref), new GrantReasonUsed()),
      Story.when(giveBack(100)),
      Story.then(account, new CreditsReturned({ ref, total: 100, amount: 100 })),
      Story.then(reason(ref), new PurchaseReturned({ total: 100 })),
      Story.replied({ taken: 100, balance: 200 }),
      Story.query(
        LedgerEntry,
        { keyId: accountId, ref: `${ref}:returned:100` },
        { amount: -100, kind: "grant", runId: null, note: null, createdAt: AT },
      ),
      Story.when(giveBack(100)),
      Story.then(account),
      Story.then(reason(ref)),
      Story.replied({ taken: 0, balance: 200 }),
      Story.when(giveBack(400)),
      Story.then(account, new CreditsReturned({ ref, total: 400, amount: 200 })),
      Story.then(reason(ref), new PurchaseReturned({ total: 400 })),
      Story.replied({ taken: 200, balance: 0 }),
    ),
  )

  it.effect("refuses a purchase that was never granted", () =>
    story(Story.when(giveBack(100)), Story.rejected(new NotGranted()), Story.state(account, { balance: 0 })),
  )
})

describe("an account that came over with the move to the model", () => {
  it.effect("keeps the balance its stream begins with", () =>
    story(
      Story.given(account, new BalanceCarriedOver({ ref: "carry-over:10", delta: 12 })),
      Story.when(grant("grant:1", 5)),
      Story.then(account, new CreditsGranted({ ref: "grant:1", amount: 5, kind: "grant", note: null })),
      Story.then(reason("grant:1"), new GrantReasonUsed()),
      Story.replied({ applied: true, balance: 17 }),
    ),
  )
})
