import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Result } from "effect"
import { capabilityTable, type Capability, type CapabilityId, type CapabilityTable } from "../../import/capabilities.js"
import { checkTree, get, ImportError, importResult, parseJsonFile, parseYamlFile } from "../../import/limits.js"
import { wholeWeights } from "../../import/lower.js"
import {
  generated,
  literal,
  Template,
  variable,
  type Node,
  type Plan,
  type Test,
  type Value,
} from "../../import/model.js"
import { checkOut, neighboursOf, readSources, writeFolder, writeSecrets } from "../../import/write.js"
import { NO_FORMAT_OPTIONS } from "../../import/format.js"
import { finishPlan } from "../../import/pipeline.js"
import { Reporter } from "../../import/report.js"
import { Secrets } from "../../import/secrets.js"
import { literalSecretWarning } from "../../literal-secrets.js"
import { readLoadFolder } from "../../folder.js"
import { at, codes, importPlan, plan, request, snapshot, stepsOf, temporary } from "./helpers.js"

const step = (name: string, fields = {}) => request({ name, path: literal(`/${name}`), ...fields })
const refusal = (run: () => unknown) => {
  const result = importResult(run)
  return Result.isFailure(result) ? result.failure.code : undefined
}

/** Все виды узлов сразу. */
const everything = (): readonly Node[] => [
  step("home"),
  { _tag: "Pause", minMs: 1600, maxMs: 2400, origin: at },
  { _tag: "Group", name: "Каталог", origin: at, children: [step("list"), step("item")] },
  { _tag: "Loop", count: 3, origin: at, children: [step("poll")] },
  { _tag: "Loop", count: 50, origin: at, children: [step("long")] },
  { _tag: "Loop", while: "status != done", origin: at, children: [step("wait")] },
  {
    _tag: "Loop",
    over: { variable: "sku", values: ["a", "b"] },
    origin: at,
    children: [step("sku", { path: [...literal("/sku/"), ...variable("sku")] })],
  },
  { _tag: "If", condition: "role == admin", origin: at, then: [step("admin")], otherwise: [step("user")] },
  { _tag: "If", condition: "1 == 1", known: true, origin: at, then: [step("yes")], otherwise: [step("no")] },
  {
    _tag: "Choose",
    origin: at,
    branches: [
      { weight: 3, name: "card", children: [step("card")] },
      { weight: 1, name: "cash", children: [step("cash")] },
    ],
  },
  { _tag: "Parallel", origin: at, children: [step("left"), step("right")] },
  { _tag: "Unsupported", capability: "unsupported_element", element: "JDBC Request", provides: ["row"], origin: at },
  step("row", { query: [{ name: "q", value: variable("row") }] }),
]

