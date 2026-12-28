import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// agent/agent.py — Python без зависимостей: его тесты на unittest, здесь их запускает `bun run test`.
test("agent.py: unittest", () => {
  const run = Bun.spawnSync(["python3", "-I", "-B", "test_agent.py", "-v"], {
    cwd: import.meta.dir,
    stderr: "pipe",
    stdout: "pipe",
  })
  const output = run.stderr.toString()
  if (run.exitCode !== 0) console.error(output)
  expect(run.exitCode).toBe(0)
  expect(output).toContain("OK")
})

// Агент отказывается от задания с чужим именем в окружении: Worker должен слать ровно его список.
test("agent.py знает те же имена окружения, что шлёт Worker", async () => {
  const names = (text: string, pattern: RegExp) =>
    pattern
      .exec(text)![1]!
      .match(/[A-Z_]{2,}/g)!
      .sort()
  const read = (path: string) => Bun.file(`${import.meta.dir}/${path}`).text()
  expect(names(await read("agent.py"), /^JOB_ENV = \{([^}]*)\}/m)).toEqual(
    names(await read("../src/agent.ts"), /^ {2}env: \{([^}]*)\}/m),
  )
})

// Срок машины держит вход образа: зависший движок (SIGSTOP) сам не выйдет.
test("entrypoint.sh убивает зависший движок после срока и не мешает обычному", () => {
  const dir = mkdtempSync(join(tmpdir(), "entrypoint-"))
  try {
    const text = readFileSync(`${import.meta.dir}/../generator/entrypoint.sh`, "utf8")
    expect(text).toContain("$((MAX_SECONDS + 120))")
    writeFileSync(join(dir, "entrypoint.sh"), text.replace("$((MAX_SECONDS + 120))", "$((MAX_SECONDS + 1))"))
    const run = (engine: string, seconds: string) => {
      writeFileSync(join(dir, "capacitylab-engine"), `#!/bin/sh\n${engine}\n`)
      chmodSync(join(dir, "capacitylab-engine"), 0o755)
      const at = performance.now()
      const { exitCode, stdout } = Bun.spawnSync(["sh", join(dir, "entrypoint.sh")], {
        env: { PATH: process.env["PATH"] ?? "", MAX_SECONDS: seconds },
        timeout: 20_000,
      })
      return { exitCode, out: stdout.toString(), seconds: (performance.now() - at) / 1000 }
    }
    const stuck = run("kill -STOP $$", "1")
    expect(stuck.exitCode).not.toBe(0)
    expect(stuck.seconds).toBeGreaterThan(1.5)
    expect(stuck.seconds).toBeLessThan(6)
    expect(run('echo "$1 $MAX_SECONDS"; exit 7', "60")).toMatchObject({ exitCode: 7, out: "run 60\n" })
    expect(run("exit 3", "soon").exitCode).toBe(3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
