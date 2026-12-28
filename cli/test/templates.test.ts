// 6.23 authoring.templates: the folders `init` writes, and their copy in the guide.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { render, TEMPLATES } from "../templates.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-templates-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const cli = (...args: string[]) => {
  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "../cli.ts"), ...args], { cwd: dir })
  return { out: child.stdout.toString(), err: child.stderr.toString(), code: child.exitCode }
}

for (const name of Object.keys(TEMPLATES))
  test(`${name}: init and check; a second init changes nothing`, () => {
    const load = join(dir, name)
    expect(cli("init", load, "--template", name, "--app", "shop.example.com").code).toBe(0)
    const checked = cli("check", load)
    expect([checked.err, checked.code]).toEqual([checked.err, 0])
    const before = readFileSync(join(load, "scenario.arazzo.yaml"), "utf8")
    expect(before).not.toContain("{{")
    expect(cli("init", load, "--template", name, "--app", "other.example.com").code).toBe(2)
    expect(readFileSync(join(load, "scenario.arazzo.yaml"), "utf8")).toBe(before)
  })

test("a wrong name exits 2 with the list, --list prints it", () => {
  const wrong = cli("init", "X", "--template", "rest-logn")
  expect([wrong.code, wrong.err]).toEqual([2, expect.stringContaining("did you mean rest-login")])
  expect(cli("init", "--list").out).toContain("rest-login")
})

test("the example of the guide is the template", () => {
  const guide = readFileSync(join(import.meta.dir, "../../landing/site/docs/load-format.md"), "utf8")
  const { readme, scenario } = TEMPLATES["rest-login"]!
  for (const text of [readme, scenario]) expect(guide).toContain(render(text, "shop.example.com"))
})
