// metrics.server-side: источник в запросе, забор после прогона с повторами, стирание секретов, ответ API.
import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { expect, it } from "vitest"
import { runServerMetrics } from "../src/db"
import { collectServerMetrics } from "../src/server-metrics"
import { call, db, fakeLauncher, issueKey, spec, startRun, summary } from "./helpers"

const TOKEN = "Bearer prom-s3cr3t"
const source = (url = "https://prom.example.com") => ({
  url,
  headers: { authorization: TOKEN },
  queries: { cpu: { query: "avg(cpu)", unit: "percent" } },
})

/** Prometheus: `status` ответа, ряд из единиц; имена разрешает в `address`. */
function prometheus(state = { status: 200, address: "93.184.216.34" }) {
  const got: Array<string | null> = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === "cloudflare-dns.com")
      return Response.json({
        Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: state.address }] : [],
      })
    got.push(new Headers(init?.headers).get("authorization"))
    const query = new URLSearchParams(String(init?.body))
    const start = Number(query.get("start"))
    return Response.json(
      {
        status: "success",
        data: { resultType: "matrix", result: [{ metric: { host: "a" }, values: [[start, "1"]] }] },
      },
      { status: state.status, headers: { date: new Date().toUTCString() } },
    )
  }) as typeof fetch
  return { got, fetcher, state }
}

const finished = async (fake: ReturnType<typeof fakeLauncher>, key: string) => {
  const run = await startRun(fake, key, crypto.randomUUID(), { ...spec(), server_metrics: source() })
  expect(run.status, JSON.stringify(run.body)).toBe(202)
  const token = fake.state.started.at(-1)!.runToken
  await call(fake, "GET", `/runs/${run.body.id}/job`, { token })
  const put = await call(fake, "PUT", `/runs/${run.body.id}/result`, {
    token,
    body: summary,
    headers: { "x-capacitylab-exit-code": "0" },
  })
  expect(put.status).toBe(200)
  return run.body.id as string
}
const rowOf = async (id: string) => (await db.select().from(runServerMetrics).where(eq(runServerMetrics.runId, id)))[0]!

it("три забора после прогона, потом источник стёрт; токена нет ни в одном ответе", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const prom = prometheus()
  const running = await startRun(fake, key, crypto.randomUUID(), { ...spec(), server_metrics: source() })
  expect(await collectServerMetrics(env, db, prom.fetcher, Date.now())).toBe(0)
  expect(JSON.stringify(running.body)).not.toContain("s3cr3t")
  await call(fake, "POST", `/runs/${running.body.id}/stop`, { token: key })

  const id = await finished(fake, key)
  const now = Date.now()
  for (const [at, attempts] of [
    [0, 1],
    [10_000, 1],
    [61_000, 2],
    [121_000, 3],
    [600_000, 3],
  ] as const) {
    await collectServerMetrics(env, db, prom.fetcher, now + at)
    expect([at, (await rowOf(id)).attempts]).toEqual([at, attempts])
  }
  expect((await rowOf(id)).source).toBeNull()
  expect(prom.got).toEqual([TOKEN, TOKEN, TOKEN])
  const { body } = await call(fake, "GET", `/runs/${id}`, { token: key })
  expect(body.server_metrics).toMatchObject({ step_s: 5, missing: [], series: [{ name: "cpu", unit: "percent" }] })
  expect(JSON.stringify(body)).not.toContain("s3cr3t")
})

it("отозванный токен: исход прежний, причина названа; удачный забор повтор не стирает", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const prom = prometheus({ status: 401, address: "93.184.216.34" })
  const id = await finished(fake, key)
  const read = async () => (await call(fake, "GET", `/runs/${id}`, { token: key })).body
  const before = await read()
  await collectServerMetrics(env, db, prom.fetcher, Date.now())
  const after = await read()
  expect([after.status, after.outcome]).toEqual([before.status, before.outcome])
  expect(after.server_metrics.missing).toEqual([{ name: "cpu", reason: "unauthorized" }])
  prom.state.status = 200
  await collectServerMetrics(env, db, prom.fetcher, Date.now() + 61_000)
  prom.state.status = 503
  await collectServerMetrics(env, db, prom.fetcher, Date.now() + 122_000)
  expect((await read()).server_metrics.series).toHaveLength(1)
})

it("имя с внутренним адресом не спрашивают", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const prom = prometheus({ status: 200, address: "10.0.0.5" })
  const id = await finished(fake, key)
  await collectServerMetrics(env, db, prom.fetcher, Date.now())
  expect(prom.got).toEqual([])
  expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body.server_metrics.missing).toEqual([
    { name: "cpu", reason: "unreachable" },
  ])
})

it("http и внутренний адрес — отказ до списания", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  for (const url of ["http://prom.example.com", "https://10.0.0.5", "https://prom.internal"]) {
    const refused = await startRun(fake, key, crypto.randomUUID(), { ...spec(), server_metrics: source(url) })
    expect([url, refused.status, refused.body.error.code]).toEqual([url, 400, "invalid_server_metrics"])
  }
})

it("ответы одного забора делят предел, а сбой забора не повторяется без конца и не держит других", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const queries = Object.fromEntries(["a", "b", "c", "d"].map((name) => [name, { query: name }]))
  const wide = await startRun(fake, key, crypto.randomUUID(), {
    ...spec(),
    server_metrics: { url: "https://wide.example.com", queries },
  })
  const id = wide.body.id as string
  const token = fake.state.started.at(-1)!.runToken
  await call(fake, "GET", `/runs/${id}/job`, { token })
  const headers = { "x-capacitylab-exit-code": "0" }
  expect((await call(fake, "PUT", `/runs/${id}/result`, { token, body: summary, headers })).status).toBe(200)
  const other = await finished(fake, key)

  const prom = prometheus()
  let read = 0
  const chunk = new Uint8Array(256 * 1024).fill(32)
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input instanceof Request ? input.url : input)).hostname !== "wide.example.com")
      return prom.fetcher(input, init)
    let left = 12
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (left-- === 0) return controller.close()
          read += chunk.byteLength
          controller.enqueue(chunk)
        },
      }),
    )
  }) as typeof fetch
  await collectServerMetrics(env, db, fetcher, Date.now())
  // Четыре ответа по 3 МБ: прочитано не больше общего предела и того, что уже стояло в очередях потоков.
  expect(read).toBeGreaterThan(0)
  expect(read).toBeLessThan(7 * 1024 * 1024)
  expect((await rowOf(other)).result).toContain('"cpu"')

  // Прошлый забор оборвал Worker: попытка всё равно засчитана, и после последней источник стирают без запроса.
  await db.update(runServerMetrics).set({ attempts: 3, nextAttemptAt: 0 }).where(eq(runServerMetrics.runId, id))
  read = 0
  await collectServerMetrics(env, db, fetcher, Date.now())
  expect([read, (await rowOf(id)).source]).toEqual([0, null])
})

it("попытка засчитана до запроса к чужому серверу", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const id = await finished(fake, key)
  const seen: number[] = []
  const prom = prometheus()
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push((await rowOf(id)).attempts)
    return prom.fetcher(input, init)
  }) as typeof fetch
  await collectServerMetrics(env, db, fetcher, Date.now())
  expect(new Set(seen)).toEqual(new Set([1]))
})
