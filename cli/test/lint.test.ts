import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder, type ParsedLoadFolder } from "../folder.js"
import { adviceLines, adviceOf } from "../lint/index.js"
import { flowFolder, flowRefusal, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

const dirs: string[] = []
afterEach(() => {
  removeFlowFolders()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Адрес меняется, тело ответа проверяется, запрос один: советов нет. */
const takes = (...names: string[]) => ({
  inputs: { type: "object", properties: Object.fromEntries(names.map((name) => [name, {}])) },
})
const changing = { parameters: [{ name: "id", in: "query", value: "$inputs.id" }] }
const looksInside = {
  successCriteria: [{ condition: "$statusCode == 200" }, { condition: "$response.body#/ok == true" }],
}
const step = (id: string, extra = {}, method = "get") => request(id, { ...changing, ...looksInside, ...extra }, method)
const clean: FlowParts = {
  workflow: takes("id"),
  steps: [step("home")],
  load: { inputs: { buy: { id: { kind: "uuid" } } } },
}
const json = (payload: unknown) => ({ requestBody: { contentType: "application/json", payload } })
const closed = { model: { kind: "closed", users: 5, maxRate: 5 } }
const rowInput = { buy: { id: { kind: "uuid" }, row: { kind: "row", data: "people", order: "random" } } }
const secretInput = { buy: { id: { kind: "uuid" }, key: { kind: "secret", name: "PASSWORD" } } }

const opened = (parts: FlowParts): ParsedLoadFolder => {
  const folder = flowFolder(parts)
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  return folder.success
}
const codes = (parts: FlowParts) => adviceOf(opened(parts)).map(({ code, place }) => `${code} ${place}`)

test("a clean folder gets no advice", () => expect(codes(clean)).toEqual([]))

test.each<readonly [string, FlowParts]>([
  ["cached_url buy.home GET /home", { ...clean, steps: [step("home", { parameters: [] })] }],
  [
    "few_samples profile short",
    { ...clean, load: { ...clean.load, runs: { short: { rps: 1, duration: "10s", stop: "none" } } } },
  ],
  ["status_only buy", { ...clean, steps: [request("home", changing)] }],
  ["no_pauses buy", { ...clean, steps: [step("a"), step("b"), step("c")] }],
  [
    "few_rows buy.row",
    {
      ...clean,
      workflow: takes("id", "row"),
      tables: { people: "name\nann\nbob\n" },
      load: { ...closed, inputs: rowInput },
    },
  ],
  [
    "single_login buy.login",
    {
      ...clean,
      workflow: takes("id", "key"),
      secrets: ["PASSWORD"],
      steps: [step("login", json({ user: "ann", password: "$inputs.key" }), "post")],
      load: { inputs: secretInput, secrets: ["PASSWORD"] },
    },
  ],
  [
    "literal_token buy.home header X-Trace",
    {
      ...clean,
      steps: [
        step("home", {
          parameters: [
            ...changing.parameters,
            { name: "X-Trace", in: "header", value: "3fa85f64-5717-4562-b3fc-2c963f66afa6" },
          ],
        }),
      ],
    },
  ],
  [
    "foreign_host sourceDescriptions.other",
    {
      ...clean,
      sources: ["shop", "api", "other"],
      urls: ["https://www.example.com", "https://api.example.com", "https://cdn.other.net"],
    },
  ],
  ["constant_body buy.add POST /add", { ...clean, steps: [step("add", json({ item: 1 }), "post")] }],
])("only %s", (expected, parts) => expect(codes(parts)).toEqual([expected]))

test("a pause, a think time or a reason in lint answers no_pauses", () => {
  const steps = [step("a"), step("b"), step("c")]
  expect(
    codes({
      ...clean,
      steps: [step("a", { "x-capacitylab-client": { pause: { after: "1s" } } }), step("b"), step("c")],
    }),
  ).toEqual([])
  expect(codes({ ...clean, steps, load: { ...clean.load, model: { ...closed.model, think: "2s" } } })).toEqual([])
  expect(codes({ ...clean, steps, load: { ...clean.load, lint: { no_pauses: "a robot" } } })).toEqual([])
})

test("an unknown code or an empty reason in lint is refused", () => {
  expect(flowRefusal({ ...clean, load: { ...clean.load, lint: { literal_tokn: "x" } } })).toContain(
    'x-capacitylab-load/lint/literal_tokn: Unknown code "literal_tokn"; did you mean literal_token?',
  )
  expect(flowRefusal({ ...clean, load: { ...clean.load, lint: { no_pauses: "" } } })).toContain("Say why")
  expect(flowRefusal({ ...clean, load: { ...clean.load, lint: ["no_pauses"] } })).toContain("lint maps a code")
})

test("lint does not change the digest", () => {
  const off = opened({ ...clean, load: { ...clean.load, lint: { no_pauses: "a robot" } } })
  expect(off.digest).toEqual(opened(clean).digest)
})

test("three places of a rule are printed, then the number of the others", () => {
  const steps = ["a", "b", "c", "d", "e"].map((id) =>
    step(id, { ...json({ item: 1 }), "x-capacitylab-client": { pause: { after: "1s" } } }, "post"),
  )
  const lines = adviceLines(adviceOf(opened({ ...clean, steps })))
  expect(lines).toHaveLength(4)
  expect(lines.at(-1)).toBe("advice [constant_body] and 2 more")
})

/** Папка примера §`section` load-format.md: файлы — блоки кода после строки «`LOAD/…`:». */
function example(section: string): ParsedLoadFolder {
  const text = readFileSync(join(import.meta.dir, "../../landing/site/docs/load-format.md"), "utf8")
  const body = text.split(`\n### ${section} `)[1]!.split("\n### ")[0]!
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-lint-"))
  dirs.push(dir)
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  for (const [, path, content] of body.matchAll(/`LOAD\/([^`]+)`:\n\n```\w+\n([\s\S]*?)```/gu)) write(path!, content!)
  if (section === "9.4") write("data/avatar.png", "png")
  if (section === "9.5") write("data/users.csv", "email\nann@example.com\n")
  const folder = readLoadFolder(dir)
  if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
  return folder.success
}

test.each([
  ["9.1", ["cached_url home.home GET /", "status_only home"]],
  [
    "9.2",
    [
      "cached_url browse.list GET /api/products",
      "cached_url browse.product GET /api/products/{productId}",
      "status_only browse",
      "no_pauses checkout",
      "single_login add_to_cart.login",
      "single_login checkout.login",
    ],
  ],
  ["9.3", ["single_login orders.token"]],
  ["9.4", ["status_only upload"]],
  [
    "9.5",
    ["cached_url account.loginPage GET /accounts/login/", "cached_url account.me GET /account/", "no_pauses account"],
  ],
])("the advice on example %s of load-format.md", (section, expected) =>
  expect(adviceOf(example(section)).map(({ code, place }) => `${code} ${place}`)).toEqual(expected),
)

test("check --strict ends with 2 when there is advice, and --json carries it", () => {
  const check = (parts: FlowParts, ...flags: string[]) => {
    const run = Bun.spawnSync(["bun", join(import.meta.dir, "../cli.ts"), "check", opened(parts).dir, ...flags])
    return { code: run.exitCode, out: run.stdout.toString() }
  }
  const advised = { ...clean, steps: [request("home", changing)] }
  expect(check(clean, "--strict").code).toBe(0)
  expect(check(advised).code).toBe(0)
  const strict = check(advised, "--strict", "--json")
  expect(strict.code).toBe(2)
  expect(JSON.parse(strict.out)).toMatchObject({
    exit_code: 2,
    // В том же списке и другие предупреждения `check`: у папки нет региона.
    warnings: expect.arrayContaining([expect.objectContaining({ code: "status_only", place: "buy" })]),
  })
}, 30_000) // три запуска CLI
