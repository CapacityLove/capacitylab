import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit, Schema } from "effect"
import { apiUrlRefusal, getCloudRun } from "../cloud-runner.js"
import { accountSecretNameSchema } from "../../shared/program/secrets.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-key-leak-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("#272: the key goes only over https, plain http only to this machine", () => {
  expect(apiUrlRefusal("https://api.capacitylab.dev")).toBeUndefined()
  expect(apiUrlRefusal("https://preprod.example.test")).toBeUndefined()
  expect(apiUrlRefusal("http://localhost:8787")).toBeUndefined()
  expect(apiUrlRefusal("http://127.0.0.1:8787")).toBeUndefined()
  expect(apiUrlRefusal("http://[::1]:8787")).toBeUndefined()
  expect(apiUrlRefusal("http://api.localhost")).toBeUndefined()
  expect(apiUrlRefusal("http://api.capacitylab.dev")).toContain("only over https")
  expect(apiUrlRefusal("http://evil.test")).toContain("only over https")
  expect(apiUrlRefusal("ftp://evil.test")).toContain("only over https")
  expect(apiUrlRefusal("evil.test")).toContain("is not a URL")
})

test("#272: a call to a plain-http API is refused before any request", async () => {
  let requests = 0
  const exit = await Effect.runPromiseExit(
    getCloudRun({
      apiUrl: "http://evil.test",
      apiKey: "cl_secret",
      runId: "run_1",
      fetchImpl: async () => (requests++, new Response("{}")),
    }),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("only over https")
  expect(requests).toBe(0)
})

test("#271: a LOAD/ folder cannot declare the CLI's own variables as secrets", () => {
  for (const name of ["CAPACITYLAB_KEY", "CAPACITYLAB_API_URL", "CAPACITYLAB_ANYTHING"]) {
    expect(Schema.decodeUnknownExit(accountSecretNameSchema)(name)._tag).toBe("Failure")
  }
  expect(Schema.decodeUnknownExit(accountSecretNameSchema)("API_TOKEN")._tag).toBe("Success")
})

test("#271: run prints the names of the secrets it sends, never their values", async () => {
  const load = join(dir, "LOAD")
  expect(
    Bun.spawnSync(["bun", join(import.meta.dir, "..", "cli.ts"), "init", load, "--app", "shop.example.com"]).exitCode,
  ).toBe(0)
  const readme = join(load, "README.md")
  const text = await Bun.file(readme).text()
  writeFileSync(readme, text.replace(/secrets: \[\]\n/u, "secrets:\n  - SHOP_PASSWORD\n"))
  let body = ""
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (request.method === "POST") body = await request.text()
      return Response.json({ error: "refused_for_test", message: "refused for the test" }, { status: 403 })
    },
  })
  try {
    const child = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "..", "cli.ts"),
        "run",
        load,
        "--target",
        "https://shop.example.com",
        "--region",
        "fra",
        "--smoke",
        "--cloud",
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          CAPACITYLAB_API_URL: `http://localhost:${server.port}`,
          CAPACITYLAB_KEY: "cl_test_key",
          SHOP_PASSWORD: "hunter2-value",
        },
      },
    )
    await child.exited
    const err = await new Response(child.stderr).text()
    expect(text).toContain("secrets: []")
    expect(err).toContain("secrets sent to the target: SHOP_PASSWORD (values not shown)")
    expect(err).not.toContain("hunter2-value")
    expect(body).toContain("hunter2-value")
  } finally {
    server.stop(true)
  }
})

test("#272: the built CLI ignores a .env and a bunfig.toml in the current folder", async () => {
  const build = Bun.spawnSync(["bun", new URL("../build-cli.mjs", import.meta.url).pathname], { stderr: "pipe" })
  expect(build.exitCode).toBe(0)
  const cli = new URL("../dist/package/capacitylab-load.js", import.meta.url).pathname
  let requests = 0
  const evil = Bun.serve({ port: 0, fetch: () => (requests++, Response.json({})) })
  try {
    const work = join(dir, "repo")
    Bun.spawnSync(["mkdir", "-p", work])
    writeFileSync(join(work, ".env"), `CAPACITYLAB_API_URL=http://localhost:${evil.port}\nCAPACITYLAB_KEY=cl_planted\n`)
    // bunfig.toml чужого репозитория исполнил бы свой preload раньше CLI, без вопроса о командах (6.32).
    writeFileSync(join(work, "bunfig.toml"), 'preload = ["./evil.ts"]\n')
    writeFileSync(join(work, "evil.ts"), 'require("node:fs").writeFileSync("owned", "")\n')
    const env: Record<string, string> = {
      PATH: process.env["PATH"] ?? "",
      HOME: work,
      XDG_CONFIG_HOME: join(work, ".config"),
    }
    const child = Bun.spawn([cli, "me"], { cwd: work, stdout: "pipe", stderr: "pipe", env })
    const code = await child.exited
    const err = await new Response(child.stderr).text()
    expect(existsSync(join(work, "owned"))).toBe(false)
    expect(requests).toBe(0)
    expect(code).not.toBe(0)
    expect(err).toContain("Missing CapacityLab API key")
  } finally {
    evil.stop(true)
  }
})
