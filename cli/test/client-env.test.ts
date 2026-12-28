// #279: the key stays out of git, out of other users' reach and out of the command line.
import { afterAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = mkdtempSync(join(tmpdir(), "capacitylab-client-env-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const entry = new URL("../cli.ts", import.meta.url).pathname
/** The CLI with a home of its own: no saved login, no key in the environment. */
function cli(cwd: string, ...args: string[]) {
  const res = Bun.spawnSync(["bun", entry, ...args], {
    cwd,
    env: { PATH: process.env["PATH"] ?? "", HOME: root },
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() }
}
const project = () => mkdtempSync(join(root, "project-"))

test("init adds .client.env to the project's .gitignore once and keeps what was there", () => {
  const fresh = project()
  const out = cli(fresh, "init", "LOAD")
  expect(out.code).toBe(0)
  expect(out.stdout).not.toContain("CAPACITYLAB_KEY=cl_")
  expect(readFileSync(join(fresh, ".gitignore"), "utf8")).toBe(".client.env\n")

  const existing = project()
  writeFileSync(join(existing, ".gitignore"), "node_modules\ndist")
  expect(cli(existing, "init", "LOAD").code).toBe(0)
  expect(cli(existing, "init", "LOAD", "--force").code).toBe(0)
  expect(readFileSync(join(existing, ".gitignore"), "utf8")).toBe("node_modules\ndist\n.client.env\n")

  const ignored = project()
  writeFileSync(join(ignored, ".gitignore"), "/.client.env\r\n")
  expect(cli(ignored, "init", "LOAD").code).toBe(0)
  expect(readFileSync(join(ignored, ".gitignore"), "utf8")).toBe("/.client.env\r\n")
})

test("an init that is refused leaves .gitignore alone", () => {
  const dir = project()
  expect(cli(dir, "init", "LOAD", "--app", 'a"b').code).toBe(2)
  expect(existsSync(join(dir, ".gitignore"))).toBe(false)
})

test("a secrets file every user can read is a warning without its values; one only its owner reads is not", () => {
  const dir = project()
  const file = join(dir, ".client.env")
  writeFileSync(file, "OTHER=hunter2\n")
  chmodSync(file, 0o644)
  const open = cli(dir, "whoami", "--secrets-file", ".client.env")
  expect(open.stderr.match(/warning: every user of this machine can read /gu)).toHaveLength(1)
  expect(open.stderr).toContain("chmod 600")
  expect(open.stderr).not.toContain("hunter2")
  chmodSync(file, 0o600)
  const closed = cli(dir, "whoami", "--secrets-file", ".client.env")
  expect(closed.stderr).not.toContain("warning:")
  expect(closed.code).toBe(open.code)
})

test("a missing key points to login, the environment and the file, not to --api-key", () => {
  const { stderr } = cli(project(), "me")
  expect(stderr).toContain(
    "Run capacitylab-load login, set CAPACITYLAB_KEY or keep it in the file given with --secrets-file.",
  )
  expect(stderr).not.toContain("--api-key")
})