describe("понижение и запись", () => {
  test("пауза перед выключенным шагом остаётся в сценарии", () => {
    const off = { _tag: "Unsupported", capability: "unsupported_element", element: "x", provides: ["row"], origin: at }
    const row = step("row", { query: [{ name: "q", value: variable("row") }] })
    const pause = (ms: number): Node => ({ _tag: "Pause", minMs: ms, maxMs: ms, origin: at })
    const written = importPlan(plan([step("a"), off as Node, pause(5000), row, step("b")]))
    expect(stepsOf(written.document).find(({ stepId }) => stepId === "b")?.["x-capacitylab-client"]).toEqual({
      pause: { before: "5s" },
    })
    expect(codes(importPlan(plan([step("a"), pause(700_000), step("b")])).items)).toContain("changed/pause_shortened")
  })

  test("все виды узлов: check принимает папку, повторная запись побайтно та же", () => {
    const first = importPlan(plan(everything()))
    expect(first.checked.problem).toBeUndefined()
    expect(snapshot(first.dir)).toEqual(snapshot(importPlan(plan(everything())).dir))
    expect(new Set(codes(first.items))).toEqual(
      new Set([
        "lost/loop",
        "changed/loop_unrolled",
        "lost/condition",
        "lost/unsupported_element",
        "changed/load_missing",
      ]),
    )
    const steps = stepsOf(first.document)
    expect(steps.map(({ stepId }) => stepId)).toEqual([
      "home",
      "katalog",
      "loop",
      "loop_2",
      "wait",
      "sku",
      "sku_2",
      "admin",
      "user",
      "yes",
      "choose",
      "together",
      "row",
    ])
    expect(steps[0]!["x-capacitylab-client"]).toEqual({ pause: { after: "1600ms-2400ms" } })
    expect(steps[1]!["x-capacitylab-load"]).toMatchObject({
      group: "Каталог",
      steps: [{ stepId: "list" }, { stepId: "item" }],
    })
    expect(steps[10]!["x-capacitylab-load"]).toMatchObject({ choose: [{ name: "card", weight: 3 }, { name: "cash" }] })
    expect(first.checked.folder!.disabled.map((part) => part.step)).toEqual(["admin", "user", "row"])
    expect(first.items.find(({ code }) => code === "unsupported_element")!.dependents).toEqual(["buy/row"])
  })

  test("запрос в конце не меняет прежних имён", () => {
    const names = (nodes: readonly Node[]) => stepsOf(importPlan(plan(nodes)).document).map(({ stepId }) => stepId)
    const before = names([step("a"), step("a"), step("b")])
    expect(before).toEqual(["a", "a_2", "b"])
    expect(names([step("a"), step("a"), step("b"), step("a")]).slice(0, 3)).toEqual(before)
  })

  test("одна форма в двух workflow — один stepId, другая — свой", () => {
    const { document, checked } = importPlan(
      plan([], {
        scenarios: ["one", "two", "three"].map((name, index) => ({
          name,
          weight: 1,
          origin: at,
          nodes: [
            step(
              "order",
              index === 2 ? { method: "POST" } : { query: [{ name: "page", value: literal(String(index)) }] },
            ),
          ],
        })),
      }),
    )
    expect(checked.problem).toBeUndefined()
    expect([0, 1, 2].map((index) => stepsOf(document, index)[0]!["stepId"])).toEqual(["order", "order", "order_2"])
  })

  test("шаги после 64-го выключены с одной записью", () => {
    const { items, checked } = importPlan(plan(Array.from({ length: 70 }, (_, index) => step(`s${index}`))))
    expect(checked.problem).toBeUndefined()
    expect(checked.folder!.workload.businessOperations[0]!.steps).toHaveLength(64)
    expect(items.find(({ code }) => code === "workflow_too_long")!.dependents).toHaveLength(6)
  })

  test("случайный выбор в корне — workflow с весами", () => {
    const { document, items } = importPlan(
      plan([
        {
          _tag: "Choose",
          origin: at,
          branches: [
            { weight: 0.7, name: "browse", children: [step("a")] },
            { weight: 0.3, name: "pay", children: [step("b")] },
          ],
        },
      ]),
    )
    expect((document as { "x-capacitylab-load": { mix: unknown } })["x-capacitylab-load"].mix).toEqual({
      buy_browse: 7,
      buy_pay: 3,
    })
    expect(codes(items)).toEqual(["changed/load_missing"])
  })

  test("значения: выход шага, таблица, генератор, вставка в строку", () => {
    const { checked, document, dir } = importPlan(
      plan(
        [
          step("login", {
            extracts: [
              { name: "token", from: { kind: "json", pointer: "/token" }, origin: at, element: "" },
              { name: "unused", from: { kind: "json", pointer: "/x" }, origin: at, element: "" },
            ],
          }),
          step("order", {
            method: "POST",
            headers: [{ name: "authorization", value: [...literal("Bearer "), ...variable("token")] }],
            body: {
              kind: "json",
              contentType: "application/json",
              value: {
                sku: new Template([{ _tag: "Column", table: "goods", column: "sku" }]),
                n: new Template(generated({ kind: "random", min: 1, max: 5 }), true),
                note: new Template(literal("a$b")),
              },
            },
          }),
        ],
        { tables: { goods: { columns: ["sku", "title"], rows: [["a-1", 'x, "y"']], order: "random" } } },
      ),
    )
    expect(checked.problem).toBeUndefined()
    const [login, order] = stepsOf(document)
    expect(login!["outputs"]).toEqual({ token: "$response.body#/token" })
    expect(order!["requestBody"]).toEqual({
      contentType: "application/json",
      payload: { sku: "$inputs.goods#/sku", n: "$inputs.random", note: "a$b" },
    })
    expect(order!["parameters"]).toEqual([
      { name: "authorization", in: "header", value: "Bearer {$steps.login.outputs.token}" },
    ])
    expect(readFileSync(join(dir, "data/goods.csv"), "utf8")).toBe('sku,title\na-1,"x, ""y"""\n')
  })

  test("литерал, похожий на ссылку, экранируется; `${` в адресе записать нельзя", () => {
    const body = (text: string) => ({
      method: "POST",
      body: { kind: "json" as const, contentType: "application/json", value: { a: new Template(literal(text)) } },
    })
    const { checked, items } = importPlan(
      plan([
        step("one", body("a$b")),
        step("two", body("$5.00")),
        step("three", body("{$inputs.x}")),
        step("four", { path: literal("/a${b}") }),
      ]),
    )
    expect(checked.problem).toBeUndefined()
    expect(checked.folder!.disabled.map((part) => part.step)).toEqual(["four"])
    expect(items.find(({ code }) => code === "literal_dollar")).toMatchObject({
      level: "lost",
      needs: "data.literal-escape",
      dependents: ["buy/four"],
    })
  })
})

