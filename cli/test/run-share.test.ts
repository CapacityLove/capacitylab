import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// openspec run-share, задача 5: CLI `share <run-id> [--rotate] [--revoke]` и `run --share`.
const dir = mkdtempSync(join(tmpdir(), "capacitylab-run-share-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const load = join(dir, "LOAD")
expect(
  Bun.spawnSync(["bun", join(import.meta.dir, "..", "cli.ts"), "init", load, "--app", "shop.example.com"]).exitCode,
).toBe(0)

const runCli = async (args: string[], apiUrl: string) => {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CAPACITYLAB_API_URL: apiUrl,
    CAPACITYLAB_KEY: "cl_test_share_key",
  }
  const child = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env,
  })
  return {
    code: await child.exited,
    out: await new Response(child.stdout).text(),
    err: await new Response(child.stderr).text(),
  }
}

test("share <run-id>: create, --rotate, --revoke и локальные ошибки без сети", async () => {
  const calls: Array<{ method: string; path: string; body: string }> = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.text()
      calls.push({ method: request.method, path: url.pathname, body })
      if (request.method === "POST" && url.pathname === "/runs/run_abc/share") {
        const parsed = body === "" ? {} : (JSON.parse(body) as { rotate?: boolean })
        const token =
          parsed.rotate === true
            ? "rotatedToken1234567890123456789012345678901"
            : "initialToken1234567890123456789012345678901"
        return Response.json({
          run_id: "run_abc",
          url: `https://app.capacitylab.dev/s/${token}`,
          report_url: `https://app.capacitylab.dev/s/${token}/report`,
          created_at: "2026-12-13T18:00:00.000Z",
        })
      }
      if (request.method === "DELETE" && url.pathname === "/runs/run_abc/share") {
        return Response.json({ run_id: "run_abc", shared: false })
      }
      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
    },
  })
  const apiUrl = `http://localhost:${server.port}`
  try {
    // Локальные ошибки: без HTTP-запросов
    const both = await runCli(["share", "run_abc", "--rotate", "--revoke"], apiUrl)
    expect(both.code).toBe(2)
    expect(calls).toHaveLength(0)

    const sch = await runCli(["share", "sch_123"], apiUrl)
    expect(sch.code).toBe(2)
    expect(sch.err).toContain("sch_123")
    expect(calls).toHaveLength(0)

    // Создание / получение ссылки
    const created = await runCli(["share", "run_abc"], apiUrl)
    expect(created.code, created.err).toBe(0)
    expect(created.out).toContain("Share:  https://app.capacitylab.dev/s/initialToken")
    expect(created.out).toContain("Report: https://app.capacitylab.dev/s/initialToken")
    expect(created.out).toContain("Revoke: capacitylab-load share run_abc --revoke")

    // Замена ссылки
    const rotated = await runCli(["share", "run_abc", "--rotate"], apiUrl)
    expect(rotated.code, rotated.err).toBe(0)
    expect(rotated.out).toContain("Share:  https://app.capacitylab.dev/s/rotatedToken")
    expect(rotated.out).toContain("previous link revoked")
    expect(JSON.parse(calls.at(-1)!.body)).toEqual({ rotate: true })

    // Отзыв ссылки
    const revoked = await runCli(["share", "run_abc", "--revoke"], apiUrl)
    expect(revoked.code, revoked.err).toBe(0)
    expect(revoked.out).toContain("Share link revoked for run_abc.")
    expect(calls.at(-1)!.method).toBe("DELETE")
  } finally {
    server.stop(true)
  }
}, 30_000)

