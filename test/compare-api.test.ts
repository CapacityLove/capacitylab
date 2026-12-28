// run-comparison: `GET /compare/:base/:id` и снимок базы при приёмке результата — на настоящих D1 и R2.
import { env } from "cloudflare:workers"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { CompareResponse } from "../shared/api"
import { histogramOf } from "../shared/analysis/histogram"
import { call, fakeLauncher, issueKey, spec, startRun, summary } from "./helpers"

type Fake = ReturnType<typeof fakeLauncher>

const finish = async (fake: Fake, runId: string, index: number, body: unknown) => {
  const token = fake.state.started[index]!.runToken
  await call(fake, "GET", `/runs/${runId}/job`, { token })
  expect((await call(fake, "PUT", `/runs/${runId}/result`, { token, body })).status).toBe(200)
}

// 90 % ответов заметно быстрее p95, по 5 % на нём и выше: сдвиг подтверждается гистограммой.
const hist = (p95: number, n: number) =>
  histogramOf(
    [
      [p95 * 600, Math.round(n * 0.9)],
      [p95 * 1000, Math.round(n * 0.05)],
      [p95 * 1600, n - Math.round(n * 0.9) - Math.round(n * 0.05)],
    ],
    7,
  )
const ops = (checkoutP95: number) => [
  {
    operation: "checkout",
    method: "GET",
    path: "/checkout",
    requests: 600,
    latency_ms: { med: checkoutP95 / 2, p95: checkoutP95, p99: checkoutP95 * 1.5 },
    latency_hist: hist(checkoutP95, 600),
  },
]

