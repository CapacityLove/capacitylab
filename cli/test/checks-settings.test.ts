// Настройки проверок, извлечения и маскировки (`x-capacitylab-load`): путь от LOAD/ до плана и `requires`.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { compileExecutionSpec } from "../spec.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Parts = Readonly<{ first?: object; second?: object; load?: object; inputs?: object; workflow?: object }>
/** Два шага `open` и `pay` одного workflow; вставки — члены объектов. */
function folder({ first, second, load, inputs, workflow }: Parts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-checks-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: []\n---\nx\n`,
  )
  const step = (id: string, extra: object = {}) => ({
    stepId: id,
    operationPath: `{$sourceDescriptions.shop.url}#/paths/~1${id}/get`,
    successCriteria: [{ condition: "$statusCode == 200" }],
    ...extra,
  })
  const document = {
    arazzo: "1.1.0",
    info: { title: "shop", version: "1" },
    sourceDescriptions: [{ name: "shop", url: "./a.yaml", type: "openapi" }],
    workflows: [{ workflowId: "buy", summary: "buy", steps: [step("open", first), step("pay", second)], ...workflow }],
    "x-capacitylab-load": {
      schema: "capacitylab.workload-arazzo/1",
      model: { kind: "open", nominalRate: 2 },
      mix: { buy: 1 },
      objective: { kind: "none" },
      units: { buy: { one: "order", many: "orders" } },
      correlation: {
        loadRunIdHeader: "x-capacitylab-load-run-id",
        profile: "capacitylab_target_telemetry",
        traceContext: "w3c",
      },
      ...(inputs === undefined ? {} : { inputs: { buy: inputs } }),
      ...load,
    },
  }
  writeFileSync(join(dir, "shop.arazzo.yaml"), JSON.stringify(document))
  return readLoadFolder(dir)
}
const refusal = (parts: Parts) => {
  const read = folder(parts)
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}
const planOf = (parts: Parts) => {
  const read = folder(parts)
  if (Result.isFailure(read)) throw new Error(formatLoadFolderRefusal(read.failure))
  return Result.getOrThrow(
    compileExecutionSpec(read.success, { target: "https://shop.example.com", rps: 2, durationSeconds: 60 }),
  ).plan
}
const block = (settings: object) => ({ "x-capacitylab-load": settings })

describe("redact", () => {
  test("имена документа и шагов складываются в одно поле плана", () => {
    const plan = planOf({ load: { redact: ["cardNumber"] }, second: block({ redact: ["X-Key", "cardNumber"] }) })
    expect(plan.redact).toEqual(["cardNumber", "X-Key"])
    expect(plan.requires).toEqual(["debug.redaction"])
    expect(planOf({}).redact).toBeUndefined()
  })
  test("пустое имя — ошибка с местом", () => {
    expect(refusal({ first: block({ redact: [""] }) })).toContain("/steps/0/x-capacitylab-load/redact/0")
  })
})

const checks = (open: object[], pay?: object[]) => ({
  load: { checks: { buy: { open, ...(pay === undefined ? {} : { pay }) } } },
})
const absent = { kind: "text_contains", expected: "Down", not: true, name: "no outage page" }
const paid = {
  name: "order taken",
  any: [
    { kind: "text_contains", expected: "paid" },
    { kind: "json_pointer_equals", pointer: "/state", expected: "wait", not: true },
  ],
}

