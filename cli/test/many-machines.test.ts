// Several machines of one region: `check` counts them and the price offline, `run` agrees on the price before the charge.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cloudService } from "./cloud-service.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-many-machines-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const cli = join(import.meta.dir, "..", "cli.ts")

/** A folder whose load settings start with `settings`. */
function folder(name: string, settings: string) {
  const dir = join(root, name)
  expect(Bun.spawnSync(["bun", cli, "init", dir, "--app", "shop.example.com"]).exitCode).toBe(0)
  const file = join(dir, "scenario.arazzo.yaml")
  const text = readFileSync(file, "utf8").replace(/^ {2}(?:region|regions|machines|runs):.*\n(?: {4,}.*\n)*/gmu, "")
  writeFileSync(file, text.replace("x-capacitylab-load:\n", `x-capacitylab-load:\n${settings}`))
  return dir
}
const peak = (more = "", region = "  region: fra\n") =>
  `${region}  runs:\n    peak: {rps: 15000, duration: 1m, stop: {when: [{errors: "5%"}]}${more}}\n`

function check(dir: string, ...args: string[]) {
  const ended = Bun.spawnSync(["bun", cli, "check", dir, ...args])
  return { code: ended.exitCode, out: ended.stdout.toString() + ended.stderr.toString() }
}
const run = (dir: string, args: string[], engine?: "blood") =>
  cloudService(engine, ["bun", cli, "run", dir, "--target", "https://shop.example.com", "--detach", ...args])

test("check names the machines and the price without the network", () => {
  const dir = folder("PEAK", peak())
  const blood = check(dir, "--engine", "blood")
  expect(blood.code, blood.out).toBe(0)
  expect(blood.out).toMatch(/peak: .*≈ \d+ credits on \d machines \(their capacity is an estimate\)/u)
  // Место для итераций и адреса: до платного прогона, и только когда машин несколько.
  expect(blood.out).toMatch(/at most 10000 iterations run at once over all the machines, so at [\d.]+ iterations\/s/u)
  expect(blood.out).toMatch(/the load comes from \d addresses at once and a WAF/u)
  const one = check(folder("ONE", "  region: fra\n  runs:\n    peak: {rps: 20, duration: 1m}\n"), "--engine", "blood")
  expect(one.code, one.out).toBe(0)
  expect(one.out).not.toContain("many_machines")
  const go = check(dir)
  expect(go.code).not.toBe(0)
  expect(go.out).toContain("engine_rate_over_limit")
})

test("machines of the document, the profile and the flag; regions refuse them", async () => {
  const small = folder("SMALL", peak(", machines: 2"))
  const refused = check(small, "--engine", "blood")
  expect(refused.code).not.toBe(0)
  expect(refused.out).toContain("machine_too_small")
  const wrong = check(folder("WRONG", peak(", machines: 51")), "--engine", "blood")
  expect(wrong.out).toContain("a whole number from 1 to 50 (a key allows 8 unless raised)")
  const both = check(folder("BOTH", peak("", "  regions: {fra: 50, iad: 50}\n  machines: 2\n")), "--engine", "blood")
  expect(both.out).toContain("machines does not go with regions")
})

test("without a terminal several machines need --max-price: exit 2 and nothing sent", async () => {
  const dir = folder("CI", peak())
  const asked = await run(dir, ["--profile", "peak"], "blood")
  expect(asked.code, asked.err).toBe(2)
  expect(asked.err).toContain("There is no terminal to ask in")
  expect(asked.err).toMatch(/\d machines of 4 CPUs .*credits of 1200/u)
  expect(asked.err).toContain("Agreed limit of shop.example.com: 45000 requests/s until 2027-01-31")
  expect(asked.bodies).toEqual([])
  const price = /--max-price (\d+)/u.exec(asked.err)![1]!
  const agreed = await run(dir, ["--profile", "peak", "--max-price", price], "blood")
  expect(agreed.code, agreed.err).toBe(0)
  expect(agreed.bodies[0]).toMatchObject({ max_price_credits: Number(price) })
  expect(agreed.bodies[0]!["machines"]).toBeUndefined()
})

test("--machine-size goes with the request; one too small is refused and nothing is sent", async () => {
  const dir = folder("SIZE", "  region: fra\n  machineSize: 2\n")
  const load = ["--rps", "20", "--duration", "30s"]
  expect((await run(dir, load)).bodies[0]).toMatchObject({ machine_size: 2 })
  expect((await run(dir, [...load, "--machine-size", "4"])).bodies[0]).toMatchObject({ machine_size: 4 })
  const small = await run(dir, ["--rps", "2000", "--duration", "30s", "--machine-size", "1"])
  expect(small.code, small.err).toBe(2)
  expect(small.err).toContain("machine_too_small")
  expect(small.err).toContain("Set machineSize to 4")
  expect(small.bodies).toEqual([])
})

test("--machines goes with the request; a key on the default engine has one machine", async () => {
  const dir = folder("ASKED", "  region: fra\n")
  const load = ["--rps", "20", "--duration", "30s", "--machines", "4"]
  const sent = await run(dir, [...load, "--max-price", "4"], "blood")
  expect(sent.code, sent.err).toBe(0)
  expect(sent.bodies[0]).toMatchObject({ machines: 4, max_price_credits: 4 })
  const go = await run(dir, load)
  expect(go.code).toBe(2)
  expect(go.err).toContain("machines_unsupported")
  expect(go.bodies).toEqual([])
  const regions = await run(dir, [...load, "--regions", "fra:50,iad:50"], "blood")
  expect(regions.code).toBe(2)
  expect(regions.err).toContain("machines does not go with regions")
})
