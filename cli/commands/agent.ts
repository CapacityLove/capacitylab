// `agent` (6.18): навык CapacityLab для агента в проекте — поставить и проверить, не устарел ли.
import { Effect } from "effect"
import { Command } from "effect/cli"
import {
  EDITOR_IDS,
  editorsIn,
  installedSkill,
  parseEditors,
  skillDifference,
  skillFiles,
  type SkillFile,
  writeSkill,
} from "../agent.js"
import { FileWriteError, UsageError } from "../errors.js"
import { addData, endWith } from "../output.js"
import { parsed, toggle } from "../run-options.js"

const PRINTED_DIFFERENCE = 20

const nameOf = ({ path, shared }: SkillFile) => (shared ? `${path} (capacitylab-load block)` : path)
const told = (files: readonly SkillFile[]) =>
  files.map(({ path, state, version }) => ({ path, state, ...(version === undefined ? {} : { version }) }))

const VERBS = { missing: "create", outdated: "update", fresh: "keep", edited: "replace" } as const

const install = Command.make(
  "install",
  {
    editors: parsed(
      "for",
      "<list>",
      `Editors to install for: ${EDITOR_IDS.join(",")} (default: those whose files are already in this folder)`,
      parseEditors,
    ),
    dryRun: toggle("dry-run", "Print what would be written and write nothing"),
    force: toggle("force", "Replace a copy edited by hand"),
  },
  Effect.fnUntraced(function* ({ editors, dryRun, force }) {
    const root = process.cwd()
    const chosen = editors ?? editorsIn(root)
    if (chosen.length === 0)
      return yield* new UsageError({
        message: `no_editor: nothing in ${root} tells which editor is used here; name it: capacitylab-load agent install --for ${EDITOR_IDS.join(",")}`,
      })
    const files = skillFiles(root, chosen)
    addData({ dry_run: dryRun, files: told(files) })
    for (const file of files) {
      const keep = file.state === "edited" && !force
      console.log(`${(keep ? "edited" : VERBS[file.state]).padEnd(8)}${nameOf(file)}`)
      if (keep) {
        const lines = skillDifference(file)
        for (const line of lines.slice(0, PRINTED_DIFFERENCE)) console.log(`  ${line}`)
        if (lines.length > PRINTED_DIFFERENCE) console.log(`  … ${lines.length - PRINTED_DIFFERENCE} more`)
        continue
      }
      if (dryRun || file.state === "fresh") continue
      yield* Effect.mapError(
        Effect.fromResult(writeSkill(root, file)),
        (message) => new FileWriteError({ message: `Could not write ${message}` }),
      )
    }
    if (files.some(({ state }) => state === "edited") && !force)
      return yield* new UsageError({
        message: "skill_edited: a copy changed by hand is left as it is; --force replaces it",
      })
  }),
).pipe(
  Command.withDescription(
    "Put the CapacityLab skill where the coding agents of this project look for it; run it in the project's root",
  ),
)

const status = Command.make("status", {}, () =>
  Effect.gen(function* () {
    const files = installedSkill(process.cwd())
    addData({ files: told(files) })
    for (const file of files) console.log(`${file.state.padEnd(9)}${nameOf(file)}`)
    const [first] = files.filter(({ state }) => state !== "fresh")
    if (files.length > 0 && first === undefined) return
    console.error(
      files.length === 0
        ? "skill_missing: no CapacityLab skill in this folder: capacitylab-load agent install"
        : first!.state === "edited"
          ? `skill_edited: ${first!.path} was changed by hand: capacitylab-load agent install --dry-run shows the difference`
          : `skill_outdated: ${first!.path} is of an earlier version: capacitylab-load agent install`,
    )
    return yield* endWith({ reason: "usage" })
  }),
).pipe(Command.withDescription("Say whether the installed skill is of this CLI version (exit 2 when it is not)"))

export const agent = Command.make("agent").pipe(
  Command.withDescription(
    "The CapacityLab skill for coding agents: Claude Code, Codex, OpenCode, Cursor, Copilot, Cline",
  ),
  Command.withSubcommands([install, status]),
)
