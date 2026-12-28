// `samples convert`: файл сырых запросов (run --samples) — в формат другого инструмента.
import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.js"
import { samplesToJtl } from "../jtl.js"
import { addData } from "../output.js"

const convert = Command.make(
  "convert",
  {
    from: Argument.String("in").pipe(
      Argument.withDescription("What run --samples wrote; its next parts beside it are read too"),
    ),
    out: Argument.String("out").pipe(Argument.withDescription("The new file")),
    to: Flag.Literals("to", ["jtl"]).pipe(Flag.withDescription("jtl: the CSV of JMeter 5")),
  },
  Effect.fnUntraced(function* ({ from, out }) {
    const done = yield* Effect.tryPromise({
      try: () => samplesToJtl(from, out),
      catch: (error) => new UsageError({ message: error instanceof Error ? error.message : String(error) }),
    })
    addData({ file: out, rows: done.rows })
    console.log(
      `Written: ${out} (${done.rows} requests${done.parts > 1 ? ` of ${done.parts} files` : ""}${done.outside > 0 ? `; ${done.outside} of setup, background and unmeasured steps left out` : ""})`,
    )
  }),
).pipe(Command.withDescription("Write the requests of a file for another tool"))

export const samples = Command.make("samples").pipe(
  Command.withDescription("Work with the files of raw requests (run --samples)"),
  Command.withSubcommands([convert]),
)
