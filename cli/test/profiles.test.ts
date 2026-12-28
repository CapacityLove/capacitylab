import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { describeProfile, parseRunProfiles } from "../profiles.js"
import { readLoadFolder } from "../folder.js"
import { rolesFolder } from "./roles-fixture.js"
import { roomsFolder } from "./rooms-fixture.js"

const scope = { workflows: ["browse", "cart"], operations: ["home", "view_cart"] }
const at = "/shop.arazzo.yaml/x-capacitylab-load/runs"

test("profiles: constant, staircase, own stop, gate; names and values validated", () => {
  const parsed = parseRunProfiles(
    {
      search: { start: 5, stages: ["5:10s", "5:60s", "10:10s", "10:60s"], maxVUs: 400 },
      confirm: { rps: 15, duration: "20m", stop: "none" },
      release: { rps: 15, duration: 600, gate: true, stop: { when: [{ p95: "800ms", workflows: ["cart"] }] } },
      strict: { rps: 15, duration: "10m", gate: { errors: "0%", p95: "10%" } },
      nightly: { rps: 15, duration: "10m", tags: ["nightly", "branch=main", "nightly"] },
    },
    scope,
    at,
  )
  if (Result.isFailure(parsed)) throw new Error(JSON.stringify(parsed.failure))
  expect(parsed.success.search).toEqual({
    name: "search",
    startRps: 5,
    stages: [
      { targetRps: 5, durationSeconds: 10 },
      { targetRps: 5, durationSeconds: 60 },
      { targetRps: 10, durationSeconds: 10 },
      { targetRps: 10, durationSeconds: 60 },
    ],
    maxVUs: 400,
  })
  expect(parsed.success.confirm).toEqual({ name: "confirm", rps: 15, durationSeconds: 1200, stop: "none" })
  expect(parsed.success.release?.gate).toEqual({ maxErrorRatio: 0.01, maxP95Regression: 0.2 })
  expect(parsed.success.release?.stop).toEqual({
    windowSeconds: 20,
    conditions: [
      { label: "workflows cart", bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }], workflows: ["cart"] },
    ],
  })
  expect(parsed.success.strict?.gate).toEqual({ maxErrorRatio: 0, maxP95Regression: 0.1 })
  expect(parsed.success.nightly?.tags).toEqual(["nightly", "branch=main"])
  expect(describeProfile(parsed.success.nightly!, 10)).toContain("tags nightly, branch=main")

  const pointers = (raw: unknown) => {
    const result = parseRunProfiles(raw, scope, at)
    return Result.isFailure(result) ? result.failure.map((issue) => issue.pointer) : []
  }
  expect(pointers({ both: { rps: 5, stages: "5:10s" } })).toEqual([`${at}/both`])
  expect(pointers({ bad: { duration: "ten" } })).toEqual([`${at}/bad/duration`])
  expect(pointers({ bad: { rps: 5, extra: 1 } })).toEqual([`${at}/bad`])
  expect(pointers({ bad: { rps: 5, stop: { when: [{ p95: "1s", workflows: ["nope"] }] } } })).toEqual([
    `${at}/bad/stop/when/0/workflows`,
  ])
  expect(pointers({ bad: { rps: 5, gate: { errors: "150%" } } })).toEqual([`${at}/bad/gate/errors`])
  // A bare 1 would read as 100 % and switch the gate off: refused, like --gate-errors 1.
  expect(pointers({ bad: { rps: 5, gate: { errors: 1 } } })).toEqual([`${at}/bad/gate/errors`])
  expect(pointers({ bad: { rps: 5, gate: { p95: "20" } } })).toEqual([`${at}/bad/gate/p95`])
  expect(pointers({ ok: { rps: 5, gate: { errors: 0.01, p95: "150%" } } })).toEqual([])
  expect(pointers({ "bad name": { rps: 5 } })).toEqual([`${at}/bad name`])
  expect(pointers({ bad: { start: 5, rps: 5 } })).toEqual([`${at}/bad/start`])
  expect(pointers({ bad: { rps: 5, tags: ["-x"] } })).toEqual([`${at}/bad/tags`])
  expect(pointers({ bad: { rps: 5, tags: Array.from({ length: 11 }, (_, i) => `t${i}`) } })).toEqual([`${at}/bad/tags`])
  expect(pointers({})).toEqual([at])
})

