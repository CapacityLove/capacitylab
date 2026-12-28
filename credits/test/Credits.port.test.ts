import { MemoryCustomerStore } from "../src/Access/CustomerStore.ts"
import { MemoryScheduleStore } from "../src/Schedule/ScheduleStore.ts"
import { memoryVault } from "./memoryVault.ts"
import { accessPort } from "../../shared/access.ts"
import * as Domain from "@alchemy.run/domain"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { describe, expect, it } from "vitest"
import { type CreditsPort, CreditsUnavailable, creditsPort, KeyId, RunId } from "../../shared/credits.ts"
import { CreditsApi } from "../src/Credits.api.ts"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { MemoryInviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { MemoryRunStore, RunStore } from "../src/Run/RunStore.ts"
import { memoryLedgerStore } from "../src/Ledger/LedgerStore.ts"
import { respond } from "../worker/answer.ts"
import { openAccount, type OldLedgerRow, type PortUnderTest, portScenarios } from "./port-scenarios.ts"

/** The model in memory behind the same JSON the Worker answers, as the edge Worker's port sees it. */
const modelPort = (
  ledger: ReadonlyArray<OldLedgerRow> = [],
  conflicts: Array<string> = [],
  runStore: Layer.Layer<RunStore> = MemoryRunStore,
): PortUnderTest & { dispose: () => Promise<void> } => {
  const runtime = ManagedRuntime.make(
    CreditsModel.layer(CreditsHandlers).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          memoryLedgerStore(
            ledger.map((row) => ({ ...row, note: null, createdAt: 0 })),
            (written) => conflicts.push(`${written.keyId} ${written.ref} ${written.amount}`),
          ),
          MemoryInviteDirectoryStore,
          runStore,
          MemoryCustomerStore,
          MemoryScheduleStore,
        ),
      ),
      Layer.provide(memoryVault),
      Layer.provide(Domain.InMemory),
    ),
  )
  const port = creditsPort(async (body) => {
    const { status, body: answer } = await runtime.runPromise(respond(JSON.parse(body)))
    return Response.json(answer, { status })
  })
  const access = accessPort(async (body) => {
    const { status, body: answer } = await runtime.runPromise(respond(JSON.parse(body)))
    return Response.json(answer, { status })
  })
  return {
    port,
    openAccount: (keyId) => openAccount(access, keyId),
    ledgerRow: (keyId, ref) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const row = yield* (yield* CreditsApi.clientInProcess).LedgerEntry({ keyId, ref })
          return row && { amount: row.amount, kind: row.kind, runId: row.runId, note: row.note }
        }).pipe(Effect.scoped),
      ),
    dispose: () => runtime.dispose(),
  }
}

describe("the credits port over the model", () => {
  for (const scenario of portScenarios) {
    it(scenario.name, async () => {
      const subject = modelPort(scenario.ledger)
      try {
        await scenario.run(subject)
      } finally {
        await subject.dispose()
      }
    })
  }
})

// A row the model writes under a reason the ledger already holds with other content is not dropped silently.
// Here: a refund paid before the move, then refunded again by the model's close (the edge never sends that).
it("the Ledger projection reports a conflicting row and keeps the ledger's", async () => {
  const conflicts: Array<string> = []
  const { port, ledgerRow, dispose } = modelPort(
    [{ keyId: KeyId.make("k1"), ref: "refund:r1", amount: 3, kind: "refund", runId: RunId.make("r1") }],
    conflicts,
  )
  try {
    await port.grant({ keyId: KeyId.make("k1"), ref: "g:1", amount: 10, kind: "grant", note: null })
    await port.launch({
      keyId: KeyId.make("k1"),
      runId: RunId.make("r1"),
      price: 4,
      parts: 1,
      minutes: 4,
      rate: 1,
      coordinated: false,
      claimUntil: 2,
      runMs: 240_000,
      at: 1,
    })
    expect(
      await port.closeRun({
        keyId: KeyId.make("k1"),
        runId: RunId.make("r1"),
        path: "stop",
        at: 2,
        detail: null,
      }),
    ).toEqual({
      closed: true,
      charge: 0,
      refused: null,
    })
    await port.confirmMachinesGone({ keyId: KeyId.make("k1"), runId: RunId.make("r1"), by: "fly" })
    expect(await ledgerRow("k1", "refund:r1")).toEqual({
      amount: 3,
      kind: "refund",
      runId: RunId.make("r1"),
      note: null,
    })
    expect(conflicts).toEqual(["k1 refund:r1 4"])
  } finally {
    await dispose()
  }
})

// The edge reads the run back as soon as it is launched: its row is there.
it("a launch waits for the run's row", async () => {
  let written = false
  const held = Deferred.makeUnsafe<void>()
  const release = () => Effect.runPromise(Deferred.succeed(held, undefined))
  const slowRunStore = Layer.succeed(RunStore, {
    apply: () => Deferred.await(held).pipe(Effect.andThen(Effect.sync(() => void (written = true)))),
  })
  const { port, dispose } = modelPort([], [], slowRunStore)
  try {
    const runId = RunId.make("r1")
    await port.grant({ keyId: KeyId.make("k1"), ref: "g:1", amount: 10, kind: "grant", note: null })
    const launched = port.launch({
      keyId: KeyId.make("k1"),
      runId,
      price: 4,
      parts: 1,
      minutes: 4,
      rate: 1,
      coordinated: false,
      claimUntil: 2,
      runMs: 240_000,
      at: 1,
    })
    expect(await Promise.race([launched, Effect.runPromise(Effect.as(Effect.sleep("200 millis"), "waiting"))])).toBe(
      "waiting",
    )
    await release()
    expect(await launched).toEqual({ _tag: "Launched", balance: 6 })
    expect(written).toBe(true)
  } finally {
    await release()
    await dispose()
  }
})

// The model answered 200 with something else (another version): the port says what did not match.
it("the port names the mismatch when the model answers in another shape", async () => {
  const port = creditsPort(async () => Response.json({ balance: "ten" }))
  const failure = await port.balance({ keyId: KeyId.make("k1") }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(CreditsUnavailable)
  expect((failure as CreditsUnavailable).status).toBe(200)
  expect((failure as CreditsUnavailable).message).toMatch(
    /^credits answered 200 in another shape \(.*Expected.*\): \{"balance":"ten"\}$/s,
  )
})

// The port's ids are brands: a run id where the key id goes is a compile error, not a charge on the wrong ledger.
it("a key id and a run id cannot be swapped at the port", () => {
  const launch: CreditsPort["launch"] = async () => ({ _tag: "Launched", balance: 0 })
  const keyId = KeyId.make("k1")
  const runId = RunId.make("r1")
  // @ts-expect-error the run id and the key id swapped
  void launch({ keyId: runId, runId: keyId, price: 1, parts: 1, at: 1 })
  expect(keyId).not.toBe(runId)
})
