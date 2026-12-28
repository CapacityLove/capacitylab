// 3.62 report.notes, report.run-list: what the commands send and how a note looks in the Markdown summary.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { noteHtml, noteMarkdown } from "../../shared/analysis/note.js"
import { parseOffset } from "../commands/note.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-note-"))
const seen: Array<{ method: string; url: string; body: string }> = []
const run = {
  id: "run_1",
  status: "done",
  price: 1,
  summary: null,
  error: null,
  status_url: "",
  report_url: null,
  outcome: "fail",
  load_started_at: "2026-12-20T02:00:00.000Z",
}
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url)
    seen.push({ method: request.method, url: url.pathname + url.search, body: await request.text() })
    if (request.method === "DELETE") return new Response(null, { status: 204 })
    if (url.pathname.endsWith("/marks"))
      return Response.json(
        { id: "mrk_1", at_ms: 390_000, text: "db", created_at: "2026-12-20T03:00:00Z" },
        { status: 201 },
      )
    if (url.pathname === "/runs") return Response.json({ runs: [{ ...run, name: "no cache" }], next_cursor: "1:run_1" })
    return Response.json({ ...run, name: "no cache" })
  },
})
afterAll(() => {
  void server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

const cli = async (...args: string[]) => {
  seen.length = 0
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../cli.ts"), ...args], {
    env: { ...process.env, CAPACITYLAB_API_URL: server.url.origin, CAPACITYLAB_KEY: "cl_test", HOME: dir },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { out, err, code }
}

test("a note file goes byte for byte", async () => {
  const text = 'he said "no"\r\n\n  <b>\t`x`\n'
  writeFileSync(join(dir, "why.md"), text)
  const { code, err } = await cli("note", "run_1", "--file", join(dir, "why.md"), "--name", "no cache")
  expect([err, code]).toEqual([err, 0])
  expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual(["PATCH /runs/run_1"])
  expect(JSON.parse(seen[0]!.body)).toEqual({ name: "no cache", note: text })
}, 30_000)

test("--at takes an offset or a time with a zone", async () => {
  expect(["+06:30", "+90:00", "+1:06:30", "+6:3", "06:30"].map(parseOffset)).toEqual([
    390_000,
    5_400_000,
    3_990_000,
    undefined,
    undefined,
  ])
  await cli("note", "run_1", "db", "--at", "+06:30")
  expect(JSON.parse(seen.at(-1)!.body)).toEqual({ at_ms: 390_000, text: "db" })
  await cli("note", "run_1", "db", "--at", "2026-12-20T05:06:30+03:00")
  expect(JSON.parse(seen.at(-1)!.body)).toEqual({ at_ms: 390_000, text: "db" })
  const early = await cli("note", "run_1", "db", "--at", "2026-12-20T01:00:00Z")
  expect([early.code, seen.length]).toEqual([2, 1])
}, 60_000)

test("runs sends its filters and prints the next page; runs delete deletes", async () => {
  const listed = await cli("runs", "--outcome", "fail", "--host", "shop.example.com", "--since", "7d", "--q", "cache")
  expect(listed.code).toBe(0)
  expect(listed.out).toContain('run_1  done fail  "no cache"')
  expect(listed.out).toContain("--cursor 1:run_1")
  const query = new URL(seen[0]!.url, server.url).searchParams
  expect(Math.abs(Date.now() - 7 * 86_400_000 - Date.parse(query.get("since")!))).toBeLessThan(60_000)
  expect([query.get("outcome"), query.get("host"), query.get("q")]).toEqual(["fail", "shop.example.com", "cache"])
  const gone = await cli("runs", "delete", "run_1")
  expect([gone.code, seen.map(({ method, url }) => `${method} ${url}`)]).toEqual([0, ["DELETE /runs/run_1"]])
}, 60_000)

test("a note is text in Markdown and HTML but for its small markup", () => {
  const note =
    "# Why\n1. `a<b`\n2. [log](https://ci.example.com/1)\n\n![x](https://evil.example.com/p.png) <script>alert(1)</script> [y](javascript:alert(1))\n```\n<i>\n```"
  const markdown = noteMarkdown(note)
  expect(markdown).toContain("#### Why")
  expect(markdown).toContain("1. `a<b`\n2. [log](https://ci.example.com/1)")
  expect(markdown).toContain("\\![x](https://evil.example.com/p.png) &lt;script&gt;")
  expect(markdown).toContain("\\[y](javascript:")
  const html = noteHtml(note)
  expect(html).toContain("<h3>Why</h3>")
  expect(html).toContain("<pre>&#60;i&#62;</pre>")
  expect(html).not.toMatch(/<script|<img|javascript:[^<]*"/u)
})
