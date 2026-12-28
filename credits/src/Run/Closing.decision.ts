import * as Domain from "@alchemy.run/domain"
import { CloseRun, NotClosable, NotOverdue } from "./CloseRun.command.ts"
import { minutesOf, Run } from "./Run.aggregate.ts"
import { RunClosed } from "./Run.events.ts"
import { FINISH_GRACE_MS, START_GRACE_MS, STOP_GRACE_MS, STOP_RESULT_MS } from "./RunTimes.ts"

const coded = (code: string, detail: string | null): string => (detail === null ? code : `${code}: ${detail}`)

/**
 * Close the run once. The model picks the outcome, the error and the charge from the path and the run's state: the
 * ended parts' charges and the parts still going at the run's minutes, nothing without a start. A closed run records
 * nothing and says it did not close.
 */
export class Closing extends Domain.Decision(CloseRun, {
  reads: { run: Run },
  keyOf: (command) => ({ run: command.runId }),
  decide: ({ run }, command) => {
    const state = run.state
    if (state._tag === "Closed") return []
    if ((state._tag !== "Starting" && state._tag !== "Running") || state.accountId !== command.accountId)
      return new NotClosable()
    const started = state._tag === "Running"
    const stopped = state.stopRequestedAt !== null
    let outcome: "done" | "stopped" | "failed"
    let error: string | null = null
    switch (command.path) {
      case "result":
        if (state.done < 1) return new NotClosable()
        outcome = stopped ? "stopped" : "done"
        break
      case "no_result":
        if (state.done > 0) return new NotClosable()
        outcome = stopped ? "stopped" : "failed"
        error = stopped ? null : "no_result"
        break
      case "setup":
        if (started) return new NotClosable()
        outcome = "done"
        break
      case "stop":
        outcome = "stopped"
        break
      case "launch":
      case "key_revoked":
        if (started) return new NotClosable()
        outcome = "failed"
        error = command.path === "launch" ? coded("launch_refused", command.detail) : "key_revoked"
        break
      case "expired":
        // Nobody gave the start in time: the machines waited, no load ran.
        if (started || state.waitingSince === undefined) return new NotClosable()
        outcome = stopped ? "stopped" : "failed"
        error = stopped ? null : "armed_expired"
        break
      case "barrier":
        // The coordinator never sent the parts its start, even if the model gave one: no part ended, no load ran.
        if (!state.coordinated || (started && state.ended > 0)) return new NotClosable()
        outcome = stopped ? "stopped" : "failed"
        error = stopped ? null : coded("generator_did_not_start", command.detail)
        break
      case "reconcile":
        if (
          state.stopRequestedAt !== null &&
          command.at >= state.stopRequestedAt + STOP_RESULT_MS &&
          command.at >= state.stopRequestedAt + STOP_RESULT_MS + (state.stopGraceMs ?? STOP_GRACE_MS) - STOP_GRACE_MS
        ) {
          outcome = "stopped"
        } else if (
          state.loadAllowedAt === null &&
          command.at >= state.launchedAt + START_GRACE_MS + (state.waitMs ?? 0)
        ) {
          outcome = "failed"
          error = "generator_did_not_start"
        } else if (state.loadAllowedAt !== null && command.at >= state.loadAllowedAt + state.runMs + FINISH_GRACE_MS) {
          outcome = "failed"
          error = "no_result"
        } else {
          return new NotOverdue()
        }
        break
    }
    // Every path that closes a run before its load pays nothing: no t0, or a start the parts never got. Only the client's
    // own wait is paid: it ran out or the client stopped it.
    const from =
      state._tag === "Running"
        ? command.path === "barrier"
          ? undefined
          : (state.waitingSince ?? state.t0)
        : command.path === "expired" || command.path === "stop"
          ? state.waitingSince
          : undefined
    const charge =
      from === undefined ? 0 : state.endedCharge + state.openRate * minutesOf(from, command.at, state.minutes)
    return [run.record(new RunClosed({ outcome, error, at: command.at, charge, owed: state.price - charge }))]
  },
  transitions: {
    // A run closes once.
    ClosedOnce: ({ before, events }) => before.run._tag !== "Closed" || events.length === 0,
  },
  reply: ({ run }, events) => ({
    closed: events.length > 0,
    charge: run._tag === "Closed" ? run.charge : 0,
  }),
}) {}
