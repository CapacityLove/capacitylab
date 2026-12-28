import { expect, test } from "bun:test"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { snapshot, temporary } from "./helpers.js"

const CLI = join(import.meta.dir, "../../cli.ts")
const run = (args: readonly string[], stdin?: string) => {
  const done = Bun.spawnSync([process.execPath, CLI, "import", ...args], {
    ...(stdin === undefined ? {} : { stdin: new TextEncoder().encode(stdin) }),
  })
  return { code: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString() }
}
const LOGIN = `curl -d 'login=ann&password=s3cr3t-Pa55' https://shop.example.com/login`

test("из stdin: папка, секреты 0600, отчёт; значения нигде нет", () => {
  const dir = temporary()
  const out = join(dir, "LOAD")
  const env = join(dir, ".load.env")
  const report = join(dir, "report.json")
  const done = run(["-", "--from", "curl", "--out", out, "--secrets-out", env, "--report", report], LOGIN)
  expect([done.code, done.err.includes("s3cr3t"), done.out.includes("s3cr3t")]).toEqual([0, false, false])
  expect(done.out).toContain("SHOP_PASSWORD")
  expect(statSync(env).mode & 0o777).toBe(0o600)
  expect(readFileSync(env, "utf8")).toBe("SHOP_PASSWORD=s3cr3t-Pa55\n")
  expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".load.env\n")
  expect(readFileSync(report, "utf8")).not.toContain("s3cr3t")
  const before = snapshot(out)
  // Занятая папка и занятый файл секретов: код 2, ничего не тронуто.
  expect(run(["-", "--from", "curl", "--out", out], LOGIN).code).toBe(2)
  expect(run(["-", "--from", "curl", "--out", out, "--force", "--secrets-out", env], LOGIN).code).toBe(2)
  expect(snapshot(out)).toEqual(before)
})

test("--json — один документ в stdout; --strict — код 2 при потере, папка есть", () => {
  const dir = temporary()
  const source = join(dir, "a.txt")
  writeFileSync(source, "curl --interface eth1 https://shop.example.com/")
  const done = run([source, "--out", join(dir, "LOAD"), "--json", "--strict"])
  expect(done.code).toBe(2)
  expect(JSON.parse(done.out)).toMatchObject({
    schema: "capacitylab.cli/1",
    reason: "usage",
    data: { schema: "capacitylab.import-report/1", totals: { moved: 1, lost: 1 } },
  })
  expect(existsSync(join(dir, "LOAD/README.md"))).toBe(true)
})

test("неверные флаги и исходник — код 2 без папки", () => {
  const dir = temporary()
  const source = join(dir, "a.txt")
  writeFileSync(source, "hello")
  const out = join(dir, "LOAD")
  for (const args of [
    [source],
    ["-"],
    [source, "--from", "curl"],
    [source, "--merge", "--force"],
    [join(dir, "none")],
  ]) {
    const done = run([...args, "--out", out], "")
    expect([args, done.code]).toEqual([args, 2])
  }
  expect(run([source, "--out", out]).err).toContain("format_unknown")
  expect(existsSync(out)).toBe(false)
})
