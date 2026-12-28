import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// scenario-funnel, задача 5: check --share шлёт план без секретов в POST /plans/preview и печатает ссылку.
const dir = mkdtempSync(join(tmpdir(), "capacitylab-share-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const load = join(dir, "LOAD")
expect(
  Bun.spawnSync(["bun", join(import.meta.dir, "..", "cli.ts"), "init", load, "--app", "shop.example.com"]).exitCode,
).toBe(0)

test("check --share: ссылка и срок, план без секретов, ключ из --secrets-file; без --share сети нет", async () => {
  const seen: Array<{ path: string; body: Record<string, unknown>; auth: string | null }> = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      seen.push({
        path: url.pathname,
        body: (await request.json()) as Record<string, unknown>,
        auth: request.headers.get("authorization"),
      })
      return Response.json({
        url: "https://app.capacitylab.dev/account/plans/digest-x",
        digest: "digest-x",
        price: 2,
        expires_at: "2027-01-11T00:00:00.000Z",
        request_kept: true,
      })
    },
  })
  const secrets = join(dir, ".client.env")
  writeFileSync(secrets, "CAPACITYLAB_KEY=cl_from_file\nSHOP_TEST_PASSWORD=hunter2\n")
  const env: Record<string, string | undefined> = {
    ...process.env,
    CAPACITYLAB_API_URL: `http://localhost:${server.port}`,
  }
  delete env["CAPACITYLAB_KEY"]
  const cli = async (args: string[]) => {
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
  try {
    const plain = await cli(["check", load])
    expect(plain.code, plain.err).toBe(0)
    expect(seen).toHaveLength(0)

    const shared = await cli([
      "check",
      load,
      "--share",
      "--target",
      "https://shop.example.com",
      "--secrets-file",
      secrets,
    ])
    expect(shared.code, shared.err).toBe(0)
    expect(shared.out).toContain("Plan preview: https://app.capacitylab.dev/account/plans/digest-x")
    expect(shared.out).toContain("kept until 2027-01-11T00:00:00.000Z")
    expect(seen).toHaveLength(1)
    expect(seen[0]!.path).toBe("/plans/preview")
    expect(seen[0]!.auth).toBe("Bearer cl_from_file")
    expect(seen[0]!.body["secrets"]).toBeUndefined()
    expect((seen[0]!.body["spec"] as { schema: string }).schema).toBe("capacitylab.load-plan/1")
    expect(JSON.stringify(seen[0]!.body)).not.toContain("hunter2")
  } finally {
    server.stop(true)
  }
})