describe("checks", () => {
  const steps = (plan: ReturnType<typeof planOf>) => plan.workflows[0]!.program.steps
  test("xml, байты и хеш: краткая запись, отказы и возможности", () => {
    const sum = "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD"
    const plan = planOf(
      checks([
        { kind: "xml", wellFormed: true },
        { kind: "xml", xpath: "/o:Order/o:Id", namespaces: { o: "urn:o" }, equals: 7 },
        { kind: "bytes", startsWith: "89 50 4E 47" },
        { kind: "bytes", at: { offset: 8, hex: "00" } },
        { kind: "hash", algorithm: "sha256", equals: `sha256:${sum}` },
        { kind: "hash", algorithm: "md5", equals: { header: "ETag" }, of: "wire" },
      ]),
    )
    expect(steps(plan)[0]!.checks).toEqual([
      { kind: "xml", wellFormed: true },
      { kind: "xml", xpath: "/o:Order/o:Id", namespaces: { o: "urn:o" }, expected: 7 },
      { kind: "bytes", hex: "89504e47", offset: 0 },
      { kind: "bytes", hex: "00", offset: 8 },
      { kind: "hash", algorithm: "sha256", expected: sum.toLowerCase() },
      { kind: "hash", algorithm: "md5", expected: "$response.header.ETag", of: "wire" },
    ])
    expect(plan.requires).toEqual(expect.arrayContaining(["check.body-hash", "check.bytes", "check.xml"]))
    expect(refusal(checks([{ kind: "xml", namespaces: {} }]))).toContain("wellFormed")
    expect(refusal(checks([{ kind: "bytes", contains: "xyz" }]))).toContain("in hex")
    expect(refusal(checks([{ kind: "hash", algorithm: "sha1", equals: sum }]))).toContain("wrong length")
  })
  test("новая форма едет у шага, прежняя — у операции", () => {
    const plan = planOf(checks([absent, paid, { kind: "text_contains", expected: "ok", severity: "warn" }]))
    expect(steps(plan)[0]!.checks?.length).toBe(3)
    expect(plan.operations.every((operation) => operation.responseChecks.length === 0)).toBe(true)
    expect(plan.requires).toEqual(["check.named-results", "check.negate-any", "check.soft"])
    const old = planOf(checks([{ kind: "text_contains", expected: "ok" }]))
    expect(steps(old)[0]!.checks).toBeUndefined()
    expect(
      old.operations.find(({ id }) => id === "GET /open")?.responseChecks.length ??
        old.operations[0]!.responseChecks.length,
    ).toBe(1)
    expect(old.requires).toBeUndefined()
  })
  test("ошибки формы указывают на место", () => {
    expect(refusal(checks([absent, absent]))).toContain("names are unique within a step")
    expect(refusal(checks([{ ...absent, name: "{$inputs.x}" }]))).toContain("constant string")
    expect(refusal(checks([{ ...paid, any: paid.any.slice(0, 1) }]))).toContain("/checks/buy/open")
    expect(refusal(checks([{ ...absent, severity: "info" }]))).toContain("/checks/buy/open/0")
  })
})

describe("outputs: regex, default, required", () => {
  const outputs = (value: object) => ({ first: { outputs: { v: value } } })
  const regex = (selector: string, extra: object = {}) => ({
    context: "$response.body",
    type: "regex",
    selector,
    ...extra,
  })

  test("a regex and an optional output reach the plan and its requirements", () => {
    const plan = planOf(outputs(regex("order-(?P<id>\\d+)", { group: "id", flags: "i", default: "" })))
    expect(plan.workflows[0]!.program.steps[0]!.outputs).toEqual({
      v: {
        context: "$response.body",
        type: "regex",
        selector: "order-(?P<id>\\d+)",
        group: "id",
        flags: "i",
        default: "",
      },
    })
    expect(plan.requires).toEqual(["extract.default", "extract.regex"])
    for (const extra of [{ groups: "object" }, { template: "$1:${id} $$" }])
      expect(planOf(outputs(regex("order-(?P<id>\\d+)", extra))).requires).toEqual([
        "extract.regex",
        "extract.regex-groups",
      ])
  })

  test("a JMESPath output and criterion reach the plan; a refusal names the character", () => {
    const output = { context: "$response.body", type: "jmespath", selector: "max_by(items, &price).id" }
    expect(planOf(outputs(output)).requires).toEqual(["extract.jmespath"])
    const criterion = (condition: string) => ({
      first: {
        successCriteria: [
          { condition: "$statusCode == 200" },
          { context: "$response.body", type: "jmespath", condition },
        ],
      },
    })
    const plan = planOf(criterion("items[?price > `10`]"))
    expect(plan.requires).toEqual(["check.jmespath"])
    expect(JSON.stringify(plan.workflows[0])).toContain(
      '{"kind":"jmespath","context":"$response.body","condition":"items[?price > `10`]"}',
    )
    const at = "/workflows/0/steps/0"
    expect(refusal(criterion("size(items)"))).toContain("character 1: JMESPath has no function size")
    expect(refusal(criterion("size(items)"))).toContain(`${at}/successCriteria/1/condition`)
    expect(refusal(outputs({ ...output, selector: "sort_by(items, price)" }))).toContain("character 16: argument 2")
    expect(refusal(outputs({ ...output, match: "first" }))).toContain("in place of match")
  })

  test("an object without a selector is a plain reference", () => {
    const plan = planOf(outputs({ context: "$response.body#/a", required: false }))
    expect(plan.workflows[0]!.program.steps[0]!.outputs).toEqual({
      v: { context: "$response.body#/a", type: "value", required: false },
    })
    expect(plan.requires).toEqual(["extract.default"])
  })

  test("check names the field of a selector that cannot work", () => {
    const at = "/workflows/0/steps/0/outputs/v"
    const cases: ReadonlyArray<readonly [object, string, string]> = [
      [regex("(?<=a)b"), `${at}/selector`, "lookahead"],
      [regex("(a)\\1"), `${at}/selector`, "back-references"],
      [regex("(a)", { group: 2 }), `${at}/group`, "no group 2"],
      [regex("(?P<id>a)", { group: "name" }), `${at}/group`, "the names id"],
      [regex("a", { flags: "x" }), at, "flags"],
      [regex("(a)", { template: "$1-$2" }), `${at}/template`, "no group 2"],
      [regex("(a)", { template: "5$" }), `${at}/template`, "written $$"],
      [regex("(a)", { template: "$1", group: 1 }), at, "exclude one another"],
      [regex("a", { groups: "object" }), `${at}/groups`, "no groups"],
      [{ context: "$response.body#/a", default: 1, required: true }, at, "never required"],
    ]
    for (const [value, pointer, message] of cases) {
      const text = refusal(outputs(value))
      expect(text).toContain(pointer)
      expect(text).toContain(message)
    }
  })
})

