// Навык для агента в проекте (6.18): один текст (landing/site/skill.md) в местах, где его ищут редакторы.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Result } from "effect"
import AGENT_SKILL from "../landing/site/skill.md" with { type: "text" }
import { canonicalHash } from "./contracts/canonical-hash.js"
import { CLI_VERSION } from "./version.js"

const SKILL = /^---\nname: capacitylab-load\ndescription: (.+)\n---\n([\s\S]*)$/u.exec(AGENT_SKILL)!
const [, DESCRIPTION, BODY] = SKILL as unknown as readonly [string, string, string]

const AS_SKILL = AGENT_SKILL
/** Правило Cursor подключает сам агент по описанию. */
const AS_CURSOR_RULE = `---\ndescription: ${JSON.stringify(DESCRIPTION)}\nalwaysApply: false\n---\n${BODY}`
const AS_COPILOT = `---\napplyTo: "**"\n---\n${BODY}`

const AGENTS_SKILL = ".agents/skills/capacitylab-load/SKILL.md"

/**
 * Где каждый редактор ищет навыки и правила проекта; сверено с документацией 25.12.2026:
 * Codex — learn.chatgpt.com/docs/build-skills, OpenCode — opencode.ai/docs/skills, Cursor — cursor.com/docs/rules,
 * Copilot — docs.github.com «Adding repository custom instructions», Cline — docs.cline.bot/customization/cline-rules.
 * `signs` — по чему видно, что редактором в проекте пользуются.
 */
const EDITORS = {
  claude: { path: ".claude/skills/capacitylab-load/SKILL.md", text: AS_SKILL, signs: [".claude", "CLAUDE.md"] },
  codex: { path: AGENTS_SKILL, text: AS_SKILL, signs: [".codex", ".agents", "AGENTS.md"] },
  opencode: { path: AGENTS_SKILL, text: AS_SKILL, signs: [".opencode", "opencode.json", "opencode.jsonc"] },
  cursor: { path: ".cursor/rules/capacitylab-load.mdc", text: AS_CURSOR_RULE, signs: [".cursor", ".cursorrules"] },
  copilot: {
    path: ".github/instructions/capacitylab-load.instructions.md",
    text: AS_COPILOT,
    signs: [".github/copilot-instructions.md", ".github/instructions"],
  },
  cline: { path: ".clinerules/capacitylab-load.md", text: BODY, signs: [".clinerules", ".cline"] },
} as const
export type EditorId = keyof typeof EDITORS
export const EDITOR_IDS = Object.keys(EDITORS) as readonly EditorId[]

/** Выпуски навыка до метки с версией: такая копия не правлена руками. */
const UNSTAMPED_RELEASES = new Set([
  "02eb02cf09670c46216b24520a58da24a596d572ae6426664d921430ca05cf5d",
  "3b9eb2ce9fc65c30c0dda104d55a71d0dae7a52eed2e23c6e32b3d2915f48d8d",
])

/** Общий файл: в нём наш только блок между метками. */
const SHARED_FILE = "AGENTS.md"
const BLOCK = /<!-- capacitylab-load:begin (\S+) sha256:([0-9a-f]{64}) -->\n([\s\S]*?)<!-- capacitylab-load:end -->/u
const blockText = (path: string) =>
  `For load testing, capacity and performance gates, read ${path} first and follow it.\n`
const block = (text: string) =>
  `<!-- capacitylab-load:begin ${CLI_VERSION} sha256:${canonicalHash(text)} -->\n${text}<!-- capacitylab-load:end -->`

const STAMP = /<!-- capacitylab-load (\S+) sha256:([0-9a-f]{64}) -->\n?$/u
const stamped = (text: string) => `${text}\n<!-- capacitylab-load ${CLI_VERSION} sha256:${canonicalHash(text)} -->\n`

export type SkillFile = Readonly<{
  path: string
  /** `fresh` — текст этой версии; `outdated` — прежний выпуск; `edited` — правлен руками. */
  state: "missing" | "fresh" | "outdated" | "edited"
  /** Версия CLI, которая его записала. */
  version?: string
  shared: boolean
  content: string
  /** Что стоит на диске сейчас и что встанет: для показа различия. */
  before: string
  after: string
}>

