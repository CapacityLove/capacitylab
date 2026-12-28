// What the credits port answers, run twice: over the model with its stores in memory (Credits.port.test.ts), and over
// the model with the Worker's D1 stores in the edge's test pool (test/model-credits.test.ts). It is the port's
// contract: each answer of each call, a repeat under the same command id, the ledger row there when the call returns,
// a refusal as an error. The model's rules themselves are proved by its stories (*.story.test.ts).
import { expect } from "vitest"
import { type CreditsPort, EmailKey, InviteId, InviteKey, KeyId, RunId } from "../../shared/credits.ts"
import { START_GRACE_MS } from "../src/Run/RunTimes.ts"
import { AccessKeyId, type AccessPort } from "../../shared/access.ts"

/** A ledger row written before the move to the model. */
export interface OldLedgerRow {
  readonly keyId: string
  readonly ref: string
  readonly amount: number
  readonly kind: "grant" | "compensation" | "charge" | "refund"
  readonly runId: string | null
}

export interface PortUnderTest {
  readonly port: CreditsPort
  /** The ledger row under `(keyId, ref)`, or null. */
  readonly ledgerRow: (
    keyId: string,
    ref: string,
  ) => Promise<{ amount: number; kind: string; runId: string | null; note: string | null } | null>
  /** Open the account in the model: a claim raises the limits of an account it holds. */
  readonly openAccount: (keyId: string) => Promise<void>
}

/** An account with the limits the scenarios start from, opened through the access port. */
export const openAccount = (access: AccessPort, keyId: string) =>
  access
    .send({
      _tag: "OpenAccount",
      keyId: KeyId.make(keyId),
      main: { id: AccessKeyId.make(`ak_${keyId}`), keyHash: `hash-${keyId}`, hint: null, scopes: "[]", label: "main" },
      guest: null,
      terms: {
        maxRps: 1,
        maxDurationS: 60,
        maxConcurrentRuns: 5,
        maxRequestBytes: 2_097_152,
        maxWorkflows: 32,
        maxSecrets: 16,
        staticEgress: false,
        privateReports: false,
      },
      hosts: "[]",
      label: "credits",
      email: null,
      clerkUserId: null,
      at: 0,
      by: "operator",
      requestId: `open-${keyId}`,
    })
    .then((result) => expect(result).toEqual({ _tag: "Done" }))

const grant = (keyId: string, ref: string, amount: number) => ({
  keyId: KeyId.make(keyId),
  ref,
  amount,
  kind: "grant" as const,
  note: null,
})

/** An invite's terms; ids and keys are unique across the scenarios, which share one D1 in the edge tests. */
const invite = (id: string, terms: { credits?: number; maxUses?: number; expiresAt?: number | null } = {}) => ({
  key: InviteKey.make(`key-${id}`),
  inviteId: InviteId.make(id),
  label: id,
  maxRps: 30,
  maxDurationS: 60,
  maxConcurrentRuns: 2,
  credits: terms.credits ?? 20,
  maxUses: terms.maxUses ?? 1,
  expiresAt: terms.expiresAt ?? null,
})
const limits = { maxRps: 30, maxDurationS: 60, maxConcurrentRuns: 2 }
const T = 1_000_000

export interface PortScenario {
  readonly name: string
  /** The ledger before the scenario; the port under test starts from it. */
  readonly ledger?: ReadonlyArray<OldLedgerRow>
  readonly run: (it: PortUnderTest) => Promise<void>
}

