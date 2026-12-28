// The schema command: JSON Schemas of the formats of this very version, without the network.
import { Effect } from "effect"
import { Argument, Command } from "effect/cli"
import { addData } from "../output.js"

const FORMATS = ["arazzo", "manifest", "plan", "summary", "events", "cli"] as const

export const schema = Command.make(
  "schema",
  {
    format: Argument.Literals("format", FORMATS).pipe(
      Argument.withDescription(
        "arazzo: the scenario; manifest: the front matter of README.md; plan: `compile`; summary: the result; events: `run --events`; cli: `--json`",
      ),
    ),
  },
  Effect.fnUntraced(function* ({ format }) {
    const { formatSchema, formatSchemaText } = yield* Effect.promise(() => import("../format-schemas.js"))
    addData({ schema: formatSchema(format) })
    console.log(formatSchemaText(format))
  }),
).pipe(Command.withDescription("Print the JSON Schema of a format, for an editor or a validator"))
