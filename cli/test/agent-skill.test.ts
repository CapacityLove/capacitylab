import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SITE = new URL("../../landing/site/", import.meta.url).pathname
const SKILL = readFileSync(join(SITE, "skill.md"), "utf8")
const CLAUDE = ".claude/skills/capacitylab-load/SKILL.md"
const AGENTS = ".agents/skills/capacitylab-load/SKILL.md"

let project: string
beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "capacitylab-skill-"))
})
afterEach(() => rmSync(project, { recursive: true, force: true }))

const cli = (...args: string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["bun", join(import.meta.dir, "../cli.ts"), ...args], {
    cwd: project,
  })
  return { code: exitCode, out: stdout.toString(), err: stderr.toString() }
}
const at = (path: string) => readFileSync(join(project, path), "utf8")
const tree = () => readdirSync(project, { recursive: true }).toSorted()

test("without a sign of an editor nothing is written and the error lists them", () => {
  const { code, err } = cli("agent", "install")
  expect(code).toBe(2)
  expect(err).toContain("claude,codex,opencode,cursor,copilot,cline")
  expect(tree()).toEqual([])
})

test("installs for the editors of the project, touches only its block of AGENTS.md, and repeats without a byte changed", () => {
  mkdirSync(join(project, ".claude"))
  writeFileSync(join(project, "AGENTS.md"), "# Rules\nours")
  const plan = cli("agent", "install", "--dry-run")
  expect(plan.code).toBe(0)
  expect(plan.out).toBe(`create  ${CLAUDE}\ncreate  ${AGENTS}\ncreate  AGENTS.md (capacitylab-load block)\n`)
  expect(existsSync(join(project, CLAUDE))).toBe(false)

  expect(cli("agent", "install").code).toBe(0)
  expect(at(CLAUDE)).toStartWith(SKILL)
  expect(at(AGENTS)).toBe(at(CLAUDE))
  expect(at("AGENTS.md")).toStartWith("# Rules\nours\n\n<!-- capacitylab-load:begin ")
  const written = [CLAUDE, AGENTS, "AGENTS.md"].map(at)
  expect(cli("agent", "install").out).not.toContain("create")
  expect([CLAUDE, AGENTS, "AGENTS.md"].map(at)).toEqual(written)
  expect(cli("agent", "status").code).toBe(0)

  writeFileSync(join(project, "AGENTS.md"), `${at("AGENTS.md")}after\n`)
  cli("agent", "install", "--force")
  expect(at("AGENTS.md")).toBe(`${written[2]}after\n`)
})

test("a copy edited by hand is kept with its difference and exit 2; --force replaces it", () => {
  cli("agent", "install", "--for", "claude")
  const edited = at(CLAUDE).replace("# CapacityLab\n", "# CapacityLab\nAsk Ivan first.\n")
  writeFileSync(join(project, CLAUDE), edited)
  const { code, out, err } = cli("agent", "install")
  expect(code).toBe(2)
  expect(out).toContain("- Ask Ivan first.")
  expect(err).toContain("skill_edited")
  expect(at(CLAUDE)).toBe(edited)
  expect(cli("agent", "status").code).toBe(2)
  expect(cli("agent", "install", "--force").code).toBe(0)
  expect(at(CLAUDE)).toStartWith(SKILL)
})

test("a copy of an earlier release is outdated and updated without --force", () => {
  const text = "---\nname: capacitylab-load\ndescription: old\n---\nold\n"
  const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex")
  mkdirSync(join(project, CLAUDE, ".."), { recursive: true })
  writeFileSync(join(project, CLAUDE), `${text}\n<!-- capacitylab-load 0.38.1 sha256:${hash} -->\n`)
  const status = cli("agent", "status", "--json")
  expect(status.code).toBe(2)
  expect(status.err).toContain("skill_outdated")
  expect(JSON.parse(status.out).data.files).toEqual([{ path: CLAUDE, state: "outdated", version: "0.38.1" }])
  expect(cli("agent", "install").code).toBe(0)
  expect(cli("agent", "status").code).toBe(0)
})

test("every editor gets its own front matter and the same body", () => {
  expect(cli("agent", "install", "--for", "cursor,copilot,cline,opencode").code).toBe(0)
  const body = SKILL.slice(SKILL.indexOf("\n# CapacityLab"))
  const cursor = at(".cursor/rules/capacitylab-load.mdc")
  expect(cursor).toStartWith('---\ndescription: "Load testing')
  expect(at(".github/instructions/capacitylab-load.instructions.md")).toStartWith('---\napplyTo: "**"\n---\n')
  for (const path of [
    ".cursor/rules/capacitylab-load.mdc",
    ".github/instructions/capacitylab-load.instructions.md",
    ".clinerules/capacitylab-load.md",
    AGENTS,
  ])
    expect(at(path)).toContain(body)
  expect(cli("agent", "status").code).toBe(0)
  expect(cli("agent", "install", "--for", "vim").code).toBe(2)
})

test("init leaves AGENTS.md and the editors' folders alone without --agent", () => {
  mkdirSync(join(project, ".claude"))
  writeFileSync(join(project, "AGENTS.md"), "# Rules\nours\n")
  const { code, out } = cli("init", "LOAD")
  expect(code).toBe(0)
  expect(out).toContain("capacitylab-load agent install\n")
  expect(at("AGENTS.md")).toBe("# Rules\nours\n")
  expect(readdirSync(join(project, ".claude"))).toEqual([])
  expect(existsSync(join(project, ".agents"))).toBe(false)
  expect(cli("init", "LOAD", "--force", "--agent").code).toBe(0)
  expect(at("AGENTS.md")).toContain("capacitylab-load:begin")
  expect(at(CLAUDE)).toStartWith(SKILL)
})

test("init --agent installs the skill next to LOAD/, and --force replaces an edited one", () => {
  expect(cli("init", "LOAD", "--agent").code).toBe(0)
  expect(at(CLAUDE)).toStartWith(SKILL)
  writeFileSync(join(project, CLAUDE), "ours")
  expect(cli("init", "LOAD", "--force", "--agent").code).toBe(0)
  expect(at(CLAUDE)).toStartWith(SKILL)
})

test("the skill names no field, command or document of its own invention", () => {
  const docs = readdirSync(join(SITE, "docs")).filter((name) => name.endsWith(".md"))
  const text = docs.map((name) => readFileSync(join(SITE, "docs", name), "utf8")).join("\n")
  // Ключей YAML в навыке нет: формат — только в документах.
  expect(SKILL.slice(SKILL.indexOf("# CapacityLab"))).not.toMatch(/^\s*[\w-]+:\s|```/mu)
  for (const [, field] of SKILL.matchAll(/`([a-z_]+)`/gu)) if (field !== "docs") expect(text).toContain(field!)
  for (const [, doc] of SKILL.matchAll(/docs ([a-z][a-z-]+)`/gu)) expect(docs).toContain(`${doc}.md`)
})