// The real CLI: a profile fills the schedule; flags override it field by field.
const dir = mkdtempSync(join(tmpdir(), "capacitylab-profiles-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const cli = (...args: string[]) => {
  const result = Bun.spawnSync(["bun", join(import.meta.dir, "..", "cli.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}
// `compile` prints the load plan (capacitylab.load-plan/1).
const phases = (out: string) =>
  (JSON.parse(out).workflows[0].phases as Array<{ rateMilli: number; durationSeconds: number }>).map((phase) => [
    phase.rateMilli / 1000,
    phase.durationSeconds,
  ])

test("run --profile: the profile's schedule; --rps keeps its duration; --stages replace its staircase; unknown names fail", () => {
  const load = join(dir, "LOAD")
  expect(cli("init", load, "--app", "shop.example.com").code).toBe(0)
  const arazzo = join(load, "scenario.arazzo.yaml")
  const text = Bun.file(arazzo)
  return text.text().then((yaml) => {
    writeFileSync(arazzo, `${yaml}    confirm: {rps: 15, duration: 20m}\n`)
    const target = ["--target", "https://shop.example.com"]
    const confirm = cli("compile", load, ...target, "--profile", "confirm")
    expect(confirm.code).toBe(0)
    expect(phases(confirm.out)).toEqual([[15, 1200]])
    expect(phases(cli("compile", load, ...target, "--profile", "confirm", "--rps", "5").out)).toEqual([[5, 1200]])
    expect(phases(cli("compile", load, ...target, "--profile", "confirm", "--stages", "3:10s").out)).toEqual([[3, 10]])
    const search = cli("compile", load, ...target, "--profile", "search")
    expect(phases(search.out).slice(0, 2)).toEqual([
      [5, 10],
      [5, 60],
    ])
    expect(JSON.parse(search.out).stopConditions.conditions[0]).toMatchObject({
      bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }],
    })
    expect(
      JSON.parse(cli("compile", load, ...target, "--profile", "search", "--stop-when", "none").out).stopConditions,
    ).toBeUndefined()
    const unknown = cli("compile", load, ...target, "--profile", "nope")
    expect(unknown.code).toBe(2)
    expect(unknown.err).toContain("profiles: search, confirm")
    const check = cli("check", load)
    // The price is the machine's minutes: 20 minutes and under 5 minutes of a performance-1x.
    expect(check.out).toContain("- confirm: 15 it/s, for 1200s, ≈ 20 credits")
    expect(check.out).toContain("own stop (1 condition), ≈ 5 credits")
    // A staircase profile: --stages replace it (start included), --start-rps changes only its start,
    // --rps makes a constant run from the flags; a constant profile refuses --start-rps alone.
    expect(phases(cli("compile", load, ...target, "--profile", "search", "--stages", "1:10s").out)).toEqual([[1, 10]])
    expect(phases(cli("compile", load, ...target, "--profile", "search", "--start-rps", "0").out).slice(0, 1)).toEqual([
      [5, 10],
    ])
    expect(
      JSON.parse(cli("compile", load, ...target, "--profile", "search", "--start-rps", "0").out).workflows[0].phases[0]
        .startRateMilli,
    ).toBe(0)
    expect(phases(cli("compile", load, ...target, "--profile", "search", "--rps", "7").out)).toEqual([[7, 30]])
    const refused = cli("compile", load, ...target, "--profile", "confirm", "--start-rps", "3")
    expect(refused.code).toBe(2)
    expect(refused.err).toContain("--start-rps needs a staircase")
  })
}, 30_000) // spawns the CLI a dozen times: slow on a busy machine

test("editing run profiles or the README run log keeps the scenario digest; editing the scenario changes it", () => {
  const load = join(dir, "DIGEST")
  expect(cli("init", load, "--app", "shop.example.com").code).toBe(0)
  const digest = () => {
    const folder = readLoadFolder(load)
    if (Result.isFailure(folder)) throw new Error(JSON.stringify(folder.failure))
    return folder.success.digest
  }
  const arazzo = join(load, "scenario.arazzo.yaml")
  const readme = join(load, "README.md")
  const before = digest()
  writeFileSync(arazzo, `${readFileSync(arazzo, "utf8")}    confirm: {rps: 15, duration: 20m}\n`)
  expect(digest()).toBe(before)
  writeFileSync(readme, `${readFileSync(readme, "utf8")}\n2026-12-04 run abc: held 20 it/s (find the limit)\n`)
  expect(digest()).toBe(before)
  // The first run setting a document gets does not make it another scenario either.
  const full = readFileSync(arazzo, "utf8")
  writeFileSync(arazzo, full.slice(0, full.search(/^ {2}runs:/mu)))
  expect(digest()).toBe(before)
  writeFileSync(arazzo, full.replace("nominalRate: 10", "nominalRate: 12"))
  expect(digest()).not.toBe(before)
})

test("region: written with the scenario or given as --region; a cloud run without one does not start", async () => {
  const load = join(dir, "LOAD-region")
  expect(cli("init", load, "--app", "shop.example.com").code).toBe(0)
  const arazzo = join(load, "scenario.arazzo.yaml")
  // The starter does not choose a region for the user: the line is there, commented out, and check says so.
  const starter = await Bun.file(arazzo).text()
  expect(starter).toContain('  # region: "fra"')
  expect(cli("check", load).out).toContain("warnings: no region")
  const yaml = starter.replace('  # region: "fra"', '  region: "fra"')
  writeFileSync(arazzo, yaml)
  const withRegion = cli("check", load)
  expect(withRegion.out).toContain("region:       fra")
  expect(withRegion.out).not.toContain("no region")
  const digest = (out: string) => /digest:\s+(\S+)/u.exec(out)?.[1]

  // Another region is the same scenario: the digest stays.
  writeFileSync(arazzo, yaml.replace('region: "fra"', 'region: "sin"'))
  const moved = cli("check", load)
  expect(moved.out).toContain("region:       sin")
  expect(digest(moved.out)).toBe(digest(withRegion.out))

  // Without one the folder is still valid, check says what to add, and a cloud run refuses before the network.
  writeFileSync(arazzo, yaml.replace('  region: "fra"\n', ""))
  const without = cli("check", load)
  expect(without.code).toBe(0)
  expect(without.out).toContain("region:       not set")
  expect(without.out).toContain("warnings: no region: a cloud run needs to know where its load comes from")
  expect(digest(without.out)).toBe(digest(withRegion.out))
  const target = ["--target", "https://shop.example.com"]
  const refused = cli(
    "run",
    load,
    ...target,
    "--smoke",
    "--cloud",
    "--api-key",
    "cl_test",
    "--api-url",
    "http://127.0.0.1:9",
  )
  expect(refused.code).toBe(2)
  expect(refused.err).toContain("no region")
  const badFlag = cli(
    "run",
    load,
    ...target,
    "--smoke",
    "--cloud",
    "--region",
    "Frankfurt",
    "--api-key",
    "cl_test",
    "--api-url",
    "http://127.0.0.1:9",
  )
  expect(badFlag.code).toBe(2)
  expect(badFlag.err).toContain('Invalid value for flag --region: "Frankfurt". Expected: region is a three-letter code')
  // compile does not need a region.
  expect(cli("compile", load, ...target).code).toBe(0)

  // A malformed region in the document is a check error with a pointer.
  writeFileSync(arazzo, yaml.replace('region: "fra"', 'region: "eu-central"'))
  const malformed = cli("check", load)
  expect(malformed.code).not.toBe(0)
  expect(malformed.out + malformed.err).toContain("x-capacitylab-load/region")
}, 30_000) // spawns the CLI several times: slow on a busy machine

test("check warns about regions only for a closed model, not setup/teardown or search", async () => {
  const load = join(dir, "LOAD-REGION-WARNINGS")
  expect(cli("init", load, "--app", "shop.example.com").code).toBe(0)
  const arazzo = join(load, "scenario.arazzo.yaml")
  const starter = await Bun.file(arazzo).text()
  writeFileSync(
    arazzo,
    starter.replace("  # regions: { fra: 60, iad: 30, sin: 10 }", "  regions: { fra: 60, iad: 40 }"),
  )
  const open = cli("check", load)
  expect(open.code).toBe(0)
  expect(open.out).not.toContain("run with regions is refused")

  const setupDir = rolesFolder()
  try {
    const path = join(setupDir, "shop.arazzo.yaml")
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        "  model: {kind: open, nominalRate: 5}",
        "  model: {kind: open, nominalRate: 5}\n  regions: {fra: 60, iad: 40}",
      ),
    )
    const setup = cli("check", setupDir)
    expect(setup.code).toBe(0)
    expect(setup.out).not.toContain("setup or teardown")
    expect(setup.out).not.toContain("run with regions is refused")
  } finally {
    rmSync(setupDir, { recursive: true, force: true })
  }

  const roomsDir = roomsFolder((text) =>
    text.replace("  mix: {game: 1}", "  regions: {fra: 60, iad: 40}\n  mix: {game: 1}"),
  )
  try {
    const rooms = cli("check", roomsDir)
    expect(rooms.code).toBe(0)
    // Комната целиком на одной машине, строки машин не пересекаются (#470): правило то же, что у сервиса (#711).
    expect(rooms.out).not.toContain("run with regions is refused")
  } finally {
    rmSync(roomsDir, { recursive: true, force: true })
  }

  const closedDir = rolesFolder()
  try {
    const path = join(closedDir, "shop.arazzo.yaml")
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        "  model: {kind: open, nominalRate: 5}",
        "  model: {kind: closed, users: 10, maxRate: 4, think: 1s-3s}\n  regions: {fra: 60, iad: 40}",
      ),
    )
    const closed = cli("check", closedDir)
    expect(closed.code).toBe(0)
    expect(closed.out).toContain("warnings: a full cloud run with regions is refused: A closed model")
  } finally {
    rmSync(closedDir, { recursive: true, force: true })
  }
})