describe("таблица возможностей", () => {
  const block = (settings: unknown) => ({ write: () => settings })
  const isDone: Test = { op: "==", left: { value: variable("state") }, right: { literal: "done" } }
  const login = step("login", {
    extracts: [{ name: "state", from: { kind: "json", pointer: "/state" }, origin: at, element: "" }],
  })
  /** Без `write` перенос проверяется на настоящей строке таблицы. */
  const cases: readonly Readonly<{
    row: CapabilityId
    code: string
    nodes: readonly Node[]
    write?: object
    shows: string
  }>[] = [
    {
      row: "group",
      code: "changed/group_flattened",
      nodes: [{ _tag: "Group", name: "g/h", origin: at, children: [step("a")] }],
      shows: '"group":"g h"',
    },
    {
      row: "loop",
      code: "lost/loop",
      nodes: [{ _tag: "Loop", count: 50, origin: at, children: [step("a")] }],
      shows: '"repeat":50',
    },
    {
      row: "during",
      code: "lost/loop",
      nodes: [{ _tag: "Loop", duringMs: 30_000, origin: at, children: [step("a")] }],
      shows: '"during":"30s"',
    },
    {
      row: "loop_while",
      code: "lost/loop",
      nodes: [login, { _tag: "Loop", while: "x", test: { not: isDone }, origin: at, children: [step("a")] }],
      shows: `"while":"!($steps.login.outputs.state == 'done')","maxTimes":1000`,
    },
    {
      row: "loop_each",
      code: "lost/loop",
      nodes: [
        login,
        {
          _tag: "Loop",
          each: { variable: "item", list: variable("state") },
          origin: at,
          children: [step("a", { query: [{ name: "id", value: variable("item.id") }] })],
        },
      ],
      shows: '"value":"$inputs.item#/id"',
    },
    {
      row: "condition",
      code: "lost/condition",
      nodes: [
        login,
        { _tag: "If", condition: "c", test: isDone, origin: at, then: [step("a")], otherwise: [step("b")] },
      ],
      shows: `"when":"$steps.when.outcome == 'skipped'"`,
    },
    {
      row: "random_branch",
      code: "lost/random_branch",
      nodes: [
        step("z"),
        {
          _tag: "Choose",
          origin: at,
          branches: [
            { weight: 0.5, name: "b", children: [step("a")] },
            { weight: 1, name: "nothing", children: [] },
          ],
        },
      ],
      shows: '{"name":"nothing","weight":100}',
    },
    {
      row: "parallel",
      code: "changed/parallel_serialized",
      nodes: [{ _tag: "Parallel", origin: at, children: [step("a"), step("b")] }],
      shows: '"dependsOn":[]',
    },
    {
      row: "redirects",
      code: "lost/redirects",
      nodes: [step("a", { followsRedirects: true })],
      write: block({ "x-capacitylab-load": { redirects: { max: 5 } } }),
      shows: '"redirects":{"max":5}',
    },
    {
      row: "extract_regex",
      code: "lost/extractor",
      nodes: [
        step("a", {
          extracts: [
            {
              name: "v",
              from: { kind: "other", capability: "extract_regex", detail: { pattern: "id=(\\d+)", group: 1 } },
              origin: at,
              element: "x",
            },
          ],
        }),
        step("b", { query: [{ name: "q", value: variable("v") }] }),
      ],
      shows: '"type":"regex","selector":"id=(\\\\d+)","group":1',
    },
    {
      row: "status_range",
      code: "lost/check",
      nodes: [
        step("a", {
          expect: [],
          checks: [
            {
              check: { kind: "other", capability: "status_range", detail: { pattern: ["2..|304"] } },
              soft: false,
              origin: at,
              element: "2..",
            },
          ],
        }),
      ],
      shows: '"expectedStatuses":["2xx",304]',
    },
    {
      row: "literal_dollar",
      code: "lost/literal_dollar",
      nodes: [step("z"), step("a", { headers: [{ name: "x-a", value: literal("$inputs.x") }] })],
      write: block("$$inputs.x"),
      shows: '"$$inputs.x"',
    },
    {
      row: "random_string",
      code: "changed/generator_replaced",
      nodes: [step("a", { query: [{ name: "q", value: generated({ kind: "random-string", length: 5 }) }] })],
      write: block("$fn.randomString(5)"),
      shows: "$fn.randomString(5)",
    },
    {
      row: "vars",
      code: "changed/variable_inlined",
      nodes: [step("a", { query: [{ name: "q", value: variable("page") }] })],
      write: block("$vars.page"),
      shows: "$vars.page",
    },
  ]
  for (const { row, code, nodes, write, shows } of cases)
    test(`${row}: без возможности — запись, с ней — перенос`, () => {
      const source = plan(nodes, { variables: { page: { value: literal("7"), origin: at } } })
      const { write: _, ...bare } = capabilityTable[row] as Capability
      const without = importPlan(source, { ...capabilityTable, [row]: bare } as CapabilityTable)
      expect(without.checked.problem).toBeUndefined()
      expect(codes(without.items)).toContain(code)
      expect(without.items.find((item) => `${item.level}/${item.code}` === code)!.needs).toBe(
        capabilityTable[row].needs,
      )
      const table = { ...capabilityTable, [row]: { ...capabilityTable[row], ...write } } as CapabilityTable
      const withIt = importPlan(source, table)
      if (write === undefined) expect(withIt.checked.problem).toBeUndefined()
      expect(codes(withIt.items)).not.toContain(code)
      expect(JSON.stringify(withIt.document)).toContain(shows)
    })
  test("метод и мягкая проверка", () => {
    const { items, checked, document } = importPlan(
      plan([
        step("a", { checks: [{ check: { kind: "text", contains: "ok" }, soft: true, origin: at, element: "ok" }] }),
        step("b", { method: "OPTIONS" }),
        step("c", { method: "PURGE" }),
        step("d", {
          method: "GET",
          body: { kind: "json", contentType: "application/json", value: { a: new Template(literal("1")) } },
        }),
        step("e", { method: "CONNECT" }),
      ]),
    )
    expect(checked.problem).toBeUndefined()
    expect(codes(items)).toEqual(["changed/load_missing", "lost/method"])
    const [, options, purge, search, connect] = stepsOf(document)
    expect(String(options!["operationPath"])).toEndWith("/options")
    expect(get(purge, "x-capacitylab-load", "method")).toBe("PURGE")
    expect(get(search, "requestBody", "payload")).toEqual({ a: "1" })
    expect(get(connect, "x-capacitylab-load", "disabled")).toContain("CONNECT")
  })
})

