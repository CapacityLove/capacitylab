// A key the operator moved to the Blood engine: `run` judges the scenario by that engine, and asks for it only when needed.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cloudService } from "./cloud-service.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-key-engine-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const cli = join(import.meta.dir, "..", "cli.ts")
const load = join(root, "LOAD")
const plain = join(root, "PLAIN")
for (const dir of [load, plain])
  expect(Bun.spawnSync(["bun", cli, "init", dir, "--app", "shop.example.com"]).exitCode).toBe(0)
const document = join(load, "scenario.arazzo.yaml")
const text = readFileSync(document, "utf8")
expect(text).toContain("x-capacitylab-load:\n")
writeFileSync(document, text.replace("x-capacitylab-load:\n", "x-capacitylab-load:\n  redirects: {max: 3}\n"))

const run = (args: string[], engine?: "blood") =>
  cloudService(engine, ["bun", cli, "run", ...args, "--region", "fra", "--detach"])
const shape = ["--target", "https://shop.example.com", "--rps", "5", "--duration", "20s"]

test("a scenario the default engine runs does not ask for the key's engine", async () => {
  const ended = await run([plain, ...shape], "blood")
  expect(ended.code, ended.err).toBe(0)
  expect(ended.asked).not.toContain("GET /me")
})

test("a key on Blood runs what the default engine cannot, from a folder and from a plan", async () => {
  const folder = await run([load, ...shape], "blood")
  expect(folder.code, folder.err).toBe(0)
  expect(folder.bodies[0]!.spec.requires).toContain("http.redirects")
  const file = join(root, "plan.json")
  const compiled = Bun.spawnSync(["bun", cli, "compile", load, ...shape, "--engine", "blood", "--out", file])
  expect(compiled.exitCode, compiled.stderr.toString()).toBe(0)
  const plan = await run(["--plan", file], "blood")
  expect(plan.code, plan.err).toBe(0)
  expect(plan.bodies[0]!.spec.requires).toContain("http.redirects")
})

test("the same scenario with a key on the default engine is refused before anything is sent", async () => {
  const refused = await run([load, ...shape])
  expect(refused.code).toBe(2)
  expect(refused.err).toContain("The cloud engine does not support what this scenario uses: http.redirects")
  expect(refused.bodies).toEqual([])
})