const read = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, "utf8").replaceAll("\r\n", "\n") : undefined

function ownFile(root: string, path: string, text: string): SkillFile {
  const now = read(join(root, path))
  const file = { path, shared: false, content: stamped(text), before: now ?? "", after: text }
  if (now === undefined) return { ...file, state: "missing" }
  const stamp = STAMP.exec(now)
  if (stamp === null) return { ...file, state: UNSTAMPED_RELEASES.has(canonicalHash(now)) ? "outdated" : "edited" }
  const before = now.slice(0, stamp.index - 1)
  const state = canonicalHash(before) !== stamp[2] ? "edited" : before === text ? "fresh" : "outdated"
  return { ...file, before, state, version: stamp[1]! }
}

function sharedFile(root: string, skillPath: string): SkillFile | undefined {
  const now = read(join(root, SHARED_FILE))
  if (now === undefined) return undefined
  const text = blockText(skillPath)
  const file = { path: SHARED_FILE, shared: true, after: text }
  const found = BLOCK.exec(now)
  if (found === null)
    return {
      ...file,
      before: "",
      content: `${now}${now === "" || now.endsWith("\n") ? "" : "\n"}${now === "" ? "" : "\n"}${block(text)}\n`,
      state: "missing",
    }
  const before = found[3]!
  const state = canonicalHash(before) !== found[2] ? "edited" : before === text ? "fresh" : "outdated"
  const content = `${now.slice(0, found.index)}${block(text)}${now.slice(found.index + found[0].length)}`
  return { ...file, before, content, state, version: found[1]! }
}

/** Редакторы, чьи каталоги или файлы уже есть в проекте. */
export const editorsIn = (root: string): readonly EditorId[] =>
  EDITOR_IDS.filter((id) => EDITORS[id].signs.some((sign) => existsSync(join(root, sign))))

/** Список `--for claude,cursor`. */
export function parseEditors(raw: string): Result.Result<readonly EditorId[], string> {
  const names = raw.split(",").map((name) => name.trim())
  const known = names.filter((name): name is EditorId => Object.hasOwn(EDITORS, name))
  return known.length === names.length ? Result.succeed(known) : Result.fail(`a list of ${EDITOR_IDS.join(", ")}`)
}

/** Файлы навыка для этих редакторов и что с каждым сейчас. */
export function skillFiles(root: string, editors: readonly EditorId[]): readonly SkillFile[] {
  const byPath = new Map(editors.map((id) => [EDITORS[id].path as string, EDITORS[id].text as string]))
  const own = [...byPath].map(([path, text]) => ownFile(root, path, text))
  const shared = own[0] === undefined ? undefined : sharedFile(root, own[0].path)
  return shared === undefined ? own : [...own, shared]
}

/** Что из навыка уже стоит в проекте, для каких бы редакторов ни ставили. */
export const installedSkill = (root: string): readonly SkillFile[] => {
  const own = EDITOR_IDS.filter((id) => existsSync(join(root, EDITORS[id].path)))
  const files = skillFiles(root, own)
  // Блока в AGENTS.md могло не быть с начала: `status` о нём не спрашивает.
  return files.filter((file) => !file.shared || file.state !== "missing")
}

/** Пишет файл навыка; строка — почему не вышло. */
export function writeSkill(root: string, { path, content }: SkillFile): Result.Result<void, string> {
  return Result.try({
    try: () => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    },
    catch: (error) => `${path}: ${error instanceof Error ? error.message : String(error)}`,
  })
}

/** Строки, которые правка убрала (`-`) или добавила (`+`) против текста этой версии. */
export function skillDifference({ before, after }: SkillFile): readonly string[] {
  const [now, next] = [before.split("\n"), after.split("\n")]
  const [has, wants] = [new Set(now), new Set(next)]
  return [
    ...now.filter((line) => line !== "" && !wants.has(line)).map((line) => `- ${line}`),
    ...next.filter((line) => line !== "" && !has.has(line)).map((line) => `+ ${line}`),
  ]
}
