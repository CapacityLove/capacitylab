// Which engine a local run starts.
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { optionalText } from "./env.js"

const NAME = process.platform === "win32" ? "capacitylab-engine.exe" : "capacitylab-engine"

/** $CAPACITYLAB_ENGINE_BIN, else the engine beside this program, else the one on PATH. */
export const localEngine: Effect.Effect<string> = Effect.map(
  Effect.orDie(optionalText("CAPACITYLAB_ENGINE_BIN")),
  (named) => {
    const beside = join(dirname(process.execPath), NAME)
    return named ?? (existsSync(beside) ? beside : NAME)
  },
)
