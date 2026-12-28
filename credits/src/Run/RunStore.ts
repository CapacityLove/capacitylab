import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { RunId } from "./Run.id.ts"

/** One change to a run's row in `runs` and its parts in `run_parts`, as the Runs projection writes it. The rows are the edge's. */
export type RunChange =
  | { readonly _tag: "Launched"; readonly runId: RunId; readonly at: number }
  | {
      readonly _tag: "PartClaimed"
      readonly runId: RunId
      readonly part: number
      readonly at: number
      readonly coordinated: boolean
    }
  | { readonly _tag: "LoadAllowed"; readonly runId: RunId; readonly at: number }
  | { readonly _tag: "Waiting"; readonly runId: RunId; readonly until: number }
  | { readonly _tag: "Started"; readonly runId: RunId; readonly t0: number }
  | {
      readonly _tag: "PartEnded"
      readonly runId: RunId
      readonly part: number
      readonly outcome: "done" | "lost"
      readonly at: number
    }
  | { readonly _tag: "StopRequested"; readonly runId: RunId; readonly at: number; readonly graceMs?: number }
  | {
      readonly _tag: "Closed"
      readonly runId: RunId
      readonly outcome: "done" | "stopped" | "failed"
      readonly error: string | null
      readonly at: number
      readonly refunded: number
      readonly machinesGone: boolean
    }
  | { readonly _tag: "MachinesGone"; readonly runId: RunId; readonly refunded: number; readonly at: number }
  | { readonly _tag: "Compensated"; readonly runId: RunId; readonly total: number }

/**
 * Where the Runs projection writes: the model's columns of `runs` and `run_parts` in D1, a list in memory for tests.
 * Like the ledger's store, a failed write is a defect.
 *
 * @effect-expect-leaking RuntimeContext
 */
export class RunStore extends Context.Service<
  RunStore,
  {
    /** Apply each change in order. A redelivered change finds its row already written and changes nothing. */
    readonly apply: (changes: ReadonlyArray<RunChange>) => Effect.Effect<void, never, RuntimeContext>
  }
>()("capacitylab-edge/credits/src/Run/RunStore") {}

/** The changes in memory, appended to `written` in the order applied: what the model's tests read. */
export const memoryRunStore = (written: Array<RunChange> = []) =>
  Layer.succeed(RunStore, RunStore.of({ apply: (changes) => Effect.sync(() => void written.push(...changes)) }))

export const MemoryRunStore = memoryRunStore()