test("regions: several regions with weights instead of one, in the document or as --regions", async () => {
  const load = join(dir, "LOAD-regions")
  expect(cli("init", load, "--app", "shop.example.com").code).toBe(0)
  const arazzo = join(load, "scenario.arazzo.yaml")
  const starter = await Bun.file(arazzo).text()
  expect(starter).toContain("  # regions: { fra: 60, iad: 30, sin: 10 }")
  const digest = (out: string) => /digest:\s+(\S+)/u.exec(out)?.[1]
  const plain = digest(cli("check", load).out)

  // check shows each region's share of the plan and of the rate; the digest is the scenario's.
  const yaml = starter.replace("  # regions: { fra: 60, iad: 30, sin: 10 }", "  regions: { fra: 60, iad: 30, sin: 10 }")
  writeFileSync(arazzo, yaml)
  const checked = cli("check", load)
  expect(checked.code).toBe(0)
  expect(checked.out).toMatch(
    /regions:\s+fra 60% \([\d.]+ it\/s\), iad 30% \([\d.]+ it\/s\), sin 10% \([\d.]+ it\/s\)/u,
  )
  expect(checked.out).not.toContain("no region")
  expect(digest(checked.out)).toBe(plain)

  // Both at once, a share under 5%, a bad code and a bad weight are check errors.
  writeFileSync(arazzo, yaml.replace('  # region: "fra"', '  region: "fra"'))
  expect(cli("check", load).err + cli("check", load).out).toContain("both region and regions")
  for (const bad of ["{ fra: 99, iad: 1 }", "{ Frankfurt: 1 }", "{ fra: 0 }", "{ fra: 1.5, iad: 1 }", "[fra, iad]"]) {
    writeFileSync(arazzo, starter.replace("  # regions: { fra: 60, iad: 30, sin: 10 }", `  regions: ${bad}`))
    const refused = cli("check", load)
    expect(refused.code).not.toBe(0)
    expect(refused.err + refused.out).toContain("x-capacitylab-load/regions")
  }

  // The flag: cloud only, not together with --region, same rules as the document.
  writeFileSync(arazzo, starter)
  const target = ["--target", "https://shop.example.com"]
  const cloud = ["--smoke", "--cloud", "--api-key", "cl_test", "--api-url", "http://127.0.0.1:9"]
  expect(cli("run", load, ...target, ...cloud, "--region", "fra", "--regions", "fra:1,iad:1").err).toContain(
    "cannot be combined",
  )
  expect(cli("run", load, ...target, ...cloud, "--regions", "fra:60:1,iad:40").err).toContain("Expected: regions maps")
  const badFlag = cli("run", load, ...target, ...cloud, "--regions", "fra:60,iad")
  expect(badFlag.code).toBe(2)
  expect(badFlag.err).toContain(
    'Invalid value for flag --regions: "fra:60,iad". Expected: regions maps region codes to weights',
  )
}, 30_000) // spawns the CLI many times: slow on a busy CI runner

