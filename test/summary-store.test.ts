// Сводки в R2: что бывает, когда хранилище отказало, объект пропал или лишний и сколько сводок
// читается.
import { addSamples, NO_SAMPLES, renderSamples, samplesTotals } from "../src/failure-samples"
import { deleteCaptures, putCapture, readCapture } from "../src/capture-store"
import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import { noiseOf } from "../src/comparison"
import { runParts, runs } from "../src/db"
import { finalizeParts } from "../src/parts"
import {
  call,
  claim,
  db,
  fakeLauncher,
  issueKey,
  OPERATOR,
  runRow,
  spec,
  startRun,
  storeRawSummary,
  summary,
  type Fake,
} from "./helpers"

const t0 = Date.now() - 600_000

/** Бакет, у которого `put` или `get` можно подменить; остальное — настоящий R2 теста. */
const bucketWith = (over: Partial<Pick<R2Bucket, "put" | "get">>): Env => ({
  ...env,
  REPORTS: new Proxy(env.REPORTS, {
    get: (bucket, name) => {
      const own = (over as Record<PropertyKey, unknown>)[name] ?? Reflect.get(bucket, name)
      return typeof own === "function" ? own.bind(bucket) : own
    },
  }),
})
const down = () => Promise.reject(new Error("R2 is down"))
/** Отказать на записи номер `n` (с единицы), остальные принять. */
const putFailsAt = (n: number) => {
  let seen = 0
  return bucketWith({
    put: ((key: string, value: string) => (++seen === n ? down() : env.REPORTS.put(key, value))) as R2Bucket["put"],
  })
}

const begin = async (fake: Fake, key: string, idem: string, now = t0) => {
  const started = await startRun(fake, key, idem, spec(), now)
  expect(started.status, JSON.stringify(started.body)).toBe(202)
  const id = started.body.id as string
  const token = fake.state.started.at(-1)!.runToken
  await claim(fake, `/runs/${id}/job`, { token, now })
  const result = (over: { env?: Env; body?: unknown } = {}) =>
    call(fake, "PUT", `/runs/${id}/result`, { token, now: now + 31_000, body: over.body ?? summary, ...over })
  const get = (runEnv: Env = env) => call(fake, "GET", `/runs/${id}`, { token: key, env: runEnv, now: now + 32_000 })
  return { id, token, result, get }
}
const objectsOf = async (keyId: string) => {
  const kinds = await Promise.all(
    ["summaries", "part-summaries"].map((kind) => env.REPORTS.list({ prefix: `${kind}/${keyId}/` })),
  )
  return kinds.flatMap((page) => page.objects.map((object) => object.key))
}

describe("запись сводки", () => {
  it.each([
    ["сводка машины", 1],
    ["сводка прогона", 2],
  ])("R2 не принял запись (%s): 503, прогон идёт, повтор закрывает его", async (_, n) => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const run = await begin(fake, key, `put-fails-${n}`)
    const failed = await run.result({ env: putFailsAt(n) })
    expect([failed.status, failed.body.error?.code]).toEqual([503, "storage_unavailable"])
    expect((await run.get()).body).toMatchObject({ status: "running", summary: null })
    expect((await run.result()).status).toBe(200)
    expect((await run.get()).body).toMatchObject({ status: "done", summary: { requests: summary.requests } })
    const row = (await runRow(run.id))!
    expect(row).toMatchObject({ p95Ms: summary.latency_ms.p95, failedRate: summary.failed_rate })
    expect(row.summaryKey).toMatch(new RegExp(`^summaries/${key_id}/${run.id}/[0-9a-f-]{36}\\.json$`))
    expect(await objectsOf(key_id)).toHaveLength(2)
  })

  it("часть закончилась, пока сводка писалась: 409, лишнего объекта не осталось", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake)
    const run = await begin(fake, key, "lost-while-writing")
    const racing = bucketWith({
      put: (async (name: string, value: string) => {
        const object = await env.REPORTS.put(name, value)
        await db.update(runParts).set({ status: "lost" }).where(eq(runParts.runId, run.id))
        return object
      }) as R2Bucket["put"],
    })
    expect((await run.result({ env: racing })).status).toBe(409)
    expect(await objectsOf(key_id)).toEqual([])
  })
})

