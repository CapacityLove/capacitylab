import { drizzle } from "drizzle-orm/d1"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { RunId } from "../credits/src/Run/Run.id"
import { ScheduleId } from "../credits/src/Schedule/Schedule.id"
import type { ScheduleChange } from "../credits/src/Schedule/ScheduleStore"
import { scheduleStatement } from "../credits/worker/scheduleStatement"
import { keys } from "../src/db"
import { addSchedule, scheduleRow } from "./helpers"

const d1 = drizzle(env.DB)
let n = 0

/** A schedule's row as the edge writes it, with a program after it. */
async function requested() {
  const id = `sch-proj-${++n}`
  await d1
    .insert(keys)
    .values({ id: `k-${id}`, label: "projection", allowedHosts: "[]", maxRps: 1, maxDurationS: 60, createdAt: 1 })
  await addSchedule({ id, keyId: `k-${id}`, request: "{}", program: "{}" })
  return ScheduleId.make(id)
}
const apply = async (...changes: ScheduleChange[]) => {
  for (const change of changes) await scheduleStatement(d1, change)
}
const busy = { code: "host_busy", message: "busy" }
const runId = RunId.make("r-proj")

describe("the Schedules projection in D1", () => {
  it("keeps the request while the start may be tried again, and the program until its next step", async () => {
    const scheduleId = await requested()
    await apply({ _tag: "Claimed", scheduleId, at: 5 }, { _tag: "Postponed", scheduleId, reason: busy, at: 6 })
    expect(await scheduleRow(scheduleId)).toMatchObject({ status: "scheduled", errorCode: "host_busy", request: "{}" })
    await apply({ _tag: "Claimed", scheduleId, at: 7 })
    expect(await scheduleRow(scheduleId)).toMatchObject({ status: "launching", updatedAt: 7 })
    await apply({ _tag: "Started", scheduleId, runId, at: 8 })
    expect(await scheduleRow(scheduleId)).toMatchObject({ status: "started", runId, request: null, program: "{}" })
    await apply({ _tag: "ProgramStopped", scheduleId, message: "stopped", at: 9 })
    expect(await scheduleRow(scheduleId)).toMatchObject({
      status: "started",
      program: null,
      errorCode: "program_stopped",
      errorMessage: "stopped",
    })
  })

  it("erases the client's secrets once the schedule failed or was cancelled", async () => {
    const failed = await requested()
    await apply({ _tag: "Failed", scheduleId: failed, reason: busy, runId: null, at: 5 })
    expect(await scheduleRow(failed)).toMatchObject({
      status: "failed",
      request: null,
      program: null,
      errorCode: "host_busy",
    })
    const cancelled = await requested()
    await apply({ _tag: "Cancelled", scheduleId: cancelled, reason: null, at: 5 })
    expect(await scheduleRow(cancelled)).toMatchObject({
      status: "cancelled",
      request: null,
      program: null,
      errorCode: null,
    })
  })

  it("an ended schedule's row takes no redelivered change", async () => {
    const scheduleId = await requested()
    const changes: ScheduleChange[] = [
      { _tag: "Claimed", scheduleId, at: 5 },
      { _tag: "Postponed", scheduleId, reason: busy, at: 6 },
      { _tag: "Claimed", scheduleId, at: 7 },
      { _tag: "Started", scheduleId, runId, at: 8 },
    ]
    await apply(...changes)
    const row = await scheduleRow(scheduleId)
    await apply(...changes)
    expect(await scheduleRow(scheduleId)).toEqual(row)
  })
})
