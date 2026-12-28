import { env } from "cloudflare:workers"
import { describe, expect, it, vi } from "vitest"
import { type CreditsPort, CreditsUnavailable, KeyId, RunId } from "../shared/credits"
import { creditsOf } from "../src/credits"
import { openAccount, portScenarios } from "../credits/test/port-scenarios.ts"
import { and, eq } from "drizzle-orm"
import { keys, ledger } from "../src/db"
import { db } from "./helpers"
import { modelCredits } from "./model-credits"

// The port's scenarios (credits/test/port-scenarios.ts) over the model the edge tests use: the model itself with the
// Worker's D1 stores, writing into this file's D1. It is shared by the file's tests, so each scenario gets its own
// accounts.
const scoped = (port: CreditsPort, scope: (keyId: string) => string): CreditsPort => ({
  grant: (input) => port.grant({ ...input, keyId: KeyId.make(scope(input.keyId)) }),
  balance: (input) => port.balance({ ...input, keyId: KeyId.make(scope(input.keyId)) }),
  returnPurchase: (input) => port.returnPurchase({ ...input, keyId: KeyId.make(scope(input.keyId)) }),
  // Invites are unique across the scenarios: only the accounts are scoped.
  issueInvite: port.issueInvite,
  revokeInvite: port.revokeInvite,
  claimInvite: (input) => port.claimInvite({ ...input, keyId: KeyId.make(scope(input.keyId)) }),
  inviteCard: port.inviteCard,
  launch: (input) => port.launch({ ...input, keyId: KeyId.make(scope(input.keyId)) }),
  abandonLaunch: port.abandonLaunch,
  closeRun: (input) => port.closeRun({ ...input, keyId: KeyId.make(scope(input.keyId)) }),
  claimPart: port.claimPart,
  endPart: port.endPart,
  awaitStart: port.awaitStart,
  startRun: port.startRun,
  requestStop: port.requestStop,
  confirmMachinesGone: (input) => port.confirmMachinesGone({ ...input, keyId: KeyId.make(scope(input.keyId)) }),
  compensateRun: (input) => port.compensateRun({ ...input, keyId: KeyId.make(scope(input.keyId)) }),
  runState: port.runState,
})

describe("the port over the model and its D1 stores", () => {
  portScenarios.forEach((scenario, index) => {
    it(scenario.name, async () => {
      const scope = (keyId: string) => `s${index}_${keyId}`
      await db.insert(keys).values(
        ["k1", "k2", "k3"].map((id) => ({
          id: scope(id),
          label: "credits",
          allowedHosts: "[]",
          maxRps: 1,
          maxDurationS: 60,
          createdAt: 0,
        })),
      )
      for (const row of scenario.ledger ?? []) {
        await db.insert(ledger).values({
          keyId: scope(row.keyId),
          amount: row.amount,
          kind: row.kind,
          ref: row.ref,
          runId: row.runId,
          createdAt: 0,
        })
      }
      const model = modelCredits(env.DB)
      await scenario.run({
        port: scoped(model, scope),
        openAccount: (keyId) => openAccount(model.access, scope(keyId)),
        ledgerRow: async (keyId, ref) =>
          (await db
            .select({ amount: ledger.amount, kind: ledger.kind, runId: ledger.runId, note: ledger.note })
            .from(ledger)
            .where(and(eq(ledger.keyId, scope(keyId)), eq(ledger.ref, ref)))
            .get()) ?? null,
      })
    })
  })
})

// The real port over CREDITS: tests have no model's Worker behind the binding, so it is the model being away.
it("the port reports the model unavailable when CREDITS does not answer, and logs the call", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  try {
    await expect(
      creditsOf(env).launch({
        keyId: KeyId.make("k1"),
        runId: RunId.make("r1"),
        price: 1,
        parts: 1,
        minutes: 1,
        rate: 1,
        coordinated: false,
        claimUntil: 1,
        runMs: 60_000,
        at: 1,
      }),
    ).rejects.toBeInstanceOf(CreditsUnavailable)
    const calls = log.mock.calls
      .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
      .filter((line) => line.event === "credits_call")
    expect(calls).toEqual([
      { event: "credits_call", tag: "Launch", status: expect.any(Number), ms: expect.any(Number) },
    ])
  } finally {
    log.mockRestore()
  }
})
