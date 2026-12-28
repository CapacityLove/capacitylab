// Which engine a local run starts.
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { optionalText } from "./env.js"
import { LocalRunError } from "./errors.js"

const NAME = "capacitylab-engine"

/** $CAPACITYLAB_ENGINE_BIN, else the engine beside this program, else the one on PATH. */
export const localEngine: Effect.Effect<string, LocalRunError> = Effect.gen(function* () {
  const named = yield* Effect.orDie(optionalText("CAPACITYLAB_ENGINE_BIN"))
  if (named !== undefined) return named
  const beside = join(dirname(process.execPath), NAME)
  if (existsSync(beside)) return beside
  if (Bun.which(NAME, { PATH: process.env["PATH"] ?? "" }) !== null || process.platform === "linux") return NAME
  return yield* new LocalRunError({ message: NO_ENGINE })
})

export const NO_ENGINE =
  "Local runs work on Linux only for now: the engine has no build for this system yet. Run the same scenario from the cloud: `capacitylab-load login`, then `capacitylab-load run` with the same arguments. Or run this command on a Linux machine or in a Linux container."
