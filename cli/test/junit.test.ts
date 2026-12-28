import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { VerdictCondition, VerdictFile } from "../../shared/analysis/verdict-file.js"
import { junitXml } from "../junit.js"

// 3.36: JUnit of a verdict, read back by a strict parser (expat).
const condition = (extra: Partial<VerdictCondition>): VerdictCondition => ({
  name: "checkout p95",
  source: "stop",
  metric: "latency",
  stat: "p95",
  op: "le",
  limit: 800,
  unit: "ms",
  stage: "hold",
  value: 912.4,
  good: 9120,
  n: 10_000,
  target: 0.95,
  outcome: "fail",
  level: "fail",
  reason: "p95 912.4 ms > 800 ms",
  ...extra,
})
const verdict = (extra: Partial<VerdictFile>): VerdictFile => ({
  schema: "capacitylab.verdict/1",
  outcome: "fail",
  exit_code: 3,
  reason: "gate_failed",
  conditions: [],
  gate: [],
  ...extra,
})
type Case = { name: string; classname: string; time?: string; marks: Array<[string, string]> }
const parsed = (xml: string) => {
  const child = Bun.spawnSync(
    [
      "python3",
      "-c",
      `import sys, json, xml.etree.ElementTree as E
r = E.fromstring(sys.stdin.buffer.read())
for s in r:
  n = lambda t: str(sum(c.find(t) is not None for c in s))
  assert (s.get("tests"), s.get("failures"), s.get("errors"), s.get("skipped")) == (str(len(s)), n("failure"), n("error"), n("skipped"))
assert r.get("tests") == str(len(r.findall("*/testcase"))) and r.get("failures") == str(len(r.findall("*/*/failure"))) and r.get("errors") == str(len(r.findall("*/*/error")))
print(json.dumps({s.get("name"): [dict(c.attrib, marks=[[m.tag, m.text] for m in c]) for c in s] for s in r}))`,
    ],
    { stdin: Buffer.from(xml) },
  )
  expect(child.stderr.toString()).toBe("")
  return JSON.parse(child.stdout.toString()) as Record<string, Case[]>
}

test("each outcome has its mark and the numbers match", () => {
  const xml = junitXml(
    verdict({
      conditions: [
        condition({}),
        condition({ outcome: "pass", scope: { operations: ["buy"] } }),
        condition({ outcome: "too_few", reason: "too few answers: 31, needs 73" }),
        condition({ level: "warn" }),
      ],
      gate: [{ rule: "errors", limit: 0.01, value: 0.02, outcome: "fail" }],
    }),
    new Map([["hold", 60]]),
  )
  const suites = parsed(xml)
  expect(Object.keys(suites)).toEqual(["stop", "gate"])
  expect(suites["stop"]).toEqual([
    {
      name: "checkout p95: p95 <= 800 ms",
      classname: "LOAD.hold",
      time: "60",
      marks: [["failure", "p95 912.4 ms > 800 ms (10000 answers)"]],
    },
    { name: "checkout p95 (buy): p95 <= 800 ms", classname: "LOAD.hold", time: "60", marks: [] },
    expect.objectContaining({ marks: [["skipped", "too few answers: 31, needs 73 (10000 answers)"]] }),
    expect.objectContaining({ marks: [["skipped", "warning: p95 912.4 ms > 800 ms (10000 answers)"]] }),
  ])
  expect(suites["gate"]![0]!.marks).toEqual([["failure", "errors: 0.02, limit 0.01"]])
})

test("a run that measured nothing is an error beside its skipped cases", () => {
  const lost = verdict({
    outcome: "not_delivered",
    reason: "generator_failed",
    exit_code: 7,
    conditions: [condition({ outcome: "not_delivered" })],
  })
  expect(parsed(junitXml(lost))).toMatchObject({ run: [{ marks: [["error", "generator_failed"]] }], stop: [{}] })
  const refused = verdict({ outcome: "not_run", reason: "refused", exit_code: 8, message: "no credits" })
  expect(parsed(junitXml(refused))).toEqual({
    run: [{ name: "run", classname: "LOAD.run", marks: [["error", "refused: no credits"]] }],
  })
  expect(parsed(junitXml(verdict({ outcome: "pass", reason: "passed", exit_code: 0 })))).toEqual({
    run: [{ name: "run finished", classname: "LOAD.run", marks: [] }],
  })
})

test("any name and a long text are valid XML", () => {
  const name = 'a <b> & "c"\u0001\n\uD800 \uFFFF русский 🚀'
  const suites = parsed(junitXml(verdict({ conditions: [condition({ name, reason: "x".repeat(10_000) })] })))
  expect(suites["stop"]![0]!.name).toBe('a <b> & "c"\uFFFD\n\uFFFD \uFFFD русский 🚀: p95 <= 800 ms')
  expect(suites["stop"]![0]!.marks[0]![1]).toHaveLength(4096)
})

test("a refused LOAD/ leaves a file with an error, code 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-junit-"))
  try {
    const path = join(dir, "report.xml")
    const args = ["bun", join(import.meta.dir, "..", "cli.ts"), "run", join(dir, "none"), "--gate", "--junit", path]
    expect(Bun.spawnSync(args).exitCode).toBe(2)
    expect(existsSync(path)).toBe(true)
    expect(parsed(readFileSync(path, "utf8"))["run"]![0]!.marks[0]![1]).toStartWith("usage: ")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