test("run --share: печатает ссылку до окончания прогона, работает с --detach, предупреждает при 409 share_not_allowed и отказывает на конфликтующих флагах", async () => {
  const sequence: string[] = []
  let rejectShare = false
  const doneSummary = {
    schema: "capacitylab.summary/2",
    requests: 1,
    business_operations: 1,
    rps_actual: 1,
    duration_s: 1,
    failed_rate: 0,
    statuses: { "2xx": 1 },
    unsent_dispatch: 0,
    unsent_slot: 0,
    latency_ms: { avg: 10, min: 10, med: 10, p90: 10, p95: 10, p99: 10, max: 10 },
  }
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      sequence.push(`${request.method} ${url.pathname}`)
      if (request.method === "POST" && url.pathname === "/runs") {
        return Response.json(
          {
            id: "run_live_1",
            status: "starting",
            price: 1,
            refunded: 0,
            tags: [],
            summary: null,
            error: null,
            status_url: `${url.origin}/runs/run_live_1`,
            report_url: `${url.origin}/reports/run_live_1`,
          },
          { status: 202 },
        )
      }
      if (request.method === "POST" && url.pathname === "/runs/run_live_1/share") {
        if (rejectShare) {
          return Response.json(
            { error: { code: "share_not_allowed", message: "This run keeps reports private and cannot be shared." } },
            { status: 409 },
          )
        }
        return Response.json({
          run_id: "run_live_1",
          url: "https://app.capacitylab.dev/s/liveToken123456789012345678901234567890123",
          report_url: "https://app.capacitylab.dev/s/liveToken123456789012345678901234567890123/report",
          created_at: "2026-12-13T18:00:00.000Z",
        })
      }
      if (request.method === "GET" && url.pathname === "/runs/run_live_1") {
        return Response.json({
          id: "run_live_1",
          status: "done",
          price: 1,
          refunded: 0,
          tags: [],
          summary: doneSummary,
          error: null,
          status_url: `${url.origin}/runs/run_live_1`,
          report_url: `${url.origin}/reports/run_live_1`,
          shared: !rejectShare,
        })
      }
      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
    },
  })
  const apiUrl = `http://localhost:${server.port}`
  try {
    // Несовместимые флаги — ошибка использования без HTTP-запросов
    const withAt = await runCli(
      [
        "run",
        load,
        "--target",
        "https://shop.example.com",
        "--region",
        "fra",
        "--smoke",
        "--at",
        "2026-12-14T01:00:00Z",
        "--share",
      ],
      apiUrl,
    )
    expect(withAt.code).toBe(2)
    const withWin = await runCli(
      [
        "run",
        load,
        "--target",
        "https://shop.example.com",
        "--region",
        "fra",
        "--smoke",
        "--when-window-opens",
        "--share",
      ],
      apiUrl,
    )
    expect(withWin.code).toBe(2)
    const withProg = await runCli(
      ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--program", "--share"],
      apiUrl,
    )
    expect(withProg.code).toBe(2)
    expect(sequence).toHaveLength(0)

    // Обычный прогон с --share: POST /runs → POST /runs/:id/share → GET /runs/:id
    const waited = await runCli(
      ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--smoke", "--share"],
      apiUrl,
    )
    expect(waited.code, waited.err).toBe(0)
    expect(waited.out).toContain("Share:  https://app.capacitylab.dev/s/liveToken")
    expect(sequence.slice(0, 3)).toEqual(["POST /runs", "POST /runs/run_live_1/share", "GET /runs/run_live_1"])

    // --detach с --share
    sequence.length = 0
    const detached = await runCli(
      ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--smoke", "--detach", "--share"],
      apiUrl,
    )
    expect(detached.code, detached.err).toBe(0)
    expect(detached.out).toContain("Share:  https://app.capacitylab.dev/s/liveToken")
    expect(sequence).toEqual(["POST /runs", "POST /runs/run_live_1/share"])

    // 409 share_not_allowed: предупреждение в stderr, прогон доводится до конца с кодом 0
    sequence.length = 0
    rejectShare = true
    const priv = await runCli(
      ["run", load, "--target", "https://shop.example.com", "--region", "fra", "--smoke", "--share"],
      apiUrl,
    )
    expect(priv.code, priv.err).toBe(0)
    expect(priv.err).toContain("private_reports")
    expect(sequence.slice(0, 3)).toEqual(["POST /runs", "POST /runs/run_live_1/share", "GET /runs/run_live_1"])
  } finally {
    server.stop(true)
  }
}, 30_000)
