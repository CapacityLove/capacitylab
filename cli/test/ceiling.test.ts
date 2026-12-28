// `ceiling` офлайн-раннера: свой приёмник вторым процессом, план без чужих адресов, отказ движка словами.
import { expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { initLoadFolder } from "../init.js"
import { describeCeiling } from "../ceiling.js"

const result = {
  schema: "capacitylab.ceiling/1" as const,
  rps: 5000,
  iterations_per_s: 2500,
  limited_by: "cpu",
  cpu_us_per_request: 40,
  threads: 2,
  plan_iterations_per_s: 10,
}

const withEngine = (
  ceiling: string,
  check: (dir: string, run: (args: string[]) => ReturnType<typeof spawn>) => void,
) => {
  const dir = mkdtempSync(join(tmpdir(), "cl-ceiling-"))
  try {
    initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
    const engine = join(dir, "engine.mjs")
    writeFileSync(
      engine,
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (argv[0] === "sink") {
  writeFileSync(${JSON.stringify(join(dir, "sink.pid"))}, String(process.pid));
  console.log("sink: http://127.0.0.1:4567, threads 2");
  setInterval(() => {}, 1000);
} else {
  writeFileSync(${JSON.stringify(join(dir, "seen.json"))}, JSON.stringify({ argv, plan: JSON.parse(readFileSync(argv[argv.indexOf("--plan") + 1], "utf8")) }));
  ${ceiling}
}
`,
    )
    chmodSync(engine, 0o755)
    check(dir, (args) => spawn(dir, engine, args))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const spawn = (dir: string, engine: string, args: string[]) => {
  const res = Bun.spawnSync(["bun", new URL("../enterprise-cli.ts", import.meta.url).pathname, ...args], {
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "", CAPACITYLAB_ENGINE_BIN: engine },
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() }
}
const alive = (pid: number) => existsSync(`/proc/${pid}`)

test("ceiling: starts the engine's sink, measures against it and stops it", () => {
  withEngine(`console.log(${JSON.stringify(JSON.stringify(result))})`, (dir, run) => {
    const out = run(["ceiling", "LOAD", "--rps", "10", "--duration", "30s", "--threads", "2"])
    expect(out.stderr).toBe("")
    expect(out.code).toBe(0)
    expect(out.stdout).toContain("Upper bound on this machine: 5000 requests/s = 2500 iterations/s, limited by the CPU")
    const seen = JSON.parse(readFileSync(join(dir, "seen.json"), "utf8"))
    expect(seen.argv[seen.argv.indexOf("--target") + 1]).toBe("http://127.0.0.1:4567")
    expect(seen.argv.slice(-2)).toEqual(["--threads", "2"])
    expect(seen.plan.schema).toBe("capacitylab.load-plan/1")
    expect(alive(Number(readFileSync(join(dir, "sink.pid"), "utf8")))).toBe(false)
  })
})

test("ceiling: the engine's refusal reaches the person and the sink does not stay", () => {
  withEngine(`console.error("ceiling: the plan has no rate"); process.exit(2)`, (dir, run) => {
    const out = run(["ceiling", "LOAD", "--rps", "10", "--duration", "30s"])
    expect(out.code).not.toBe(0)
    expect(out.stderr).toContain("ceiling: the plan has no rate")
    expect(alive(Number(readFileSync(join(dir, "sink.pid"), "utf8")))).toBe(false)
  })
})

test("ceiling: a target that gave out is not called the limit of the generator", () => {
  expect(describeCeiling({ ...result, limited_by: "target" })).toContain("Not the limit of the generator")
  expect(describeCeiling({ ...result, rps: 0, limited_by: "in_flight" })).toContain("Not measured")
})