describe("чтение сводки", () => {
  it("R2 не ответил — 503, а не прогон без результата; список прогонов R2 не читает", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await begin(fake, key, "get-fails")
    expect((await run.result()).status).toBe(200)
    const broken = bucketWith({ get: down as unknown as R2Bucket["get"] })
    const one = await run.get(broken)
    expect([one.status, one.body.error.code]).toEqual([503, "storage_unavailable"])
    const result = { p95_ms: summary.latency_ms.p95, failed_rate: summary.failed_rate }
    for (const [path, token] of [
      ["/runs", key],
      ["/me", key],
      ["/admin/runs?limit=100", OPERATOR],
    ] as const) {
      const list = await call(fake, "GET", path, { token, env: broken })
      expect([path, list.status]).toEqual([path, 200])
      expect(list.body.runs.find((row: { id: string }) => row.id === run.id)).toMatchObject({ summary: null, result })
    }
  })

  it("объекта нет или он не сводка — прогон без результата, а не ошибка", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await begin(fake, key, "object-missing")
    expect((await run.result()).status).toBe(200)
    await env.REPORTS.delete((await runRow(run.id))!.summaryKey!)
    expect((await run.get()).body).toMatchObject({ status: "done", summary: null })
    await db
      .update(runs)
      .set(await storeRawSummary(run.id, "not json"))
      .where(eq(runs.id, run.id))
    expect((await run.get()).body).toMatchObject({ status: "done", summary: null })
  })

  it("прошлые сводки не прочитались при закрытии: прогон закрыт без сравнения", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const first = await begin(fake, key, "base-run")
    expect((await first.result()).status).toBe(200)
    const second = await begin(fake, key, "without-comparison", t0 + 60_000)
    expect((await second.result({ env: bucketWith({ get: down as unknown as R2Bucket["get"] }) })).status).toBe(200)
    const closed = (await second.get()).body
    expect(closed).toMatchObject({ status: "done", summary: { requests: summary.requests } })
    expect(closed.summary.previous).toBeUndefined()
    const third = await begin(fake, key, "with-comparison", t0 + 120_000)
    expect((await third.result()).status).toBe(200)
    expect((await third.get()).body.summary.previous.run_id).toBe(second.id)
  })

  it("разброс считается не больше чем по пяти сводкам", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    let last = ""
    for (let n = 0; n < 8; n++) {
      const run = await begin(fake, key, `noise-${n}`, t0 + n * 40_000)
      expect((await run.result()).status).toBe(200)
      last = run.id
    }
    let reads = 0
    const counting = bucketWith({
      get: ((name: string) => {
        reads++
        return env.REPORTS.get(name)
      }) as R2Bucket["get"],
    }).REPORTS
    expect(await noiseOf(db, counting, (await runRow(last))!)).toBeDefined()
    expect(reads).toBe(5)
  })
})

describe("закрытие прогона из частей", () => {
  it("сводка одной машины пропала: прогон закрыт по остальным, её регион — потерян", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const { region: _region, ...body } = spec({ duration_s: 60 })
    const started = await startRun(fake, key, "part-missing", { ...body, regions: { fra: 1, iad: 1 } }, t0)
    const id = started.body.id as string
    const { summaryKey } = await storeRawSummary(id, JSON.stringify(summary))
    await db.update(runs).set({ status: "running", claimedAt: t0, t0Ms: t0 }).where(eq(runs.id, id))
    await db.update(runParts).set({ status: "done", exitCode: 0, summaryKey }).where(eq(runParts.runId, id))
    await db.update(runParts).set({ summaryKey: "part-summaries/x/gone.json" }).where(eq(runParts.part, 1))
    // Закрытие модели здесь ни при чём: проверяется сводка, записанная до него.
    await finalizeParts(env, fake.launcher, fake.credits, id, t0 + 61_000).catch(() => undefined)
    const row = (await runRow(id))!
    expect(row.runFlaw).toBe("lost_region")
    expect(await (await env.REPORTS.get(row.summaryKey!))!.json()).toMatchObject({ requests: summary.requests })
  })
})

