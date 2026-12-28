import { describe, expect, it } from "vitest"
import { eq } from "drizzle-orm"
import { feedback, runs } from "../src/db"
import { runFactsOf } from "../src/run-facts"
import type { PublicRunSpec } from "../src/runs"
import {
  call,
  db,
  fakeLauncher,
  issueKey,
  OPERATOR,
  runRow,
  spec,
  startRun,
  summary,
  type Fake,
  storeSummary,
} from "./helpers"

const t0 = 1_800_000_000_000

async function makeRun(
  fake: Fake,
  key: string,
  idempotency: string,
  body: unknown,
  now: number,
  result: Record<string, unknown> = summary,
) {
  const started = await startRun(fake, key, idempotency, body, now)
  if (started.status !== 201 && started.status !== 202) throw new Error(JSON.stringify(started.body))
  const id = started.body.id as string
  const job = fake.state.started.at(-1)!
  const claimed = await call(fake, "GET", `/runs/${id}/job`, { token: job.runToken, now: now + 1_000 })
  if (claimed.status !== 200) throw new Error("claim: " + JSON.stringify(claimed.body))
  const put = await call(fake, "PUT", `/runs/${id}/result`, { token: job.runToken, now: now + 2_000, body: result })
  if (put.status !== 200) throw new Error("result: " + JSON.stringify(put.body))
  return id
}

async function admin(fake: Fake, method: string, path: string, token: string | null = OPERATOR, now = t0 + 500_000) {
  return call(fake, method, path, { ...(token === null ? {} : { token }), now })
}

