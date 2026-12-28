// 6.29: `describe` — пять примеров load-format словами, диапазоны запросов, скрытые секреты, безопасный HTML, путь CLI.
import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describeHtml, describeMarkdown, describePlan, describeText } from "../describe.js"
import { block, flowPlan, removeFlowFolders, request, type FlowParts } from "./flow-folder.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-describe-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
afterEach(removeFlowFolders)
const CLI = join(import.meta.dir, "..", "cli.ts")
const run = (...args: string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["bun", CLI, ...args], {
    env: { PATH: process.env["PATH"], HOME: root, CAPACITYLAB_API_URL: "http://127.0.0.1:9" },
  })
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() }
}

const docs = readFileSync(join(import.meta.dir, "../../landing/site/docs/load-format.md"), "utf8")
const examples = docs
  .slice(docs.indexOf("\n## 9. Examples"))
  .split("\n### ")
  .slice(1)
  .map((section) => {
    const name = section.split(" ", 1)[0]!
    const dir = join(root, name)
    mkdirSync(join(dir, "LOAD/data"), { recursive: true })
    for (const [, path, content] of section.matchAll(/^`(LOAD\/[^`]+)`:\n+```\w+\n(.*?)^```/gmsu)) {
      mkdirSync(dirname(join(dir, path!)), { recursive: true })
      writeFileSync(join(dir, path!), content!)
    }
    if (section.includes("avatar.png`: any PNG"))
      writeFileSync(join(dir, "LOAD/data/avatar.png"), Buffer.from("89504e470d0a1a0a", "hex"))
    if (section.includes("users.csv`: one column"))
      writeFileSync(join(dir, "LOAD/data/users.csv"), "email\na@example.com\nb@example.com\n")
    return { name, load: join(dir, "LOAD") }
  })

test("пример на каждый раздел 9.x справки", () => {
  expect(examples.map(({ name }) => name)).toEqual(["9.1", "9.2", "9.3", "9.4", "9.5", "9.6"])
})
for (const { name, load } of examples)
  test(`пример ${name} словами`, () => {
    const { exitCode, stdout, stderr } = run("describe", load, "--rps", "10", "--duration", "30s")
    expect(stderr).not.toContain("Error")
    expect(exitCode).toBe(0)
    expect(stdout).toMatchSnapshot()
  })

const told = (parts: FlowParts) => {
  const plan = flowPlan(parts)
  return describePlan(plan, { title: "t", loadName: "load", durationS: 60, switchedOff: [] })
}
const home = request("home")

test("ветви, циклы и повторы дают диапазон; без них — одно число", () => {
  const range = (steps: FlowParts["steps"]) => told({ steps: steps! }).workflows[0]!.requests_per_iteration
  expect(range([home, request("cart")])).toEqual({ min: 2, max: 2 })
  expect(range([home, block("again", [request("item")], {}, { repeat: 3 })])).toEqual({ min: 4, max: 4 })
  expect(range([home, block("maybe", [request("item")], {}, { when: "$steps.home.ok" })])).toEqual({ min: 1, max: 2 })
  expect(
    range([
      block(
        "wait",
        [request("poll", { outputs: { state: "$response.body#/state" } })],
        {},
        { until: "$steps.poll.outputs.state == 'done'", maxTimes: 5 },
      ),
    ]).max,
  ).toBe(5)
})

test("итерации и запросы: пик и всего", () => {
  const { load } = told({ steps: [home, request("cart")] })
  expect(load).toMatchObject({
    rates: [2],
    peak: { iterations_per_s: 2, requests_per_s: { min: 4, max: 4 } },
    iterations: 120,
    requests: { min: 240, max: 240 },
  })
})

test("секрет, записанный в сценарии, не печатается; чужое имя не становится разметкой", () => {
  // In parts: written whole it looks like a real key to a scanner.
  const secret = ["sk", "live", "0123456789abcdef01234567"].join("_")
  const description = {
    ...told({ steps: [request("home", { parameters: [{ name: "api_key", in: "query", value: secret }] })] }),
    title: "<script>alert(1)</script>\n[x](javascript:1)",
  }
  for (const text of [describeText(description), describeMarkdown(description), describeHtml(description)])
    expect(text).not.toContain(secret)
  expect(describeText(description)).toContain("hidden: looks like a secret")
  const html = describeHtml(description)
  expect(html).not.toContain("<script")
  expect(html).not.toMatch(/(?:src|href)=/u)
  expect(html).toContain("&#60;script&#62;")
  expect(describeMarkdown(description)).not.toContain("[x](")
})

test("--json, файлы и цена без ключа", () => {
  const { load } = examples[0]!
  const page = join(root, "page.html")
  const json = run("describe", load, "--html", page, "--json")
  expect(json.exitCode).toBe(0)
  const { data } = JSON.parse(json.stdout)
  expect(data.description).toMatchObject({ price_credits: null, load: { requests: { min: 150, max: 150 } } })
  expect(readFileSync(page, "utf8")).toStartWith("<!doctype html>")
  // Цену спрашивают у службы: без ключа — отказ, а не ноль.
  const priced = run("describe", load, "--price")
  expect(priced.exitCode).not.toBe(0)
  expect(priced.stdout).not.toContain("0 credits")
})

test("заглушка, пределы, группа и список подготовок сказаны словами", () => {
  const { workflows, load } = told({
    steps: [
      block("page", [home], {}, { group: "checkout", maxTotal: 10 }),
      { stepId: "pay", "x-capacitylab-load": { simulate: { duration: "1s", outcome: { fail: 0.25 } } } },
    ],
    others: [
      { workflowId: "seed", steps: [request("seed")] },
      { workflowId: "warm", steps: [request("warm")] },
    ],
    load: { setup: [{ workflow: "seed" }, { workflow: "warm" }] },
  })
  expect(workflows.map(({ id, role }) => `${role} ${id}`)).toEqual(["setup seed", "setup warm", "load buy"])
  const [page, , pay] = workflows[2]!.steps
  expect(page!.notes).toEqual(["at most 10 passes in the whole run", "measured as checkout"])
  expect(pay!.does).toBe("in place of a request, fails 25% of the time")
  expect(workflows[2]!.requests_per_iteration).toEqual({ min: 0, max: 1 })
  expect(load.requests).toEqual({ min: 2, max: 122 })
})
