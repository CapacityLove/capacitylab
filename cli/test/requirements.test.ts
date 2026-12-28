// Требования сценария к движку (shared/requirements.ts): список возможностей Blood и отказ офлайн-запуска.
import { afterAll, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import bloodCapabilities from "../../shared/blood-capabilities.json" with { type: "json" }
import { REQUIREMENTS, capabilityRefusal } from "../../shared/requirements.js"
import { readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { runLoadLocally } from "../local-runner.js"
import { compileExecutionSpec } from "../spec.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-requirements-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function compiled() {
  Result.getOrThrow(initLoadFolder(join(dir, "LOAD"), { force: true }))
  const folder = Result.getOrThrow(readLoadFolder(join(dir, "LOAD")))
  return Result.getOrThrow(compileExecutionSpec(folder, { target: "https://shop.example.com", smoke: true }))
}

test("у каждой возможности Blood есть строка компилятора и наоборот, по алфавиту и без повторов", () => {
  const own: readonly string[] = bloodCapabilities
  expect(own).toEqual(Object.keys(REQUIREMENTS).sort())
})

test("отказ называет сразу всё, чего нет, и ничего лишнего", () => {
  const plan = { ...compiled().plan, requires: ["http.redirects", "нет.такой"] }
  expect(capabilityRefusal(plan, { name: "Go", capabilities: [] })?.missing).toEqual(["http.redirects", "нет.такой"])
  expect(capabilityRefusal(plan, { name: "New", capabilities: ["http.redirects"] })?.missing).toEqual(["нет.такой"])
  expect(capabilityRefusal(compiled().plan, { name: "Go", capabilities: [] })).toBeUndefined()
})

test("офлайн-запуск спрашивает сам движок и не начинает прогон, которого он не умеет", async () => {
  const base = compiled()
  const run = (name: string, capabilities: string) => {
    const engineBin = join(dir, name)
    writeFileSync(
      engineBin,
      `#!/bin/sh\nif [ "$1" = capabilities ]; then ${capabilities}; fi\ntouch "${engineBin}.started"\nexit 2\n`,
    )
    chmodSync(engineBin, 0o755)
    return runLoadLocally({
      compiled: { ...base, plan: { ...base.plan, requires: ["http.redirects", "нет.такой"] } },
      secrets: {},
      engineBin,
    })
  }
  // Движок без такой команды (Go) печатает справку и выходит с кодом 2.
  await expect(run("old", "echo usage >&2; exit 2")).rejects.toThrow(/uses: http\.redirects, нет\.такой$/)
  const known = `echo '{"version":"1","capabilities":["http.redirects"]}'; exit 0`
  await expect(run("new", known)).rejects.toThrow(/unsupported_capability: .* uses: нет\.такой$/)
  const both = `echo '{"version":"1","capabilities":["http.redirects","нет.такой"]}'; exit 0`
  await run("able", both)
  expect(["old", "new", "able"].map((name) => existsSync(join(dir, `${name}.started`)))).toEqual([false, false, true])
})
