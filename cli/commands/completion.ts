// The completion command: a script for the shell. Commands and flags are in the script; the names of profiles and
// workflows it asks from `__complete` (cli/complete-names.ts).
import { Effect } from "effect"
import { Argument, Command, Completions } from "effect/cli"
import { UsageError } from "../errors.js"
import { addData, jsonOutput, writeStdout } from "../output.js"

const NAME = "capacitylab-load"
const NAMED_FLAGS = ["profile", "workflow", "env"]
const mark = (flag: string) => `__names_${flag}__`

/** The generator writes fixed values, so a marker stands where the names of the folder go. */
const marked = (command: Completions.CommandDescriptor): Completions.CommandDescriptor => ({
  ...command,
  flags: command.flags.map((flag) =>
    NAMED_FLAGS.includes(flag.name) && flag.type._tag === "String"
      ? { ...flag, type: { _tag: "Choice", values: [mark(flag.name)] } }
      : flag,
  ),
  subcommands: command.subcommands.map(marked),
})

const ASK: Readonly<Record<Completions.Shell, (flag: string) => readonly [from: string, to: string]>> = {
  bash: (flag) => [`'${mark(flag)}'`, `$(${NAME} __complete ${flag} "\${words[@]:1}" 2>/dev/null)`],
  // The specification is in single quotes: `{…}` runs when its value is completed.
  zsh: (flag) => [`:(${mark(flag)})`, `:{compadd -- \${(f)"$(${NAME} __complete ${flag} $words 2>/dev/null)"}}`],
  fish: (flag) => [`'${mark(flag)}'`, `'(${NAME} __complete ${flag} (commandline -opc)[2..] 2>/dev/null)'`],
  // PowerShell reads the values once, when the script loads: it completes commands and flags only.
  powershell: (flag) => [`values = @('${mark(flag)}')`, "values = @()"],
}

export function completionScript(root: Command.Command.Any, shell: Completions.Shell): string {
  const script = Completions.generate(NAME, shell, marked(Completions.fromCommand(root)))
  return NAMED_FLAGS.reduce((text, flag) => text.replaceAll(...ASK[shell](flag)), script).replaceAll(
    `${NAME} --completions`,
    `${NAME} completion`,
  )
}

/** `root` is the tree this command itself belongs to. */
export const completionOf = (root: () => Command.Command.Any) =>
  Command.make(
    "completion",
    {
      shell: Argument.Literals("shell", ["bash", "zsh", "fish", "powershell"]).pipe(
        Argument.withDescription("Which shell the script is for; its first lines say where it goes"),
      ),
    },
    Effect.fnUntraced(function* ({ shell }) {
      if (jsonOutput()) return yield* new UsageError({ message: "completion prints a script: drop --json." })
      addData({ shell })
      yield* writeStdout(completionScript(root(), shell))
    }),
  ).pipe(Command.withDescription("Print the completion script of a shell: commands, flags, profiles and workflows"))
