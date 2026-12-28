// The public CLI runs its command.
import { Effect } from "effect"
import { Command } from "effect/cli"
import { cli } from "./program.js"
import { cliLayer, runCli } from "./run-options.js"
import { CLI_VERSION, updateNotice } from "./version.js"

export const main = () =>
  runCli(cli, Command.run(cli, { version: CLI_VERSION }).pipe(Effect.provide(cliLayer)), () => {
    const notice = updateNotice()
    if (notice) console.error(`\n${notice}`)
  })
