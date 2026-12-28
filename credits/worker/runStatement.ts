import { and, eq, inArray, isNull, lt, or } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import type { DrizzleD1Database } from "drizzle-orm/d1"
import { runParts, runs } from "../../src/db/schema.ts"
import type { RunChange } from "../src/Run/RunStore.ts"

const open = ["starting", "running"] as const
const partOpen = ["starting", "ready", "running"] as const

/**
 * The statements of one change: the model's columns of the run's row and its parts' rows, each guarded by the state
 * it follows, so a redelivered change writes nothing. The rows are the edge's: a change to a run with no row writes
 * nothing either.
 */
export const runStatements = (db: DrizzleD1Database, change: RunChange): ReadonlyArray<BatchItem<"sqlite">> => {
  const row = eq(runs.id, change.runId)
  const parts = eq(runParts.runId, change.runId)
  switch (change._tag) {
    case "Launched":
      return [
        db
          .update(runs)
          .set({ chargedAt: change.at, launchClaimedAt: change.at })
          .where(and(row, isNull(runs.chargedAt))),
      ]
    case "PartClaimed":
      // With a coordinator the part waits at the barrier (`ready`); the one machine runs at once.
      return [
        db
          .update(runParts)
          .set({ status: change.coordinated ? "ready" : "running", claimedAt: change.at })
          .where(and(parts, eq(runParts.part, change.part), eq(runParts.status, "starting"))),
      ]
    case "LoadAllowed":
      return [
        db
          .update(runs)
          .set({ status: "running", claimedAt: change.at, jobPayload: null })
          .where(and(row, eq(runs.status, "starting"))),
        db
          .update(runParts)
          .set({ status: "running" })
          .where(and(parts, eq(runParts.status, "ready"))),
      ]
    case "Waiting":
      return [
        db
          .update(runs)
          .set({ armedUntil: change.until })
          .where(and(row, eq(runs.status, "starting"))),
      ]
    case "Started":
      return [
        db
          .update(runs)
          .set({ t0Ms: change.t0 })
          .where(and(row, inArray(runs.status, open), isNull(runs.t0Ms))),
      ]
    case "PartEnded":
      return [
        db
          .update(runParts)
          .set({ status: change.outcome, finishedAt: change.at })
          .where(and(parts, eq(runParts.part, change.part), inArray(runParts.status, partOpen))),
      ]
    case "StopRequested":
      return [
        db
          .update(runs)
          .set({ stopRequestedAt: change.at, stopGraceMs: change.graceMs ?? null })
          // A repeated stop only comes sooner, and later than the first: a redelivered older one changes nothing.
          .where(
            and(row, inArray(runs.status, open), or(isNull(runs.stopRequestedAt), lt(runs.stopRequestedAt, change.at))),
          ),
      ]
    case "Closed":
      return [
        db
          .update(runs)
          .set({
            status: change.outcome,
            finishedAt: change.at,
            error: change.error,
            refunded: change.refunded,
            machinesGoneAt: change.machinesGone ? change.at : null,
            jobPayload: null,
          })
          .where(and(row, inArray(runs.status, open))),
        // The parts still going end with the run: the model no longer takes their results.
        db
          .update(runParts)
          .set({ status: "lost", finishedAt: change.at })
          .where(and(parts, inArray(runParts.status, partOpen))),
      ]
    case "MachinesGone":
      return [
        db
          .update(runs)
          .set({ refunded: change.refunded, machinesGoneAt: change.at })
          .where(and(row, isNull(runs.machinesGoneAt))),
      ]
    case "Compensated":
      // Only up: a redelivered or late compensation leaves a larger total as it is.
      return [
        db
          .update(runs)
          .set({ compensated: change.total })
          .where(and(row, lt(runs.compensated, change.total))),
      ]
  }
}
