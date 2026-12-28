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
  AccessKeyLapsed,
  AccessKeyRevoked,
} from "../src/Access/AccessKey.events.ts"
import { AccessKeyId } from "../src/Access/AccessKey.id.ts"
import { AccountRevoked } from "../src/Access/AccountRevoked.rejection.ts"
import { ClerkUser } from "../src/Access/ClerkUser.aggregate.ts"
import { ClerkUserCarriedOver, ClerkUserLinked, ClerkUserUnlinked } from "../src/Access/ClerkUser.events.ts"
import { ClerkUserKey } from "../src/Access/ClerkUser.id.ts"
import { CloseAccount } from "../src/Access/CloseAccount.command.ts"
import { CustomerClosed, CustomerOpened, KeysCounted } from "../src/Access/Customer.events.ts"
import { MemoryCustomerStore } from "../src/Access/CustomerStore.ts"
import { MemoryScheduleStore } from "../src/Schedule/ScheduleStore.ts"
import { ExtendAccessKey } from "../src/Access/ExtendAccessKey.command.ts"
import { IssueAccessKey, TooManyKeys } from "../src/Access/IssueAccessKey.command.ts"
import { KeyExpired } from "../src/Access/KeyExpired.rejection.ts"
import { LapseAccessKey } from "../src/Access/LapseAccessKey.command.ts"
import { OpenAccount } from "../src/Access/OpenAccount.command.ts"
import { Personal } from "../src/Access/Personal.ts"
import { Relink } from "../src/Access/Relink.command.ts"
import { RevokeAccessKey } from "../src/Access/RevokeAccessKey.command.ts"
import { RotateAccessKey } from "../src/Access/RotateAccessKey.command.ts"
import { StaleLink } from "../src/Access/StaleLink.rejection.ts"
import { UserLinked } from "../src/Access/UserLinked.rejection.ts"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { MemoryInviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { memoryLedgerStore } from "../src/Ledger/LedgerStore.ts"
import { memoryRunStore } from "../src/Run/RunStore.ts"
import { accessTerms, carriedCustomer, customerRef } from "./customers.ts"

// Stories of an account as the holder of access: opening, its keys and their limit, its Clerk user, closing.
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
const keyId = (key: string) => AccessKeyId.make(key)
const keyRef = (key: string) => AccessKey.ref(keyId(key))
const userKey = (name: string) => ClerkUserKey.make(`sha-${name}`)
const userRef = (name: string) => ClerkUser.ref(userKey(name))
const hash = (key: string) => `hash-${key}`

/** A key of the account, carried over: live unless `lapsed`, without a term unless `expiresAt`. */
const givenKey = (key: string, over: { expiresAt?: number | null; lapsed?: boolean; account?: AccountId } = {}) =>
  Story.given(
    keyRef(key),
    new AccessKeyCarriedOver({
      accountId: over.account ?? A,
      scopes: "[]",
      expiresAt: over.expiresAt ?? null,
      main: false,
      label: key,
      secretHash: hash(key),
      hint: "abcd",
      createdBy: null,
      createdAt: 0,
      revokedAt: null,
      lapsed: over.lapsed ?? false,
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
const lapse = (key: string, at: number) =>
  Story.when(new LapseAccessKey({ accountId: A, keyId: keyId(key), at, by: "cabinet" }))

describe("an account's access", () => {
  it.effect("opens with its main key and its user, all at once; a user of another account opens none", () =>
    story(
      Story.when(
        new OpenAccount({
          accountId: A,
          main: { id: keyId("ak_main"), secretHash: hash("ak_main"), hint: "abcd", scopes: '["*"]', label: "main" },
          guest: null,
          terms: accessTerms(),
          hosts: "[]",
          label: Personal.plain(A, "sam@example.com"),
          email: Personal.plain(A, "sam@example.com"),
          clerk: { key: userKey("u-1"), id: Personal.plain(A, "user_1") },
          at: 1,
          by: "cli-login",
        }),
      ),
      Story.then(
        customerRef("a-1"),
        new CustomerOpened({
          terms: accessTerms(),
          hosts: "[]",
          label: Domain.sealedInTest(Personal, A, "sam@example.com"),
          email: Domain.sealedInTest(Personal, A, "sam@example.com"),
          clerk: { key: userKey("u-1"), id: Domain.sealedInTest(Personal, A, "user_1") },
          held: 1,
          main: keyId("ak_main"),
          mainHint: "abcd",
          createdAt: 1,
          mainKey: { id: keyId("ak_main"), secretHash: hash("ak_main"), hint: "abcd", scopes: '["*"]', label: "main" },
          guestKey: null,
          by: "cli-login",
        }),
      ),
      Story.then(
        keyRef("ak_main"),
        new AccessKeyIssued({
          accountId: A,
          scopes: '["*"]',
          expiresAt: null,
          main: true,
          label: "main",
          secretHash: hash("ak_main"),
          hint: "abcd",
          createdBy: null,
          createdAt: 1,
          by: "cli-login",
        }),
      ),
      Story.then(userRef("u-1"), new ClerkUserLinked({ accountId: A })),
      // The second tab of the same first sign-in: the user has its account.
      Story.when(
        new OpenAccount({
          accountId: AccountId.make("a-2"),
          main: { id: keyId("ak_main_2"), secretHash: hash("ak_main_2"), hint: "abcd", scopes: '["*"]', label: "main" },
          guest: null,
          terms: accessTerms(),
          hosts: "[]",
          label: Personal.plain("a-2", "sam@example.com"),
          email: null,
          clerk: { key: userKey("u-1"), id: Personal.plain("a-2", "user_1") },
          at: 2,
          by: "cli-login",
        }),
      ),
      Story.rejected(new UserLinked({ accountId: A })),
      Story.state(customerRef("a-2"), { _tag: "None" }),
    ),
  )

  it.effect("holds at most 20 live keys; an expired key leaves the count only when it lapses", () =>
    story(
      carriedCustomer("a-1", { held: 20 }),
      givenKey("ak_old", { expiresAt: 5 }),
      givenKey("ak_new", { expiresAt: 50 }),
      issue("ak_more"),
      Story.rejected(new TooManyKeys()),
      // Not expired yet: nothing lapses.
      lapse("ak_new", 10),
      Story.then(keyRef("ak_new")),
      lapse("ak_old", 10),
      Story.then(keyRef("ak_old"), new AccessKeyLapsed({ accountId: A })),
      Story.then(customerRef("a-1"), new KeysCounted({ heldAfter: 19 })),
      // A repeat records nothing.
      lapse("ak_old", 11),
      Story.then(keyRef("ak_old")),
      Story.then(customerRef("a-1")),
      issue("ak_more"),
      Story.then(keyRef("ak_more"), issued("ak_more")),
      Story.then(customerRef("a-1"), new KeysCounted({ heldAfter: 20 })),
      issue("ak_last"),
      Story.rejected(new TooManyKeys()),
    ),
  )

  it.effect("a revoked key leaves the count once; an operator brings a lapsed key back past the limit", () =>
    story(
      carriedCustomer("a-1", { held: 20 }),
      givenKey("ak_1"),
      givenKey("ak_2", { lapsed: true, expiresAt: 5 }),
      Story.when(new RevokeAccessKey({ accountId: A, keyId: keyId("ak_1"), at: 6, by: "cabinet" })),
      Story.then(keyRef("ak_1"), new AccessKeyRevoked({ accountId: A, at: 6, by: "cabinet" })),
      Story.then(customerRef("a-1"), new KeysCounted({ heldAfter: 19 })),
      Story.when(new RevokeAccessKey({ accountId: A, keyId: keyId("ak_1"), at: 7, by: "cabinet" })),
      Story.then(keyRef("ak_1")),
      Story.when(
        new RotateAccessKey({
          accountId: A,
          keyId: keyId("ak_2"),
          secretHash: hash("x"),
          hint: "new1",
          at: 11,
          by: "cabinet",
        }),
      ),
      Story.rejected(new KeyExpired()),
      Story.when(new ExtendAccessKey({ accountId: A, keyId: keyId("ak_2"), expiresAt: 100, at: 11, by: "operator" })),
      Story.then(keyRef("ak_2"), new AccessKeyExtended({ accountId: A, expiresAt: 100, at: 11, by: "operator" })),
      Story.then(customerRef("a-1"), new KeysCounted({ heldAfter: 20 })),
      // The operator's extension does not count against the limit; the next issue does.
      issue("ak_3"),
      Story.rejected(new TooManyKeys()),
    ),
  )

  it.effect("a relink to a user of another account keeps the account's own user", () =>
    story(
      carriedCustomer("a-1", { clerk: "u-1" }),
      givenUser("u-1"),
      givenUser("u-2", AccountId.make("a-2")),
      Story.when(
        new Relink({
          accountId: A,
          from: userKey("u-1"),
          to: { key: userKey("u-2"), id: Personal.plain(A, "u-2") },
          at: 2,
          by: "operator",
        }),
      ),
      Story.rejected(new UserLinked({ accountId: AccountId.make("a-2") })),
      Story.state(userRef("u-1"), { _tag: "Linked", accountId: A }),
      Story.when(new Relink({ accountId: A, from: userKey("u-9"), to: null, at: 3, by: "operator" })),
      Story.rejected(new StaleLink()),
    ),
  )

  it.effect("a closed account lets its user go, forgets its person and takes no key back", () =>
    story(
      carriedCustomer("a-1", { clerk: "u-1" }),
      givenUser("u-1"),
      givenKey("ak_1"),
      Story.when(new CloseAccount({ accountId: A, clerk: userKey("u-1"), at: 5, by: "cabinet" })),
      Story.then(customerRef("a-1"), new CustomerClosed({ at: 5, by: "cabinet" })),
      Story.then(userRef("u-1"), new ClerkUserUnlinked()),
      Story.state(customerRef("a-1"), { _tag: "Revoked", closed: true, email: null, clerk: null, mainHint: null }),
      Story.when(
        new RotateAccessKey({
          accountId: A,
          keyId: keyId("ak_1"),
          secretHash: hash("x"),
          hint: "new1",
          at: 6,
          by: "cabinet",
        }),
      ),
      Story.rejected(new AccountRevoked()),
      issue("ak_2"),
      Story.rejected(new AccountRevoked()),
    ),
  )
})