describe("operator-run-analyst admin API", () => {
  it("serves dossier and raw summary without PII, secrets or job_payload sentinels; auth and errors are enforced", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { label: "Acme" })
    const id = await makeRun(fake, key, "dossier-run", spec(), t0, {
      ...summary,
      business_operations: 600,
      planned: 600,
      stages: [
        {
          id: "stage_1",
          duration_s: 30,
          start_rps: 20,
          target_rps: 20,
          requests: 600,
          business_operations: 600,
          failed_rate: 0.01,
          latency_ms: { med: 38, p95: 88, p99: 130 },
        },
      ],
    })
    await db
      .update(runs)
      .set({
        jobPayload: JSON.stringify({ sentinel: "JOB_PAYLOAD_SENTINEL", plan: { secrets: "SECRET_PLAN_SENTINEL" } }),
      })
      .where(eq(runs.id, id))
    await db.insert(feedback).values({
      id: "fb_dossier",
      keyId: key_id,
      runId: id,
      source: "agent",
      message: "please help",
      status: "open",
      createdAt: t0 + 3_000,
      updatedAt: t0 + 3_000,
    })

    // Машина прогона на одной машине живёт в его единственной части.
    const listed = await admin(fake, "GET", `/admin/runs?key=${key_id}`)
    expect(listed.body.runs.find((run: any) => run.id === id)?.machine_id).toBe("m-1")

    const dossier = await admin(fake, "GET", `/admin/runs/${id}/dossier`)
    expect(dossier.status).toBe(200)
    expect(dossier.body).toMatchObject({ schema: "capacitylab.dossier/1", analysis_available: true })
    expect(dossier.body.owner).toEqual({ key_id, label: "Acme" })
    expect(JSON.stringify(dossier.body.owner)).not.toContain("email")
    expect(dossier.body.facts.iterations.unit).toBe("workflow_iterations")
    expect(dossier.body.facts.requests.unit).toBe("http_requests")
    expect(dossier.body.facts.latency).toMatchObject({ scope: "run", samples: 600, precision: "exact" })
    expect(Array.isArray(dossier.body.diagnostics)).toBe(true)
    expect(dossier.body.comparison).toBeDefined()
    expect(dossier.body.history.query.key_id).toBe(key_id)
    expect(dossier.body.feedback).toHaveLength(1)
    expect(JSON.stringify(dossier.body)).not.toContain("JOB_PAYLOAD_SENTINEL")
    expect(JSON.stringify(dossier.body)).not.toContain("SECRET_PLAN_SENTINEL")
    expect(JSON.stringify(dossier.body)).not.toContain("email")

    const raw = await admin(fake, "GET", `/admin/runs/${id}/summary`)
    expect(raw.status).toBe(200)
    expect(raw.body.run_id).toBe(id)
    expect(raw.body.spec.digest).toBe("digest-cart-v1")
    expect(raw.body.summary.schema).toBe("capacitylab.summary/2")
    expect(JSON.stringify(raw.body)).not.toContain("JOB_PAYLOAD_SENTINEL")
    expect(JSON.stringify(raw.body)).not.toContain("SECRET_PLAN_SENTINEL")

    // Без admin token или с пользовательским ключом — 401.
    expect((await admin(fake, "GET", `/admin/runs/${id}/dossier`, null)).status).toBe(401)
    expect((await admin(fake, "GET", `/admin/runs/${id}/dossier`, key)).status).toBe(401)
    expect((await admin(fake, "GET", `/admin/runs/${id}/summary`, key)).status).toBe(401)
    expect((await admin(fake, "GET", `/admin/runs/${id}/history`, key)).status).toBe(401)

    expect((await admin(fake, "GET", "/admin/runs/run_missing/dossier")).status).toBe(404)
    expect((await admin(fake, "GET", "/admin/runs/run_missing/summary")).status).toBe(404)

    const pending = await startRun(fake, key, "no-summary-yet", spec(), t0 + 10_000)
    const pendingId = pending.body.id as string
    expect((await admin(fake, "GET", `/admin/runs/${pendingId}/summary`)).status).toBe(409)
    const pendingDossier = await admin(fake, "GET", `/admin/runs/${pendingId}/dossier`)
    expect(pendingDossier.status).toBe(200)
    expect(pendingDossier.body).toMatchObject({ analysis_available: false, reason: "summary_not_available" })
    expect(pendingDossier.body.plan).toBeUndefined()
  })

  it("private_reports gives metadata only in dossier, 403 for summary/history, and redacts legacy list and stop", async () => {
    const fake = fakeLauncher()
    const { key_id, key } = await issueKey(fake, { label: "Private Co", private_reports: true })
    const id = await makeRun(fake, key, "private-run", spec(), t0)
    await db.insert(feedback).values({
      id: "fb_private",
      keyId: key_id,
      runId: id,
      source: "agent",
      message: "private context",
      status: "open",
      createdAt: t0 + 3_000,
      updatedAt: t0 + 3_000,
    })

    const dossier = await admin(fake, "GET", `/admin/runs/${id}/dossier`)
    expect(dossier.status).toBe(200)
    expect(dossier.body).toMatchObject({
      schema: "capacitylab.dossier/1",
      analysis_available: false,
      reason: "private_reports",
    })
    expect(dossier.body.plan).toBeUndefined()
    expect(dossier.body.facts).toBeUndefined()
    expect(dossier.body.diagnostics).toBeUndefined()
    expect(dossier.body.history).toBeUndefined()
    expect(dossier.body.owner).toEqual({ key_id, label: "Private Co" })
    expect(dossier.body.feedback).toHaveLength(1)

    const raw = await admin(fake, "GET", `/admin/runs/${id}/summary`)
    expect([raw.status, raw.body.error?.code]).toEqual([403, "private_reports"])
    const history = await admin(fake, "GET", `/admin/runs/${id}/history`)
    expect([history.status, history.body.error?.code]).toEqual([403, "private_reports"])

    const list = await admin(fake, "GET", `/admin/runs?key=${key_id}`)
    expect(list.status).toBe(200)
    const listed = list.body.runs.find((row: any) => row.id === id)
    expect(listed.summary).toBeNull()
    expect(listed.stages).toBeUndefined()
    expect(listed.failures).toBeUndefined()
    expect(listed.signals).toBeUndefined()

    const stopped = await admin(fake, "POST", `/admin/runs/${id}/stop`)
    expect(stopped.status).toBe(200)
    expect(stopped.body.summary).toBeNull()
    expect(stopped.body.stages).toBeUndefined()

    // Владельческий API не изменился: summary на месте.
    const owner = await call(fake, "GET", `/runs/${id}`, { token: key, now: t0 + 100_000 })
    expect(owner.status).toBe(200)
    expect(owner.body.summary).not.toBeNull()
  })

  it("history defaults to comparable && same_scenario, pages with a keyset cursor and supports explicit expansions", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { label: "History", hosts: ["shop.example.com", "other.example.com"] })
    const currentId = await makeRun(fake, key, "history-current", spec(), t0 + 100_000)
    const current = (await runRow(currentId))!
    const template = JSON.parse(current.spec) as Record<string, unknown>
    const insert = async (
      id: string,
      createdAt: number,
      specValue: Record<string, unknown>,
      columns: { flaw?: string | null; slo?: boolean | null; unsent?: number | null } = {},
      withSummary = true,
    ) => {
      await db.insert(runs).values({
        id,
        keyId: current.keyId,
        idempotencyKey: id,
        spec: JSON.stringify(specValue),
        ...runFactsOf(specValue as PublicRunSpec).columns,
        specHash: "hash-" + id,
        rps: 20,
        price: 1,
        status: "done",
        runTokenHash: "token-" + id,
        ...(withSummary ? await storeSummary(id, summary) : {}),
        createdAt,
        finishedAt: createdAt + 1000,
        runFlaw: columns.flaw === undefined ? null : columns.flaw,
        sloStopped: columns.slo === undefined ? false : columns.slo,
        unsentShare: columns.unsent === undefined ? 0 : columns.unsent,
        chargedAt: 0,
      })
    }
    // 3 сопоставимых с тем же сценарием (новые первыми), 2 с другим digest, 1 несопоставимый, 1 private, 1 legacy NULL.
    await insert("run_same_1", t0 + 10_000, template)
    await insert("run_same_2", t0 + 20_000, template)
    await insert("run_same_3", t0 + 30_000, template)
    await insert("run_other_1", t0 + 40_000, { ...template, digest: "digest-other" })
    await insert("run_other_2", t0 + 50_000, { ...template, digest: "digest-other" })
    await insert("run_flaw", t0 + 60_000, template, { flaw: "generator_abort" })
    await insert("run_private_candidate", t0 + 70_000, { ...template, private_reports: true })

    const first = await admin(fake, "GET", `/admin/runs/${currentId}/history?limit=2`)
    expect(first.status).toBe(200)
    expect(first.body.runs).toHaveLength(2)
    expect(first.body.runs.map((row: any) => row.run_id)).toEqual(["run_same_3", "run_same_2"])
    expect(first.body.total).toBe(3)
    expect(first.body.comparable_total).toBe(3)
    expect(first.body.next_cursor).toBeTypeOf("string")
    expect(first.body.runs.every((row: any) => row.comparable && row.same_scenario)).toBe(true)
    expect(first.body.runs[0].metrics).toMatchObject({ requests: 600, failed_rate: { samples: 600, denominator: 600 } })

    const second = await admin(
      fake,
      "GET",
      `/admin/runs/${currentId}/history?limit=2&cursor=${encodeURIComponent(first.body.next_cursor)}`,
    )
    expect(second.status).toBe(200)
    expect(second.body.runs.map((row: any) => row.run_id)).toEqual(["run_same_1"])
    expect(second.body.next_cursor).toBeNull()
    expect(second.body.total).toBe(3)

    const other = await admin(fake, "GET", `/admin/runs/${currentId}/history?limit=20&include_other_scenarios=true`)
    expect(other.status).toBe(200)
    expect(other.body.total).toBe(5)
    expect(other.body.comparable_total).toBe(3)
    expect(
      other.body.runs.some((row: any) => row.run_id === "run_other_1" && row.comparable && !row.same_scenario),
    ).toBe(true)

    const all = await admin(
      fake,
      "GET",
      `/admin/runs/${currentId}/history?limit=20&include_other_scenarios=true&include_incomparable=true`,
    )
    expect(all.status).toBe(200)
    expect(all.body.total).toBe(7)
    expect(all.body.comparable_total).toBe(3)
    const priv = all.body.runs.find((row: any) => row.run_id === "run_private_candidate")
    expect(priv).toMatchObject({ comparable: false, reasons: ["private_reports"], metrics: null })
    const flaw = all.body.runs.find((row: any) => row.run_id === "run_flaw")
    expect(flaw.reasons).toContain("run_flaw")
    expect((await admin(fake, "GET", `/admin/runs/${currentId}/history?limit=0`)).status).toBe(400)
    expect((await admin(fake, "GET", `/admin/runs/${currentId}/history?cursor=not-a-cursor`)).status).toBe(400)
  })
})
