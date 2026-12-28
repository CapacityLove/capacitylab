import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { BunServices } from "@effect/platform-bun"
import { histogramOf } from "../../shared/analysis/histogram.js"
import { readPercentile } from "../../shared/analysis/percentiles.js"
import type { Summary } from "../../shared/analysis/summary.js"
import { runTables } from "../../shared/analysis/tables.js"
import type { VerdictFile } from "../../shared/analysis/verdict-file.js"
import { zipOf } from "../../shared/analysis/zip.js"
import { writeTables } from "../result-file.js"

// 3.37: the tables read back by the csv and zipfile modules of Python.
const times = { avg: 10, min: 1, med: 8.5, p90: 15, p95: 20.25, p99: 30, max: 40 }
const summary: Summary = {
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 300,
  failed_rate: 0.01,
  rps_actual: 30,
  duration_s: 10,
  latency_ms: times,
  statuses: { "200": 297, "500": 3 },
  unsent_dispatch: 0,
  unsent_slot: 0,
  operations: [
    { operation: "=cmd|'/c calc'!A1", method: "GET", path: "/a", requests: 200, latency_ms: times },
    { operation: 'оплата, "быстрая"', method: "POST", path: "/b", requests: 100, latency_ms: times, bytes_in: 5 },
  ],
  failures: [
    { operation: 'оплата, "быстрая"', method: "POST", path: "/b", requests: 100, failed: 3, reasons: { "500": 3 } },
  ],
  timeline: [{ t_s: 2, seconds: 1, sent: 300, failed: 3, rps: 300, med_ms: 8, p99_ms: 30, in_flight: 4 }],
}
const verdict: VerdictFile = {
  schema: "capacitylab.verdict/1",
  outcome: "pass",
  exit_code: 0,
  reason: "passed",
  conditions: [],
  gate: [{ rule: "delivered", limit: 0.95, value: 1, outcome: "pass" }],
}
const python = (script: string, stdin: Uint8Array): unknown => {
  const child = Bun.spawnSync(["python3", "-c", script], { stdin })
  expect(child.stderr.toString()).toBe("")
  return JSON.parse(child.stdout.toString())
}
const rowsOf = (text: string) =>
  python(
    "import sys,csv,json,io;print(json.dumps(list(csv.DictReader(io.StringIO(sys.stdin.buffer.read().decode('utf-8-sig'),newline='')))))",
    Buffer.from(text),
  ) as Array<Record<string, string>>

test("numbers, notes, names and the sums of the summary", () => {
  const { files, missing } = runTables(summary, verdict, { startedAt: Date.UTC(2026, 0, 2, 3, 4, 5) })
  expect(files.map((file) => file.name)).toEqual(["steps.csv", "errors.csv", "timeline.csv", "verdict.csv"])
  expect(missing).toEqual(["no stages.csv: the summary has none"])
  const table = (name: string) => files.find((file) => file.name === `${name}.csv`)!.text
  expect(table("steps")).toStartWith(
    "\uFEFFstep,method,path,requests,failed,p50_ms,p50_note,p95_ms,p95_note,p99_ms,p99_note",
  )
  expect(table("steps").match(/[^\r]\n/g)).toBeNull()
  const steps = rowsOf(table("steps"))
  expect(steps.map((row) => row["step"])).toEqual(["'=cmd|'/c calc'!A1", 'оплата, "быстрая"'])
  expect(steps[1]).toMatchObject({
    failed: "3",
    p95_ms: "20.25",
    p95_note: "",
    p99_ms: "",
    p99_note: "too few answers (needs 381)",
    body_in_bytes: "5",
  })
  expect(steps.reduce((sum, row) => sum + Number(row["requests"]), 0)).toBe(summary.requests)
  expect(rowsOf(table("errors"))[0]).toMatchObject({ reason: "500", errors: "3" })
  expect(rowsOf(table("timeline"))[0]).toMatchObject({ time_s: "2", time_utc: "2026-01-02T03:04:07.000Z" })
  expect(rowsOf(table("verdict"))[0]).toMatchObject({ source: "gate", name: "delivered", outcome: "pass" })
})