describe("журнал отладки", () => {
  const journal = '{"type":"journal","seq":0}\n{"type":"end","seq":1}\n'
  const put = (fake: Fake, id: string, token: string, body: string, now = t0 + 30_000) =>
    call(fake, "PUT", `/runs/${id}/debug`, { token, now, body })

  it("машина кладёт его до сводки, читает только ключ прогона и только 7 дней", async () => {
    const fake = fakeLauncher()
    const owner = await issueKey(fake)
    const other = await issueKey(fake)
    const run = await begin(fake, owner.key, "debug-journal")
    const read = (token: string, now = Date.now()) => call(fake, "GET", `/runs/${run.id}/debug`, { token, now })
    expect((await read(owner.key)).body.error.code).toBe("debug_not_found")
    expect((await put(fake, run.id, "wrong-token", journal)).status).toBe(409)
    expect((await put(fake, run.id, run.token, journal)).status).toBe(200)
    const got = await read(owner.key)
    expect(got.status).toBe(200)
    // call() шлёт и разбирает тело как JSON: строка возвращается той же.
    expect(got.body).toBe(journal)
    expect((await read(other.key)).status).toBe(404)
    expect((await read(owner.key, Date.now() + 8 * 24 * 60 * 60_000)).body.error.code).toBe("debug_not_found")
    expect((await run.result()).status).toBe(200)
    // Прогон закрыт: машины уже нет, и журнал больше никто не меняет.
    expect((await put(fake, run.id, run.token, "{}\n", t0 + 32_000)).status).toBe(409)
    expect((await read(owner.key)).body).toBe(journal)
  })

  it("больше 10 МиБ не принимает", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await begin(fake, key, "debug-too-large")
    expect((await put(fake, run.id, run.token, "x".repeat(10 * 1024 * 1024 + 1))).status).toBe(413)
  })
})

describe("лента и журнал прогона", () => {
  const packet = (seq: number, text: string) => ({
    part: 7,
    seq,
    events: [{ type: "run_started", at_ms: t0, text }],
    lines: [`${new Date(t0).toISOString().slice(0, 19)}Z line ${text}`],
    lost: 0,
  })

  it("пакет машины виден хозяину, повтор не удваивает, удаление прогона стирает", async () => {
    const fake = fakeLauncher()
    const owner = await issueKey(fake)
    const other = await issueKey(fake)
    const run = await begin(fake, owner.key, "run-journal")
    const put = (body: unknown, token = run.token) =>
      call(fake, "POST", `/runs/${run.id}/log`, { token, now: t0 + 5000, body })
    const read = (path: string, token = owner.key) =>
      call(fake, "GET", `/runs/${run.id}/${path}`, { token, now: t0 + 40_000 })
    expect((await put(packet(1, "a"), "wrong-token")).status).toBe(409)
    expect((await put(packet(1, "a"))).status).toBe(200)
    expect((await put(packet(1, "a"))).status).toBe(200)
    expect((await put(packet(2, "b"))).status).toBe(200)
    expect((await put({ part: 0, seq: 3, events: [{ type: "made_up", at_ms: 1, text: "" }], lines: [] })).status).toBe(
      400,
    )
    const journal = await read("journal")
    expect(journal.body).toMatchObject({ schema: "capacitylab.run-events/1", run_id: run.id, skipped: 0 })
    expect(journal.body.events.map((event: { text: string; part: number }) => [event.part, event.text])).toEqual([
      [0, "a"],
      [0, "b"],
    ])
    expect((await read("journal", other.key)).status).toBe(404)
    expect((await run.result()).status).toBe(200)
    expect((await put(packet(3, "late"))).status).toBe(409)
    expect((await read("journal")).body.events.at(-1).type).toBe("run_finished")
    const report = await call(fake, "GET", `/reports/${run.id}`, { token: owner.key, now: t0 + 40_000 })
    expect(report.body).toContain("What happened")
    expect(report.body).not.toContain("line a")
    await db.update(runParts).set({ status: "lost" }).where(eq(runParts.runId, run.id))
    expect((await read("log")).body).toContain("machine lost: the machine stopped answering")
    const stored = () =>
      env.REPORTS.list({ prefix: "run-logs/" }).then(({ objects }) => objects.filter(({ key }) => key.includes(run.id)))
    expect(await stored()).toHaveLength(1)
    await db
      .update(runs)
      .set({ machinesGoneAt: t0 + 35_000 })
      .where(eq(runs.id, run.id))
    expect((await call(fake, "DELETE", `/runs/${run.id}`, { token: owner.key, now: t0 + 41_000 })).status).toBe(204)
    expect(await stored()).toHaveLength(0)
  })
})

