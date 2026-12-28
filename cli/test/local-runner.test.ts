import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { type BundleSources, strangeStarts } from "../public-bundle.js"
import { readLoadFolder } from "../folder.js"
import { runEnding } from "../../shared/analysis/ending.js"
import { evaluateGate } from "../gate.js"
import { initLoadFolder } from "../init.js"
import { offlineBaseline, runLoadLocally } from "../local-runner.js"
import { renderRunHtmlReport } from "../report.js"
import { compileExecutionSpec } from "../spec.js"
import { writeFakeEngine } from "./fake-engine.js"

function compiled(dir: string) {
  const loadDir = join(dir, "LOAD")
  initLoadFolder(loadDir, { application: "internal.corp" })
  const parsed = readLoadFolder(loadDir)
  if (Result.isFailure(parsed)) throw new Error("LOAD/ did not parse")
  const res = compileExecutionSpec(parsed.success, { target: "https://10.0.0.5:8443", rps: 10, durationSeconds: 30 })
  if (Result.isFailure(res)) throw new Error(res.failure)
  return res.success
}

describe("Enterprise offline local-runner", () => {
  it("--machines: the engine coordinates, the secrets go only when asked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-machines-test-"))
    try {
      const machines = { parts: 3, listen: "10.0.0.5:7070", codeFile: join(dir, "run.code"), weights: "1,1,2" }
      const run = await runLoadLocally({
        compiled: compiled(dir),
        secrets: { CAPACITYLAB_SECRET_0: "v" },
        engineBin: writeFakeEngine(dir, "complete"),
        runId: "local_many",
        machines: { ...machines, sendSecrets: true },
      })
      expect(run.run.status).toBe("done")
      const { argv } = JSON.parse(readFileSync(join(dir, "capture.json"), "utf8"))
      expect(argv[0]).toBe("coordinate")
      expect(argv.slice(7, 15)).toEqual([
        ...["--parts", "3", "--listen", "10.0.0.5:7070"],
        ...["--code-file", join(dir, "run.code"), "--weights", "1,1,2"],
      ])
      expect(argv).toContain("--send-secrets")
      expect(argv).not.toContain("--secrets")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("runs the engine with the plan, 0600 secrets, clean env and TLS flags; offline baseline and local HTML report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-local-test-"))
    try {
      const caPath = join(dir, "ca.pem")
      const certPath = join(dir, "client.crt")
      const keyPath = join(dir, "client.key")
      writeFileSync(caPath, "FAKE CA")
      writeFileSync(certPath, "FAKE CERT")
      writeFileSync(keyPath, "FAKE KEY")
      // Сводка базы: p95 = 1 ms; в образце движка p95 выше, гейт ловит регресс.
      const baselinePath = join(dir, "prev-summary.json")
      writeFileSync(
        baselinePath,
        JSON.stringify({
          schema: "capacitylab.summary/2",
          precision: "exact",
          requests: 300,
          failed_rate: 0,
          unsent_dispatch: 0,
          unsent_slot: 0,
          rps_actual: 10,
          duration_s: 30,
          latency_ms: { avg: 1, min: 1, med: 1, p90: 1, p95: 1, p99: 1, max: 1 },
          statuses: { "2xx": 300 },
          business_operations: 300,
        }),
      )
      const engine = writeFakeEngine(dir, "complete")
      const progress: number[] = []
      const logs: string[] = []
      const plan = compiled(dir)
      const previous = offlineBaseline(baselinePath, plan, undefined)
      if (Result.isFailure(previous)) throw new Error(previous.failure)
      const result = await runLoadLocally({
        compiled: plan,
        secrets: { CAPACITYLAB_SECRET_0: "top-secret-value" },
        engineBin: engine,
        runId: "local_test",
        caCertPath: caPath,
        clientCertPath: certPath,
        clientKeyPath: keyPath,
        previous: previous.success,
        env: {
          PATH: process.env["PATH"],
          HTTPS_PROXY: "http://proxy.corp:3128",
          UNRELATED_PARENT_SECRET: "must-not-leak",
        },
        onProgress: (p) => progress.push(p.elapsed_s),
        onOutput: (chunk) => logs.push(chunk),
      })

      expect(result.engineExitCode).toBe(0)
      expect(result.run.status).toBe("done")
      expect(result.run.report_url).toBeNull()
      expect(result.run.target?.local).toBe(true)
      expect(result.run.target?.origin).toBe("https://10.0.0.5:8443")
      expect(progress).toEqual([1, 2])
      expect(logs.join("")).toContain("engine: started")

      const captured = JSON.parse(readFileSync(join(dir, "capture.json"), "utf8"))
      // 1. Офлайн-вход движка: план и сводка файлами, TLS клиента флагами.
      expect(captured.argv.slice(0, 1)).toEqual(["run"])
      expect(captured.argv).toContain("--summary")
      expect(captured.argv).toEqual(
        expect.arrayContaining([
          "--run-id",
          "local_test",
          "--ca-cert",
          caPath,
          "--client-cert",
          certPath,
          "--client-key",
          keyPath,
        ]),
      )
      expect(captured.plan).toEqual(JSON.parse(JSON.stringify(plan.plan)))
      // 2. Чистое окружение: секретов родителя нет, прокси движок получает (отказ от него — флаг `--no-proxy`).
      expect(captured.env.UNRELATED_PARENT_SECRET).toBeUndefined()
      expect(captured.env.HTTPS_PROXY).toBe("http://proxy.corp:3128")
      // 3. Секреты — в файле 0600, не в argv; файлы удалены после прогона.
      expect(captured.secretsMode).toBe(0o600)
      expect(captured.planMode).toBe(0o600)
      expect(captured.secrets).toEqual({ CAPACITYLAB_SECRET_0: "top-secret-value" })
      expect(captured.argv.join(" ")).not.toContain("top-secret-value")
      expect(existsSync(captured.secretsPath)).toBe(false)

      // 4. Сравнение с офлайн-базой и гейт.
      expect(result.run.summary?.previous?.latency_ms.p95).toBe(1)
      const gate = evaluateGate(result.run.summary!, { maxErrorRatio: 1, maxP95Regression: 0.2 })
      expect(gate.passed).toBe(false)
      // Офлайн-снимок собран общим сборщиком: у базы есть число ответов для правил сравнения.
      expect(result.run.summary?.previous?.requests).toBe(300)
      // Прогон — лестница, база — постоянная частота: p95 всего прогона не сравнивают (в нём ступени перегрузки),
      // gate падает на остановке по SLO, а не на «регрессе» p95 смешанных ступеней.
      expect(gate.failures.join(" ")).toContain("stopped on an SLO breach")
      expect(gate.failures.join(" ")).not.toContain("p95 of all requests")

      // 5. Локальный отчёт и сводка summary/2 (файлы пишет enterprise-cli).
      const html = renderRunHtmlReport(result.run, { local: true })
      expect(html).toContain("Load test report")
      expect(html).toContain("locally in the offline runner")
      expect(result.run.summary?.schema).toBe("capacitylab.summary/2")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("forwards SIGTERM to the engine and keeps the summary of a stopped run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-local-stop-"))
    try {
      const engine = writeFakeEngine(dir, "wait-for-sigterm")
      const result = await runLoadLocally({
        compiled: compiled(dir),
        secrets: {},
        engineBin: engine,
        onProgress: (p) => {
          // Как `docker stop`: SIGTERM процессу CLI на первом снимке.
          if (p.elapsed_s === 1) process.kill(process.pid, "SIGTERM")
        },
      })
      expect(result.engineExitCode).toBe(0)
      expect(result.stopped).toBe(true)
      expect(result.run.status).toBe("done")
      expect(result.run.summary?.generator_abort).toBeUndefined()
      expect(process.listenerCount("SIGTERM")).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("--stop-grace goes to the engine, in milliseconds (2.72)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-local-grace-"))
    try {
      const engineBin = writeFakeEngine(dir, "complete")
      await runLoadLocally({ compiled: compiled(dir), secrets: {}, engineBin, stopGraceS: 30 })
      const { argv } = JSON.parse(readFileSync(join(dir, "capture.json"), "utf8")) as { argv: string[] }
      expect(argv.slice(argv.indexOf("--stop-grace"), argv.indexOf("--stop-grace") + 2)).toEqual([
        "--stop-grace",
        "30000ms",
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a second signal kills an engine that does not stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-local-kill-"))
    try {
      const started = Date.now()
      const result = await runLoadLocally({
        compiled: compiled(dir),
        secrets: {},
        engineBin: writeFakeEngine(dir, "ignore-sigterm"),
        onProgress: () => {
          process.kill(process.pid, "SIGTERM")
          setTimeout(() => process.kill(process.pid, "SIGINT"), 200)
        },
      })
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(result.engineExitCode).toBe(130)
      expect(result.run.status).toBe("failed")
      expect(process.listenerCount("SIGTERM") + process.listenerCount("SIGINT") + process.listenerCount("exit")).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("marks an aborted engine run as generator_abort with the engine's reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-local-abort-"))
    try {
      const result = await runLoadLocally({
        compiled: compiled(dir),
        secrets: {},
        engineBin: writeFakeEngine(dir, "abort"),
      })
      expect(runEnding(result.run).reason).toBe("generator_failed")
      expect(result.run.summary?.generator_abort).toEqual({ exit_code: 1, reason: "setup failed: http_error at login" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a summary cut short (second Ctrl+C, SIGKILL) fails the run with its reason instead of throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-local-cut-"))
    try {
      const result = await runLoadLocally({
        compiled: compiled(dir),
        secrets: {},
        engineBin: writeFakeEngine(dir, "truncated-summary"),
      })
      expect(runEnding(result.run).reason).toBe("generator_failed")
      expect(result.run.status).toBe("failed")
      expect(result.run.error).toBe("the engine wrote a summary that is not capacitylab.summary/2")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("fails without a summary when the engine refuses the plan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-local-refuse-"))
    try {
      const result = await runLoadLocally({
        compiled: compiled(dir),
        secrets: {},
        engineBin: writeFakeEngine(dir, "no-summary"),
      })
      expect(runEnding(result.run).reason).toBe("generator_failed")
      expect(result.run.status).toBe("failed")
      expect(result.run.error).toContain("exited with code 2")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses half an mTLS pair before starting the engine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cl-local-mtls-"))
    try {
      const cert = join(dir, "client.crt")
      writeFileSync(cert, "FAKE CERT")
      await expect(
        runLoadLocally({
          compiled: compiled(dir),
          secrets: {},
          engineBin: join(dir, "no-engine"),
          clientCertPath: cert,
        }),
      ).rejects.toThrow("--client-cert and --client-key")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("the CLI builds (cli/build-cli.mjs) and has the local runner", () => {
    // build-cli.mjs checks the built file itself and fails when a file off its list starts programs, transitive
    // imports included.
    const build = Bun.spawnSync(["bun", new URL("../build-cli.mjs", import.meta.url).pathname], { stderr: "pipe" })
    expect(build.stderr.toString()).toBe("")
    expect(build.exitCode).toBe(0)
  })

  it("the build refuses a start of a program outside the list", async () => {
    const bundle = async (file: string) => {
      const built = await Bun.build({
        entrypoints: [new URL(`../${file}`, import.meta.url).pathname],
        target: "bun",
        minify: true,
        sourcemap: "external",
      })
      const text = async (kind: string) => built.outputs.find((output) => output.kind === kind)!.text()
      return { code: await text("entry-point"), map: JSON.parse(await text("sourcemap")) as BundleSources }
    }
    const { code, map } = await bundle("cli.ts")
    expect(strangeStarts(code, map)).toEqual([])
    const stranger = { sources: ["../local-runner.ts"], sourcesContent: ['import { spawn } from "node:child_process"'] }
    expect(strangeStarts(code, stranger)).toEqual(["../local-runner.ts starts programs"])
    // Разрешён ровно один новый вызов и ровно в этом файле.
    const starts = (path: string, text: string) => strangeStarts(code, { sources: [path], sourcesContent: [text] })
    expect(starts("../../prepare-command.ts", "Bun.spawn([])")).toEqual([])
    expect(starts("../../prepare-command.ts", "Bun.spawn([]); Bun.spawnSync([])")).toHaveLength(1)
    expect(starts("../../commands/prepare-command.ts", "Bun.spawn([])")).toHaveLength(1)
    expect(starts("../../my-prepare-command.ts", "Bun.spawn([])")).toHaveLength(1)
    expect(starts("../../folder.ts", "Bun.spawn([])")).toHaveLength(1)
    // Другие пути к запуску: свойство по имени, оболочка Bun, вынутая функция, импорт и загрузка чужого кода.
    for (const text of [
      'Bun["spawn"]([])',
      "Bun.$`id`",
      "const { spawn } = Bun",
      "const start = Bun.spawn",
      'import { $ } from "bun"',
      'import { dlopen } from "bun:ffi"',
    ])
      expect(starts("../../folder.ts", text), text).toHaveLength(1)
    expect(starts("../../prepare-command.ts", "Bun.spawn([]); Bun.$`id`")).toHaveLength(1)
    expect(strangeStarts(`${code};Bun.spawnSync(["engine"])`, map)).toHaveLength(1)
    expect(strangeStarts(code.replaceAll("xdg-open", "engine"), map)).toHaveLength(1)
  })
})
