// The Customers projection's statements in D1: each change writes the model's columns
// only, a redelivered batch writes the same, a key without its account's row writes nothing, and `Opening` lands in one
// batch with `keys` before `access_keys`.
import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { describe, expect, it } from "vitest"
import { customerStatements } from "../credits/worker/customerStatement"
import { CLOSED_LABEL, type AccountRow, type CustomerChange, type KeyRow } from "../credits/src/Access/CustomerStore"
import { AccountId } from "../credits/src/Account/Account.id"
import { AccessKeyId } from "../credits/src/Access/AccessKey.id"
import { accessKeys, keys } from "../src/db"

const db = drizzle(env.DB)
let n = 0

const terms = {
  maxRps: 50,
  maxDurationS: 600,
  maxConcurrentRuns: 1,
  maxRequestBytes: 2_097_152,
  maxWorkflows: 32,
  maxSecrets: 16,
  staticEgress: false,
  privateReports: true,
}

const accountRow = (id: AccountId, over: Partial<AccountRow> = {}): AccountRow => ({
  accountId: id,
  label: "sam@example.com",
  email: "sam@example.com",
  clerkUserId: null,
  hosts: "[]",
  terms,
  mainHint: "abcd",
  createdAt: 1,
  revokedAt: null,
  ...over,
})
const keyRow = (accountId: AccountId, key: string, over: Partial<KeyRow> = {}): KeyRow => ({
  keyId: AccessKeyId.make(key),
  accountId,
  keyHash: `hash-${key}`,
  hint: "abcd",
  label: key,
  scopes: '["*"]',
  main: false,
  expiresAt: null,
  revokedAt: null,
  createdBy: null,
  createdAt: 1,
  ...over,
})

/** One batch, as the projection writes a batch of changes. */
const apply = async (...changes: ReadonlyArray<CustomerChange>) => {
  const [first, ...rest] = changes.flatMap((change) => customerStatements(db, change))
  if (first !== undefined) await db.batch([first, ...rest])
}
const accountOf = async (id: string) => (await db.select().from(keys).where(eq(keys.id, id)))[0]
const keyOf = async (id: string) => (await db.select().from(accessKeys).where(eq(accessKeys.id, id)))[0]

/** An account opened with its main key and a guest key, in one batch. */
const opened = async () => {
  const id = AccountId.make(`k-proj-${++n}`)
  const main = keyRow(id, `ak_main_${n}`, { main: true })
  const guest = keyRow(id, `ak_guest_${n}`, { scopes: '["runs:write"]', label: "guest" })
  await apply({ _tag: "Opened", account: accountRow(id), keys: [main, guest] })
  return { id, main: main.keyId, guest: guest.keyId }
}

