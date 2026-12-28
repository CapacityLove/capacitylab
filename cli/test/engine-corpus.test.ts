// Общий корпус движка: фикстуры в test/fixtures/engine/. Входы — план от настоящего компилятора LOAD/ и заготовленные
// ответы — пишет этот файл, ожидаемое (expect, value/absent/error) проверил человек, и его же держит движок
// (blood-loadgen). Тест сверяет, что входы в файлах — те, что компилятор даёт сейчас, и что у каждого случая есть
// ожидаемое. `bun run engine-corpus` пишет входы заново и сохраняет ожидаемое; у нового случая его дописывают руками.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result, Schema } from "effect"
import { readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"
import { LoadPlan } from "../../shared/load-plan.js"
type Plan = typeof LoadPlan.Type
import { query } from "padvinder"
import { jsonPathIssues, selectJson, type JsonSelector } from "../../shared/program/json-selection.js"
import { corpusCases, type CorpusCase } from "./engine-corpus-cases.js"

const GOLDEN = join(import.meta.dir, "../../test/fixtures/engine")
const CTS = join(import.meta.dir, "../../test/fixtures/engine/rfc9535-cts/cts.json")
const WRITE = process.env.ENGINE_CORPUS_WRITE === "1"
const TARGET = "https://shop.example.com"
const LOAD_RUN_ID = "corpus-run"

function writeFolder(c: CorpusCase): string {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-corpus-"))
  const ids = [...c.workflows.matchAll(/^ {2}- workflowId: (\S+)$/gmu)].map((match) => match[1] ?? "")
  const mix = c.mix ?? [ids[0] ?? ""]
  const data = Object.keys(c.data ?? {})
  const secrets = Object.keys(c.secrets ?? {})
  writeFileSync(
    join(dir, "README.md"),
    `---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "shop.arazzo.yaml"
openapi:
  kind: "none"
${data.length ? `data:\n${data.map((file) => `  ${file.replace(/\.\w+$/u, "")}: "data/${file}"`).join("\n")}\n` : ""}secrets: [${secrets.join(", ")}]
---
Engine corpus case ${c.name}.
`,
  )
  if (data.length) mkdirSync(join(dir, "data"))
  for (const [file, text] of Object.entries(c.data ?? {})) writeFileSync(join(dir, "data", file), text)
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: "Corpus", version: "1"}
sourceDescriptions:
  - {name: target, url: "./openapi.yaml", type: openapi}
workflows:${c.workflows}
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  model: {kind: open, nominalRate: 1}
  mix: {${mix.map((id) => `${id}: 1`).join(", ")}}
  objective: {kind: none}
  units: {${mix.map((id) => `${id}: {one: "run", many: "runs"}`).join(", ")}}
  correlation: {loadRunIdHeader: "x-capacitylab-load-run-id", profile: "capacitylab_target_telemetry", traceContext: "w3c"}
${c.load ?? ""}
`,
  )
  return dir
}

function planOf(c: CorpusCase): Plan {
  const dir = writeFolder(c)
  const folder = readLoadFolder(dir)
  rmSync(dir, { recursive: true, force: true })
  if (Result.isFailure(folder)) throw new Error(`${c.name}: ${JSON.stringify(folder.failure)}`)
  const compiled = compileExecutionSpec(folder.success, { target: TARGET, smoke: true })
  if (Result.isFailure(compiled)) throw new Error(`${c.name}: ${compiled.failure}`)
  // Версия компилятора меняется с каждым выпуском CLI, а семантику плана не задаёт.
  return { ...compiled.success.plan, compilerVersion: "corpus" }
}

function workflowsCorpus() {
  const cases = []
  for (const c of corpusCases) {
    const plan = planOf(c)
    // Как при приёме в Worker (лишнее поле — отказ): схема описывает программу, но ничего из неё не вырезает.
    const wire: unknown = JSON.parse(JSON.stringify(plan))
    expect<unknown>(Schema.decodeUnknownSync(LoadPlan, { onExcessProperty: "error" })(wire)).toEqual(wire)
    cases.push({
      name: c.name,
      about: c.about,
      plan,
      run: c.run,
      iteration: c.iteration ?? 0,
      iterationInInstance: c.iterationInInstance ?? c.iteration ?? 0,
      loadRunId: LOAD_RUN_ID,
      ...(c.secrets
        ? {
            secrets: Object.fromEntries(
              Object.entries(c.secrets).map(([name, value]) => [plan.inputSecretEnvironment?.[name] as string, value]),
            ),
          }
        : {}),
      ...(c.setupOutputs ? { setupOutputs: c.setupOutputs } : {}),
      responses: c.responses,
    })
  }
  return {
    about:
      "Одна итерация workflow плана load-plan/1 (run: workflow смеси, setup или teardown) против заготовленных ответов цели, по порядку запросов. iteration — номер итерации во всём прогоне (вход iteration), iterationInInstance — на этом генераторе (row sequential). Часы стоят на 1800000000000 ms и не идут, паузы занимают 0 ms: поэтому timeout структурных шагов равен всему бюджету, а у простых шагов timeout не задан (движок тогда ждёт 60 s). expect — что делает движок: запросы (без traceparent, cookie отдельно от заголовков), учёт каждого запроса (failed с классом reason или refused; запросы setup и teardown в метрики нагрузки не идут), исход итерации, выходы setup и teardown. Секреты — по переменной окружения из inputSecretEnvironment. Вне корпуса: multipart (граница случайна) и случайные входы.",
    cases,
  }
}

/** Выражения времени исполнения: значение из ответа и запроса, сравнения условий, подстановка. */
function expressionsCorpus() {
  const response = {
    status: 201,
    headers: { "Content-Type": "application/json", "X-Request-Id": "r-1" },
    body: JSON.stringify({
      id: 7,
      name: "Lamp",
      tags: ["a", "b/c"],
      "a/b": { "m~n": 1 },
      nested: { list: [{ v: null }] },
      empty: "",
    }),
  }
  const request = {
    url: `${TARGET}/api/things?q=a+b&q=second&e=%E2%82%AC`,
    method: "POST",
    path: { id: "7" },
    query: { q: "a b", e: "€" },
    header: { "x-tenant": "acme" },
    body: { name: "lamp", items: [{ sku: "A1" }] },
  }
  const selectors: unknown[] = [
    "$statusCode",
    "$url",
    "$method",
    "$response.body",
    "$response.body#/id",
    "$response.body#/tags/1",
    "$response.body#/a~1b/m~0n",
    "$response.body#/nested/list/0/v",
    "$response.body#/missing",
    "$response.body#/tags/01",
    "$response.body#/empty",
    "$response.header.x-request-id",
    "$response.header.Missing",
    "$request.query.q",
    "$request.query.e",
    "$request.header.X-Tenant",
    "$request.path.id",
    "$request.body#/items/0/sku",
    "$request.body",
    { context: "$response.body", selector: "$.tags[*]", type: "jsonpath" },
    { context: "$response.body", selector: "$.tags[0]", type: "jsonpath" },
    { context: "$response.body", selector: "$.nope", type: "jsonpath" },
    { context: "$response.body", selector: "/name", type: "jsonpointer" },
    { context: "$response.body", selector: "$..v", type: { type: "jsonpath", version: "rfc9535" } },
  ]
  const html = {
    status: 200,
    headers: {},
    body: `<meta name="csrf-token" content="m1"><INPUT name="_token" value="a&quot;b"><input name="_token" value="second">`,
  }
  const htmlSelectors = [
    { context: "$response.body", selector: "//meta[@name='csrf-token']/@content", type: "xpath" },
    { context: "$response.body", selector: "//input[@name='_token']/@value", type: "xpath" },
    { context: "$response.body", selector: "//input[@name='none']/@value", type: "xpath" },
  ]
  const values: unknown[] = [0, 1, 2.5, "2", " 2 ", "2.50", "abc", "ABC", "", true, false, null, [1], { a: 1 }, "1e3"]
  const rights: unknown[] = [2, "2", "abc", true, null, 0]
  const comparisons = []
  for (const left of values)
    for (const op of ["==", "!=", "<", "<=", ">", ">="])
      for (const right of rights) comparisons.push({ left, op, right })
  const scope: Record<string, unknown> = {
    "$inputs.n": 7,
    "$inputs.s": "a b",
    "$inputs.b": false,
    "$inputs.o": { k: 1 },
    "$inputs.z": null,
  }
  const templates = [
    "id-{$inputs.n}",
    "{$inputs.s}/{$inputs.b}",
    "{$inputs.o}",
    "{$inputs.z}",
    "{$inputs.n} and {$inputs",
    "{$inputs.missing}",
    "{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}{$inputs.s}",
  ]
  return {
    about:
      "selectors: значение выражения для ответа response и того, что шаг отправил, request (разобранный запрос, как его видят выражения; разбор URL — в workflows.json); absent — значения нет, error — шаг проваливается. comparisons: условие left op right (error — условие неверно). interpolations: подстановка {$...} в строку при scope (не больше 64 байт).",
    response,
    request,
    selectors: selectors.map((selector) => ({ selector })),
    html,
    htmlSelectors: htmlSelectors.map((selector) => ({ selector })),
    comparisons,
    scope,
    interpolations: templates.map((text) => ({ text })),
  }
}

const RESULTS = ["value", "absent", "error"]
const EXPRESSION_LISTS = ["selectors", "htmlSelectors", "comparisons", "interpolations"]

/** Убирает из корпуса ожидаемое движка; без него у каждого случая должно остаться ровно ожидаемое. */
function inputsOf(file: string, corpus: any): unknown {
  const copy = structuredClone(corpus)
  if (file === "workflows.json")
    for (const c of copy.cases) {
      expect([c.name, c.expect !== undefined]).toEqual([c.name, true])
      delete c.expect
    }
  else
    for (const list of EXPRESSION_LISTS)
      for (const entry of copy[list]) {
        expect([entry, RESULTS.filter((key) => key in entry).length]).toEqual([entry, 1])
        for (const key of RESULTS) delete entry[key]
      }
  return copy
}

/** Новые входы с прежним ожидаемым: случай workflow узнаётся по имени, строка выражений — по своим входам. */
function withExpected(file: string, inputs: any, written: any): unknown {
  const next = JSON.parse(JSON.stringify(inputs))
  if (file === "workflows.json") {
    const expected = new Map(written.cases.map((c: any) => [c.name, c.expect]))
    for (const c of next.cases) c.expect = expected.get(c.name)
    return next
  }
  const own = (entry: any) => JSON.stringify(Object.entries(entry).filter(([key]) => !RESULTS.includes(key)))
  for (const list of EXPRESSION_LISTS) {
    const expected = new Map(written[list].map((entry: any) => [own(entry), entry]))
    next[list] = next[list].map((entry: any) => expected.get(own(entry)) ?? entry)
  }
  return next
}

function check(file: string, inputs: unknown) {
  const path = join(GOLDEN, file)
  const written = JSON.parse(readFileSync(path, "utf8"))
  if (WRITE) writeFileSync(path, `${JSON.stringify(withExpected(file, inputs, written), null, 1)}\n`)
  else expect(inputsOf(file, written)).toEqual(JSON.parse(JSON.stringify(inputs)))
}

test("every workflow corpus input is what the compiler gives now", () => {
  const corpus = workflowsCorpus()
  // Корпус покрывает и простой список шагов, и структурный интерпретатор, отказ и setup.
  expect(corpus.cases.length).toBe(corpusCases.length)
  expect(corpus.cases.some((c) => (c.plan.workflows[0]?.program as { program?: unknown }).program !== undefined)).toBe(
    true,
  )
  check("workflows.json", corpus)
})

test("every corpus plan passes the service's schema unchanged", () => {
  for (const { plan } of workflowsCorpus().cases)
    expect(Schema.decodeUnknownSync(LoadPlan, { onExcessProperty: "error" })(plan)).toEqual(plan as LoadPlan)
})

test("every expression corpus input is current and has an engine result", () => {
  check("expressions.json", expressionsCorpus())
})

// Спека «Workflow semantics equal the TypeScript contracts»: выборка shared/program даёт то же, что движок.
test("the CLI JSON selection gives the engine's value for every corpus selector", () => {
  const corpus = JSON.parse(readFileSync(join(GOLDEN, "expressions.json"), "utf8"))
  const lists = [
    [JSON.parse(corpus.response.body), corpus.selectors],
    [corpus.html.body, corpus.htmlSelectors],
  ] as const
  let checked = 0
  for (const [context, entries] of lists)
    for (const entry of entries as Array<{ selector: unknown; value?: unknown; absent?: true }>) {
      if (typeof entry.selector !== "object") continue
      const got = selectJson(entry.selector as JsonSelector, context)
      expect([entry.selector, got === undefined ? { absent: true } : { value: got }]).toEqual([
        entry.selector,
        entry.absent ? { absent: true } : { value: entry.value },
      ])
      checked++
    }
  expect(checked).toBe(8)
})

/**
 * Где JSONPath CLI (проверка @swaggerexpert/jsonpath, вычисление padvinder 0.9.0) расходится с официальным набором
 * RFC 9535. Движок проходит набор целиком, поэтому здесь проверка `check` и движок дают разное.
 */
const CLI_JSONPATH_DEVIATIONS: Readonly<Record<string, string>> = {
  "filter, strings are ordered by Unicode scalar value": "строки сравниваются по UTF-16, а не по кодовым точкам",
  "functions, match, caret is an ordinary character": "^ в I-Regexp — обычный символ, padvinder считает его якорем",
  "functions, match, dollar is an ordinary character": "$ в I-Regexp — обычный символ, padvinder считает его якорем",
  "functions, match, caret in the middle": "^ в I-Regexp — обычный символ, padvinder считает его якорем",
  "functions, match, dollar in the middle": "$ в I-Regexp — обычный символ, padvinder считает его якорем",
  "functions, search, caret is an ordinary character": "^ в I-Regexp — обычный символ, padvinder считает его якорем",
  "functions, search, dollar is an ordinary character": "$ в I-Regexp — обычный символ, padvinder считает его якорем",
}

type CtsCase = {
  name: string
  selector: string
  document?: unknown
  result?: unknown[]
  results?: unknown[][]
  invalid_selector?: boolean
}

test("the CLI JSONPath passes the RFC 9535 compliance suite except the listed deviations", () => {
  const cases: CtsCase[] = JSON.parse(readFileSync(CTS, "utf8")).tests
  expect(cases.length).toBe(753)
  expect(cases.filter((c) => /\b(match|search)\(/u.test(c.selector)).length).toBeGreaterThan(50)
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
  const deviating: string[] = []
  for (const c of cases) {
    // Как compiled() в shared/program/json-selection.ts: сначала грамматика RFC, потом вычисление padvinder
    // с теми же пределами (они там не экспортированы; набор их не достигает).
    const valid = jsonPathIssues(c.selector).length === 0
    let passed: boolean
    if (c.invalid_selector) passed = !valid
    else if (!valid) passed = false
    else {
      const nodes = query(c.selector, {}, { maxNodes: 65_536, maxDepth: 64, maxResults: 4096 })(c.document)
      passed = c.result ? same(nodes, c.result) : (c.results ?? []).some((result) => same(nodes, result))
    }
    if (!passed) deviating.push(c.name)
  }
  expect(deviating.sort()).toEqual(Object.keys(CLI_JSONPATH_DEVIATIONS).sort())
})
