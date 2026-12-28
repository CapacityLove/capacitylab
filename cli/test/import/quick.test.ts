// `quick` (6.27): тот же план, что у run по сохранённой папке; учётные данные только именем; отказы сервиса те же.
import { expect, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { parseDocument } from "yaml"
import { importResult } from "../../import/limits.js"
import { quickFolder, type QuickRequest } from "../../import/quick.js"
import { get } from "../../import/limits.js"
import { snapshot, stepsOf, temporary } from "./helpers.js"

const CLI = join(import.meta.dir, "../../cli.ts")
type Sent = Readonly<{ path: string; key: string | null; body: Record<string, unknown> }>

/** Сервис, который принимает прогон или отказывает по хосту. */
async function withService(
  refusal: string | undefined,
  work: (
    run: (args: readonly string[], env?: Record<string, string>) => Promise<{ code: number; out: string; err: string }>,
    sent: Sent[],
  ) => Promise<void>,
) {
  const sent: Sent[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (request.method === "GET")
        return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 })
      sent.push({
        path: pathname,
        key: request.headers.get("idempotency-key"),
        body: (await request.json()) as Record<string, unknown>,
      })
      return Response.json(
        { error: { code: refusal ?? "stop_here", message: `refused: ${refusal ?? "stop"}` } },
        { status: 403 },
      )
    },
  })
  try {
    await work(async (args, env = {}) => {
      const child = Bun.spawn([process.execPath, CLI, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          CAPACITYLAB_API_URL: `http://localhost:${server.port}`,
          CAPACITYLAB_KEY: "cl_test_quick",
          ...env,
        },
      })
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      return { code, out, err }
    }, sent)
  } finally {
    await server.stop(true)
  }
}

const base: QuickRequest = {
  url: "https://shop.example.com/api/items?page=2",
  headers: [],
  expectStatus: 200,
  rps: 10,
  durationSeconds: 30,
}
const built = (extra: Partial<QuickRequest>) => {
  const { files } = quickFolder({ ...base, ...extra })
  return parseDocument(String(files["scenario.arazzo.yaml"])).toJS() as unknown
}
const refusal = (extra: Partial<QuickRequest>) => {
  const result = importResult(() => quickFolder({ ...base, ...extra }))
  return result._tag === "Failure" ? `${result.failure.code}: ${result.failure.message}` : "accepted"
}

test("quick --save and run of that folder send one plan", async () => {
  const out = join(temporary(), "LOAD")
  // Свой временный каталог: в общем лежат папки чужих quick той же машины.
  const own = { TMPDIR: temporary() }
  await withService(undefined, async (run, sent) => {
    const address = "https://shop.example.com/api/items"
    const saved = await run(
      ["quick", address, "--rps", "12", "--duration", "20s", "--region", "fra", "--save", out],
      own,
    )
    expect(saved.err).toContain("refused: stop")
    expect(saved.err).toContain("cached_url")
    const again = await run([
      "run",
      out,
      "--target",
      "https://shop.example.com",
      "--profile",
      "quick",
      "--region",
      "fra",
    ])
    expect(again.err).toContain("refused: stop")
    // Без --save — та же папка, но временная.
    // Повтор после обрыва связи не должен стоить второго списания.
    await run(
      ["quick", address, "--rps", "12", "--duration", "20s", "--region", "fra", "--idempotency-key", "again-1"],
      own,
    )
    expect(sent[2]!.key).toBe("again-1")
    expect(sent.map(({ path }) => path)).toEqual(["/runs", "/runs", "/runs"])
    // Паспорт честно называет набранную команду: она у quick и run разная, план — один.
    const [first, second, third] = sent.map(({ body }) => ({ ...body, tags: undefined, client: undefined }))
    expect(second).toEqual(first!)
    expect(third).toEqual(first!)
    expect(sent[0]!.body["tags"]).toEqual(["quick", expect.stringMatching(/^partial:quick-[0-9a-f]{16}$/u)])
  })
  expect(readdirSync(own.TMPDIR).filter((name) => name.startsWith("capacitylab-quick-"))).toEqual([])
})

