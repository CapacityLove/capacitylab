import { resolve } from "node:path"
import { Effect, Result } from "effect"
import { Argument, Command } from "effect/cli"
import { UsageError } from "../errors.js"
import { GenerateError, generate as generateFiles, typeErrors, writeGenerated } from "../generate.js"
import { addData, warning } from "../output.js"
import { text, toggle } from "../run-options.js"

/** `generate`: the only command that runs a file of the user; check, compile and run read the folder it writes. */
export const generate = Command.make(
  "generate",
  {
    file: Argument.String("file").pipe(Argument.withDescription("A TypeScript file that exports load(…)")),
    out: text("out", "<LOAD-dir>", "The folder to write (default: LOAD)"),
    force: toggle("force", "Replace README.md and the scenario of a folder that was not generated"),
    noTypecheck: toggle("no-typecheck", "Do not check the types first: this project has no TypeScript compiler"),
  },
  Effect.fnUntraced(function* ({ file, out = "LOAD", force, noTypecheck }) {
    const path = resolve(file)
    const refused = (message: string) => new UsageError({ message })
    if (!(yield* Effect.promise(() => Bun.file(path).exists()))) return yield* refused(`${file}: no such file`)
    if (!noTypecheck) {
      const errors = yield* Effect.promise(() => typeErrors(path))
      if (errors === undefined)
        return yield* refused(
          "No TypeScript compiler next to the file, so its types are not checked: bun add --dev typescript, or pass --no-typecheck",
        )
      if (errors !== "") return yield* refused(errors)
    }
    const generated = yield* generateFiles(path, out).pipe(Effect.catch((error) => refused(error.message)))
    const wrote = Result.try({
      try: () => writeGenerated(out, generated.files, force),
      catch: (error) => error,
    })
    if (Result.isFailure(wrote)) {
      if (wrote.failure instanceof GenerateError) return yield* refused(wrote.failure.message)
      return yield* Effect.die(wrote.failure)
    }
    for (const name of generated.split)
      console.error(
        `warnings: ${warning("workflow_split", `\`${name}\` is longer than 64 steps: the rest is \`${name}_2\` and on, separate workflows with the same weight; a step does not see the outputs of another workflow`)}`,
      )
    addData({ files: Object.keys(generated.files) })
    console.log(`Generated ${out}/ from ${file}: ${Object.keys(generated.files).join(", ")}`)
    console.log(`  Next: capacitylab-load check ${out}`)
  }),
).pipe(
  Command.withDescription(
    "Write a LOAD/ folder from a TypeScript scenario (@capacitylab/load). Runs that file on this machine; check, compile and run never do",
  ),
)
