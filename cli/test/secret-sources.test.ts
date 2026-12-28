// `--secret-source`: порядок, отказы, сроки и то, что значения нигде не видны.
import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Result } from "effect"
import { findSecrets, parseSecretSource } from "../secret-sources.js"
import { initLoadFolder } from "../init.js"
import { writeFakeEngine } from "./fake-engine.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-sources-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const script = (name: string, body: string) => {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}
const settings = join(dir, "settings.json")
const find = async (names: readonly string[], raw: readonly string[], env: Record<string, string> = {}) => {
  const sources = raw.map((text) => Result.getOrThrow(parseSecretSource(text, settings)))
  const found = await Effect.runPromise(Effect.result(findSecrets(names, sources, env)))
  return Result.isFailure(found)
    ? found.failure.message
    : Object.fromEntries([...found.success].map(([name, { value, source }]) => [name, `${source}=${value}`]))
}

describe("--secret-source", () => {
  test("первый источник со значением останавливает поиск; команда зовётся один раз на нужное имя", async () => {
    const log = join(dir, "calls")
    const tool = script("tool", `echo "$1|$2" >> "${log}"; printf '%s\\n' "from-$2"`)
    expect(await find(["A", "B"], ["env", `cmd: ${tool} "a b" {name}`], { A: "one", B: "" })).toEqual({
      A: "env=one",
      B: "cmd=from-B",
    })
    expect(readFileSync(log, "utf8")).toBe("a b|B\n")
  })

  test("имя с точкой с запятой до команды не доходит", async () => {
    const touched = join(dir, "touched")
    expect(await find([`A;touch ${touched}`], [`cmd: echo {name}`])).toContain("is not a secret name")
    expect(existsSync(touched)).toBe(false)
  })

  test("команда с кодом 1: имя, источник и код, без её вывода", async () => {
    const tool = script("leaky", "echo hunter2-out; echo hunter2-err >&2; exit 1")
    expect(await find(["A"], [`cmd: ${tool} {name}`, "env"], { A: "old" })).toBe("Secret A from cmd: exit code 1")
  })

  test("висящую команду убивает через 10 с вместе с детьми", async () => {
    const pid = join(dir, "pid")
    const tool = script("hang", `sleep 60 & echo $! > "${pid}"; wait`)
    const started = Date.now()
    expect(await find(["A"], [`cmd: ${tool} {name}`])).toBe("Secret A from cmd: no answer in 10 s")
    expect(Date.now() - started).toBeLessThan(12_000)
    await Bun.sleep(100)
    // Убитый процесс исчез или ждёт родителя зомби.
    const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", readFileSync(pid, "utf8").trim()]).stdout.toString()
    expect(state.trim() === "" || state.startsWith("Z")).toBe(true)
  }, 20_000)

  test("url: повтор на 503, заголовки и путь из личных настроек, 403 — отказ без тела", async () => {
    let asked = 0
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        asked++
        if (request.url.endsWith("/DENIED")) return new Response("secret-in-body", { status: 403 })
        if (asked < 3) return new Response("", { status: 503, headers: { "retry-after": "0" } })
        return Response.json({ data: { value: `${new URL(request.url).pathname}:${request.headers.get("x-vault")}` } })
      },
    })
    try {
      const url = `http://127.0.0.1:${server.port}/v1/{name}`
      writeFileSync(
        settings,
        JSON.stringify({ secretSources: { vault: { url, headers: { "x-vault": "t" }, jsonPath: "$.data.value" } } }),
      )
      expect(await find(["A"], ["vault"])).toEqual({ A: "vault=/v1/A:t" })
      expect(asked).toBe(3)
      expect(await find(["DENIED"], ["vault"])).toBe("Secret DENIED from vault: HTTP 403")
    } finally {
      await server.stop(true)
    }
  })

  test("файл: .env целиком или по файлу на имя", async () => {
    writeFileSync(join(dir, "all.env"), "A=1\nB=\n")
    writeFileSync(join(dir, "one-B"), "two\nlines\n")
    expect(await find(["A", "B"], [`file:${dir}/all.env`, `file:${dir}/one-{name}`])).toEqual({
      A: "file=1",
      B: "file=two\nlines",
    })
    expect(await find(["A"], [`file:${dir}/none.env`])).toBe("Secret A from file: the file cannot be read")
    writeFileSync(join(dir, "one-BIG"), "x".repeat(24 * 1024 + 1))
    expect(await find(["BIG"], [`file:${dir}/one-{name}`])).toContain("24 KiB")
  })

  test("неверный источник — ошибка разбора", () => {
    for (const [raw, word] of [
      ["cmd: tool", "{name}"],
      ['cmd: tool "{name}', "quotes"],
      ["url: http://vault.example.com/{name}", "https"],
      ["nobody", "nobody"],
      ["what is this", "takes env, stdin"],
    ] as const)
      expect(Result.getOrThrow(Result.flip(parseSecretSource(raw, join(dir, "settings.json"))))).toContain(word)
  })
})

describe("--secret-source в CLI", () => {
  const load = join(dir, "LOAD")
  Result.getOrThrow(initLoadFolder(load, { application: "internal.corp" }))
  const readme = join(load, "README.md")
  writeFileSync(readme, readFileSync(readme, "utf8").replace(/^secrets:.*$/mu, "secrets: [API_KEY_ONE]"))
  const call = (
    entry: string,
    args: readonly string[],
    options: { env?: Record<string, string>; stdin?: string } = {},
  ) => {
    const res = Bun.spawnSync(["bun", new URL(`../${entry}.ts`, import.meta.url).pathname, ...args], {
      cwd: dir,
      env: { PATH: process.env["PATH"] ?? "", HOME: dir, ...options.env },
      stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
    })
    return { code: res.exitCode, text: res.stdout.toString() + res.stderr.toString() }
  }

  test("check --secrets печатает имя и источник", () => {
    const found = call("cli", ["check", "LOAD", "--secrets", "--secret-source", "env"], {
      env: { API_KEY_ONE: "v4lue-1" },
    })
    expect(found.text).toContain("secret API_KEY_ONE: env")
    expect(found.text).not.toContain("v4lue-1")
    expect(found.code).toBe(0)
    const none = call("cli", ["check", "LOAD", "--secrets"])
    expect(none.text).toContain("secret API_KEY_ONE: missing")
    expect(none.code).not.toBe(0)
  }, 30_000)

  test("run берёт значения из stdin; утечки команды нет, прогон не начат", () => {
    const engine = writeFakeEngine(dir, "complete")
    const run = (more: readonly string[], stdin?: string) =>
      call(
        "enterprise-cli",
        ["run", "LOAD", "--target", "https://10.0.0.5:8443", "--rps", "10", "--duration", "30s", ...more],
        {
          env: { CAPACITYLAB_ENGINE_BIN: engine },
          ...(stdin === undefined ? {} : { stdin }),
        },
      )
    const bad = run(["--secret-source", `cmd: ${join(dir, "leaky")} {name}`])
    expect(bad.text).toContain("Secret API_KEY_ONE from cmd: exit code 1")
    expect(bad.text).not.toContain("hunter2")
    expect(existsSync(join(dir, "capture.json"))).toBe(false)
    const good = run(["--secret-source", "stdin"], '{"API_KEY_ONE": "v4lue-2"}')
    expect(good.text).toContain("Done (offline")
    expect(good.text).not.toContain("v4lue-2")
    const twice = run(["--secret-source", "stdin", "--secret-source", "stdin"], "{}")
    expect(twice.text).toContain("given twice")
  }, 60_000)
})