describe("секреты", () => {
  const SECRET = "s3cr3t-Pa55"
  const everywhere: Value = literal(SECRET)
  const leaky = () =>
    plan([
      step("login", { method: "POST", body: { kind: "form", fields: [{ name: "password", value: everywhere }] } }),
      step("head", { headers: [{ name: "x-api-key", value: everywhere }] }),
      step("cookie", { cookies: [{ name: "session_token", value: everywhere }] }),
      step("json", {
        method: "POST",
        body: { kind: "json", contentType: "application/json", value: { a: { note: new Template(everywhere) } } },
      }),
      step("path", { path: literal(`/reset/${SECRET}`) }),
      step("text", {
        method: "POST",
        body: { kind: "text", contentType: "text/plain", value: literal(`pass is ${SECRET}!`) },
      }),
      step(`named ${SECRET}`, { path: literal("/named") }),
      { _tag: "Unsupported", capability: "script", element: `login("${SECRET}")`, provides: [], origin: at },
    ])
  test("значение не попадает ни в папку, ни в отчёт; имя одно", () => {
    const { dir, report, secrets, checked, items } = importPlan(leaky())
    expect(checked.problem).toBeUndefined()
    expect(
      Object.values(snapshot(dir))
        .map((text) => atob(text))
        .join("\n"),
    ).not.toContain("s3cr3t")
    expect(JSON.stringify(report)).not.toContain("s3cr3t")
    expect([...secrets]).toEqual([["SHOP_PASSWORD", SECRET]])
    expect(items.filter(({ code }) => code === "secret_position").flatMap(({ dependents }) => dependents)).toEqual([
      "buy/path",
      "buy/text",
    ])
    expect(items.find(({ code }) => code === "script")!.element).toBe('login("<SHOP_PASSWORD>")')
  })
  test("переменная и столбец с паролем", () => {
    const { dir, secrets, items, checked } = importPlan(
      plan(
        [
          step("a", {
            headers: [{ name: "x-key", value: variable("k") }],
            query: [{ name: "u", value: [{ _tag: "Column", table: "users", column: "login" }] }],
          }),
          step("b", {
            method: "POST",
            body: {
              kind: "form",
              fields: [{ name: "p", value: [{ _tag: "Column", table: "users", column: "password" }] }],
            },
          }),
        ],
        {
          variables: { k: { value: literal("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc_def-123"), origin: at } },
          tables: {
            users: {
              columns: ["login", "password"],
              rows: [
                ["ann", "one-Pa55word"],
                ["bob", "two-Pa55word"],
              ],
              order: "random",
            },
          },
        },
      ),
    )
    expect(checked.problem).toBeUndefined()
    expect([...secrets.keys()]).toEqual(["K"])
    expect(readFileSync(join(dir, "data/users.csv"), "utf8")).toBe("login\nann\nbob\n")
    expect(items.find(({ code }) => code === "secret_column")).toMatchObject({
      needs: "auth.secret-table",
      dependents: ["buy/b"],
    })
  })
  test("файл секретов: 0600, не перезаписывается, попадает в .gitignore", () => {
    const dir = temporary()
    const path = join(dir, ".load.env")
    expect(
      writeSecrets(
        path,
        new Map([
          ["A", " x "],
          ["B", "1\n2"],
        ]),
      ),
    ).toEqual(["B"])
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, "utf8")).toBe('A=" x "\n# B: the value has several lines, set it in the environment\n')
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".load.env\n")
    expect(() => writeSecrets(path, new Map())).toThrow()
  })
})