describe("the Customers projection in D1", () => {
  it("opens an account and its keys in one batch; a redelivered batch writes the same", async () => {
    const { id, main, guest } = await opened()
    const rows = [await accountOf(id), await keyOf(main), await keyOf(guest)]
    expect(rows[0]).toMatchObject({
      label: "sam@example.com",
      email: "sam@example.com",
      allowedHosts: "[]",
      maxRps: 50,
      keyHint: "abcd",
      revokedAt: null,
    })
    expect(rows[1]).toMatchObject({
      keyId: id,
      isMain: true,
      keyHash: `hash-${main}`,
      revokedAt: null,
      lastUsedAt: null,
    })
    expect(rows[2]).toMatchObject({ keyId: id, isMain: false, scopes: '["runs:write"]' })
    await apply({
      _tag: "Opened",
      account: accountRow(id, { label: "other" }),
      keys: [keyRow(id, main, { keyHash: "other", main: true })],
    })
    expect([await accountOf(id), await keyOf(main), await keyOf(guest)]).toEqual(rows)
  })

  it("writes no key whose account has no row, and changes no row that is not there", async () => {
    const id = AccountId.make("k-proj-missing")
    await apply(
      { _tag: "KeyIssued", key: keyRow(id, "ak_orphan") },
      { _tag: "Terms", accountId: id, terms },
      { _tag: "KeyRevoked", keyId: AccessKeyId.make("ak_orphan"), at: 5 },
      { _tag: "KeyRestated", key: keyRow(id, "ak_orphan") },
    )
    expect([await accountOf(id), await keyOf("ak_orphan")]).toEqual([undefined, undefined])
  })

  it("writes each change's own columns, and leaves the edge's", async () => {
    const { id, main, guest } = await opened()
    await db.update(keys).set({ lastPlanDigest: "plan", firstUsedAt: 3 }).where(eq(keys.id, id))
    await db.update(accessKeys).set({ lastUsedAt: 4 }).where(eq(accessKeys.id, main))
    const issued = keyRow(id, `ak_ci_${n}`, { scopes: '["runs:write"]', expiresAt: 100, createdBy: main })
    await apply({ _tag: "KeyIssued", key: issued })
    expect(await keyOf(issued.keyId)).toMatchObject({ keyId: id, expiresAt: 100, createdBy: main, revokedAt: null })

    await apply(
      { _tag: "Bound", accountId: id, label: "pat@example.com", email: "pat@example.com", clerkUserId: "user_pat" },
      { _tag: "KeyRevoked", keyId: guest, at: 5 },
    )
    expect(await accountOf(id)).toMatchObject({
      label: "pat@example.com",
      email: "pat@example.com",
      clerkUserId: "user_pat",
    })
    expect((await keyOf(guest))?.revokedAt).toBe(5)

    await apply(
      { _tag: "KeyRotated", keyId: main, keyHash: "hash-new", hint: "new1" },
      { _tag: "MainHint", accountId: id, hint: "new1" },
    )
    expect([(await keyOf(main))?.keyHash, (await keyOf(main))?.keyHint, (await accountOf(id))?.keyHint]).toEqual([
      "hash-new",
      "new1",
      "new1",
    ])

    await apply({ _tag: "KeyExtended", keyId: issued.keyId, expiresAt: 200 })
    expect((await keyOf(issued.keyId))?.expiresAt).toBe(200)

    await apply(
      { _tag: "Terms", accountId: id, terms: { ...terms, maxRps: 7, staticEgress: true } },
      { _tag: "Hosts", accountId: id, hosts: '["shop.example.com"]' },
    )
    expect(await accountOf(id)).toMatchObject({ maxRps: 7, staticEgress: true, allowedHosts: '["shop.example.com"]' })
    await apply({ _tag: "Raised", accountId: id, maxRps: 30, maxDurationS: 900, maxConcurrentRuns: 2 })
    expect(await accountOf(id)).toMatchObject({
      maxRps: 30,
      maxDurationS: 900,
      maxConcurrentRuns: 2,
      staticEgress: true,
    })

    await apply({ _tag: "Clerk", accountId: id, clerkUserId: null })
    expect((await accountOf(id))?.clerkUserId).toBeNull()

    // A restored main is live and without expiry, whatever its row said.
    await apply({ _tag: "KeyRevoked", keyId: main, at: 6 }, { _tag: "KeyExtended", keyId: main, expiresAt: 50 })
    await apply({ _tag: "KeyRestored", keyId: main, keyHash: "hash-back", hint: "back" })
    expect(await keyOf(main)).toMatchObject({ keyHash: "hash-back", keyHint: "back", revokedAt: null, expiresAt: null })

    await apply({ _tag: "Revoked", accountId: id, at: 7 })
    expect((await accountOf(id))?.revokedAt).toBe(7)
    expect(await accountOf(id)).toMatchObject({ lastPlanDigest: "plan", firstUsedAt: 3 })
    expect((await keyOf(main))?.lastUsedAt).toBe(4)
  })

  it("a closed account forgets its person and revokes every key, keeping earlier revocations", async () => {
    const { id, main, guest } = await opened()
    await apply({ _tag: "KeyRevoked", keyId: guest, at: 5 })
    await apply({ _tag: "Closed", accountId: id, at: 9 })
    expect(await accountOf(id)).toMatchObject({
      label: CLOSED_LABEL,
      email: null,
      clerkUserId: null,
      keyHint: null,
      revokedAt: 9,
    })
    expect([await keyOf(main), await keyOf(guest)]).toMatchObject([
      { revokedAt: 9, keyHint: null },
      { revokedAt: 5, keyHint: null },
    ])
    // Redelivered: the same.
    await apply({ _tag: "Closed", accountId: id, at: 10 })
    expect([(await accountOf(id))?.revokedAt, (await keyOf(main))?.revokedAt]).toEqual([9, 9])
  })

  it("a restate writes the rows whole from the model, and leaves the edge's columns", async () => {
    const { id, main } = await opened()
    await db.update(keys).set({ maxRps: 1, label: "edited", lastPlanDigest: "plan" }).where(eq(keys.id, id))
    await db.update(accessKeys).set({ label: "edited", revokedAt: 3, lastUsedAt: 4 }).where(eq(accessKeys.id, main))
    await apply(
      { _tag: "AccountRestated", account: accountRow(id) },
      { _tag: "KeyRestated", key: keyRow(id, main, { main: true }) },
    )
    expect(await accountOf(id)).toMatchObject({ maxRps: 50, label: "sam@example.com", lastPlanDigest: "plan" })
    expect(await keyOf(main)).toMatchObject({ label: main, revokedAt: null, lastUsedAt: 4 })
    // A key row the projection lost is written again.
    await db.delete(accessKeys).where(eq(accessKeys.id, main))
    await apply({ _tag: "KeyRestated", key: keyRow(id, main, { main: true }) })
    expect(await keyOf(main)).toMatchObject({ keyId: id, isMain: true, lastUsedAt: null })
  })
})
