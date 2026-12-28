import { env } from "cloudflare:workers"
import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { describe, expect, it } from "vitest"
import { runStatements } from "../credits/worker/runStatement"
import type { RunChange } from "../credits/src/Run/RunStore"
import { RunId } from "../credits/src/Run/Run.id"
import { keys, runParts, runs } from "../src/db"

const db = drizzle(env.DB)
let n = 0

/** A run's row and its parts' rows as the edge inserts them at the request: starting, not yet launched by the model. */
async function requested(parts = 2) {
  const id = `proj-${++n}`
  await db
    .insert(keys)
    .values({ id: `k-${id}`, label: "projection", allowedHosts: "[]", maxRps: 1, maxDurationS: 60, createdAt: 1 })
  await db.insert(runs).values({
    id,
    keyId: `k-${id}`,
    idempotencyKey: id,
    spec: JSON.stringify({ url: "https://shop.example.com/" }),
    specHash: "h",
    price: 10,
    status: "starting",
    runTokenHash: `t-${id}`,
    jobPayload: "{}",
    createdAt: 1,
  })
  for (let part = 0; part < parts; part++) {
    await db.insert(runParts).values({
      runId: id,
      part,
      region: "fra",
      weight: 1,
      segment: "0:1",
      tokenHash: `t-${id}-${part}`,
      creditsPerMinute: 1,
      price: 5,
      status: "starting",
    })
  }
  return RunId.make(id)
}

const apply = async (...changes: RunChange[]) => {
  for (const change of changes) for (const statement of runStatements(db, change)) await statement
}
const rowOf = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!
const partOf = async (id: string, part: number) =>
  (
    await db
      .select()
      .from(runParts)
      .where(and(eq(runParts.runId, id), eq(runParts.part, part)))
  )[0]!

describe("the Runs projection in D1", () => {
  it("writes the model's columns of a coordinated run and its parts, from launch to the machines gone", async () => {
    const runId = await requested()
    await apply({ _tag: "Launched", runId, at: 5 })
    expect([(await rowOf(runId)).chargedAt, (await rowOf(runId)).launchClaimedAt]).toEqual([5, 5])
    await apply(
      { _tag: "PartClaimed", runId, part: 0, at: 7, coordinated: true },
      { _tag: "PartClaimed", runId, part: 1, at: 8, coordinated: true },
    )
    // At the barrier: the parts wait, the run still starts.
    expect([(await partOf(runId, 0)).status, (await partOf(runId, 0)).claimedAt, (await rowOf(runId)).status]).toEqual([
      "ready",
      7,
      "starting",
    ])
    await apply({ _tag: "Started", runId, t0: 20 }, { _tag: "LoadAllowed", runId, at: 20 })
    let row = await rowOf(runId)
    expect([row.status, row.claimedAt, row.t0Ms, row.jobPayload]).toEqual(["running", 20, 20, null])
    expect([(await partOf(runId, 0)).status, (await partOf(runId, 1)).status]).toEqual(["running", "running"])
    await apply(
      { _tag: "PartEnded", runId, part: 0, outcome: "done", at: 30 },
      { _tag: "StopRequested", runId, at: 31 },
    )
    expect([(await partOf(runId, 0)).status, (await partOf(runId, 0)).finishedAt]).toEqual(["done", 30])
    await apply({ _tag: "Closed", runId, outcome: "stopped", error: null, at: 40, refunded: 0, machinesGone: false })
    row = await rowOf(runId)
    expect([row.status, row.finishedAt, row.stopRequestedAt, row.refunded, row.machinesGoneAt]).toEqual([
      "stopped",
      40,
      31,
      0,
      null,
    ])
    // The part still going ends with the run; the ended one keeps its end.
    expect([(await partOf(runId, 1)).status, (await partOf(runId, 1)).finishedAt]).toEqual(["lost", 40])
    expect([(await partOf(runId, 0)).status, (await partOf(runId, 0)).finishedAt]).toEqual(["done", 30])
    await apply({ _tag: "MachinesGone", runId, refunded: 6, at: 41 })
    row = await rowOf(runId)
    expect([row.refunded, row.machinesGoneAt]).toEqual([6, 41])
  })

  it("one machine runs at its claim; the load allowed erases its job", async () => {
    const runId = await requested(1)
    await apply(
      { _tag: "Launched", runId, at: 5 },
      { _tag: "PartClaimed", runId, part: 0, at: 7, coordinated: false },
      { _tag: "LoadAllowed", runId, at: 7 },
    )
    const row = await rowOf(runId)
    expect([row.status, row.claimedAt, row.jobPayload, row.t0Ms]).toEqual(["running", 7, null, null])
    expect([(await partOf(runId, 0)).status, (await partOf(runId, 0)).claimedAt]).toEqual(["running", 7])
  })

  it("writes a refund paid at the close with its machines gone, and erases the job of a run that never ran", async () => {
    const runId = await requested(1)
    await apply(
      { _tag: "Launched", runId, at: 5 },
      {
        _tag: "Closed",
        runId,
        outcome: "failed",
        error: "generator_did_not_start",
        at: 9,
        refunded: 10,
        machinesGone: true,
      },
    )
    const row = await rowOf(runId)
    expect([row.status, row.error, row.refunded, row.machinesGoneAt, row.jobPayload]).toEqual([
      "failed",
      "generator_did_not_start",
      10,
      9,
      null,
    ])
    expect([(await partOf(runId, 0)).status, (await partOf(runId, 0)).finishedAt]).toEqual(["lost", 9])
  })

  it("changes nothing on a redelivered change", async () => {
    const runId = await requested()
    await apply(
      { _tag: "Launched", runId, at: 5 },
      { _tag: "PartClaimed", runId, part: 0, at: 7, coordinated: true },
      { _tag: "PartClaimed", runId, part: 1, at: 8, coordinated: true },
      { _tag: "Started", runId, t0: 9 },
      { _tag: "LoadAllowed", runId, at: 9 },
      { _tag: "PartEnded", runId, part: 0, outcome: "done", at: 10 },
      { _tag: "StopRequested", runId, at: 11 },
      { _tag: "Closed", runId, outcome: "done", error: null, at: 12, refunded: 0, machinesGone: false },
      { _tag: "MachinesGone", runId, refunded: 3, at: 13 },
    )
    const before = [await rowOf(runId), await partOf(runId, 0), await partOf(runId, 1)]
    await apply(
      { _tag: "Launched", runId, at: 50 },
      { _tag: "PartClaimed", runId, part: 0, at: 70, coordinated: false },
      { _tag: "Started", runId, t0: 90 },
      { _tag: "LoadAllowed", runId, at: 90 },
      { _tag: "PartEnded", runId, part: 1, outcome: "done", at: 100 },
      { _tag: "StopRequested", runId, at: 110 },
      { _tag: "Closed", runId, outcome: "failed", error: "no_result", at: 120, refunded: 10, machinesGone: true },
      { _tag: "MachinesGone", runId, refunded: 9, at: 130 },
    )
    expect([await rowOf(runId), await partOf(runId, 0), await partOf(runId, 1)]).toEqual(before)
  })

  it("writes nothing for a run with no row", async () => {
    const missing = RunId.make("proj-missing")
    await apply(
      { _tag: "Launched", runId: missing, at: 5 },
      { _tag: "PartClaimed", runId: missing, part: 0, at: 6, coordinated: true },
    )
    expect(await db.select().from(runs).where(eq(runs.id, missing))).toEqual([])
    expect(await db.select().from(runParts).where(eq(runParts.runId, missing))).toEqual([])
  })
})