test("labels and own metrics: numbers stay numbers in pandas, sums equal the summary", () => {
  const totals = { p50_ms: 8.5, p95_ms: 20.25, p99_ms: 30, max_ms: 40 }
  const run: Summary = {
    ...summary,
    labels: [
      {
        of: "buy",
        kind: "step",
        names: ["region", "plan"],
        limit: 2,
        rows: [{ v: ["=eu", "про"], requests: 150, failed: 3, ...totals }],
        other: { requests: 50, failed: 0, ...totals },
      },
      {
        of: "price",
        kind: "metric",
        names: ["plan"],
        limit: 2,
        rows: [{ v: ["про"], requests: 7, failed: 0, ...totals, value: { count: 7, sum: 70.5, p95: 12 } }],
      },
    ],
    custom: [
      {
        name: "price",
        kind: "histogram",
        unit: "rub",
        value: { count: 9, sum: 90.5, p95: 12 },
        stages: [{ stage: "s1", value: { count: 4 } }],
      },
    ],
  }
  const { files } = runTables(run, verdict)
  const text = (name: string) => files.find((file) => file.name === `${name}.csv`)!.text
  const labels = rowsOf(text("labels"))
  expect(labels.map((row) => [row["name"], row["label_region"], row["label_plan"], row["folded"]])).toEqual([
    ["buy", "'=eu", "про", ""],
    ["buy", "", "", "other"],
    ["price", "", "про", ""],
  ])
  expect(labels.map((row) => row["requests"])).toEqual(["150", "50", ""])
  expect(labels[2]).toMatchObject({ records: "7", sum: "70.5", p95_ms: "" })
  expect(rowsOf(text("custom")).map((row) => [row["stage"], row["records"], row["unit"]])).toEqual([
    ["", "9", "rub"],
    ["s1", "4", "rub"],
  ])
  const pandas = (name: string, script: string) =>
    python(
      `import sys,io,json,pandas;t=pandas.read_csv(io.BytesIO(sys.stdin.buffer.read()));print(json.dumps(${script}))`,
      Buffer.from(text(name)),
    )
  if (Bun.spawnSync(["python3", "-c", "import pandas"]).exitCode !== 0) return
  expect(pandas("labels", "[float(t.requests.sum()),t.p95_ms.dtype.kind,t.columns[0]]")).toEqual([200, "f", "kind"])
  expect(pandas("custom", "[t.records.dtype.kind,t.p95.dtype.kind]")).toEqual(["i", "f"])
  expect(pandas("steps", "[int(t.requests.sum()),t.requests.dtype.kind,t.p95_ms.dtype.kind,t.columns[0]]")).toEqual([
    300,
    "i",
    "f",
    "step",
  ])
  expect(pandas("timeline", "[int(t.requests.sum()),t.requests_per_s.dtype.kind]")).toEqual([300, "i"])
})

test("a percentile the summary has no number for comes from its histogram", () => {
  const hist = histogramOf(
    Array.from({ length: 10_000 }, (_, i) => [(i + 1) * 100, 1] as const),
    7,
  )
  const tail = readPercentile({ ready: {}, hist, answers: 10_000 }, { q: 0.999, name: "p99.9" })
  expect(tail.kind === "value" && Math.abs(tail.ms / 999 - 1)).toBeLessThan(0.006)
  expect(readPercentile({ ready: {}, hist, answers: 1000 }, { q: 0.999, name: "p99.9" })).toEqual({
    kind: "too_few",
    needed: 3838,
  })
  expect(readPercentile({ ready: {}, hist, answers: 10_000 }, { q: 1, name: "max" })).toEqual({ kind: "missing" })
})

test("the zip opens and keeps names and bytes", () => {
  const files = [
    { name: "a.csv", text: "\uFEFFшаг\r\n1\r\n" },
    { name: "b.csv", text: "x".repeat(70_000) },
  ]
  expect(
    python(
      "import sys,io,json,zipfile;z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));assert z.testzip() is None;print(json.dumps([[n,z.read(n).decode()] for n in z.namelist()]))",
      zipOf(files),
    ),
  ).toEqual(files.map((file) => [file.name, file.text]))
})

test("the folder is made, our old files go, others stay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-csv-"))
  try {
    const folder = join(dir, "deep", "tables")
    const write = () =>
      Effect.runPromise(writeTables(folder, runTables(summary, verdict)).pipe(Effect.provide(BunServices.layer)))
    await write()
    writeFileSync(join(folder, "stages.csv"), "old")
    writeFileSync(join(folder, "mine.csv"), "mine")
    await write()
    expect(readdirSync(folder).toSorted()).toEqual([
      "errors.csv",
      "mine.csv",
      "steps.csv",
      "timeline.csv",
      "verdict.csv",
    ])
    expect(readFileSync(join(folder, "mine.csv"), "utf8")).toBe("mine")
    expect(existsSync(join(folder, "stages.csv"))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