test("run goes only through the service: the Fly runner flags are gone, --cloud is accepted and not needed", () => {
  const load = join(dir, "LOAD-cloud-only")
  expect(cli("init", load, "--app", "shop.example.com").code).toBe(0)
  const target = ["--target", "https://shop.example.com"]
  for (const flag of [["--fly"], ["--fly-app", "x"], ["--fly-region", "fra"], ["--image", "example/generator"]]) {
    const refused = cli("run", load, ...target, "--smoke", ...flag)
    expect(refused.code).toBe(2)
    expect(refused.err).toContain(`Unrecognized flag: ${flag[0]}`)
  }
  // Without --cloud the run is a cloud run all the same: it stops at the missing region, not at docker.
  const plain = cli("run", load, ...target, "--smoke")
  expect(plain.code).toBe(2)
  expect(plain.err).toContain("no region")
})

test("flags: an unknown flag or a typo is refused, --name=value works, a bare --gate-errors number is a percent", () => {
  const load = join(dir, "LOAD-flags")
  expect(cli("init", load, "--app", "shop.example.com").code).toBe(0)
  const typo = cli("run", load, "--target", "https://shop.example.com", "--duraton", "2m")
  expect(typo.code).toBe(2)
  expect(typo.err).toContain("Unrecognized flag: --duraton in command capacitylab-load run")
  expect(typo.err).toContain("--duration")
  // --rps=50 no longer swallows the next flag: the run reaches the region check like the spaced form.
  const eq = cli("run", load, "--target=https://shop.example.com", "--rps=50", "--duration", "30s")
  expect(eq.code).toBe(2)
  expect(eq.err).toContain("no region")
  const switchValue = cli("run", load, "--target", "https://shop.example.com", "--smoke=maybe")
  expect(switchValue.code).toBe(2)
  expect(switchValue.err).toContain('Invalid value for flag --smoke: "maybe"')
  // --gate without --cloud is accepted (every run is a cloud run).
  const gate = cli("run", load, "--target", "https://shop.example.com", "--smoke", "--gate-errors", "1%")
  expect(gate.err).not.toContain("work only with run")
  // A bare 1 could mean 1 % or 100 %: refused instead of guessed.
  expect(cli("run", load, "--target", "https://shop.example.com", "--smoke", "--gate-errors", "1").err).toContain(
    "write it with %",
  )
  // An empty rate is not 0.
  expect(cli("run", load, "--target", "https://shop.example.com", "--stages", ":30s,10:30s").err).toContain(
    "Invalid stage RPS",
  )
  // Seven CLI processes: under a loaded CI runner they need more than bun's default 5 s.
}, 30_000)
