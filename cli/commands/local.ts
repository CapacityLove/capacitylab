import { Command } from "effect/cli"
import { localCommands } from "../local-cli.js"

export const local = Command.make("local").pipe(
  Command.withDescription(
    "Run a LOAD/ folder from this machine with the open engine: no account, nothing is sent to CapacityLab",
  ),
  Command.withSubcommands([...localCommands]),
)
