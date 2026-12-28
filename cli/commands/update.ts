// The CLI and its engine are replaced together, by the installer: this command names it.
import { Effect } from "effect"
import { Command } from "effect/cli"
import { UsageError } from "../errors.js"
import { UPDATE_COMMAND } from "../version.js"

export const update = Command.make("update", {}, () =>
  Effect.fail(
    new UsageError({ message: `The installer updates the CLI and its engine together. Run: ${UPDATE_COMMAND}` }),
  ),
).pipe(Command.withDescription("Say how to update the CLI and its engine"))
