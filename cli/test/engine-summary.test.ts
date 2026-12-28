// Сводка движка на Go (generator/engine/internal/summary): образец, который пишет Go-тест, проходит настоящую
// схему summary/2 и предел размера, и по нему строится отчёт.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Schema } from "effect"
import { Summary, SUMMARY_MAX_BYTES } from "../../shared/analysis/summary.js"
import type { CloudRunState } from "../cloud-runner.js"
import { renderRunHtmlReport } from "../report.js"

const raw = readFileSync(
  new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url),
  "utf8",
)

test("сводка движка проходит схему summary/2 и предел размера", () => {
  const json: unknown = JSON.parse(raw)
  expect(new TextEncoder().encode(JSON.stringify(json)).length).toBeLessThanOrEqual(SUMMARY_MAX_BYTES)
  const summary = Schema.decodeUnknownSync(Summary)(json)
  expect(summary.precision).toBe("exact")
  expect(summary.stages?.length).toBe(3)
  expect(summary.slo_stop?.stage_id).toBe("s3")
  expect(summary.exemplars?.some((e) => e.kind === "error")).toBe(true)
  expect(summary.generator?.invalid_seconds).toBe(1)
  expect(summary.capabilities_used).toEqual(["arrivals.open", "stopConditions"])
  expect(summary.workflows?.map((w) => ({ workflow: w.workflow, iterations: w.iterations }))).toEqual([
    { workflow: "checkout", iterations: summary.business_operations ?? -1 },
  ])
  expect(summary.workflows?.[0]?.duration_ms.p95).toBeGreaterThan(summary.latency_ms.p95)
})

test("по сводке движка строится отчёт", () => {
  const summary = Schema.decodeUnknownSync(Summary)(JSON.parse(raw))
  const run: CloudRunState = {
    id: "eeeeeeee-1111-2222-3333-444444444444",
    status: "done",
    price: 0,
    error: null,
    status_url: "https://api.test/runs/e",
    report_url: null,
    summary,
  }
  const html = renderRunHtmlReport(run)
  expect(html).toContain("<html")
  expect(html).toContain("login")
  // Отчёт — на дизайн-системе кабинета: public/ui.css встроен в файл, отчёт внутри <main>.
  expect(html).toContain("--primary: #c5f74a")
  expect(html).toContain("<main>")
})