describe("добавление в папку", () => {
  const twice = (dir: string, source: Plan) => {
    const existing = checkOut(dir, "merge")!
    const files = finishPlan(source, {
      table: capabilityTable,
      filter: { hosts: [], include: [], exclude: [], withStatic: false },
      keepUserAgent: false,
      replacements: [],
      recording: false,
      grouping: NO_FORMAT_OPTIONS,
      source: { format: "hand", files: [{ name: "second", sha256: "1".repeat(64), bytes: 1 }] },
      report: new Reporter(),
      secrets: new Secrets(),
      existing,
    })
    return { ...files, checked: writeFolder(dir, files.files, "merge") }
  }
  const named = (name: string, nodes: readonly Node[], fields: Partial<Plan> = {}) =>
    plan([], { scenarios: [{ name, weight: 2, nodes, origin: at }], ...fields })
  const login = step("login", {
    method: "POST",
    body: { kind: "form", fields: [{ name: "password", value: literal("s3cr3t-Pa55") }] },
  })

  test("чужое остаётся, одноимённое заменяется, правка названа", () => {
    const { dir } = importPlan(plan([step("a"), login]))
    const path = join(dir, "scenario.arazzo.yaml")
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("  runs:\n", "  # мой профиль\n  runs:\n    mine: {rps: 5, duration: 1m}\n"),
    )
    const added = twice(
      dir,
      named(
        "browse",
        [
          step("a", { method: "POST" }),
          step("b", { query: [{ name: "q", value: [{ _tag: "Column", table: "t", column: "q" }] }] }),
        ],
        { tables: { t: { columns: ["q"], rows: [["1"]], order: "random" } } },
      ),
    )
    expect(added.checked.problem).toBeUndefined()
    expect(codes(added.report.items)).toEqual(["changed/load_missing"])
    const { folder } = added.checked
    expect(JSON.stringify(folder!.workload.mix)).toBe('{"buy":1,"browse":2}')
    expect(Object.keys(folder!.profiles!)).toEqual(["mine", "smoke"])
    expect(folder!.secretNames).toEqual(["SHOP_PASSWORD"])
    expect(folder!.workload.operations.map(({ id }) => id).join()).toBe("a,login,a_2,b")
    expect(readFileSync(path, "utf8")).toContain("# мой профиль")
    // Нетронутый workflow заменяется молча, правленный — с записью; секрет ушёл вместе с шагом.
    expect(codes(twice(dir, named("browse", [step("c")])).report.items)).toEqual(["changed/load_missing"])
    writeFileSync(path, readFileSync(path, "utf8").replace("/~1c/get", "/~1edited/get"))
    expect(codes(twice(dir, named("browse", [step("c")])).report.items)).toContain("changed/merged_over_edit")
    expect(twice(dir, named("buy", [step("a")])).checked.folder!.secretNames).toEqual([])
  })
  test("непустая и чужая папка", () => {
    const { dir } = importPlan(plan([step("a")]))
    const before = snapshot(dir)
    expect(refusal(() => checkOut(dir, "new"))).toBe("out_not_empty")
    expect(snapshot(dir)).toEqual(before)
    expect(checkOut(dir, "force")).toBeUndefined()
    const other = temporary()
    writeFileSync(join(other, "notes.txt"), "mine")
    for (const mode of ["force", "merge"] as const)
      expect(refusal(() => checkOut(other, mode))).toBe("out_not_load_folder")
  })
})

