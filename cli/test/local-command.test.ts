// `capacitylab-load local run`: a person with no account runs a scenario and gets a verdict.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Schema } from "effect"
import { envelopeSchema } from "../output-schema.js"
import { commandLine } from "../passport.js"
import { writeFakeEngine } from "./fake-engine.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-local-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const cli = new URL("../cli.ts", import.meta.url).pathname
const engine = writeFakeEngine(dir, "complete")

const run = async (...args: string[]) => {
  const started = Bun.spawn([process.execPath, cli, ...args], {
    cwd: dir,
    env: { HOME: dir, PATH: process.env["PATH"], CAPACITYLAB_ENGINE_BIN: engine },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(started.stdout).text(),
    new Response(started.stderr).text(),
    started.exited,
  ])
  return { out, err, code }
}

test("no key, no account: init, then local run gives a verdict", async () => {
  expect((await run("init", "LOAD")).code).toBe(0)
  const { out, err, code } = await run(
    ...["local", "run", "LOAD", "--target", "https://shop.example.com", "--rps", "20", "--duration", "10s", "--json"],
  )
  expect([err, code]).toEqual([err, 0])
  const line = Schema.decodeUnknownSync(
    Schema.fromJsonString(envelopeSchema("local run", false) as Schema.Codec<unknown>),
    {
      onExcessProperty: "error",
    },
  )(out)
  expect(line).toMatchObject({ command: "local run", reason: "passed" })
}, 60_000)

test("the cloud command names the way without an account", async () => {
  const { err, code } = await run("runs")
  expect(code).toBeGreaterThan(0)
  expect(err).toContain("capacitylab-load local run")
}, 60_000)

test("the report names both words of the command", () => {
  expect(commandLine(["local", "run", "LOAD", "--rps", "20"])).toBe("capacitylab-load local run --rps 20")
})