describe("GET /compare/:base/:id", () => {
  it("называет новую причину ошибки, рост p95 и изменённый тег версии", async () => {
    void env
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const first = await startRun(fake, key, "cmp-1", { ...spec(), tags: ["version=1.4.1"] })
    await finish(fake, first.body.id, 0, { ...summary, failed_rate: 0, statuses: { "2xx": 600 }, operations: ops(180) })
    const second = await startRun(fake, key, "cmp-2", { ...spec(), tags: ["version=1.4.2"] })
    await finish(fake, second.body.id, 1, {
      ...summary,
      operations: ops(410),
      failures: [
        { operation: "checkout", method: "GET", path: "/checkout", requests: 600, failed: 25, reasons: { "503": 25 } },
      ],
    })

    // Снимок при приёмке: база — первый прогон, с данными для правил и различием тегов.
    const done = await call(fake, "GET", `/runs/${second.body.id}`, { token: key })
    expect(done.body.summary.previous).toMatchObject({
      run_id: first.body.id,
      operations_requests: { checkout: 600 },
      differs: { tags: [{ key: "version", base: "1.4.1", run: "1.4.2" }] },
    })

    const out = await call(fake, "GET", `/compare/${first.body.id}/${second.body.id}`, { token: key })
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ run_id: second.body.id, base_run_id: first.body.id })
    expect(out.body.factors[0]).toMatchObject({ kind: "tag", key: "version", base: "1.4.1", run: "1.4.2" })
    expect(out.body.findings).toContainEqual(
      expect.objectContaining({ rule: "new_error_reason", operation: "checkout", reason: "503" }),
    )
    expect(out.body.findings).toContainEqual(
      expect.objectContaining({ rule: "latency_change", scope: "operation", name: "checkout", base: 180, run: 410 }),
    )

    // HTML-отчёт прогона: блок сравнения с факторами и выводами, у вывода — SVG.
    const report = (await call(fake, "GET", `/reports/${second.body.id}`, { token: key })).body as string
    expect(report).toContain("new error reason in checkout: 503 ×25")
    expect(report).toContain("version: 1.4.1 → 1.4.2")
    expect(report).toMatch(/<svg class="diff-chart"[^>]*aria-label="[^"]+"/u)

    // Базой служит более ранний, в каком бы порядке их ни назвали (как /account/compare): у пары один ответ.
    const reversed = await call(fake, "GET", `/compare/${second.body.id}/${first.body.id}`, { token: key })
    expect(reversed.body).toEqual(out.body)

    // #567: the CLI decodes the answer with the schema; a rule it does not know is refused, not passed on unread.
    expect(Schema.is(CompareResponse)(out.body)).toBe(true)
    expect(
      Schema.is(CompareResponse)({ ...out.body, findings: [{ severity: "bad", rule: "rule_from_the_future" }] }),
    ).toBe(false)
    expect(
      Schema.is(CompareResponse)({
        ...out.body,
        factors: [{ effect: "blocks", blocks: ["latency"], kind: "new_factor" }],
      }),
    ).toBe(false)
  })

  it("часть сценария (--workflow) сравнивается только с тем же набором и базой не становится", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const runWith = async (index: number, tags: string[]) => {
      const run = await startRun(fake, key, `part-${index}`, { ...spec(), tags })
      await finish(fake, run.body.id, index, summary)
      return (await call(fake, "GET", `/runs/${run.body.id}`, { token: key })).body
    }
    const part = await runWith(0, ["partial:buy"])
    const full = await runWith(1, [])
    expect(full.summary.previous).toBeUndefined()
    expect((await runWith(2, ["partial:browse"])).summary.previous).toBeUndefined()
    expect((await runWith(3, ["partial:buy"])).summary.previous).toMatchObject({ run_id: part.id })
    const pinned = await call(fake, "POST", `/runs/${part.id}/baseline`, { token: key })
    expect(pinned.status).toBe(409)
    expect(pinned.body.error.code).toBe("baseline_not_eligible")
  })

  it("прогон, пересёкшийся с другим, сравнивается с базой, которую назвал клиент: его overlapped не запрещает выводы", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const first = await startRun(fake, key, "ovl-base")
    await finish(fake, first.body.id, 0, { ...summary, operations: ops(180) })
    const other = await startRun(fake, key, "ovl-other", { ...spec(), allow_overlap: true })
    const run = await startRun(fake, key, "ovl-run", { ...spec(), allow_overlap: true, baseline_run_id: first.body.id })
    await finish(fake, run.body.id, 2, { ...summary, operations: ops(410) })
    await finish(fake, other.body.id, 1, summary)
    const done = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
    expect(done.body.summary.previous.run_id).toBe(first.body.id)
    expect(done.body.summary.previous.reasons ?? []).not.toContain("overlapped")
    // Пара по запросу — другое дело: кабинет предупреждает о пересечении, и выводов нет.
    const pair = await call(fake, "GET", `/compare/${first.body.id}/${run.body.id}`, { token: key })
    expect(pair.body.factors).toContainEqual(expect.objectContaining({ kind: "not_comparable", reason: "overlapped" }))
    expect(pair.body.findings).toEqual([])
  })

  it("отказы: тот же прогон — 400, чужой — 404 без его данных, идущий — 409", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const { key: other } = await issueKey(fake)
    const mine = await startRun(fake, key, "own-1")
    await finish(fake, mine.body.id, 0, summary)
    const foreign = await startRun(fake, other, "foreign-1")
    await finish(fake, foreign.body.id, 1, summary)
    const running = await startRun(fake, key, "own-2")

    expect((await call(fake, "GET", `/compare/${mine.body.id}/${mine.body.id}`, { token: key })).status).toBe(400)
    const notFound = await call(fake, "GET", `/compare/${foreign.body.id}/${mine.body.id}`, { token: key })
    expect(notFound.status).toBe(404)
    expect(JSON.stringify(notFound.body)).not.toContain(foreign.body.id.slice(0, 8) + "-")
    const busy = await call(fake, "GET", `/compare/${mine.body.id}/${running.body.id}`, { token: key })
    expect([busy.status, busy.body.error.code]).toEqual([409, "run_not_finished"])
  })
})

describe("GET /runs/:id/verdict", () => {
  it("закрытый прогон отдаёт вердикт, идущий — 409", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const run = await startRun(fake, key, "verdict-1", spec())
    const going = await call(fake, "GET", `/runs/${run.body.id}/verdict`, { token: key })
    expect([going.status, going.body.error.code]).toEqual([409, "run_not_finished"])
    await finish(fake, run.body.id, 0, { ...summary, failed_rate: 0.2 })
    const out = await call(fake, "GET", `/runs/${run.body.id}/verdict`, { token: key })
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({
      schema: "capacitylab.verdict/1",
      run_id: run.body.id,
      outcome: "fail",
      exit_code: 3,
      reason: "gate_failed",
    })
    const { key: other } = await issueKey(fake)
    expect((await call(fake, "GET", `/runs/${run.body.id}/verdict`, { token: other })).status).toBe(404)
  })
})