describe("$fn", () => {
  const post = (payload: object, inputs: object = {}) => ({
    first: { outputs: { n: "$fn.number($response.body#/n)" } },
    second: { parameters: [{ name: "X-A", in: "header", value: "$fn.base64($steps.open.outputs.n)" }], ...payload },
    ...inputs,
  })
  test("calls reach the plan as written and name their capabilities", () => {
    const plan = planOf(post({}))
    expect(plan.workflows[0]!.program.steps[1]!.parameters[0]!.value).toBe("$fn.base64($steps.open.outputs.n)")
    expect(plan.requires).toEqual(["data.fn-encoding", "data.functions"])
  })
  test("check names the place of a wrong call", () => {
    const at = (value: string, place = "query") => refusal({ first: { parameters: [{ name: "a", in: place, value }] } })
    expect(at("$fn.bse64('x')")).toContain("did you mean `base64`")
    expect(at("$fn.base64($steps.no.outputs.x)")).toContain("which is no step")
    expect(at("$fn.base64($response.body#/x)")).toContain("cannot read its own response")
    expect(at("$fn.base64_decode('eA==')")).toContain("base64(...)")
  })
})

describe("match and sources", () => {
  const output = (value: unknown) => ({ first: { outputs: { v: value } } })
  test("reach the plan and name their capabilities", () => {
    const match = { context: "$response.header.Set-Cookie", match: { sample: 2, min: 1 } }
    const plan = planOf(output(match))
    expect(plan.workflows[0]!.program.steps[0]!.outputs["v"]).toEqual({ ...match, type: "value" })
    expect(plan.requires).toEqual(["extract.match-selection"])
    expect(planOf(output("$response.bodyLength")).requires).toEqual(["extract.body-value"])
    expect(planOf(output({ context: "$response.headers", type: "regex", selector: "a" })).requires).toEqual([
      "extract.regex",
      "extract.sources",
    ])
    for (const last of ["$response.url", "$response.redirects"])
      expect(planOf(output(last)).requires).toEqual(["extract.final-url"])
    for (const fact of ["$response.tls.version", "$response.tls.cipher", "$response.remoteAddress"])
      expect(planOf(output(fact)).requires).toEqual(["tls-net.connection-facts"])
  })
  test("check refuses a wrong match", () => {
    const at = (match: unknown) => refusal(output({ context: "$response.body", type: "regex", selector: "a", match }))
    expect(at(-1)).toContain("whole number from 0")
    expect(at({ sample: 101 })).toContain("1-100")
    expect(at({ sample: 2, min: 3 })).toContain("from 0 to sample")
    expect(refusal(output({ context: "$steps.no.outputs.x", type: "regex", selector: "a" }))).toContain(
      "which is no step",
    )
  })
})

