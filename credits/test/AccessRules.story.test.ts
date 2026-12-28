import * as Domain from "@alchemy.run/domain"
import { Story } from "@alchemy.run/domain/Story"
import { it } from "@effect/vitest"
import * as Layer from "effect/Layer"
import { describe } from "vitest"
import { AccountId } from "../src/Account/Account.id.ts"
import { AccessKey } from "../src/Access/AccessKey.aggregate.ts"
import {
  AccessKeyCarriedOver,
  AccessKeyExtended,
  AccessKeyIssued,
  AccessKeyRestored,
  AccessKeyRevoked,
  AccessKeyRotated,
} from "../src/Access/AccessKey.events.ts"
import { AccessKeyId } from "../src/Access/AccessKey.id.ts"
import { AccountRevoked } from "../src/Access/AccountRevoked.rejection.ts"
import { BadTerms } from "../src/Access/BadTerms.rejection.ts"
import { BindGuest, NotBindable } from "../src/Access/BindGuest.command.ts"
import { ClerkUser } from "../src/Access/ClerkUser.aggregate.ts"
import { ClerkUserCarriedOver, ClerkUserLinked, ClerkUserUnlinked } from "../src/Access/ClerkUser.events.ts"
import { ClerkUserKey } from "../src/Access/ClerkUser.id.ts"
import { CloseAccount } from "../src/Access/CloseAccount.command.ts"
import {
  ClerkRelinked,
  CustomerBound,
  CustomerClosed,
  CustomerOpened,
  CustomerRevoked,
  HostsSet,
  KeysCounted,
  MainHintSet,
  MainRestored,
  TermsSet,
} from "../src/Access/Customer.events.ts"
import { MemoryCustomerStore } from "../src/Access/CustomerStore.ts"
import { MemoryScheduleStore } from "../src/Schedule/ScheduleStore.ts"
import { ExtendAccessKey } from "../src/Access/ExtendAccessKey.command.ts"
import { IssueAccessKey, TooManyKeys } from "../src/Access/IssueAccessKey.command.ts"
import { KeyRevoked } from "../src/Access/KeyRevoked.rejection.ts"
import { LapseAccessKey } from "../src/Access/LapseAccessKey.command.ts"
import { NotCarried } from "../src/Access/NotCarried.rejection.ts"
import { OpenAccount } from "../src/Access/OpenAccount.command.ts"
import { Personal } from "../src/Access/Personal.ts"
import { Relink } from "../src/Access/Relink.command.ts"
import { RestateAccessKey } from "../src/Access/RestateAccessKey.command.ts"
import { RestateCustomer } from "../src/Access/RestateCustomer.command.ts"
import { RestoreMain } from "../src/Access/RestoreMain.command.ts"
import { RevokeAccessKey } from "../src/Access/RevokeAccessKey.command.ts"
import { RevokeAccount } from "../src/Access/RevokeAccount.command.ts"
import { RotateAccessKey } from "../src/Access/RotateAccessKey.command.ts"
import { SetHosts } from "../src/Access/SetHosts.command.ts"
import { SetTerms } from "../src/Access/SetTerms.command.ts"
import { StaleKeys } from "../src/Access/StaleKeys.rejection.ts"
import { StaleLink } from "../src/Access/StaleLink.rejection.ts"
import { UserLinked } from "../src/Access/UserLinked.rejection.ts"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { MemoryInviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { memoryLedgerStore } from "../src/Ledger/LedgerStore.ts"
import { memoryRunStore } from "../src/Run/RunStore.ts"
import { accessTerms, carriedCustomer, customerRef } from "./customers.ts"

// Stories of every access command's rule: each success and each refusal, repeats of one request and new requests for
// the same transition, keys of another account and links that moved.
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

const A = AccountId.make("a-1")
const B = AccountId.make("a-2")
const keyId = (key: string) => AccessKeyId.make(key)
const keyRef = (key: string) => AccessKey.ref(keyId(key))
const userKey = (name: string) => ClerkUserKey.make(`sha-${name}`)
const userRef = (name: string) => ClerkUser.ref(userKey(name))
const hash = (key: string) => `hash-${key}`
/** The main key `carriedCustomer` names: `ak_<account>`. */
const MAIN = "ak_a-1"

const givenKey = (
  key: string,
  over: { account?: AccountId; main?: boolean; revokedAt?: number; expiresAt?: number } = {},
) =>
  Story.given(
    keyRef(key),
    new AccessKeyCarriedOver({
      accountId: over.account ?? A,
      scopes: "[]",
      expiresAt: over.expiresAt ?? null,
      main: over.main ?? false,
      label: key,
      secretHash: hash(key),
      hint: "abcd",
      createdBy: null,
      createdAt: 0,
      revokedAt: over.revokedAt ?? null,
      lapsed: false,
    }),
  )
const givenUser = (name: string, account: AccountId = A) =>
  Story.given(userRef(name), new ClerkUserCarriedOver({ accountId: account }))

const issue = (key: string, at = 10) =>
  Story.when(
    new IssueAccessKey({
      accountId: A,
      keyId: keyId(key),
      scopes: "[]",
      expiresAt: null,
      label: key,
      secretHash: hash(key),
      hint: "wxyz",
      at,
      by: "cabinet",
    }),
  )
const issued = (key: string, at = 10) =>
  new AccessKeyIssued({
    accountId: A,
    scopes: "[]",
    expiresAt: null,
    main: false,
    label: key,
    secretHash: hash(key),
    hint: "wxyz",
    createdBy: null,
    createdAt: at,
    by: "cabinet",
  })

const newKey = (key: string, scopes = '["*"]') => ({
  id: keyId(key),
  secretHash: hash(key),
  hint: "abcd",
  scopes,
  label: key,
})
const open = (over: { account?: AccountId; main?: string; guest?: string | null; maxRps?: number } = {}) =>
  Story.when(
    new OpenAccount({
      accountId: over.account ?? A,
      main: newKey(over.main ?? "ak_main"),
      guest: over.guest == null ? null : newKey(over.guest, '["runs:write"]'),
      terms: accessTerms(over.maxRps === undefined ? {} : { maxRps: over.maxRps }),
      hosts: "[]",
      label: Personal.plain(over.account ?? A, "guest"),
      email: null,
      clerk: null,
      at: 1,
      by: "invite",
    }),
  )
const bind = (guest: string, user: string, account: AccountId = A) =>
  Story.when(
    new BindGuest({
      accountId: account,
      guest: keyId(guest),
      clerk: { key: userKey(user), id: Personal.plain(account, user) },
      label: Personal.plain(account, "sam@example.com"),
      email: null,
      at: 5,
      by: "cabinet",
    }),
  )
const sent = (at: number, by = "operator") => ({ at, by })

describe("access rules", () => {
  it.effect("a guest account opens with both keys; a known key or bad terms open nothing", () =>
    story(
      open({ guest: "ak_guest" }),
      Story.then(
        customerRef("a-1"),
        new CustomerOpened({
          terms: accessTerms(),
          hosts: "[]",
          label: Domain.sealedInTest(Personal, A, "guest"),
          email: null,
          clerk: null,
          held: 2,
          main: keyId("ak_main"),
          mainHint: "abcd",
          createdAt: 1,
          mainKey: newKey("ak_main"),
          guestKey: newKey("ak_guest", '["runs:write"]'),
          by: "invite",
        }),
      ),
      Story.then(
        keyRef("ak_main"),
        new AccessKeyIssued({
          accountId: A,
          scopes: '["*"]',
          expiresAt: null,
          main: true,
          label: "ak_main",
          secretHash: hash("ak_main"),
          hint: "abcd",
          createdBy: null,
          createdAt: 1,
          by: "invite",
        }),
      ),
      Story.then(
        keyRef("ak_guest"),
        new AccessKeyIssued({
          accountId: A,
          scopes: '["runs:write"]',
          expiresAt: null,
          main: false,
          label: "ak_guest",
          secretHash: hash("ak_guest"),
          hint: "abcd",
          createdBy: null,
          createdAt: 1,
          by: "invite",
        }),
      ),
      // A repeat of the same request: the account is open already.
      open({ guest: "ak_guest" }),
      Story.then(customerRef("a-1")),
      open({ account: B, main: "ak_main" }),
      Story.rejected(new StaleKeys()),
      open({ account: B, main: "ak_other", maxRps: 0 }),
      Story.rejected(new BadTerms()),
      Story.state(customerRef("a-2"), { _tag: "None" }),
    ),
  )

  it.effect("a guest account becomes its user's once; a main key, a bound account or a taken user binds nothing", () =>
    story(
      carriedCustomer("a-1", { held: 2 }),
      givenKey(MAIN, { main: true }),
      givenKey("ak_guest"),
      carriedCustomer("a-3"),
      givenKey("ak_guest3", { account: AccountId.make("a-3") }),
      givenUser("u-2", B),
      bind(MAIN, "u-1"),
      Story.rejected(new NotBindable()),
      bind("ak_guest", "u-1"),
      Story.then(
        customerRef("a-1"),
        new CustomerBound({
          clerk: { key: userKey("u-1"), id: Domain.sealedInTest(Personal, A, "u-1") },
          label: Domain.sealedInTest(Personal, A, "sam@example.com"),
          email: null,
          heldAfter: 1,
          at: 5,
          by: "cabinet",
        }),
      ),
      Story.then(keyRef("ak_guest"), new AccessKeyRevoked({ accountId: A, at: 5, by: "cabinet" })),
      Story.then(userRef("u-1"), new ClerkUserLinked({ accountId: A })),
      // The second tab of the same sign-in: the account is its user's now.
      bind("ak_guest", "u-1"),
      Story.rejected(new NotBindable()),
      bind("ak_guest3", "u-2", AccountId.make("a-3")),
      Story.rejected(new UserLinked({ accountId: B })),
    ),
  )

  it.effect("an issue needs a known open account and a new key id; two issues for the last slot leave one", () =>
    story(
      issue("ak_1"),
      Story.rejected(new NotCarried()),
      carriedCustomer("a-1", { held: 19 }),
      givenKey("ak_known"),
      issue("ak_known"),
      Story.rejected(new StaleKeys()),
      issue("ak_a"),
      Story.then(keyRef("ak_a"), issued("ak_a")),
      Story.then(customerRef("a-1"), new KeysCounted({ heldAfter: 20 })),
      issue("ak_b"),
      Story.rejected(new TooManyKeys()),
      Story.state(keyRef("ak_b"), { _tag: "None" }),
      Story.when(new RevokeAccount({ accountId: A, ...sent(20) })),
      Story.then(customerRef("a-1"), new CustomerRevoked({ at: 20, by: "operator" })),
      issue("ak_c", 21),
      Story.rejected(new AccountRevoked()),
    ),
  )

  it.effect("another account's key is stale; a revoke after the operator restores main revokes it again", () =>
    story(
      carriedCustomer("a-1"),
      givenKey(MAIN, { main: true }),
      carriedCustomer("a-2"),
      givenKey("ak_x", { account: B }),
      Story.when(
        new RotateAccessKey({
          accountId: A,
          keyId: keyId("ak_x"),
          secretHash: hash("x"),
          hint: "x",
          at: 2,
          by: "cabinet",
        }),
      ),
      Story.rejected(new StaleKeys()),
      Story.when(new RevokeAccessKey({ accountId: A, keyId: keyId("ak_x"), at: 2, by: "cabinet" })),
      Story.rejected(new StaleKeys()),
      Story.when(new ExtendAccessKey({ accountId: A, keyId: keyId("ak_x"), expiresAt: 9, ...sent(2) })),
      Story.rejected(new StaleKeys()),
      Story.when(new LapseAccessKey({ accountId: A, keyId: keyId("ak_x"), at: 2, by: "cabinet" })),
      Story.rejected(new StaleKeys()),
      Story.when(new LapseAccessKey({ accountId: A, keyId: keyId("ak_none"), at: 2, by: "cabinet" })),
      Story.rejected(new NotCarried()),
      Story.when(new RestoreMain({ accountId: A, keyId: keyId("ak_x"), secretHash: hash("x"), hint: "x", ...sent(2) })),
      Story.rejected(new StaleKeys()),
      // Main's new secret sets the account's hint too.
      Story.when(
        new RotateAccessKey({
          accountId: A,
          keyId: keyId(MAIN),
          secretHash: hash("m2"),
          hint: "m2m2",
          at: 3,
          by: "cabinet",
        }),
      ),
      Story.then(
        keyRef(MAIN),
        new AccessKeyRotated({ accountId: A, secretHash: hash("m2"), hint: "m2m2", at: 3, by: "cabinet" }),
      ),
      Story.then(customerRef("a-1"), new MainHintSet({ hint: "m2m2" })),
      Story.when(new RevokeAccessKey({ accountId: A, keyId: keyId(MAIN), at: 4, by: "cabinet" })),
      Story.then(keyRef(MAIN), new AccessKeyRevoked({ accountId: A, at: 4, by: "cabinet" })),
      Story.then(customerRef("a-1"), new KeysCounted({ heldAfter: 0 })),
      Story.when(
        new RotateAccessKey({
          accountId: A,
          keyId: keyId(MAIN),
          secretHash: hash("m3"),
          hint: "m3m3",
          at: 5,
          by: "cabinet",
        }),
      ),
      Story.rejected(new KeyRevoked()),
      Story.when(new ExtendAccessKey({ accountId: A, keyId: keyId(MAIN), expiresAt: 99, ...sent(5) })),
      Story.rejected(new KeyRevoked()),
      Story.when(
        new RestoreMain({ accountId: A, keyId: keyId(MAIN), secretHash: hash("m4"), hint: "m4m4", ...sent(6) }),
      ),
      Story.then(
        keyRef(MAIN),
        new AccessKeyRestored({ accountId: A, secretHash: hash("m4"), hint: "m4m4", at: 6, by: "operator" }),
      ),
      Story.then(customerRef("a-1"), new MainRestored({ hint: "m4m4", heldAfter: 1 })),
      Story.state(keyRef(MAIN), { _tag: "Live", expiresAt: null }),
      Story.when(new RevokeAccessKey({ accountId: A, keyId: keyId(MAIN), at: 7, by: "cabinet" })),
      Story.then(keyRef(MAIN), new AccessKeyRevoked({ accountId: A, at: 7, by: "cabinet" })),
      Story.then(customerRef("a-1"), new KeysCounted({ heldAfter: 0 })),
    ),
  )

  it.effect(
    "terms and hosts change an open account once; a revoked one keeps its keys extendable, a closed one does not",
    () =>
      story(
        Story.when(new SetTerms({ accountId: A, terms: accessTerms(), ...sent(1) })),
        Story.rejected(new NotCarried()),
        Story.when(new RevokeAccount({ accountId: A, ...sent(1) })),
        Story.rejected(new NotCarried()),
        Story.when(new RestateCustomer({ accountId: A, ...sent(1) })),
        Story.rejected(new NotCarried()),
        Story.when(new RestateAccessKey({ keyId: keyId("ak_none"), ...sent(1) })),
        Story.rejected(new NotCarried()),
        carriedCustomer("a-1"),
        givenKey("ak_1", { expiresAt: 50 }),
        Story.when(new SetTerms({ accountId: A, terms: accessTerms({ maxRps: 7 }), ...sent(2) })),
        Story.then(customerRef("a-1"), new TermsSet({ terms: accessTerms({ maxRps: 7 }), at: 2, by: "operator" })),
        Story.when(new SetTerms({ accountId: A, terms: accessTerms({ maxRps: 7 }), ...sent(3) })),
        Story.then(customerRef("a-1")),
        Story.when(new SetTerms({ accountId: A, terms: accessTerms({ maxDurationS: 0 }), ...sent(3) })),
        Story.rejected(new BadTerms()),
        Story.when(new SetHosts({ accountId: A, hosts: '["shop.example.com"]', ...sent(4) })),
        Story.then(customerRef("a-1"), new HostsSet({ hosts: '["shop.example.com"]', at: 4, by: "operator" })),
        Story.when(new SetHosts({ accountId: A, hosts: '["shop.example.com"]', ...sent(5) })),
        Story.then(customerRef("a-1")),
        Story.when(new RevokeAccount({ accountId: A, ...sent(6) })),
        Story.then(customerRef("a-1"), new CustomerRevoked({ at: 6, by: "operator" })),
        Story.when(new RevokeAccount({ accountId: A, ...sent(7) })),
        Story.then(customerRef("a-1")),
        Story.when(new SetTerms({ accountId: A, terms: accessTerms(), ...sent(8) })),
        Story.rejected(new AccountRevoked()),
        Story.when(new SetHosts({ accountId: A, hosts: "[]", ...sent(8) })),
        Story.rejected(new AccountRevoked()),
        Story.when(new ExtendAccessKey({ accountId: A, keyId: keyId("ak_1"), expiresAt: 90, ...sent(8) })),
        Story.then(keyRef("ak_1"), new AccessKeyExtended({ accountId: A, expiresAt: 90, at: 8, by: "operator" })),
        // The same expiry again records nothing.
        Story.when(new ExtendAccessKey({ accountId: A, keyId: keyId("ak_1"), expiresAt: 90, ...sent(9) })),
        Story.then(keyRef("ak_1")),
        Story.when(new CloseAccount({ accountId: A, clerk: null, at: 10, by: "cabinet" })),
        Story.then(customerRef("a-1"), new CustomerClosed({ at: 10, by: "cabinet" })),
        Story.when(new CloseAccount({ accountId: A, clerk: null, at: 11, by: "cabinet" })),
        Story.then(customerRef("a-1")),
        Story.when(new ExtendAccessKey({ accountId: A, keyId: keyId("ak_1"), expiresAt: 99, ...sent(12) })),
        Story.rejected(new AccountRevoked()),
      ),
  )

  it.effect("a relink moves the account to a new user, to none and back; a revoked account keeps its user", () =>
    story(
      carriedCustomer("a-1", { clerk: "u-1" }),
      givenUser("u-1"),
      Story.when(
        new Relink({
          accountId: A,
          from: userKey("u-1"),
          to: { key: userKey("u-2"), id: Personal.plain(A, "u-2") },
          ...sent(2),
        }),
      ),
      Story.then(userRef("u-1"), new ClerkUserUnlinked()),
      Story.then(userRef("u-2"), new ClerkUserLinked({ accountId: A })),
      Story.then(
        customerRef("a-1"),
        new ClerkRelinked({
          clerk: { key: userKey("u-2"), id: Domain.sealedInTest(Personal, A, "u-2") },
          at: 2,
          by: "operator",
        }),
      ),
      // A repeat with the old link is stale; the same link again records nothing.
      Story.when(
        new Relink({
          accountId: A,
          from: userKey("u-1"),
          to: { key: userKey("u-2"), id: Personal.plain(A, "u-2") },
          ...sent(3),
        }),
      ),
      Story.rejected(new StaleLink()),
      Story.when(
        new Relink({
          accountId: A,
          from: userKey("u-2"),
          to: { key: userKey("u-2"), id: Personal.plain(A, "u-2") },
          ...sent(3),
        }),
      ),
      Story.then(customerRef("a-1")),
      Story.when(new Relink({ accountId: A, from: userKey("u-2"), to: null, ...sent(4) })),
      Story.then(userRef("u-2"), new ClerkUserUnlinked()),
      Story.then(customerRef("a-1"), new ClerkRelinked({ clerk: null, at: 4, by: "operator" })),
      Story.when(
        new Relink({ accountId: A, from: null, to: { key: userKey("u-1"), id: Personal.plain(A, "u-1") }, ...sent(5) }),
      ),
      Story.then(userRef("u-1"), new ClerkUserLinked({ accountId: A })),
      Story.then(
        customerRef("a-1"),
        new ClerkRelinked({
          clerk: { key: userKey("u-1"), id: Domain.sealedInTest(Personal, A, "u-1") },
          at: 5,
          by: "operator",
        }),
      ),
      Story.when(new CloseAccount({ accountId: A, clerk: null, at: 6, by: "cabinet" })),
      Story.rejected(new StaleLink()),
      Story.when(new RevokeAccount({ accountId: A, ...sent(7) })),
      Story.then(customerRef("a-1"), new CustomerRevoked({ at: 7, by: "operator" })),
      Story.when(new Relink({ accountId: A, from: userKey("u-1"), to: null, ...sent(8) })),
      Story.rejected(new AccountRevoked()),
      Story.state(userRef("u-1"), { _tag: "Linked", accountId: A }),
    ),
  )
})
