// Сведение машин на настоящих сводках движка: их пишет generator/engine/internal/runner/parts_synctest_test.go —
// один план целиком и он же двумя частями с долями 1:3 против одной и той же цели.
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Summary as SummarySchema } from "../shared/analysis/summary"
import { mergeSummaries } from "../src/merge"
import type { Summary } from "../src/schema"
import fixture from "./fixtures/engine-parts.json"

const decode = Schema.decodeUnknownSync(SummarySchema)
const cases = fixture.map((row) => ({
  name: row.name,
  whole: decode(row.whole),
  parts: row.parts.map((p) => decode(p)),
}))
const merged = (parts: ReadonlyArray<Summary>) =>
  mergeSummaries(parts.map((summary, i) => ({ region: ["fra", "iad"][i]!, weight: [1, 3][i]!, summary })))!

/** Своё у каждой машины: процесс, примеры, таблицы регионов и машин; возможности плана — отдельный тест. */
const OWN = new Set(["generator", "exemplars", "regions", "parts", "capabilities_used"])
/** Гистограммы у этих полей движок не шлёт: сведение берёт худшую машину и не может показать лучше, чем было. */
const WORST = new Set([
  "dispatch_delay_p99_ms",
  "slot_wait_p99_ms",
  "lateness_ms",
  "connect_ms",
  "session_ms",
  "itl_ms",
  "op_p95_ms",
  "reply_p95_ms",
  "move_p95_ms",
  "background.latency_ms",
  "stream.duration_ms",
])

/** Ширина корзины гистограммы, рядом с которой лежат перцентили: точнее сумма гистограмм их не знает. */
const bucketOf = (row: Record<string, unknown>, key: string): number => {
  const name =
    key.endsWith("_ms") && !["med_ms", "p99_ms"].includes(key) ? key.replace(/_ms$/, "_hist") : "latency_hist"
  const hist = row[name] as { scale: number } | undefined
  return hist === undefined ? 0 : 2 ** (2 ** -hist.scale) - 1
}

/** Пути, где сведённое расходится с целым больше, чем на округление. */
function differences(whole: unknown, sum: unknown, path: ReadonlyArray<string> = [], bucket = 0): string[] {
  const key = path.at(-1) ?? ""
  if (OWN.has(key)) return []
  const at = path.join(".")
  // Последняя неполная секунда: самоконтроля в ней может не быть, а среднее in_flight каждая машина берёт за свой остаток.
  if (key === "invalid_seconds" && (whole ?? 0) === (sum ?? 0)) return []
  if (key === "in_flight_avg") return Math.abs(Number(sum) - Number(whole)) < 0.5 ? [] : [`${at}: ${sum} ≠ ${whole}`]
  if (typeof whole === "number" && typeof sum === "number") {
    // Мгновенный замер: сумма пиков двух машин не меньше пика вместе.
    if (key === "in_flight") return sum >= whole - 1 ? [] : [`${at}: ${sum} < ${whole}`]
    const worst = path.some((k, i) => WORST.has(k) || WORST.has(`${path[i - 1]}.${k}`))
    if (worst) return sum >= whole * 0.98 - 0.5 ? [] : [`${at}: ${sum} < ${whole}`]
    return Math.abs(sum - whole) <= Math.max(0.011, Math.abs(whole) * Math.max(0.002, bucket))
      ? []
      : [`${at}: ${sum} ≠ ${whole}`]
  }
  if (Array.isArray(whole) && Array.isArray(sum)) {
    if (whole.length !== sum.length) return [`${at}: length ${sum.length} ≠ ${whole.length}`]
    // Номер строки в путь не идёт: `background.latency_ms` — про любую строку.
    return whole.flatMap((item, i) => differences(item, sum[i], path, bucket))
  }
  if (typeof whole === "object" && whole !== null && typeof sum === "object" && sum !== null) {
    const [a, b] = [whole as Record<string, unknown>, sum as Record<string, unknown>]
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) =>
      differences(a[k], b[k], [...path, k], k.endsWith("_ms") ? bucketOf(a, k) : bucket),
    )
  }
  return whole === sum ? [] : [`${at}: ${JSON.stringify(sum)} ≠ ${JSON.stringify(whole)}`]
}

describe("сведение настоящих сводок движка", () => {
  it("частота ступени — всего плана, а не доля первой машины", () => {
    const { whole, parts } = cases.find((c) => c.name === "http")!
    expect(whole.stages!.map((s) => [s.start_rps, s.target_rps])).toEqual([
      [5, 20],
      [20, 20],
    ])
    expect(merged(parts).stages!.map((s) => [s.start_rps, s.target_rps, s.planned])).toEqual([
      [5, 20, 250],
      [20, 20, 400],
    ])
  })

  it("возможности плана (capabilities_used) остаются", () => {
    for (const { whole, parts } of cases)
      expect(merged(parts).capabilities_used).toEqual([...whole.capabilities_used!, "executionSegment"].sort())
  })

  it("блок part — своё у части: в общую сводку он не идёт", () => {
    const { parts } = cases.find((c) => c.name === "http")!
    const marked = parts.map((summary, i) => ({
      ...summary,
      part: { segment: ["0:1/4", "1/4:1"][i]!, sequence: "0,1/4,1", plan_digest: "sha256:d", run_id: "r" },
    }))
    const decoded = marked.map((row) => Schema.decodeUnknownSync(SummarySchema, { onExcessProperty: "error" })(row))
    expect(merged(decoded)).toEqual(merged(parts))
  })

  for (const { name, whole, parts } of cases)
    it(`две части вместе — это целый прогон: ${name}`, () => {
      const sum = merged(parts)
      expect(differences(whole, sum)).toEqual([])
      expect(Schema.decodeUnknownSync(SummarySchema, { onExcessProperty: "error" })(sum)).toEqual(sum)
    })
})
