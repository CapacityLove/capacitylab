#!/usr/bin/env bun
// The program of enterprise/Dockerfile: the local commands alone, for a closed network. It has no cloud command.
import { Effect } from "effect"
import { Command, Flag, GlobalFlag } from "effect/cli"
import { localCommands, localInit, splitCommands } from "./local-cli.js"
import { cliLayer, help, outputFlags, runCli } from "./run-options.js"
import { CLI_VERSION } from "./version.js"

const cli = Command.make("capacitylab-load-enterprise").pipe(
  Command.withDescription(`capacitylab-load-enterprise ${CLI_VERSION}: offline perimeter runner, zero cloud egress`),
  Command.withSubcommands([localInit, ...localCommands, ...splitCommands, help]),
  Command.withGlobalFlags([
    ...outputFlags,
    GlobalFlag.Action({
      flag: Flag.Boolean("version").pipe(Flag.withDescription("Print this CLI's version"), Flag.withDefault(false)),
      run: () => Effect.sync(() => console.log(`capacitylab-load-enterprise ${CLI_VERSION}`)),
    }),
  ]),
)

runCli(cli, Command.run(cli, { version: CLI_VERSION }).pipe(Effect.provide(cliLayer)))
