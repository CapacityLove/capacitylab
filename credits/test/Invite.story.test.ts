import { MemoryCustomerStore } from "../src/Access/CustomerStore.ts"
import { MemoryScheduleStore } from "../src/Schedule/ScheduleStore.ts"
import { Story } from "@alchemy.run/domain/Story"
import { it } from "@effect/vitest"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { describe, expect } from "vitest"
import { Account } from "../src/Account/Account.aggregate.ts"
import { CreditsGranted } from "../src/Account/Account.events.ts"
import { AccountId } from "../src/Account/Account.id.ts"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { GrantReason } from "../src/Grant/GrantReason.aggregate.ts"
import { GrantReasonUsed, WrongReason } from "../src/Grant/GrantReason.events.ts"
import { grantReasonId } from "../src/Grant/GrantReason.id.ts"
import { InviteCarriedOver } from "../src/Invite/InviteCarriedOver.event.ts"
import { ClaimInvite, InviteClaimed } from "../src/Invite/ClaimInvite.command.ts"
import { Invite, InviteState } from "../src/Invite/Invite.aggregate.ts"
import { EmailKey, InviteId, InviteKey, inviteRef } from "../src/Invite/Invite.id.ts"
import { InviteCard } from "../src/Invite/InviteCard.query.ts"
import { MemoryInviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { InviteListing } from "../src/Invite/InviteListing.query.ts"
import type { InviteTerms } from "../src/Invite/InviteTerms.ts"
import { InviteUnavailable } from "../src/Invite/InviteUnavailable.rejection.ts"
import { InviteBound, InviteExists, InviteIssued, IssueInvite } from "../src/Invite/IssueInvite.command.ts"
import { InviteForAnotherEmail } from "../src/Invite/InviteForAnotherEmail.rejection.ts"
import { InviteRevoked, RevokeInvite } from "../src/Invite/RevokeInvite.command.ts"
import { memoryLedgerStore } from "../src/Ledger/LedgerStore.ts"
import { NotPositive } from "../src/NotPositive.rejection.ts"
import { memoryRunStore } from "../src/Run/RunStore.ts"
import { carriedCustomer, customerRef } from "./customers.ts"
import { TermsRaised } from "../src/Access/Customer.events.ts"
import { NotCarried } from "../src/Access/NotCarried.rejection.ts"

// Stories of an invite link: issue, revoke and the claims that grant its credits on accounts. The operator's
// directory row is asserted through the query the edge's tests read it with.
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

const key = InviteKey.make("hash-1")
const invite = Invite.ref(key)
const inviteId = InviteId.make("inv_1")
const ref = inviteRef(inviteId)
const terms = (over: Partial<InviteTerms> = {}): InviteTerms => ({
  inviteId,
  label: "friends",
  maxRps: 50,
  maxDurationS: 300,
  maxConcurrentRuns: 2,
  credits: 10,
  maxUses: 2,
  expiresAt: 1_000,
  ...over,
})
const issued = (over: Partial<InviteTerms> = {}) => Story.given(invite, new InviteIssued({ ...terms(over), at: 1 }))
const account = (id: string) => Account.ref(AccountId.make(id))
const reason = (id: string) => GrantReason.ref(grantReasonId(id, ref))
const claim = (id: string, at = 10, emailKey: EmailKey | null = null) =>
  Story.when(
    new ClaimInvite({
      key,
      accountId: AccountId.make(id),
      ref,
      reasonId: grantReasonId(id, ref),
      at,
      granted: false,
      emailKey,
    }),
  )
const limits = { maxRps: 50, maxDurationS: 300, maxConcurrentRuns: 2 }
/** The accounts that claim, carried over: a claim raises the limits of an account the model holds. */
const accounts = [carriedCustomer("k-1"), carriedCustomer("k-2"), carriedCustomer("k-3")]

describe("an invite", () => {
  it.effect("is issued once, with uses and credits that make sense, and shows in the directory", () =>
    story(
      Story.when(new IssueInvite({ key, emailKey: null, ...terms({ maxUses: 0 }), at: 1 })),
      Story.rejected(new NotPositive({ amount: 0 })),
      Story.when(new IssueInvite({ key, emailKey: null, ...terms({ credits: -1 }), at: 1 })),
      Story.rejected(new NotPositive({ amount: -1 })),
      Story.when(new IssueInvite({ key, emailKey: null, ...terms(), at: 1 })),
      Story.then(invite, new InviteIssued({ ...terms(), at: 1 })),
      Story.query(InviteListing, { key }, { used: 0, revoked: false }),
      Story.when(new IssueInvite({ key, emailKey: null, ...terms({ label: "again" }), at: 2 })),
      Story.rejected(new InviteExists()),
    ),
  )

  it.effect("gives its credits to an account once, and never past its uses", () =>
    story(
      ...accounts,
      issued(),
      claim("k-1"),
      Story.then(invite, new InviteClaimed({ accountId: AccountId.make("k-1"), usedAfter: 1 })),
      Story.then(reason("k-1"), new GrantReasonUsed()),
      Story.then(account("k-1"), new CreditsGranted({ ref, amount: 10, kind: "grant", note: null })),
      Story.replied({ applied: true, balance: 10, ...limits }),
      claim("k-2"),
      Story.then(invite, new InviteClaimed({ accountId: AccountId.make("k-2"), usedAfter: 2 })),
      Story.then(reason("k-2"), new GrantReasonUsed()),
      Story.then(account("k-2"), new CreditsGranted({ ref, amount: 10, kind: "grant", note: null })),
      Story.replied({ applied: true, balance: 10, ...limits }),
      // Used up: an account that took it before is told so and keeps its limits; a new one gets nothing.
      claim("k-1"),
      Story.then(invite),
      Story.then(account("k-1")),
      Story.replied({ applied: false, balance: 10, ...limits }),
      claim("k-3"),
      Story.rejected(new InviteUnavailable()),
      Story.state(invite, { used: 2 }),
      Story.query(InviteListing, { key }, { used: 2 }),
    ),
  )

  it.effect("without credits raises limits and grants nothing", () =>
    story(
      ...accounts,
      issued({ credits: 0 }),
      claim("k-1"),
      Story.then(invite, new InviteClaimed({ accountId: AccountId.make("k-1"), usedAfter: 1 })),
      Story.then(reason("k-1"), new GrantReasonUsed()),
      Story.then(account("k-1")),
      Story.replied({ applied: true, balance: 0, ...limits }),
    ),
  )

  it.effect("whose credits the ledger had before the model only raises the limits, even used up", () =>
    story(
      carriedCustomer("k-1", { terms: { maxRps: 10, maxDurationS: 60, maxConcurrentRuns: 1 } }),
      issued({ maxUses: 1 }),
      claim("k-2-used"),
      Story.rejected(new NotCarried()),
      Story.when(
        new ClaimInvite({
          key,
          accountId: AccountId.make("k-1"),
          ref,
          reasonId: grantReasonId("k-1", ref),
          at: 10,
          granted: true,
          emailKey: null,
        }),
      ),
      Story.then(customerRef("k-1"), new TermsRaised(limits)),
      Story.then(invite),
      Story.then(reason("k-1")),
      Story.then(account("k-1")),
      Story.replied({ applied: false, balance: 0, ...limits }),
      // The limits are the invite's now: a repeat records nothing.
      Story.when(
        new ClaimInvite({
          key,
          accountId: AccountId.make("k-1"),
          ref,
          reasonId: grantReasonId("k-1", ref),
          at: 11,
          granted: true,
          emailKey: null,
        }),
      ),
      Story.then(customerRef("k-1")),
      Story.state(invite, { used: 0 }),
    ),
  )

  it.effect("is unavailable unissued, expired or revoked, and refuses a reason that is not the invite's", () =>
    story(
      ...accounts,
      claim("k-1"),
      Story.rejected(new InviteUnavailable()),
      issued(),
      claim("k-1", 1_000),
      Story.rejected(new InviteUnavailable()),
      Story.when(
        new ClaimInvite({
          key,
          accountId: AccountId.make("k-1"),
          ref: "invite:inv_2",
          reasonId: grantReasonId("k-1", "invite:inv_2"),
          at: 10,
          granted: false,
          emailKey: null,
        }),
      ),
      Story.rejected(new WrongReason()),
      Story.when(
        new ClaimInvite({
          key,
          accountId: AccountId.make("k-1"),
          ref,
          reasonId: grantReasonId("k-9", ref),
          at: 10,
          granted: false,
          emailKey: null,
        }),
      ),
      Story.rejected(new WrongReason()),
      Story.when(new RevokeInvite({ key, at: 20 })),
      Story.then(invite, new InviteRevoked({ at: 20 })),
      claim("k-1", 30),
      Story.rejected(new InviteUnavailable()),
      Story.query(InviteListing, { key }, { used: 0, revoked: true }),
    ),
  )
})

describe("an invite bound to an email", () => {
  const mine = EmailKey.make("a".repeat(64))
  it.effect("goes only to a claim with its email's key: another key or none takes no use, no credits, no limits", () =>
    story(
      ...accounts,
      Story.when(new IssueInvite({ key, emailKey: mine, ...terms(), at: 1 })),
      Story.then(invite, new InviteIssued({ ...terms(), at: 1 }), new InviteBound({ emailKey: mine })),
      Story.query(InviteListing, { key }, { used: 0, revoked: false, emailBound: true }),
      Story.query(InviteCard, { key }, { emailKey: mine }),
      claim("k-1", 10, EmailKey.make("b".repeat(64))),
      Story.rejected(new InviteForAnotherEmail()),
      claim("k-1", 10, null),
      Story.rejected(new InviteForAnotherEmail()),
      Story.state(invite, { used: 0 }),
      claim("k-1", 10, mine),
      Story.then(invite, new InviteClaimed({ accountId: AccountId.make("k-1"), usedAfter: 1 })),
      Story.then(reason("k-1"), new GrantReasonUsed()),
      Story.then(account("k-1"), new CreditsGranted({ ref, amount: 10, kind: "grant", note: null })),
    ),
  )
})

describe("revoking", () => {
  it.effect("revoking again changes nothing; an unissued invite cannot be revoked", () =>
    story(
      Story.when(new RevokeInvite({ key, at: 5 })),
      Story.rejected(new InviteUnavailable()),
      issued(),
      Story.when(new RevokeInvite({ key, at: 6 })),
      Story.then(invite, new InviteRevoked({ at: 6 })),
      Story.when(new RevokeInvite({ key, at: 7 })),
      Story.then(invite),
      Story.query(InviteCard, { key }, { revoked: true }),
      Story.query(InviteListing, { key }, { used: 0, revoked: true }),
    ),
  )
})

describe("an invite that came over with the move to the model", () => {
  it.effect("keeps its uses, and an account that took it before cannot again", () =>
    story(
      ...accounts,
      Story.given(invite, new InviteCarriedOver({ ...terms(), used: 1, revoked: false })),
      // The account that took it before the move has its reason carried over with its ledger row.
      Story.given(reason("k-1"), new GrantReasonUsed()),
      claim("k-1"),
      Story.then(invite),
      Story.then(account("k-1")),
      Story.replied({ applied: false, balance: 0, ...limits }),
      claim("k-2"),
      Story.then(invite, new InviteClaimed({ accountId: AccountId.make("k-2"), usedAfter: 2 })),
      Story.then(reason("k-2"), new GrantReasonUsed()),
      Story.then(account("k-2"), new CreditsGranted({ ref, amount: 10, kind: "grant", note: null })),
      Story.replied({ applied: true, balance: 10, ...limits }),
    ),
  )
})

describe("an invite stored before emails", () => {
  // What the model kept for an invite issued before `emailKey`: the state as it is on disk, without the key. Every
  // command decodes it first, so a state that does not decode can be neither claimed nor revoked.
  const stored = { ...terms(), _tag: "Open", used: 0, revoked: false }

  it("still decodes, and is for anyone with the link", () => {
    const state = Schema.decodeUnknownSync(InviteState)(stored)
    expect(state._tag === "Open" && (state.emailKey ?? null)).toBeNull()
  })

  it("decodes the states kept since, bound or not", () => {
    for (const emailKey of [null, "hash-of-email"])
      expect(Schema.decodeUnknownSync(InviteState)({ ...stored, emailKey })).toMatchObject({ emailKey })
  })
})