describe("образцы провалов", () => {
  const block = (
    startedAt: string,
    requests: ReadonlyArray<readonly [step: string, t_ms: number, size?: number]>,
    count: number,
  ) =>
    [
      { type: "journal", seq: 0, t_ms: 0, schema: "capacitylab.failure-samples/1", started_at: startedAt },
      ...requests.map(([step, t_ms, size = 1], i) => ({
        type: "request",
        seq: i + 1,
        t_ms,
        workflow: "w",
        step,
        reason: "503",
        text: "x".repeat(size),
      })),
      {
        type: "end",
        seq: 9,
        t_ms: 9000,
        outcome: "completed",
        failures: [...new Set(requests.map(([step]) => step))].map((step) => ({
          workflow: "w",
          step,
          reason: "503",
          count,
          captured: 1,
          per_step: 2,
        })),
      },
    ]
      .map((row) => `${JSON.stringify(row)}\n`)
      .join("")
  const rowsOf = (text: string) =>
    text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))

  it("сообщения сессии остаются перед своим запросом", () => {
    const [head = "", one = "", ...rest] = block("2026-01-01T00:00:00Z", [["chat", 20]], 1).split("\n")
    const letter = (t_ms: number) =>
      JSON.stringify({ type: "message", seq: 1, t_ms, step: "chat", kind: "text", text: "a" })
    const rows = rowsOf(renderSamples(addSamples(NO_SAMPLES, [head, letter(5), letter(9), one, ...rest].join("\n"))))
    expect(rows.map(({ type, seq, t_ms }) => [type, seq, t_ms]).slice(0, 4)).toEqual([
      ["journal", 0, 0],
      ["message", 1, 5],
      ["message", 2, 9],
      ["request", 3, 20],
    ])
    expect(rows.at(-1).records).toBe(5)
  })

  it("у нескольких машин остаются самые ранние запросы каждой причины", () => {
    // Вторая машина началась на секунду позже.
    let samples = addSamples(
      NO_SAMPLES,
      block(
        "2026-01-01T00:00:01Z",
        [
          ["pay", 10],
          ["pay", 20],
        ],
        40,
      ),
    )
    samples = addSamples(
      samples,
      block(
        "2026-01-01T00:00:00Z",
        [
          ["pay", 500],
          ["pay", 1015],
          ["list", 30],
        ],
        2,
      ),
    )
    const rows = rowsOf(renderSamples(samples))
    expect(rows.map((row) => [row.type, row.seq, row.step, row.t_ms])).toEqual([
      ["journal", 0, undefined, 0],
      ["request", 1, "list", 30],
      ["request", 2, "pay", 500],
      ["request", 3, "pay", 1010],
      ["end", 4, undefined, 9000],
    ])
    expect(rows[0].started_at).toBe("2026-01-01T00:00:00.000Z")
    // Причина `list` провалилась дважды, а записан один запрос.
    expect(rows[4]).toMatchObject({ records: 5, dropped: 1, truncated: true })
    expect(rows[4].failures).toEqual([
      { workflow: "w", step: "pay", reason: "503", count: 42, captured: 2, per_step: 2 },
      { workflow: "w", step: "list", reason: "503", count: 2, captured: 1, per_step: 2 },
    ])
  })

  it("на прогон — не больше 4 МиБ, остальное считается", () => {
    const big = Array.from({ length: 60 }, (_, i) => [`s${i}`, i, 100_000] as const)
    const samples = addSamples(NO_SAMPLES, block("2026-01-01T00:00:00Z", big, 1))
    const { requests, dropped } = samplesTotals(samples)
    expect(requests).toBeLessThan(42)
    expect(requests + dropped).toBe(60)
    expect(renderSamples(samples).length).toBeLessThan(4 * 1024 * 1024)
  })

  it("файл `captures`: от всех машин один, первая строка CSV одна, читает только ключ прогона, удаляется с ним", async () => {
    const fake = fakeLauncher()
    const [owner, other] = [await issueKey(fake), await issueKey(fake)]
    const run = await begin(fake, owner.key, "capture-files")
    const at = `/runs/${run.id}/captures/orders`
    const read = (token: string, path = at) => call(fake, "GET", path, { token, now: t0 + 40_000 })
    expect((await read(owner.key)).body.error.code).toBe("capture_not_found")
    const put = (token: string) =>
      call(fake, "PUT", `${at}?format=csv`, { token, now: t0 + 30_000, body: "id" as unknown as object })
    expect((await put("wrong")).status).toBe(409)
    expect((await put(run.token)).status).toBe(200)
    const row = { id: run.id, keyId: owner.key_id }
    await putCapture(env.REPORTS, row, { name: "orders", part: 0, format: "csv" }, "id\n1\n")
    await putCapture(env.REPORTS, row, { name: "orders", part: 1, format: "csv" }, "id\n2\n")
    expect(await readCapture(env.REPORTS, row, "orders")).toBe("id\n1\n2\n")
    expect((await read(owner.key)).status).toBe(200)
    expect((await read(other.key)).status).toBe(404)
    await deleteCaptures(env.REPORTS, row)
    expect((await read(owner.key)).status).toBe(404)
  })

  it("читает только ключ прогона и только 7 дней; журнал — отдельно", async () => {
    const fake = fakeLauncher()
    const owner = await issueKey(fake)
    const other = await issueKey(fake)
    const run = await begin(fake, owner.key, "failure-samples")
    const at = `/runs/${run.id}/debug?kind=failures`
    const read = (token: string, now = Date.now()) => call(fake, "GET", at, { token, now })
    expect((await read(owner.key)).body.error.code).toBe("debug_not_found")
    // call() шлёт тело как JSON: строка с экранированием не разбирается построчно, поэтому кладём прямо в хранилище.
    expect((await call(fake, "PUT", at, { token: "wrong", now: t0 + 30_000, body: "{}" })).status).toBe(409)
    expect((await call(fake, "PUT", at, { token: run.token, now: t0 + 30_000, body: "{}" })).status).toBe(200)
    const [stored] = (await env.REPORTS.list({ prefix: "debug/" })).objects.filter(({ key }) => key.includes(run.id))
    expect(stored!.key).toMatch(/failures-\d+\.jsonl$/)
    await env.REPORTS.put(stored!.key, block("2026-01-01T00:00:00Z", [["pay", 1]], 1))
    const got = await read(owner.key)
    expect(got.status).toBe(200)
    expect((await read(other.key)).status).toBe(404)
    expect((await read(owner.key, Date.now() + 8 * 24 * 60 * 60_000)).body.error.code).toBe("debug_not_found")
    expect((await call(fake, "GET", `/runs/${run.id}/debug`, { token: owner.key, now: Date.now() })).status).toBe(404)
  })
})
