// 3.53 report.console-final: one print of a finished run for every CLI, in three sizes.
import { afterAll, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CloudRunState } from "../cloud-runner.js"
import { type PrintOptions, printCloudRun, printResult } from "../commands/print.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-summary-mode-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const sample = JSON.parse(
  readFileSync(
    new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url).pathname,
    "utf8",
  ),
)
const step = (index: number) => ({
  operation: `step${index}`,
  method: "GET",
  path: `/${index}`,
  requests: 1000,
  latency_ms: { med: 5, p95: 10 + index, p99: 20 + index },
  timing_ms: { wait: { med: 4, p95: 8 }, receive: { med: 1, p95: 2 } },
})
const run = (summary: Record<string, unknown>, url = ""): CloudRunState =>
  ({
    id: "run_1",
    status: "done",
    price: 5,
    refunded: 1,
    tags: [],
    summary: { ...sample, ...summary },
    error: null,
    status_url: url,
    report_url: "https://capacitylab.dev/reports/run_1",
    target: {
      stop_conditions: {
        windowSeconds: 10,
        conditions: [
          { label: "fast", bounds: [{ metric: "latency", percentile: 95, maxMs: 1 }] },
          { label: "slow", bounds: [{ metric: "latency", percentile: 95, maxMs: 60_000 }] },
        ],
      },
    },
  }) as unknown as CloudRunState

function printed(print: () => void): string[] {
  const lines: string[] = []
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")))
  try {
    print()
  } finally {
    log.mockRestore()
  }
  return lines
}
const cloud = (summary: Record<string, unknown>, options?: PrintOptions) =>
  printed(() => printCloudRun(run(summary), options))

test("the blocks keep their order: verdict, limits, stages, steps, link", () => {
  const text = cloud({ operations: [step(1), step(2)] }).join("\n")
  const places = [
    "Verdict: FAIL",
    "Limits (set, got, outcome):",
    "  p95 <= 1 ms: ",
    "  p95 <= 60000 ms: ",
    "Steps:",
    "step step1",
    "Report: ",
  ].map((part) => text.indexOf(part))
  expect(places).not.toContain(-1)
  expect(places).toEqual(places.toSorted((a, b) => a - b))
  expect(text).toMatch(/step step2 +1000 +\S+ +/u)
  expect(text).not.toContain("Phases")
})

test("200 steps: the 20 slowest and the number of the others; full has them all and the phases", () => {
  const operations = Array.from({ length: 200 }, (_, index) => step(index))
  const compact = cloud({ operations })
  const rows = compact.filter((line) => /^ {2}step step\d+/u.test(line))
  expect(rows).toHaveLength(20)
  expect(rows[0]).toContain("step199")
  expect(compact).toContain("  180 more: --summary-mode full")
  const full = cloud({ operations }, { mode: "full" }).join("\n")
  expect(full).toContain("step step0 ")
  expect(full).toContain("Phases of a request (p50 / p95):")
  expect(full).not.toContain("more:")
})

test("off leaves the verdict and the link; few answers are words", () => {
  expect(cloud({}, { mode: "off" })).toEqual(["Verdict: FAIL", "Report: https://capacitylab.dev/reports/run_1"])
  const few = cloud({ operations: [{ ...step(1), requests: 20 }] }).join("\n")
  expect(few).toContain("too few answers (needs 73)")
})

test("both CLIs print one summary the same way", () => {
  const own = printed(() => printResult(run({})))
  expect(cloud({}).slice(0, own.length)).toEqual(own)
})

test("--summary has the same bytes in the three modes", async () => {
  const server = Bun.serve({ port: 0, fetch: (request) => Response.json(run({}, request.url)) })
  try {
    const files = await Promise.all(
      ["compact", "full", "off"].map(async (mode) => {
        const file = join(dir, `${mode}.json`)
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, "../cli.ts"),
            ...["status", "run_1", "--wait", "--summary", file, "--summary-mode", mode],
          ],
          {
            stdout: "pipe",
            stderr: "pipe",
            env: {
              ...process.env,
              CAPACITYLAB_API_URL: `http://localhost:${server.port}`,
              CAPACITYLAB_KEY: "cl_test_run_main_key",
            },
          },
        )
        expect([mode, await child.exited]).toEqual([mode, 0])
        const out = await new Response(child.stdout).text()
        expect(out.includes("Steps")).toBe(mode !== "off")
        expect(out).not.toContain("\u001b")
        return readFileSync(file, "utf8")
      }),
    )
    expect(new Set(files).size).toBe(1)
  } finally {
    server.stop(true)
  }
}, 60_000)