describe("transform and cookies", () => {
  const output = (value: unknown) => ({ first: { outputs: { v: value } } })
  test("reach the plan and name their capabilities", () => {
    const transform = ["trim", { replace: ["(?P<a>x)", "$1${a}$$"] }, { url: { param: "p" } }, { slice: [-2] }]
    const plan = planOf(output({ context: "$response.header.Location", transform }))
    expect(plan.workflows[0]!.program.steps[0]!.outputs["v"]).toMatchObject({ transform, type: "value" })
    expect(plan.requires).toEqual(["extract.transform", "extract.url-parts"])
    expect(planOf(output({ context: "$cookies.sid", operation: "pay" })).requires).toEqual(["extract.cookie"])
    expect(planOf(output("$response.cookie.sid")).requires).toEqual(["extract.cookie"])
  })
  test("check refuses what the engine would", () => {
    const at = (transform: unknown) => refusal(output({ context: "$response.body", transform }))
    expect(at([{ replace: ["(a)", "$2"] }])).toContain("has no group 2")
    expect(at([{ replace: ["(?=a)", ""] }])).toContain("Unsupported regular expression")
    expect(at([{ slice: [0.5] }])).toContain("whole numbers")
    expect(at(["rot13"])).toContain("transform")
    expect(refusal(output({ context: "$cookies.sid", operation: "nope" }))).toContain(
      "which no step of this scenario sends",
    )
    expect(refusal(output({ context: "$response.body", operation: "open" }))).toContain("belongs to")
  })
})

describe("checks: expressions, conditions, regex, time, size, type, cache", () => {
  const first = (plan: ReturnType<typeof planOf>) => plan.workflows[0]!.program.steps[0]!
  const row = {
    inputs: { id: { kind: "uuid" } },
    workflow: { inputs: { type: "object", properties: { id: { type: "string" } } } },
  }
  test("a check keeps its input alive and reaches the plan with its requirements", () => {
    const plan = planOf({
      ...checks([
        { kind: "json_pointer_equals", pointer: "/id", expected: "$inputs.id", when: "$response.body#/id != null" },
        { kind: "text_matches", on: "$response.header.Location", pattern: "/orders/\\d+", mode: "full" },
        { kind: "duration", max: "1.5s", phase: "first_byte" },
        { kind: "body_size", min: "1KiB", max: 4096 },
        { kind: "content_type", expected: "json" },
        { kind: "cache", expected: "hit", not: true },
      ]),
      load: {
        ...checks([]).load,
        inputs: { buy: row.inputs },
        checks: {
          buy: {
            open: [
              {
                kind: "json_pointer_equals",
                pointer: "/id",
                expected: "$inputs.id",
                when: "$response.body#/id != null",
              },
              { kind: "text_matches", on: "$response.header.Location", pattern: "/orders/\\d+", mode: "full" },
              { kind: "duration", max: "1.5s", phase: "first_byte" },
              { kind: "body_size", min: "1KiB", max: 4096 },
              { kind: "content_type", expected: "json" },
              { kind: "cache", expected: "hit" },
            ],
          },
        },
      },
      workflow: row.workflow,
    })
    const built = first(plan).checks!
    expect(built[0]).toMatchObject({
      expected: "$inputs.id",
      when: {
        kind: "expression",
        tokens: [{ kind: "reference" }, { kind: "literal", value: null }, { kind: "operator", op: "!=" }],
      },
    })
    expect(built[2]).toEqual({ kind: "duration", maxMs: 1500, phase: "first_byte" })
    expect(built[3]).toEqual({ kind: "body_size", min: 1024, max: 4096 })
    expect(Object.keys(plan.workflows[0]!.program.inputs)).toEqual(["id"])
    expect(plan.requires).toEqual([
      "check.body-size",
      "check.cdn-hit",
      "check.conditional",
      "check.content-type",
      "check.dynamic-expected",
      "check.named-results",
      "check.regex",
      "check.response-time",
    ])
  })
  test("plain text with a dollar stays a literal of the operation", () => {
    const plan = planOf(checks([{ kind: "text_contains", expected: "$5.00" }]))
    expect(first(plan).checks).toBeUndefined()
    expect(plan.requires).toBeUndefined()
  })
  test("refusals name the field", () => {
    const at = (check: object) => refusal(checks([check]))
    expect(at({ kind: "text_matches", pattern: "(?=a)" })).toContain("/checks/buy/open/0/pattern")
    expect(at({ kind: "text_matches", pattern: "$inputs.id" })).toContain("A pattern is constant")
    expect(at({ kind: "duration", max: "11m" })).toContain("/checks/buy/open/0/max")
    expect(at({ kind: "body_size" })).toContain("needs `min`, `max` or `equals`")
    expect(at({ kind: "body_size", min: "1 pound" })).toContain("/checks/buy/open/0/min")
    expect(at({ kind: "cache", expected: "stale" })).toContain("/checks/buy/open/0")
    expect(at({ kind: "text_contains", expected: "a", when: "a ==" })).toContain("/checks/buy/open/0/when")
    expect(at({ kind: "text_contains", expected: "$steps.pay.outputs.id" })).toContain("pay")
    expect(at({ kind: "text_contains", expected: "$inputs.nope" })).toContain("nope")
  })
})