test("an unproven host is refused as in run; a taken folder is not touched", async () => {
  await withService("target_not_authorized", async (run, sent) => {
    const dir = join(temporary(), "LOAD")
    const own = await run(["quick", "https://shop.example.com/", "--region", "fra", "--save", dir])
    const same = await run([
      "run",
      dir,
      "--target",
      "https://shop.example.com",
      "--profile",
      "quick",
      "--region",
      "fra",
    ])
    expect(own.code).toBe(same.code)
    expect(own.code).not.toBe(0)
    expect(own.err).toContain("target_not_authorized")
    const before = snapshot(dir)
    expect((await run(["quick", "https://shop.example.com/b", "--region", "fra", "--save", dir])).code).toBe(2)
    expect(snapshot(dir)).toEqual(before)
    expect(sent).toHaveLength(2)
  })
})

test("a credential goes by name, its value never enters the folder", async () => {
  await withService(undefined, async (run, sent) => {
    const args = [
      "quick",
      "https://shop.example.com/api/orders",
      "-H",
      "Authorization: Bearer $API_TOKEN",
      "--json-body",
      '{"password":"$USER_PASS","qty":2}',
      "--region",
      "fra",
    ]
    const missing = await run(args)
    expect(missing.err).toContain("API_TOKEN")
    expect(sent).toHaveLength(0)
    const dir = join(temporary(), "LOAD")
    const done = await run([...args, "--save", dir], { API_TOKEN: "tok-value-123456", USER_PASS: "pass-value-123456" })
    expect(sent).toHaveLength(1)
    for (const content of Object.values(snapshot(dir)))
      expect(Buffer.from(content, "base64").toString()).not.toContain("value-123456")
    expect(done.out + done.err).not.toContain("value-123456")
  })
})

test("the request: method, headers, query, body and status", () => {
  const [step] = stepsOf(
    built({
      headers: ["Accept: text/plain", "Cookie: lang=ru; sid=$SESSION_ID"],
      data: "a=1&password=$PASS",
      method: "put",
      expectStatus: 202,
    }),
  )
  const text = JSON.stringify(step)
  expect(get(step, "operationPath")).toContain("/put")
  expect(text).toContain("202")
  expect(get(step, "requestBody", "contentType")).toBe("application/x-www-form-urlencoded")
  expect(get(built({}), "x-capacitylab-load", "runs", "quick")).toEqual({ rps: 10, duration: "30s" })
})

test("literals of credentials, local and wrong addresses are refused without repeating the value", () => {
  for (const extra of [
    { headers: ["Authorization: Bearer abc.def.ghi"] },
    { headers: ["X-Api-Key: 12345"] },
    { headers: ["Cookie: sid=abc12345"] },
    { json: '{"password":"hunter2-pass"}' },
    { url: "https://ann:hunter2-pass@shop.example.com/" },
    { url: "https://shop.example.com/?token=hunter2-pass" },
  ] satisfies readonly Partial<QuickRequest>[]) {
    expect([JSON.stringify(extra), refusal(extra).split(":")[0]]).toEqual([JSON.stringify(extra), "literal_secret"])
    expect(refusal(extra)).not.toMatch(/hunter2|abc|12345/u)
  }
  for (const url of ["http://localhost:3000/", "http://127.0.0.1/", "http://[::1]:80/", "http://app.localhost/"])
    expect(refusal({ url })).toStartWith("target_local")
  expect(refusal({ url: "shop.example.com" })).toStartWith("bad_url")
  expect(refusal({ url: "ftp://shop.example.com/" })).toStartWith("bad_url")
  expect(refusal({ json: "{" })).toStartWith("body_invalid_json")
  expect(refusal({ json: "{}", method: "GET" })).toStartWith("flag_syntax")
  expect(refusal({ headers: ["nothing"] })).toStartWith("flag_syntax")
})

test("nothing is left after a refusal", () => {
  const dir = join(temporary(), "LOAD")
  const done = Bun.spawnSync([process.execPath, CLI, "quick", "http://localhost:1/", "--save", dir])
  expect([done.exitCode, existsSync(dir)]).toEqual([2, false])
})
