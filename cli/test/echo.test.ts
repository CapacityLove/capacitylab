// 6.24: `capacitylab-load echo` — учебная цель на этом компьютере, запущенная как команда.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { join } from "node:path"

const CLI = join(import.meta.dir, "..", "cli.ts")
let child: Bun.Subprocess<"ignore", "pipe", "pipe">
let url = ""
beforeAll(async () => {
  child = Bun.spawn(["bun", CLI, "echo", "--port", "0"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  let text = ""
  for await (const chunk of child.stdout) {
    text += Buffer.from(chunk).toString()
    url = /http:\/\/127\.0\.0\.1:\d+/u.exec(text)?.[0] ?? ""
    if (url !== "") break
  }
})
afterAll(async () => {
  child.kill("SIGINT")
  await child.exited
})
const get = (path: string, init?: RequestInit) => fetch(`${url}${path}`, init)

test("отвечает тем, что прислали", async () => {
  const body = "привет"
  const told: any = await (await get("/a/b?x=1&x=2&y=z", { method: "POST", body, headers: { "x-own": "1" } })).json()
  expect(told).toMatchObject({ method: "POST", path: "/a/b", query: { x: ["1", "2"], y: "z" }, body })
  expect(told.headers["x-own"]).toBe("1")
  expect(told.bodySha256).toBe(createHash("sha256").update(body).digest("hex"))
})

test("status, size, заголовок, кука и задержка; x-echo важнее строки запроса", async () => {
  const response = await get("/any?status=503&size=10kb&header.x-a=b&cookie.sid=1&delay=100ms~20ms")
  expect(response.status).toBe(503)
  expect(response.headers.get("x-a")).toBe("b")
  expect(response.headers.get("set-cookie")).toBe("sid=1; Path=/")
  const text = await response.text()
  expect(Buffer.byteLength(text)).toBe(10_000)
  expect(JSON.parse(text).path).toBe("/any")
  expect((await get("/any?status=503", { headers: { "x-echo": "status=201" } })).status).toBe(201)
  const started = performance.now()
  await get("/any?delay=200ms")
  expect(performance.now() - started).toBeGreaterThanOrEqual(195)
})

test("redirect=3 — четыре запроса", async () => {
  const seen: number[] = []
  let path = "/start?redirect=3"
  for (;;) {
    const response = await get(path, { redirect: "manual" })
    seen.push(response.status)
    if (response.status !== 302) break
    path = response.headers.get("location")!
  }
  expect(seen).toEqual([302, 302, 302, 200])
})

test("sse и сокет", async () => {
  const text = await (await get("/feed?sse=3&interval=10ms")).text()
  expect(text.match(/^data: /gmu)).toHaveLength(3)
  const socket = new WebSocket(`${url.replace("http", "ws")}/ws`)
  const { promise: reply, resolve } = Promise.withResolvers<unknown>()
  socket.onopen = () => socket.send("ping")
  socket.onmessage = ({ data }) => resolve(data)
  await reply
  socket.close()
  expect(await reply).toBe("ping")
})

test("непонятное указание — 400 со словами, а не молчаливый 200", async () => {
  for (const query of [
    "delay=2m",
    "status=99",
    "errors=5",
    "size=11mib",
    "redirect=99",
    "header.date=x",
    "cookie.a=b;c",
  ]) {
    const response = await get(`/any?${query.replace("%", "%25").replace(";", "%3B")}`)
    expect([query, response.status]).toEqual([query, 400])
  }
})

test("предел задержки — 60 с; слушает только 127.0.0.1", async () => {
  const { parseEchoOrder } = await import("../echo.js")
  expect(parseEchoOrder(new URLSearchParams("delay=60s"), null)._tag).toBe("Success")
  const listeners = Bun.spawnSync(["ss", "-ltnH"]).stdout.toString().split("\n")
  const mine = listeners.filter((line) => line.includes(`:${new URL(url).port} `))
  expect(mine).toHaveLength(1)
  expect(mine[0]).toContain("127.0.0.1:")
})
