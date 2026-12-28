import * as Domain from "@alchemy.run/domain"
import { PlanStep, ProgramOver } from "./PlanStep.command.ts"
import { Schedule } from "./Schedule.aggregate.ts"
import { ScheduleMade, StepPlanned } from "./Schedule.events.ts"

/** Schedule the program's next step and mark it on the step before, both or none. */
export class PlanningStep extends Domain.Decision(PlanStep, {
  reads: { step: Schedule, next: Schedule },
  keyOf: (command) => ({ step: command.scheduleId, next: command.nextId }),
  decide: ({ step, next }, command) => {
    if (step.state._tag !== "Started") return new ProgramOver()
    if (step.state.nextId === command.nextId) return []
    if (step.state.steps < 1 || next.state._tag !== "None") return new ProgramOver()
    return [
      step.record(new StepPlanned({ nextId: command.nextId, at: command.at })),
      next.record(
        new ScheduleMade({
          accountId: step.state.accountId,
          startAt: command.at,
          steps: step.state.steps - 1,
          at: command.at,
        }),
      ),
    ]
  },
  transitions: {
    // The next step is scheduled with one step fewer, and the step before has none left.
    OneStepFewer: ({ before, after, events }) =>
      events.length === 0 ||
      (before.step._tag === "Started" &&
        after.step._tag === "Started" &&
        after.step.steps === 0 &&
        after.next._tag === "Scheduled" &&
        after.next.steps === before.step.steps - 1),
  },
}) {}
