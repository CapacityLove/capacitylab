// The control command: change the load of a run while it goes.
import { randomUUID } from "node:crypto"
import { Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { CONTROL_COMMANDS } from "../../shared/run-limits.js"
import { controlCloudRun } from "../cloud-runner.js"
import { UsageError } from "../errors.js"
import { aboutRun, addData } from "../output.js"
import { text } from "../run-options.js"
import { connect, connectionFlags } from "./flags.js"

/** `30s`, `2m`, `1h` in seconds. */
export function parseOver(value: string): number | undefined {
  const match = /^(\d{1,5})(s|m|h)$/u.exec(value)
  if (match === null) return undefined
  const seconds = Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2] as "s" | "m" | "h"]
  return seconds <= 86_400 ? seconds : undefined
}

export const control = Command.make(
  "control",
  {
    id: Argument.String("run-id").pipe(Argument.withDescription("A run in progress")),
    command: Argument.Literals("command", CONTROL_COMMANDS).pipe(
      Argument.withDescription(
        "rate <n> — go to n iterations/s (users in a closed model); pause — start nothing new; resume — go on, after a manual rate back to the plan; hold — keep the load as it is now; next — go to the next stage of the plan",
      ),
    ),
    rate: Argument.String("rate").pipe(
      Argument.optional,
      Argument.withDescription("With rate: up to the peak of the plan"),
    ),
    over: text("over", "<duration>", "With rate: get there over this time, such as 30s or 2m; default at once"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* (flags) {
    aboutRun(flags.id)
    const { id, command, over } = flags
    const said = Option.getOrUndefined(flags.rate)
    const wrong = (message: string) => new UsageError({ message })
    if (command !== "rate" && (said !== undefined || over !== undefined))
      return yield* wrong(`${command} takes no rate and no --over.`)
    const rate = said === undefined ? undefined : Number(said)
    if (command === "rate" && (rate === undefined || !(rate > 0) || !Number.isFinite(rate)))
      return yield* wrong(
        "Give a rate above 0: capacitylab-load control <run-id> rate 50 --over 30s. To send nothing: pause.",
      )
    const seconds = over === undefined ? undefined : parseOver(over)
    if (over !== undefined && seconds === undefined)
      return yield* wrong(`--over ${over}: a whole number of seconds, minutes or hours up to 24h, such as 30s.`)
    const answer = yield* controlCloudRun({
      ...(yield* connect(flags.connection)),
      runId: id,
      request: {
        command,
        command_id: randomUUID(),
        ...(rate === undefined ? {} : { rate }),
        ...(seconds === undefined ? {} : { over: seconds }),
      },
    })
    addData({ applies_at: answer.applies_at })
    console.log(`${command}${said === undefined ? "" : ` ${said}`}: from ${answer.applies_at}`)
  }),
).pipe(Command.withDescription("Change the load of a run while it goes: rate, pause, resume, hold, next"))
