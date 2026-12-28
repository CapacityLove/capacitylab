import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { RunId } from "../Run/Run.id.ts"
import type { ScheduleId } from "./Schedule.id.ts"

/** Why a schedule waits, failed or was cancelled, as the client reads it. */
export interface ScheduleReason {
  readonly code: string
  readonly message: string
}

/** One change to a schedule's row in `scheduled_runs`, as the Schedules projection writes it. The row is the edge's. */
export type ScheduleChange =
  | { readonly _tag: "Claimed"; readonly scheduleId: ScheduleId; readonly at: number }
  | {
      readonly _tag: "Postponed"
      readonly scheduleId: ScheduleId
      readonly reason: ScheduleReason
      readonly at: number
    }
  | { readonly _tag: "Started"; readonly scheduleId: ScheduleId; readonly runId: RunId; readonly at: number }
  | {
      readonly _tag: "Failed"
      readonly scheduleId: ScheduleId
      readonly reason: ScheduleReason
      readonly runId: RunId | null
      readonly at: number
    }
  | {
      readonly _tag: "Cancelled"
      readonly scheduleId: ScheduleId
      readonly reason: ScheduleReason | null
      readonly at: number
    }
  | {
      readonly _tag: "ProgramStopped"
      readonly scheduleId: ScheduleId
      readonly message: string
      readonly at: number
    }

/**
 * Where the Schedules projection writes: the model's columns of `scheduled_runs` in D1, a list in memory for tests.
 * Like the ledger's store, a failed write is a defect.
 *
 * @effect-expect-leaking RuntimeContext
 */
export class ScheduleStore extends Context.Service<
  ScheduleStore,
  {
    /** Apply each change in order. A redelivered change to an ended schedule changes nothing. */
    readonly apply: (changes: ReadonlyArray<ScheduleChange>) => Effect.Effect<void, never, RuntimeContext>
  }
>()("capacitylab-edge/credits/src/Schedule/ScheduleStore") {}

/** The changes in memory, appended to `written` in the order applied: what the model's tests read. */
export const memoryScheduleStore = (written: Array<ScheduleChange> = []) =>
  Layer.succeed(
    ScheduleStore,
    ScheduleStore.of({ apply: (changes) => Effect.sync(() => void written.push(...changes)) }),
  )

export const MemoryScheduleStore = memoryScheduleStore()
