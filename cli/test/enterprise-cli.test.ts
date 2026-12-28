// enterprise-cli.ts целиком: компиляция LOAD/, запуск движка (поддельного), вывод, гейт, Markdown, поиск ёмкости и
// экспорт OTLP в плане (задача 21a) и отказ от удалённого --prometheus-rw.
import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { initLoadFolder } from "../init.js"
import { writeFakeEngine } from "./fake-engine.js"

const entry = new URL("../enterprise-cli.ts", import.meta.url).pathname

function cli(dir: string, engine: string, args: readonly string[], env: Readonly<Record<string, string>> = {}) {
  const res = Bun.spawnSync(["bun", entry, ...args], {
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "", CAPACITYLAB_ENGINE_BIN: engine, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() }
}

describe("capacitylab-load-enterprise run", () => {
  it("runs LOAD/ through the engine's offline entry and writes summary/2, Markdown and the gate verdict", () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-cli-"))
    try {
      initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
      const engine = writeFakeEngine(dir, "complete")
      const out = cli(dir, engine, [
        "run",
        "LOAD",
        "--target",
        "https://10.0.0.5:8443",
        "--rps",
        "10",
        "--duration",
        "30s",
        "--summary",
        "summary.json",
        "--markdown",
        "summary.md",
        "--gate",
      ])
      expect(out.stdout).toContain("Done (offline")
      expect(out.stdout).toContain("4200 reqs")
      // Образец движка остановился по SLO: --gate выходит с кодом 3.
      expect(out.code).toBe(3)
      expect(JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")).schema).toBe("capacitylab.summary/2")
      // #300: в заголовке полный id прогона — тот же, что в строке «Done».
      const id = /Done \(offline (local_[0-9a-f-]{12})\)/u.exec(out.stdout)?.[1]
      expect(id).toBeDefined()
      const markdown = readFileSync(join(dir, "summary.md"), "utf8")
      expect(markdown).toStartWith(`### CapacityLab gate: failed (run ${id})\n`)
      expect(markdown).not.toContain("Stopped by a signal")
      // Файлы результата пишутся через временный файл и rename: временных не осталось.
      expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([])
      const captured = JSON.parse(readFileSync(join(dir, "capture.json"), "utf8"))
      expect(captured.argv[0]).toBe("run")
      expect(captured.plan.schema).toBe("capacitylab.load-plan/1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it("--live: a page while the run goes, and a taken port changes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-live-"))
    const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("other") })
    try {
      initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
      const engine = writeFakeEngine(dir, "complete")
      const args = ["run", "LOAD", "--target", "https://10.0.0.5:8443", "--profile-self", "self.jsonl"]
      const shown = cli(dir, engine, [...args, "--live"])
      expect(shown.stderr).toMatch(/^Live: http:\/\/127\.0\.0\.1:\d+\/$/mu)
      expect(JSON.parse(readFileSync(join(dir, "capture.json"), "utf8")).argv).toContain("--profile-self")
      const without = cli(dir, engine, [...args, `--live=${taken.port}`])
      expect(without.stderr).toContain(`port ${taken.port} is taken, the run goes without --live`)
      expect(without.stdout).toContain("4200 reqs")
      expect(without.code).toBe(shown.code)
      expect(cli(dir, engine, ["run", "LOAD", "--live-keep"]).code).not.toBe(0)
    } finally {
      void taken.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  // `docker stop`: SIGTERM процессу CLI доходит до движка, сводка и отчёт пишутся, код 130. Без этого прерывание
  // Effect бросало бы движок и выходило без сводки.
  it("SIGTERM stops the engine and still writes the summary and the report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-stop-"))
    try {
      initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
      const engine = writeFakeEngine(dir, "wait-for-sigterm")
      const proc = Bun.spawn(
        [
          ...["bun", entry, "run", "LOAD", "--target", "https://10.0.0.5:8443"],
          ...["--summary", "s.json", "--report", "r.html", "--markdown", "s.md"],
        ],
        {
          cwd: dir,
          env: { PATH: process.env["PATH"] ?? "", CAPACITYLAB_ENGINE_BIN: engine },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      // Движок запущен, когда он записал capture.json.
      for (let i = 0; i < 200 && !existsSync(join(dir, "capture.json")); i++) await Bun.sleep(50)
      expect(existsSync(join(dir, "capture.json"))).toBe(true)
      proc.kill("SIGTERM")
      expect(await proc.exited).toBe(130)
      expect(await new Response(proc.stderr).text()).toContain("Stopped by a signal")
      expect(JSON.parse(readFileSync(join(dir, "s.json"), "utf8")).schema).toBe("capacitylab.summary/2")
      expect(existsSync(join(dir, "r.html"))).toBe(true)
      expect(readFileSync(join(dir, "s.md"), "utf8")).toContain("\nStopped by a signal: ")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  // #561: база читается до движка; битая, старая или отсутствующая база не стоит измеренного прогона.
  it.each([
    [
      "broken.json",
      '{"schema":"capacitylab.summary/2","requests":',
      "does not contain a valid CapacityLab summary JSON",
    ],
    ["old.json", JSON.stringify({ requests: 1, latency_ms: { p95: 1 } }), "older than capacitylab.summary/2"],
    ["missing.json", undefined, "not found"],
  ] as const)(
    "refuses --baseline %s before the engine starts",
    (name, content, message) => {
      const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-baseline-"))
      try {
        initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
        if (content !== undefined) writeFileSync(join(dir, name), content)
        const engine = writeFakeEngine(dir, "complete")
        const out = cli(dir, engine, [
          "run",
          "LOAD",
          "--target",
          "https://10.0.0.5:8443",
          "--baseline",
          name,
          "--summary",
          "s.json",
        ])
        expect(out.stderr).toContain(message)
        expect(out.code).toBe(2)
        expect(existsSync(join(dir, "capture.json"))).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    30_000,
  )

  // #567: файл результата, который не записался, — предупреждение; код выхода остаётся кодом гейта.
  it("a result file that cannot be written is a warning and keeps the gate's exit code", () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-write-"))
    try {
      initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
      const engine = writeFakeEngine(dir, "complete")
      const out = cli(dir, engine, [
        "run",
        "LOAD",
        "--target",
        "https://10.0.0.5:8443",
        "--rps",
        "10",
        "--duration",
        "30s",
        "--markdown",
        "no-such-dir/summary.md",
        "--gate",
      ])
      expect(out.stderr).toContain("warning: could not write no-such-dir/summary.md")
      expect(out.stderr).not.toContain("Markdown summary written")
      expect(out.code).toBe(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it("no longer accepts --prometheus-rw", () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-prom-"))
    try {
      initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
      const engine = writeFakeEngine(dir, "complete")
      const out = cli(dir, engine, [
        "run",
        "LOAD",
        "--target",
        "https://10.0.0.5:8443",
        "--prometheus-rw",
        "https://prom.corp/api/v1/write",
      ])
      expect(out.code).not.toBe(0)
      expect(out.stdout + out.stderr).toContain("prometheus-rw")
      expect(existsSync(join(dir, "capture.json"))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

// Задача 21a: --search и --otel уходят движку в плане, как у публичного CLI; значения заголовков OTLP — только в
// файле секретов, не в плане и не в окружении движка; итог поиска и счётчики OTLP — в выводе и в отчёте.
describe("capacitylab-load-enterprise run --search --otel", () => {
  const otelEnv = {
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.corp.internal:4318",
    OTEL_EXPORTER_OTLP_HEADERS: "api-key=s3cr%3Dt",
  }
  const searchSummary = {
    search: {
      from: 10,
      to: 100,
      precision: 0.1,
      last_pass: 40,
      first_fail: 44,
      end: "precision",
      decisions: [
        { stage: "s1", start_s: 0, rps: 10, outcome: "pass", next_rps: 20 },
        { stage: "s2", start_s: 20, rps: 20, outcome: "pass", next_rps: 40 },
        { stage: "s3", start_s: 40, rps: 40, outcome: "pass", next_rps: 80 },
        { stage: "s4", start_s: 60, rps: 80, outcome: "fail", next_rps: 60, pause_s: 10 },
        { stage: "s5", start_s: 81, rps: 60, outcome: "fail", next_rps: 44, pause_s: 10 },
        { stage: "s6", start_s: 102, rps: 44, outcome: "fail" },
      ],
    },
    otlp: { exported: { points: 1200, spans: 40, seconds: 120 }, dropped: { points: 0, spans: 0, seconds: 0 } },
  }

  it("puts the search and the receiver into the plan, header values into the secrets file only", () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-search-"))
    try {
      initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
      const engine = writeFakeEngine(dir, "complete", searchSummary)
      const out = cli(
        dir,
        engine,
        [
          "run",
          "LOAD",
          "--target",
          "https://10.0.0.5:8443",
          "--search",
          "10..100",
          "--precision",
          "10%",
          "--hold",
          "20s..60s",
          "--slo",
          "p95<800ms,errors<1%",
          "--otel",
          "--report",
          "r.html",
        ],
        otelEnv,
      )
      expect(out.code).toBe(0)
      const captured = JSON.parse(readFileSync(join(dir, "capture.json"), "utf8"))
      expect(captured.plan.search).toEqual({ fromMilli: 10_000, toMilli: 100_000, precision: 0.1 })
      expect(captured.plan.adaptiveHold.minSeconds).toBe(20)
      expect(captured.plan.stopConditions.conditions[0]).toMatchObject({
        bounds: [{ metric: "latency", percentile: 95, maxMs: 800 }],
        errorRatio: 0.01,
      })
      expect(captured.plan.telemetry.otlp.endpoint).toBe("https://otel.corp.internal:4318")
      const [header] = captured.plan.telemetry.otlp.headers
      expect(header.name).toBe("api-key")
      expect(captured.plan.requiredSecretEnv).toContain(header.env)
      expect(captured.secrets[header.env]).toBe("s3cr=t")
      expect(JSON.stringify(captured.plan)).not.toContain("s3cr")
      expect(Object.keys(captured.env).filter((key) => key.startsWith("OTEL_"))).toEqual([])
      expect(out.stderr).toContain("Capacity search: 10..100 it/s, precision 10%, hold 20s..60s")
      expect(out.stderr).toContain("Telemetry: OTLP to otel.corp.internal:4318")
      expect(out.stdout).toContain("Capacity search 10..100 it/s: holds 40 it/s, fails at 44 it/s")
      expect(out.stdout).toContain("s4 at 60 s, 80 it/s: fail -> 10 s pause, 60 it/s")
      expect(out.stdout).toContain("OTLP export: sent 1200 points, 40 spans, 120 s of metrics; nothing dropped")
      const html = readFileSync(join(dir, "r.html"), "utf8")
      expect(html).toContain("Capacity search")
      expect(html).toContain("OTLP export")
      expect(out.stdout + out.stderr).not.toContain("s3cr")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it("takes telemetry from LOAD/ without --otel", () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-doc-otel-"))
    try {
      initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
      const arazzo = join(dir, "LOAD", "scenario.arazzo.yaml")
      const yaml = readFileSync(arazzo, "utf8")
      expect(yaml).toContain("x-capacitylab-load:\n")
      writeFileSync(
        arazzo,
        yaml.replace(
          "x-capacitylab-load:\n",
          "x-capacitylab-load:\n  telemetry:\n    otlp:\n      endpoint: https://otel.corp.internal\n      headers:\n        authorization: {secret: OTLP_TOKEN}\n",
        ),
      )
      const engine = writeFakeEngine(dir, "complete", {
        otlp: { exported: { points: 5, spans: 1 }, dropped: { points: 3, spans: 0 }, last_error: "connection refused" },
      })
      const out = cli(dir, engine, ["run", "LOAD", "--target", "https://10.0.0.5:8443"], { OTLP_TOKEN: "Bearer t0k" })
      expect(out.code).toBe(0)
      const captured = JSON.parse(readFileSync(join(dir, "capture.json"), "utf8"))
      const [header] = captured.plan.telemetry.otlp.headers
      expect(captured.secrets[header.env]).toBe("Bearer t0k")
      expect(out.stdout).toContain(
        "OTLP export: sent 5 points, 1 spans; dropped 3 points, 0 spans; last error: connection refused",
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([
    [["--otel"], {}, 2, "--otel needs OTEL_EXPORTER_OTLP_ENDPOINT"],
    [["--otel"], { OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel.corp.internal" }, 2, "must use https://"],
    [
      ["--otel"],
      { OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.corp.internal", OTEL_EXPORTER_OTLP_HEADERS: "novalue" },
      2,
      "entry 1 is not one",
    ],
    [["--search", "abc"], {}, 2, "from..to"],
    [["--precision", "5%"], {}, 2, "belongs to a capacity search"],
    [["--search", "10..100", "--precision", "90%"], {}, 2, "a share from 1% to 50%"],
    [["--search", "10..100", "--rps", "10"], {}, 2, "drop --rps"],
    [["--search", "0.5..100", "--slo", "p99<1s"], {}, 2, "raise from"],
  ] as const)(
    "refuses %j before the engine starts",
    (flags, env, code, message) => {
      const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-refuse-"))
      try {
        initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
        const engine = writeFakeEngine(dir, "complete")
        const out = cli(dir, engine, ["run", "LOAD", "--target", "https://10.0.0.5:8443", ...flags], env)
        expect(out.code).toBe(code)
        expect(out.stdout + out.stderr).toContain(message)
        expect(existsSync(join(dir, "capture.json"))).toBe(false)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    30_000,
  )
})