test("check предупреждает об учётных данных в сценарии", () => {
  const { dir } = importPlan(
    plan([
      step("a", {
        method: "POST",
        body: {
          kind: "json",
          contentType: "application/json",
          value: { user: { name: new Template(literal("test")) } },
        },
      }),
    ]),
  )
  const path = join(dir, "scenario.arazzo.yaml")
  expect(literalSecretWarning(Result.getOrThrow(readLoadFolder(dir)))).toBeUndefined()
  writeFileSync(path, readFileSync(path, "utf8").replace("name: test", "password: test"))
  expect(literalSecretWarning(Result.getOrThrow(readLoadFolder(dir)))).toContain("a body /user/password")
})

describe("пределы и диск", () => {
  test("вложенность, псевдонимы, размер", () => {
    const deep = (levels: number) => "[".repeat(levels) + "]".repeat(levels)
    expect(refusal(() => parseJsonFile(deep(64), "a"))).toBeUndefined()
    expect(refusal(() => parseJsonFile(deep(65), "a"))).toBe("too_deep")
    expect(refusal(() => checkTree(JSON.parse(deep(65)), "a"))).toBe("too_deep")
    const bomb = [
      "a: &a [x,x,x,x,x,x,x,x,x]",
      ..."bcdefgh"
        .split("")
        .map((name, index) => `${name}: &${name} [${Array(9).fill(`*${"abcdefg"[index]}`).join(",")}]`),
    ].join("\n")
    expect(refusal(() => parseYamlFile(bomb, "a"))).toBe("yaml_aliases")
    const dir = temporary()
    const big = join(dir, "big.har")
    writeFileSync(big, "")
    truncateSync(big, 101 * 2 ** 20)
    expect(refusal(() => readSources([big]))).toBe("file_too_large")
    expect(new ImportError({ code: "a", message: "b" }).code).toBe("a")
  })
  test("соседний файл — только в папке исходника", () => {
    const dir = temporary()
    mkdirSync(join(dir, "in/data"), { recursive: true })
    writeFileSync(join(dir, "outside.txt"), "no")
    writeFileSync(join(dir, "in/data/a.txt"), "yes")
    symlinkSync(join(dir, "outside.txt"), join(dir, "in/link.txt"))
    const files = neighboursOf(join(dir, "in/plan.jmx"))
    expect(new TextDecoder().decode(files.read("data/a.txt"))).toBe("yes")
    for (const reference of ["../outside.txt", "link.txt", "../../../etc/passwd", "/etc/passwd", "data", "none.txt"])
      expect(files.read(reference)).toBeUndefined()
  })
  test("папка, которую check не принял, на место не встаёт", () => {
    const dir = join(temporary(), "LOAD")
    expect(writeFolder(dir, { "README.md": "nothing" }, "new").problem).toBeDefined()
    expect(existsSync(dir)).toBe(false)
  })
  test("веса", () => {
    expect(wholeWeights([1, 2])).toEqual([1, 2])
    expect(wholeWeights([0.25, 0.75])).toEqual([25, 75])
    expect(wholeWeights([1 / 3, 2 / 3])).toEqual([500, 1000])
    expect(wholeWeights([5000, 1])).toEqual([1000, 1])
  })
  test("пустой сценарий и всё выключено", () => {
    expect(refusal(() => importPlan(plan([])))).toBe("nothing_to_import")
    const { checked, dir } = importPlan(plan([step("a", { method: "CONNECT" })]))
    expect(checked.allDisabled).toBe(true)
    expect(Result.isFailure(readLoadFolder(dir))).toBe(true)
  })
})
