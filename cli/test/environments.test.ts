// 6.26 cli.environments: где идёт прогон, по имени.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { folderInputs } from "../variables.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-env-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const cli = (...args: string[]) => {
  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "../cli.ts"), ...args], {
    cwd: dir,
    env: {
      PATH: process.env["PATH"],
      HOME: dir,
      CAPACITYLAB_KEY: "cl_test",
      CAPACITYLAB_API_URL: "http://127.0.0.1:9",
    },
  })
  return { out: child.stdout.toString(), err: child.stderr.toString(), code: child.exitCode }
}

const STAGING = `    staging:
      targets: {target: "https://stage.example.com"}
      region: iad
      profile: smoke
      vars: {tenant: big}
      secrets: {LOGIN_PASSWORD: STAGING_SHOP_PASSWORD}
    prod:
      targets: {target: "https://shop.example.com"}
      confirm: true
      vars: {tenant: live}
`
/** Папка rest-login с окружениями и одним параметром. */
function folder(name: string, environments = STAGING) {
  const load = join(dir, name)
  expect(cli("init", load, "--template", "rest-login", "--app", "shop.example.com").code).toBe(0)
  const edit = (file: string, change: (text: string) => string) =>
    writeFileSync(join(load, file), change(readFileSync(join(load, file), "utf8")))
  edit("README.md", (text) => text.replace("secrets:", "variables:\n  tenant: {default: small}\nsecrets:"))
  edit(
    "scenario.arazzo.yaml",
    (text) =>
      `${text.replace("loadtest@shop.example.com", "{$vars.tenant}@shop.example.com")}  environments:\n${environments}`,
  )
  return load
}
const parsed = (load: string, flags: { env?: string; var?: string[] } = {}) =>
  readLoadFolder(
    load,
    Result.getOrThrow(
      folderInputs({ var: flags.var ?? [], vars: undefined, profile: undefined, env: flags.env }, [], {}),
    ),
  )
const compiled = (...args: string[]) => {
  const done = cli("compile", ...args, "--engine", "blood")
  expect([done.err, done.code]).toEqual([done.err, 0])
  return JSON.parse(done.out)
}

test("--env даёт цель, профиль, регион и параметры; флаг сильнее", () => {
  const load = folder("env")
  const plan = compiled(load, "--env", "staging")
  expect(plan.targets).toEqual({ target: "https://stage.example.com" })
  expect([plan.environment, plan.variables, plan.requires]).toEqual([
    "staging",
    { tenant: "big" },
    expect.arrayContaining(["cli.environments", "cli.params"]),
  ])
  // Профиль smoke: 1/с на 30 с.
  expect(JSON.stringify(plan.workflows)).toContain("30")
  expect(compiled(load, "--env", "staging", "--target", "https://other.example.com").targets).toEqual({
    target: "https://other.example.com",
  })
  expect(compiled(load, "--env", "staging", "--var", "tenant=mine").variables).toEqual({ tenant: "mine" })
  expect(Result.getOrThrow(parsed(load, { env: "staging" })).region).toBe("iad")
  expect(Result.getOrThrow(parsed(load)).region).toBe("fra")
})

test("без --env и --target прогон не выбирает окружение сам", () => {
  const done = cli("compile", folder("none"))
  expect([done.code, done.err]).toEqual([2, expect.stringContaining("--target")])
})

test("незнакомое имя — код 2 со списком и подсказкой", () => {
  const done = cli("run", folder("typo"), "--env", "stagin")
  expect(done.code).toBe(2)
  expect(done.err).toContain("did you mean `staging`")
  expect(done.err).toContain("staging, prod")
})

test("confirm: true без терминала требует --yes", () => {
  const load = folder("confirm")
  const refused = cli("run", load, "--env", "prod", "--json")
  expect(refused.code).toBe(2)
  expect(refused.out + refused.err).toContain("confirmation_required")
  const agreed = cli("run", load, "--env", "prod", "--yes", "--json")
  expect(agreed.out + agreed.err).not.toContain("confirmation_required")
})

test("секрет ищется под именем окружения", () => {
  const done = cli("run", folder("secret"), "--env", "staging")
  expect(done.code).not.toBe(0)
  expect(done.err).toContain("STAGING_SHOP_PASSWORD")
})

test("check называет ошибку любого окружения", () => {
  for (const [bad, said] of [
    [STAGING.replace('target: "https://stage', 'targte: "https://stage'), "did you mean `target`"],
    [STAGING.replace("profile: smoke", "profile: smok"), "did you mean `smoke`"],
    [STAGING.replace("region: iad", "region: atlantis"), "environments/staging/region"],
    [STAGING.replace("tenant: big", "tenant: ghp_0123456789abcdefghijABCDEFGHIJ012345"), "holds a secret"],
    [STAGING.replace("STAGING_SHOP_PASSWORD", "hunter2"), "not the value"],
    [STAGING.replace("https://stage.example.com", "https://stage.example.com/api"), "is an origin"],
  ] as const) {
    const done = cli("check", folder(`bad-${said.length}-${bad.length}`, bad))
    expect([done.code, done.err]).toEqual([done.code, expect.stringContaining(said)])
    expect(done.code).not.toBe(0)
  }
}, 30_000)

test("окружение не меняет отпечаток, другие параметры и данные — видны", () => {
  const load = folder("digest")
  const plain = Result.getOrThrow(parsed(load))
  expect(Result.getOrThrow(parsed(load, { env: "staging" })).digest).toBe(plain.digest)
  const file = join(load, "scenario.arazzo.yaml")
  writeFileSync(file, readFileSync(file, "utf8").replace("region: iad", "region: lhr"))
  expect(Result.getOrThrow(parsed(load)).digest).toBe(plain.digest)
})
