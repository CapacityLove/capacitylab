// 8.19 output.jtl-export: файл сырых запросов строками CSV JMeter 5.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync, zstdCompressSync } from "node:zlib"
import { JTL_HEADER, samplesToJtl } from "../jtl.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-jtl-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const fields = [
  "t",
  "workflow",
  "step",
  "status",
  "reason",
  "ms",
  "connect_ms",
  "ttfb_ms",
  "body_in",
  "in_flight",
  "role",
]
const head = (own = fields) => JSON.stringify({ schema: "capacitylab.samples/1", run_id: "r", fields: own })
const ok = {
  t: "2026-12-24T10:00:00.123Z",
  workflow: "shop",
  step: 'say "hi", all',
  status: 201,
  ms: 41.7,
  connect_ms: 3,
  ttfb_ms: 39.1,
  body_in: 512,
  in_flight: 37,
} // prettier-ignore
const failed = { t: "2026-12-24T10:00:01.000Z", workflow: "shop", step: "pay", reason: "timeout", ms: 1000 }
const end = JSON.stringify({ end: true, written: 2 })
const rows = [
  '1798106400123,42,"say ""hi"", all",201,,shop,,true,,512,0,37,37,,39,,3',
  "1798106401000,1000,pay,,,shop,,false,timeout,0,0,0,0,,0,,0",
]

test("JSON lines in parts: what is absent stays empty, or 0 where JMeter needs a number, setup is left out", async () => {
  const from = join(dir, "a.jsonl.gz")
  writeFileSync(
    from,
    gzipSync([head(), JSON.stringify(ok), JSON.stringify({ ...ok, role: "setup" }), end, ""].join("\n")),
  )
  writeFileSync(join(dir, "a.0002.jsonl.gz"), gzipSync([head(), JSON.stringify(failed), ""].join("\n")))
  const to = join(dir, "a.jtl")
  expect(await samplesToJtl(from, to)).toEqual({ rows: 2, outside: 1, parts: 2 })
  expect(readFileSync(to, "utf8")).toBe([JTL_HEADER, ...rows, ""].join("\n"))
  expect(samplesToJtl(from, to)).rejects.toThrow("EEXIST")
})

test("CSV gives the same rows", async () => {
  const cell = (value: unknown) =>
    value === undefined ? "" : /[",]/u.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value)
  const line = (row: object) => fields.map((name) => cell(Reflect.get(row, name))).join(",")
  const from = join(dir, "b.csv.zst")
  writeFileSync(
    from,
    zstdCompressSync([`# ${head()}`, fields.join(","), line(ok), line(failed), `# ${end}`, ""].join("\n")),
  )
  const to = join(dir, "b.jtl")
  await samplesToJtl(from, to)
  expect(readFileSync(to, "utf8")).toBe([JTL_HEADER, ...rows, ""].join("\n"))
})

test("a file of several zstd frames, and a value with U+2028, lose no row", async () => {
  const from = join(dir, "e.jsonl.zst")
  const odd = { ...failed, step: "pay\u2028now" }
  const frames = [head(), JSON.stringify(ok), JSON.stringify(odd), end].map((line) => zstdCompressSync(`${line}\n`))
  writeFileSync(from, Buffer.concat(frames))
  const to = join(dir, "e.jtl")
  expect(await samplesToJtl(from, to)).toEqual({ rows: 2, outside: 0, parts: 1 })
  expect(readFileSync(to, "utf8")).toBe([JTL_HEADER, rows[0], rows[1]!.replace("pay", "pay\u2028now"), ""].join("\n"))
})

test("another file and one without the needed fields are refused", async () => {
  const from = join(dir, "c.jsonl")
  writeFileSync(from, '{"a":1}\n')
  expect(samplesToJtl(from, join(dir, "c.jtl"))).rejects.toThrow("not a file of raw requests")
  writeFileSync(from, `${head(["t", "ms"])}\n`)
  expect(samplesToJtl(from, join(dir, "d.jtl"))).rejects.toThrow("without step")
})
