import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { shardNumber } from "../Shards.ts"
import { Run } from "./Run.aggregate.ts"
import {
  LaunchClaimed,
  LoadAllowed,
  MachinesGone,
  PartClaimed,
  PartFinished,
  RunClosed,
  RunCompensated,
  RunLaunched,
  RunStarted,
  RunWaiting,
  StopRequested,
} from "./Run.events.ts"
import { RunId } from "./Run.id.ts"
import { type RunChange, RunStore } from "./RunStore.ts"

/** The instance a run's changes go to, by its id. */
export const shardOf = (runId: string): string => `runs-${shardNumber(runId)}`

/**
 * Writes the run's transitions into its `runs` row and its parts' `run_parts` rows, which the edge inserted at the
 * request: launched (`charged_at` and `launch_claimed_at`), a part's claim and end, the load allowed (`running`) and
 * started (`t0`), a stop asked, closed (status, end, error, refund; the parts still going lost), machines gone,
 * compensated.
 */
export class Runs extends Domain.Projection("Runs", {
  from: [Run],
  // Not one instance a run: an instance lists itself in the model's directory before its first write, about a second
  // a new run's launch would wait (run-in-model, the stand of task 6).
  key: Schema.String,
  keyOf: { Run: ({ source }) => shardOf(source.id) },
  on: [
    RunLaunched,
    LaunchClaimed,
    PartClaimed,
    LoadAllowed,
    RunWaiting,
    RunStarted,
    PartFinished,
    StopRequested,
    RunClosed,
    MachinesGone,
    RunCompensated,
  ],
}) {}

export const RunsLive = Runs.toLayer(
  Effect.gen(function* () {
    const store = yield* RunStore
    return Effect.fn("Runs")(function* (batch) {
      yield* store.apply(
        batch.flatMap(({ source, event, envelope }): RunChange | [] => {
          const runId = RunId.make(source.id)
          switch (event._tag) {
            case "RunLaunched":
              return { _tag: "Launched", runId, at: event.at }
            // Written before the launch was one command and still queued here when it became one: nothing to write.
            case "LaunchClaimed":
              return []
            case "PartClaimed":
              return {
                _tag: "PartClaimed",
                runId,
                part: event.part,
                at: event.at ?? 0,
                coordinated: event.coordinated ?? true,
              }
            case "LoadAllowed":
              return { _tag: "LoadAllowed", runId, at: event.at }
            case "RunWaiting":
              return { _tag: "Waiting", runId, until: event.until }
            case "RunStarted":
              return { _tag: "Started", runId, t0: event.t0 }
            case "PartFinished":
              return { _tag: "PartEnded", runId, part: event.part, outcome: event.outcome, at: event.at }
            case "StopRequested":
              return {
                _tag: "StopRequested",
                runId,
                at: event.at,
                ...(event.graceMs === undefined ? {} : { graceMs: event.graceMs }),
              }
            case "RunClosed":
              return {
                _tag: "Closed",
                runId,
                outcome: event.outcome,
                error: event.error,
                at: event.at,
                refunded: event.machinesGone ? event.owed : 0,
                machinesGone: event.machinesGone ?? false,
              }
            case "MachinesGone":
              return { _tag: "MachinesGone", runId, refunded: event.refund, at: DateTime.toEpochMillis(envelope.at) }
            case "RunCompensated":
              return { _tag: "Compensated", runId, total: event.total }
          }
        }),
      )
    })
  }),
  // Version 1: keyed by shard; the run's rows are written again from its history, each write guarded by the row's state.
  { batch: { size: 100, wait: "50 millis" }, version: 1 },
)
