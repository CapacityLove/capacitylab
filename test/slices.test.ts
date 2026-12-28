// Склейка строк с метками: общие примеры с движком (oracle/summary/slices.py репозитория движка — эталон).
import { describe, expect, it } from "vitest"
import type { LabelSet } from "../shared/analysis/summary"
import { mergeHops, mergeLabelSets, mergeServerTiming } from "../shared/analysis/slices"
import cases from "./fixtures/label-slices.json"

type Case = Readonly<{ name: string; parts: ReadonlyArray<{ labels: unknown }>; merged: unknown }>
const zero = { p50_ms: 0, p95_ms: 0, p99_ms: 0, max_ms: 0 }
/** У эталона перцентилей нет: они читаются из гистограмм. */
const filled = (raw: unknown): LabelSet => {
  const set = raw as LabelSet
  return {
    ...set,
    rows: set.rows.map((row) => ({ ...row, ...zero })),
    ...(set.other === undefined ? {} : { other: { ...set.other, ...zero } }),
  }
}

describe("склейка меток", () => {
  for (const { name, parts, merged } of cases as unknown as ReadonlyArray<Case>)
    it(name, () => {
      const sets = parts.map(({ labels }) => filled(labels))
      for (const order of [sets, sets.toReversed()]) expect(filled(mergeLabelSets(order))).toEqual(filled(merged))
      expect(filled(mergeLabelSets([mergeLabelSets(sets.slice(0, 1)), ...sets.slice(1)]))).toEqual(filled(merged))
    })

  it("без гистограммы у одной из частей — худший перцентиль и без гистограммы", () => {
    const row = { v: ["a"], requests: 1, failed: 0, p50_ms: 5, p95_ms: 5, p99_ms: 5, max_ms: 5 }
    const set = (p95_ms: number, hist: boolean): LabelSet => ({
      of: "x",
      kind: "step",
      names: ["t"],
      limit: 64,
      rows: [{ ...row, p95_ms, ...(hist ? { hist: { scale: 3, offset: 98, counts: [1] } } : {}) }],
    })
    const { rows } = mergeLabelSets([set(5, true), set(9, false)])
    expect(rows).toEqual([{ ...row, requests: 2, p95_ms: 9 }])
  })
})

describe("Server-Timing и переходы: предел строк", () => {
  const times = { med_ms: 1, p95_ms: 2, p99_ms: 3 }
  const names = Array.from({ length: 20 }, (_, i) => ({ step: "a", name: `m${i}`, n: 1, ...times }))
  it("из двадцати имён остаются одни и те же восемь в любом порядке", () => {
    const kept = mergeServerTiming(names)
    expect(kept.length).toBe(8)
    expect(mergeServerTiming(names.toReversed())).toEqual(kept)
    expect(mergeServerTiming([...kept, ...kept])[0]!.n).toBe(2)
  })
  it("лишние переходы вливаются в последнюю строку шага, запросы не теряются", () => {
    const rows = ["a", "b", "c", "d"].flatMap((step) =>
      Array.from({ length: 20 }, (_, i) => ({ step, hop: i + 1, requests: 2, statuses: { "302": 2 }, ...times })),
    )
    const kept = mergeHops(rows)
    expect(kept.length).toBe(64)
    expect(kept.reduce((sum, row) => sum + row.requests, 0)).toBe(160)
    expect(kept[15]).toEqual({ step: "a", hop: 16, requests: 10, statuses: { "302": 10 }, ...times })
  })
})
