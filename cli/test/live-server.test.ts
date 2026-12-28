import { afterEach, describe, expect, it } from "bun:test"
import { connect } from "node:net"
import { type LivePage, openLivePage, thinHistory } from "../live-server.js"

const pages: LivePage[] = []
const open = async (port = 0) => {
  const page = await openLivePage("Run <b>x</b>", port)
  pages.push(page)
  return page
}
afterEach(async () => {
  await Promise.all(pages.splice(0).map((page) => page.close()))
})

const snapshot = (elapsed_s: number) =>
  ({
    schema: "capacitylab.progress/2",
    elapsed_s,
    iterations: elapsed_s,
    in_flight: 2,
    sent: elapsed_s * 10,
    failed: 0,
    p99_ms: 5,
  }) as const

const events = (text: string) =>
  [...text.matchAll(/event: (\w+)\ndata: (.*)\n\n/gu)].map(([, name, data]) => [name, JSON.parse(data ?? "")] as const)

describe("the page of --live", () => {
  it("answers its own name only, and only reads", async () => {
    const page = await open()
    const { port } = new URL(page.url)
    const status = (host: string, path = "/", method = "GET") =>
      fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { host } }).then((r) => r.status)
    expect(await status(`127.0.0.1:${port}`)).toBe(200)
    expect(await status(`localhost:${port}`)).toBe(200)
    expect(await status("evil.example")).toBe(403)
    expect(await status(`evil.example:${port}`, "/events")).toBe(403)
    expect(await status(`127.0.0.1:${port}`, "/stop")).toBe(404)
    expect(await status(`127.0.0.1:${port}`, "/", "POST")).toBe(405)
  })

  it("has no outside address and shows the title as text", async () => {
    const response = await fetch((await open()).url)
    const html = await response.text()
    expect(html).not.toContain("<b>x</b>")
    expect(html.replaceAll("http://www.w3.org/2000/svg", "")).not.toMatch(/https?:\/\//u)
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'")
  })

  it("gives a late reader the history, then the seconds, then the report", async () => {
    const page = await open()
    for (const s of [1, 2, 3]) page.progress(snapshot(s))
    const reader = fetch(`${page.url}events`).then((r) => r.text())
    await Bun.sleep(100)
    page.progress(snapshot(4))
    page.finish("<p>report\n</p>")
    const got = events(await reader)
    expect(got.map(([name]) => name)).toEqual(["history", "progress", "progress", "report"])
    expect(got[0]?.[1]).toHaveLength(3)
    expect(got.at(-1)?.[1]).toBe("<p>report\n</p>")
    expect(await (await fetch(page.url)).text()).toBe("<p>report\n</p>")
  })

  it("does not wait for a reader that does not read", async () => {
    const page = await open()
    const stuck = connect(Number(new URL(page.url).port), "127.0.0.1")
    stuck.on("error", () => {})
    stuck.pause()
    stuck.write(`GET /events HTTP/1.1\r\nHost: 127.0.0.1:${new URL(page.url).port}\r\n\r\n`)
    await Bun.sleep(100)
    const operations = Array.from({ length: 200 }, (_, i) => ({ operation: "x".repeat(200) + i }))
    const from = performance.now()
    for (let s = 1; s <= 3000; s++) page.progress({ ...snapshot(s), operations })
    page.finish("done")
    await page.close()
    expect(performance.now() - from).toBeLessThan(5000)
    stuck.destroy()
  })

  it("refuses a taken port", async () => {
    const { port } = new URL((await open()).url)
    expect(open(Number(port))).rejects.toThrow()
  })

  it("keeps ten minutes whole and one point in ten seconds before", () => {
    const points = Array.from({ length: 1200 }, (_, i) => ({
      elapsed_s: i + 1,
      sent: i,
      failed: 0,
      p99_ms: 1,
      in_flight: 1,
    }))
    let kept: ReturnType<typeof thinHistory> = []
    for (const point of points) kept = thinHistory([...kept, point])
    expect(kept.filter((p) => p.elapsed_s > 600)).toHaveLength(600)
    expect(kept.filter((p) => p.elapsed_s <= 600).length).toBeLessThanOrEqual(62)
    expect(kept.at(-1)?.elapsed_s).toBe(1200)
  })
})