export const portScenarios: ReadonlyArray<PortScenario> = [
  {
    name: "a grant answers applied once per reason, its ledger row is there when it returns, a refusal is an error",
    run: async ({ port, ledgerRow }) => {
      expect(await port.grant({ ...grant("k1", "invite:i1", 20), note: "welcome" })).toEqual({
        applied: true,
        balance: 20,
      })
      expect(await ledgerRow("k1", "invite:i1")).toEqual({ amount: 20, kind: "grant", runId: null, note: "welcome" })
      expect(await port.grant(grant("k1", "invite:i1", 30))).toEqual({ applied: false, balance: 20 })
      await expect(port.grant(grant("k1", "comp:2", 0))).rejects.toThrow(/NotPositive/)
    },
  },
  {
    name: "a reason already in the ledger adds nothing, though the model never saw it",
    ledger: [{ keyId: KeyId.make("k1"), ref: "top-up:old", amount: 20, kind: "grant", runId: null }],
    run: async ({ port, ledgerRow }) => {
      expect(await port.grant(grant("k1", "top-up:old", 20))).toEqual({ applied: false, balance: 0 })
      expect(await ledgerRow("k1", "top-up:old")).toEqual({ amount: 20, kind: "grant", runId: null, note: null })
      expect(await port.grant(grant("k1", "top-up:new", 5))).toEqual({ applied: true, balance: 5 })
    },
  },
  {
    name: "balance reads the account; one the model never saw has none",
    run: async ({ port }) => {
      expect(await port.balance({ keyId: KeyId.make("k-none") })).toBe(0)
      await port.grant(grant("k1", "invite:i1", 5))
      expect(await port.balance({ keyId: KeyId.make("k1") })).toBe(5)
    },
  },
  {
    name: "an invite: issued once, claimed, claimed again by the same account, unavailable to the next",
    run: async ({ port, ledgerRow, openAccount }) => {
      await openAccount("k1")
      await openAccount("k2")
      const i = invite("inv-a")
      await port.issueInvite({ ...i, emailKey: null, at: T })
      await expect(port.issueInvite({ ...i, emailKey: null, at: T })).rejects.toThrow(/InviteExists/)
      const claim = (keyId: string) =>
        port.claimInvite({ key: i.key, keyId: KeyId.make(keyId), at: T + 1, emailKey: null })
      expect(await claim("k1")).toEqual({ _tag: "Claimed", balance: 20, ...limits })
      expect(await ledgerRow("k1", "invite:inv-a")).toEqual({ amount: 20, kind: "grant", runId: null, note: null })
      expect(await claim("k1")).toEqual({ _tag: "AlreadyClaimed", ...limits })
      expect(await claim("k2")).toEqual({ _tag: "Unavailable" })
      expect(await port.inviteCard({ key: i.key })).toMatchObject({ inviteId: "inv-a", used: 1, revoked: false })
      expect(await port.inviteCard({ key: InviteKey.make("key-none") })).toBeNull()
    },
  },
  {
    name: "an unissued invite cannot be revoked; a revoked one answers Revoked again",
    run: async ({ port }) => {
      const i = invite("inv-c", { maxUses: 3 })
      expect(await port.revokeInvite({ key: i.key, at: T })).toEqual({ _tag: "Unavailable" })
      await port.issueInvite({ ...i, emailKey: null, at: T })
      expect(await port.revokeInvite({ key: i.key, at: T + 2 })).toEqual({ _tag: "Revoked" })
      expect(await port.revokeInvite({ key: i.key, at: T + 3 })).toEqual({ _tag: "Revoked" })
      expect(await port.inviteCard({ key: i.key })).toMatchObject({ revoked: true, used: 0 })
    },
  },
  {
    name: "an invite bound to an email: another email or none takes nothing, its email takes it once",
    run: async ({ port, ledgerRow, openAccount }) => {
      await openAccount("k1")
      await openAccount("k2")
      const i = invite("inv-e", { maxUses: 2 })
      const mine = EmailKey.make("a".repeat(64))
      await port.issueInvite({ ...i, emailKey: mine, at: T })
      expect(await port.inviteCard({ key: i.key })).toMatchObject({ emailKey: mine, used: 0 })
      const claim = (keyId: string, emailKey: EmailKey | null) =>
        port.claimInvite({ key: i.key, keyId: KeyId.make(keyId), at: T + 1, emailKey })
      expect(await claim("k2", EmailKey.make("b".repeat(64)))).toEqual({ _tag: "OtherEmail" })
      expect(await claim("k2", null)).toEqual({ _tag: "OtherEmail" })
      expect(await ledgerRow("k2", "invite:inv-e")).toBeNull()
      expect(await claim("k1", mine)).toEqual({ _tag: "Claimed", balance: 20, ...limits })
      expect(await port.inviteCard({ key: i.key })).toMatchObject({ used: 1 })
    },
  },
  {
    // Credits of an invite taken before the move to the model: only the ledger knows them.
    name: "an account whose ledger has the invite's credits already spends no use of it",
    ledger: [{ keyId: "k1", ref: "invite:inv-h", amount: 20, kind: "grant", runId: null }],
    run: async ({ port, openAccount }) => {
      await openAccount("k1")
      await openAccount("k2")
      const i = invite("inv-h", { maxUses: 2 })
      await port.issueInvite({ ...i, emailKey: null, at: T })
      expect(await port.claimInvite({ key: i.key, keyId: KeyId.make("k1"), at: T, emailKey: null })).toEqual({
        _tag: "AlreadyClaimed",
        ...limits,
      })
      expect(await port.inviteCard({ key: i.key })).toMatchObject({ used: 0 })
      expect(await port.claimInvite({ key: i.key, keyId: KeyId.make("k2"), at: T, emailKey: null })).toEqual({
        _tag: "Claimed",
        balance: 20,
        ...limits,
      })
    },
  },
  {
    name: "a launch answers the same on a repeat and forgets a refusal; an abandoned request never launches; a close answers once per path, its rows there",
    run: async ({ port, ledgerRow }) => {
      const k1 = KeyId.make("k1")
      // One credit a minute a part, the price is the minutes times the parts.
      const launch = (runId: string, minutes: number, parts = 1) =>
        port.launch({
          keyId: k1,
          runId: RunId.make(runId),
          price: minutes * parts,
          parts,
          minutes,
          rate: parts,
          coordinated: parts > 1,
          claimUntil: T + 60_000,
          runMs: minutes * 60_000,
          at: T,
        })
      await port.grant(grant("k1", "g:run", 20))
      expect(await launch("run-a", 15)).toEqual({ _tag: "Launched", balance: 5 })
      expect(await launch("run-a", 15)).toEqual({ _tag: "Launched", balance: 5 })
      expect(await launch("run-b", 6)).toEqual({ _tag: "InsufficientCredits", price: 6, balance: 5 })
      await expect(launch("run-c", 1, 51)).rejects.toThrow(/BadPlan/)
      expect(await port.abandonLaunch({ runId: RunId.make("run-x"), at: T })).toEqual({ _tag: "Abandoned" })
      expect(await launch("run-x", 1)).toEqual({ _tag: "Abandoned" })
      expect(await port.abandonLaunch({ runId: RunId.make("run-a"), at: T })).toEqual({ _tag: "AlreadyLaunched" })
      expect(await port.runState({ runId: RunId.make("run-a") })).toEqual({
        state: "Starting",
        refunded: 0,
        machinesGone: false,
        compensated: 0,
        charge: 0,
        ended: 0,
        done: 0,
      })
      const close = (path: "reconcile" | "stop" | "barrier", at: number) =>
        port.closeRun({ keyId: k1, runId: RunId.make("run-a"), path, at, detail: null })
      expect(await close("reconcile", T + 1)).toEqual({ closed: false, charge: 0, refused: "NotOverdue" })
      expect(await close("barrier", T + 1)).toEqual({ closed: false, charge: 0, refused: "NotClosable" })
      expect(await close("reconcile", T + START_GRACE_MS)).toEqual({
        closed: true,
        charge: 0,
        refused: null,
      })
      expect(await close("reconcile", T + START_GRACE_MS)).toEqual({
        closed: true,
        charge: 0,
        refused: null,
      })
      expect(await close("stop", T + START_GRACE_MS + 1)).toEqual({
        closed: false,
        charge: 0,
        refused: null,
      })
      expect(await port.confirmMachinesGone({ keyId: k1, runId: RunId.make("run-a"), by: "fly" })).toEqual({
        _tag: "Released",
        refunded: 15,
      })
      // The release waited for its refund's row, and the account's rows are written in order: the charge's is there too.
      expect(await ledgerRow("k1", "refund:run-a")).toEqual({
        amount: 15,
        kind: "refund",
        runId: RunId.make("run-a"),
        note: null,
      })
      expect(await ledgerRow("k1", "charge:run-a")).toEqual({
        amount: -15,
        kind: "charge",
        runId: RunId.make("run-a"),
        note: null,
      })
      expect(await ledgerRow("k1", "charge:run-b")).toBeNull()
      expect(await port.runState({ runId: RunId.make("run-a") })).toEqual({
        state: "Closed",
        refunded: 15,
        machinesGone: true,
        compensated: 0,
        charge: 0,
        ended: 0,
        done: 0,
      })
      expect(await port.runState({ runId: RunId.make("run-b") })).toEqual({
        state: "None",
        refunded: 0,
        machinesGone: false,
        compensated: 0,
        charge: 0,
        ended: 0,
        done: 0,
      })
      expect(await port.runState({ runId: RunId.make("run-x") })).toEqual({
        state: "Abandoned",
        refunded: 0,
        machinesGone: false,
        compensated: 0,
        charge: 0,
        ended: 0,
        done: 0,
      })
      await port.grant(grant("k1", "g:low", 1))
      expect(await launch("run-b", 6)).toEqual({ _tag: "Launched", balance: 15 })
    },
  },
  {
    name: "the parts' claims and ends, start, stop and release answer each of their outcomes; a part's job goes to the call that took it, the rest answer the same on a repeat",
    run: async ({ port, ledgerRow }) => {
      const k1 = KeyId.make("k1")
      const run = RunId.make("run-p")
      await port.grant(grant("k1", "g:parts", 30))
      // Two parts at a credit a minute each, five minutes.
      await port.launch({
        keyId: k1,
        runId: run,
        price: 10,
        parts: 2,
        minutes: 5,
        rate: 2,
        coordinated: true,
        claimUntil: T + 60_000,
        runMs: 300_000,
        at: T,
      })
      const claim = (part: number, by = `machine-${part}`) =>
        port.claimPart({ runId: run, part, rate: 1, at: T + 1, by })
      expect(await claim(0)).toEqual({ _tag: "Claimed" })
      // A part's job is handed out once: to the call that took it, again on its repeat, to no other.
      expect(await claim(0)).toEqual({ _tag: "Claimed" })
      expect(await claim(0, "machine-0-again")).toEqual({ _tag: "JobUnavailable" })
      expect(await claim(2)).toEqual({ _tag: "JobUnavailable" })
      expect(await port.startRun({ runId: run, t0: T + 5 })).toEqual({ _tag: "NotReady" })
      expect(await claim(1)).toEqual({ _tag: "Claimed" })
      expect(await port.startRun({ runId: run, t0: T + 5 })).toEqual({ _tag: "Started" })
      expect(await port.startRun({ runId: run, t0: T + 5 })).toEqual({ _tag: "Started" })
      // A minute's result: one credit.
      const end = (part: number) => port.endPart({ runId: run, part, rate: 1, outcome: "done", at: T + 5 + 60_000 })
      expect(await end(0)).toEqual({ _tag: "Ended", remaining: 1, done: 1 })
      expect(await end(0)).toEqual({ _tag: "Ended", remaining: 1, done: 1 })
      expect(await port.endPart({ runId: run, part: 3, rate: 1, outcome: "lost", at: T + 6 })).toEqual({
        _tag: "ResultNotExpected",
      })
      expect(await port.runState({ runId: run })).toEqual({
        state: "Running",
        refunded: 0,
        machinesGone: false,
        compensated: 0,
        charge: 1,
        ended: 1,
        done: 1,
      })
      await port.requestStop({ runId: run, at: T + 30 })
      await port.requestStop({ runId: run, at: T + 30 })
      expect(await port.confirmMachinesGone({ keyId: k1, runId: run, by: "fly" })).toEqual({ _tag: "NotClosed" })
      // The ended part's credit and the open part's two minutes.
      expect(
        await port.closeRun({
          keyId: k1,
          runId: run,
          path: "stop",
          at: T + 5 + 90_000,
          detail: null,
        }),
      ).toEqual({
        closed: true,
        charge: 3,
        refused: null,
      })
      expect(await port.confirmMachinesGone({ keyId: k1, runId: run, by: "fly" })).toEqual({
        _tag: "Released",
        refunded: 7,
      })
      expect(await port.confirmMachinesGone({ keyId: k1, runId: run, by: "fly" })).toEqual({
        _tag: "Released",
        refunded: 7,
      })
      expect(await port.confirmMachinesGone({ keyId: k1, runId: run, by: "operator" })).toEqual({
        _tag: "Released",
        refunded: 0,
      })
      expect(await ledgerRow("k1", "refund:run-p")).toEqual({ amount: 7, kind: "refund", runId: run, note: null })
      expect(await port.runState({ runId: run })).toEqual({
        state: "Closed",
        refunded: 7,
        machinesGone: true,
        compensated: 0,
        charge: 3,
        ended: 0,
        done: 0,
      })
      expect(await port.balance({ keyId: k1 })).toBe(27)
    },
  },
  {
    name: "a compensation gives back the closed run's charge once a reason and no more of it, its ledger row there when it returns; an open or another account's run is not compensated",
    run: async ({ port, ledgerRow }) => {
      const k1 = KeyId.make("k1")
      const run = RunId.make("run-c")
      const compensate = (amount: number, ref: string, keyId = k1) =>
        port.compensateRun({ keyId, runId: run, ref, amount, reason: "the region was down" })
      await port.grant(grant("k1", "g:comp", 30))
      await port.launch({
        keyId: k1,
        runId: run,
        price: 10,
        parts: 1,
        minutes: 5,
        rate: 2,
        coordinated: false,
        claimUntil: T + 60_000,
        runMs: 300_000,
        at: T,
      })
      expect(await port.claimPart({ runId: run, part: 0, rate: 2, at: T + 1, by: "machine-0" })).toEqual({
        _tag: "Claimed",
      })
      expect(await port.startRun({ runId: run, t0: T + 5 })).toEqual({ _tag: "Started" })
      expect(await compensate(1, "open")).toEqual({ _tag: "NotClosed" })
      // Two minutes at two credits: 4 charged, 6 back.
      expect(await port.endPart({ runId: run, part: 0, rate: 2, outcome: "done", at: T + 5 + 90_000 })).toEqual({
        _tag: "Ended",
        remaining: 0,
        done: 1,
      })
      expect(
        await port.closeRun({
          keyId: k1,
          runId: run,
          path: "result",
          at: T + 5 + 95_000,
          detail: null,
        }),
      ).toMatchObject({ closed: true, charge: 4 })
      expect(await port.confirmMachinesGone({ keyId: k1, runId: run, by: "fly" })).toEqual({
        _tag: "Released",
        refunded: 6,
      })
      expect(await compensate(1, "other", KeyId.make("k2"))).toEqual({ _tag: "NotClosed" })
      expect(await compensate(3, "a")).toEqual({ _tag: "Compensated", compensated: 3, left: 1 })
      expect(await compensate(3, "a")).toEqual({ _tag: "Compensated", compensated: 3, left: 1 })
      // The same reason with another amount: the first answer, nothing given.
      expect(await compensate(1, "a")).toEqual({ _tag: "Compensated", compensated: 3, left: 1 })
      expect(await ledgerRow("k1", "compensate:run-c:a")).toEqual({
        amount: 3,
        kind: "compensation",
        runId: run,
        note: null,
      })
      expect(await compensate(2, "b")).toEqual({ _tag: "CompensationExceeded", left: 1 })
      expect(await compensate(1, "b")).toEqual({ _tag: "Compensated", compensated: 4, left: 0 })
      expect(await port.runState({ runId: run })).toEqual({
        state: "Closed",
        refunded: 6,
        machinesGone: true,
        compensated: 4,
        charge: 4,
        ended: 0,
        done: 0,
      })
      // 30 granted, 10 charged, 6 back, 4 compensated.
      expect(await port.balance({ keyId: k1 })).toBe(30)
    },
  },
]
