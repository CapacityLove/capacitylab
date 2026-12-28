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
  const intelMac = process.platform === "darwin" && process.arch === "x64"
  return yield* new LocalRunError({ message: intelMac ? NO_BUILD : NO_ENGINE })
})

const CLOUD =
  "run the same scenario from the cloud: `capacitylab-load login`, then `capacitylab-load run` with the same arguments."
export const NO_BUILD = `Local runs do not work on an Intel Mac: the engine has no build for it. Instead, ${CLOUD}`
export const NO_ENGINE = `The engine is neither beside capacitylab-load nor on PATH. Install again: the installer puts both. Or ${CLOUD}`