describe("expectedStatuses and defaultChecks", () => {
  const statuses = (items: unknown[]) =>
    planOf({ first: { successCriteria: [], ...block({ expectedStatuses: items }) } }).operations[0]!.expectedStatuses
  test("ranges and exclusions become plain numbers", () => {
    expect(statuses(["2xx", "!204"])).toHaveLength(99)
    expect(statuses(["2xx", "!204"])).not.toContain(204)
    expect(statuses(["!404"])).toHaveLength(299)
    expect(statuses([200, "300..302", "!301"])).toEqual([200, 300, 302])
    for (const wrong of ["2XX", "6xx", "300..200", "!2xx"])
      expect(
        refusal({
          first: { successCriteria: [], ...block({ expectedStatuses: wrong === "!2xx" ? ["2xx", wrong] : [wrong] }) },
        }),
      ).toContain("/steps/0/x-capacitylab-load/expectedStatuses")
    expect(refusal({ first: block({ expectedStatuses: [200] }) })).toContain("twice")
  })
  const noError = { kind: "text_contains", expected: "Exception", not: true, name: "no exception" }
  const rules = (...list: object[]) => ({ defaultChecks: list })
  const read = (parts: Parts) =>
    Result.getOrThrow(Result.mapError(folder(parts), (failure) => new Error(formatLoadFolderRefusal(failure))))
  const checksOf = (parts: Parts) => planOf(parts).workflows[0]!.program.steps.map((step) => step.checks)
  test("default checks go before the step's own, which replace them by name", () => {
    const own = { ...noError, expected: "Fatal" }
    const load = {
      ...rules({ for: "all", checks: [noError] }),
      checks: { buy: { pay: [{ kind: "cache", expected: "hit" }, own] } },
    }
    expect(checksOf({ load })).toEqual([[noError], [{ kind: "cache", expected: "hit" }, own]] as never)
    expect(checksOf({ load, first: block({ defaultChecks: "off" }) })[0]).toBeUndefined()
    expect(read({ load }).notes).toEqual([
      "default rule 1 (all): 2 of 2 steps",
      "warning: default rule 1 makes these steps read the response body: open",
    ])
  })
  test("a rule picks steps by tag, path or operation; one that picks none is an error", () => {
    const json = { kind: "content_type", expected: "json" }
    const load = rules(
      { for: { tag: "catalog" }, checks: [json] },
      { for: { path: "/pay" }, checks: [noError], expectedStatuses: ["2xx"] },
    )
    expect(checksOf({ load, first: block({ tags: ["catalog"] }) })).toEqual([[json], [noError]] as never)
    expect(
      planOf({ load, first: block({ tags: ["catalog"] }), second: { successCriteria: [] } }).operations[1]!
        .expectedStatuses,
    ).toHaveLength(100)
    expect(refusal({ load })).toContain(
      "/x-capacitylab-load/defaultChecks/0/for: The rule for tag catalog matches no step",
    )
    expect(refusal({ load: rules({ for: "all", checks: [{ kind: "nope" }] }) })).toContain(
      "/x-capacitylab-load/defaultChecks/0/checks/0",
    )
  })
  test("HEAD and 204 steps are passed over", () => {
    const head = { operationPath: "{$sourceDescriptions.shop.url}#/paths/~1open/head" }
    const load = rules({ for: "all", checks: [noError] })
    expect(read({ load, first: head }).notes[0]).toBe("default rule 1 (all): 1 of 2 steps")
    expect(checksOf({ load, first: { successCriteria: [{ condition: "$statusCode == 204" }] } })[0]).toBeUndefined()
  })
})
