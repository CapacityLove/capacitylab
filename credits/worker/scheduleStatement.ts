import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import type { DrizzleD1Database } from "drizzle-orm/d1"
import { scheduledRuns } from "../../src/db/schema.ts"
import type { ScheduleChange } from "../src/Schedule/ScheduleStore.ts"

const open = ["scheduled", "launching"] as const

/**
 * The statement of one change: the model's columns of the schedule's row. An ended schedule's row takes no change, so
 * a redelivered one writes nothing. Its request and steps, with the client's secrets, go as it ends; a started
 * program keeps its steps until the next one is scheduled.
 */
export const scheduleStatement = (db: DrizzleD1Database, change: ScheduleChange): BatchItem<"sqlite"> => {
  const row = eq(scheduledRuns.id, change.scheduleId)
  const stillOpen = and(row, inArray(scheduledRuns.status, open))
  const updatedAt = change.at
  const reasonOf = (reason: { readonly code: string; readonly message: string }) => ({
    errorCode: reason.code,
    errorMessage: reason.message,
  })
  switch (change._tag) {
    case "Claimed":
      return db.update(scheduledRuns).set({ status: "launching", updatedAt }).where(stillOpen)
    case "Postponed":
      return db
        .update(scheduledRuns)
        .set({ status: "scheduled", ...reasonOf(change.reason), updatedAt })
        .where(stillOpen)
    case "Started":
      return db
        .update(scheduledRuns)
        .set({ status: "started", runId: change.runId, request: null, updatedAt })
        .where(stillOpen)
    case "Failed":
      return db
        .update(scheduledRuns)
        .set({
          status: "failed",
          runId: change.runId,
          ...reasonOf(change.reason),
          request: null,
          program: null,
          updatedAt,
        })
        .where(stillOpen)
    case "Cancelled":
      return db
        .update(scheduledRuns)
        .set({
          status: "cancelled",
          ...(change.reason === null ? {} : reasonOf(change.reason)),
          request: null,
          program: null,
          updatedAt,
        })
        .where(stillOpen)
    case "ProgramStopped":
      return db
        .update(scheduledRuns)
        .set({ program: null, ...reasonOf({ code: "program_stopped", message: change.message }), updatedAt })
        .where(and(row, isNotNull(scheduledRuns.program), isNull(scheduledRuns.nextId)))
  }
}
