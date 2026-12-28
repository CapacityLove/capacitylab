// Именованные проверки в сводке: склейка частей и слова отчёта.
import { expect, test } from "vitest"
import { checkLinesOf, detailText, failedCheckLines, failureExamplesOf, renderChecks } from "../shared/analysis/checks"
import { Summary } from "../shared/analysis/summary"
import { mergeSummaries } from "../src/merge"

const latency = { avg: 1, min: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 }
const part = (failed: number, blamed: number): Summary =>
  ({
    schema: "capacitylab.summary/2",
    precision: "exact",
    requests: 500,
    failed_rate: failed / 500,
    rps_actual: 10,
    duration_s: 50,
    latency_ms: latency,
    statuses: { "200": 500 },
    operations: [
      {
        operation: "open",
        method: "GET",
        path: "/",
        requests: 500,
        latency_ms: latency,
        checks: [
          { name: "a|b", passed: 500 - failed, failed, blamed },
          { name: "soft", severity: "warn", passed: 0, failed: 500 },
        ],
      },
    ],
    timeline: [
      {
        t_s: 0,
        seconds: 1,
        sent: 500,
        failed,
        rps: 500,
        med_ms: 1,
        p99_ms: 1,
        in_flight: 1,
        tx: [],
        op_sent: [],
        op_failed: [],
        op_p95_ms: [],
        check_failed: [failed],
      },
    ],
    timeline_series: { workflows: [], operations: [], checks: [{ operation: "open", name: `c${failed}` }] },
  }) as unknown as Summary

test("проверки частей складываются по паре операция и имя", () => {
  const merged = mergeSummaries([
    { region: "a", weight: 1, summary: part(40, 40) },
    { region: "b", weight: 1, summary: part(60, 50) },
  ])!
  expect(merged.operations![0]!.checks).toEqual([
    { name: "a|b", passed: 900, failed: 100, blamed: 90 },
    { name: "soft", severity: "warn", passed: 0, failed: 1000 },
  ])
  expect(merged.timeline![0]!.check_failed).toEqual([40, 60])
  expect(merged.timeline_series!.checks!.length).toBe(2)
  expect(checkLinesOf(merged)[0]!.name).toBe("soft")
  expect(failedCheckLines(merged, (text) => text)[1]).toBe(
    "- `a|b` (open): 100 failed, 900 passed — caused 90 failed requests",
  )
  expect(renderChecks(merged, String)).toContain("<td>100</td>")
})

test("пример провала называет ожидаемое и полученное", () => {
  const detail = {
    name: "price",
    selector: "/items/0/price",
    condition: "==",
    expected: "990",
    actual: '"990"',
    actual_type: "string",
    why: "not_equal",
  } as const
  expect(detailText(detail)).toBe('price — /items/0/price == 990; got "990" (string)')
  expect(detailText({ name: "output:id", condition: "exists", why: "unparsable", near: "<html>" })).toBe(
    "output:id; the body is not JSON; near: <html>",
  )
  expect(detailText({ name: "output:id", condition: "exists", why: "xml_broken", near: "<a>" })).toBe(
    "output:id; the body is not well-formed XML; near: <a>",
  )
  const example = (at_s: number) => ({ operation: "open", trace_id: `${at_s}`, at_s, check: detail })
  const summary = { exemplars: [example(2), example(1)] } as unknown as Pick<Summary, "exemplars">
  expect(failureExamplesOf(summary, 5).map(({ trace_id }) => trace_id)).toEqual(["1"])
})
