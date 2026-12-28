// Настройки HTTP-клиента: от LOAD/ до плана, `requires` и отказа `check`.
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { httpVersionWarnings, poolWarnings } from "../network.js"
import { compileExecutionSpec, planRefusals } from "../spec.js"
import {
  browserCacheWarnings,
  longTimeoutWarning,
  methodWarnings,
  packingWarning,
  redirectWarning,
} from "../arazzo/http-settings.js"
import { bodyBytesOf } from "../../shared/analysis/snapshot.js"
import { resolveLoadSettings } from "../arazzo/load-settings.js"
import { engineDrainS, engineLoadOf } from "../../shared/engine-load.js"
import { capabilityRefusal, ENGINES, requirementsOf } from "../../shared/requirements.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Block = Readonly<Record<string, unknown>>
type Parts = Readonly<{ load?: Block; workflow?: Block; step?: Block; other?: Block; secrets?: readonly string[] }>
/** Два источника и workflow `buy` из шагов `cart` (shop) и `charge` (pay); `step` и `other` — поля этих шагов. */
function folderDir({ load = {}, workflow = {}, step = {}, other = {}, secrets = [] }: Parts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-http-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: ${JSON.stringify(secrets)}\n---\nx\n`,
  )
  const one = (stepId: string, source: string, fields: Block) => ({
    stepId,
    operationPath: `{$sourceDescriptions.${source}.url}#/paths/~1${stepId}/get`,
    successCriteria: [{ condition: "$statusCode == 200" }],
    ...fields,
  })
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    JSON.stringify({
      arazzo: "1.1.0",
      info: { title: "shop", version: "1" },
      sourceDescriptions: ["shop", "pay"].map((name) => ({ name, url: `./${name}.yaml`, type: "openapi" })),
      workflows: [
        {
          workflowId: "buy",
          summary: "buy",
          ...workflow,
          steps: [one("cart", "shop", step), one("charge", "pay", other)],
        },
      ],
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
        ...(secrets.length === 0 ? {} : { secrets }),
        ...load,
      },
    }),
  )
  return dir
}
const folder = (parts: Parts = {}) => readLoadFolder(folderDir(parts))
const settings = (block: Block): Block => ({ "x-capacitylab-load": block })
const refusal = (parts: Parts) => {
  const read = folder(parts)
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}
const targets = { shop: "https://shop.example.com", pay: "https://pay.example.com" }
const planOf = (parts: Parts) =>
  Result.getOrThrow(compileExecutionSpec(Result.getOrThrow(folder(parts)), { targets, rps: 2, durationSeconds: 60 }))
    .plan
const httpOf = (parts: Parts) => planOf(parts).workflows[0]!.program.steps.map((step) => step.http)

test("timeouts: ближний уровень заменяет объект целиком, единицы становятся миллисекундами", () => {
  const parts = {
    load: { timeouts: { connect: "2s", firstByte: "5s" }, sources: { pay: { timeouts: { tls: "500ms" } } } },
    step: { timeout: 300_000, ...settings({ timeouts: { firstByte: "4m" } }) },
  }
  expect(httpOf(parts)).toEqual([{ timeouts: { firstByte: 240_000 } }, { timeouts: { tls: 500 } }])
  const plan = planOf(parts)
  expect(plan.requires).toEqual(["robustness.timeouts"])
  expect(capabilityRefusal(plan, ENGINES.blood)).toBeUndefined()
  expect(planRefusals(Result.getOrThrow(folder(parts))).join()).toContain("robustness.timeouts (steps cart, charge)")
  expect(httpOf({})).toEqual([undefined, undefined])
})

test("timeouts: неверный срок и срок этапа длиннее срока шага — ошибка с местом", () => {
  expect(refusal({ load: { timeouts: { connect: "2m" } } })).toContain(
    "/x-capacitylab-load/timeouts/connect: connect is 100ms…1m",
  )
  expect(refusal({ load: { timeouts: { idle: 5 } } })).toContain("/x-capacitylab-load/timeouts/idle")
  expect(refusal({ load: { timeouts: {} } })).toContain("/x-capacitylab-load/timeouts")
  expect(refusal({ step: { timeout: 1000, ...settings({ timeouts: { firstByte: "5s" } }) } })).toContain(
    "/workflows/0/steps/0/x-capacitylab-load/timeouts: timeouts.firstByte (5000 ms) is longer than the whole request",
  )
  expect(refusal({ step: { timeout: 600_001 } })).toContain("/workflows/0/steps/0/timeout")
})

test("долгий срок шага входит в доработку прогона, а check о нём предупреждает", () => {
  const plan = planOf({ step: { timeout: 600_000 } })
  expect(engineDrainS(plan)).toBeGreaterThanOrEqual(600)
  expect(plan.requires).toBeUndefined()
  const { workload } = Result.getOrThrow(folder({ step: { timeout: 90_000 } }))
  expect(longTimeoutWarning(workload.businessOperations.flatMap(({ steps }) => steps))).toContain(
    "step cart may wait up to 90s",
  )
  expect(longTimeoutWarning(planOf({}).workflows[0]!.program.steps)).toBeUndefined()
})

test("redirects: ближний уровень, `off` снимает, `max` без значения — 10", () => {
  const parts = {
    load: { redirects: { max: 5, keepMethodOn302: true }, allowHosts: ["login.example.com", "b.example.com:8443"] },
    other: settings({ redirects: "off" }),
  }
  expect(httpOf(parts)).toEqual([{ redirects: { max: 5, keepMethodOn302: true } }, undefined])
  expect(httpOf({ step: settings({ redirects: {} }) })).toEqual([{ redirects: { max: 10 } }, undefined])
  const plan = planOf(parts)
  expect(plan.allowHosts).toEqual(["login.example.com", "b.example.com:8443"])
  expect(plan.requires).toEqual(["http.redirect-safety", "http.redirects"])
  expect(capabilityRefusal(plan, ENGINES.blood)).toBeUndefined()
  expect(planOf({ load: { redirects: "off" } }).requires).toBeUndefined()
  // Машине считаются оба запроса цепочки и её переходы: (1 + 5) и 1 при двух итерациях в секунду.
  expect(engineLoadOf(plan).load.requestRate).toBe(14)
})

test("redirects: чужие значения и хост со схемой — ошибка с местом", () => {
  expect(refusal({ load: { redirects: { max: 21 } } })).toContain("/x-capacitylab-load/redirects")
  for (const host of ["https://login.example.com", "login.example.com/x", "*.example.com", "a@b.example.com", ""])
    expect(refusal({ load: { allowHosts: [host] } })).toContain("/x-capacitylab-load/allowHosts/0: an entry is `host`")
  expect(refusal({ step: settings({ allowHosts: ["a.example.com"] }) })).toContain("write it on the document")
})

test("redirects: шаг WebSocket ключ не принимает, а унаследованное значение не получает", () => {
  const socket = { "x-capacitylab-websocket": {}, ...settings({ redirects: { max: 2 } }) }
  expect(refusal({ step: socket })).toContain(
    "/workflows/0/steps/0/x-capacitylab-load/redirects: `redirects` is a setting of HTTP requests",
  )
  const read = resolveLoadSettings({
    "x-capacitylab-load": { redirects: { max: 2 }, timeouts: { connect: "2s" } },
    workflows: [{ steps: [{ "x-capacitylab-websocket": {} }, {}] }],
  })
  expect(read.step(0, 0, "shop")).toEqual({ http: { timeouts: { connect: 2000 } } })
  expect(read.step(0, 1, "shop")).toEqual({ http: { timeouts: { connect: 2000 }, redirects: { max: 2 } } })
})

test("redirects: check предупреждает о шаге, который ждёт сам переход", () => {
  const warned = (condition: string) =>
    redirectWarning(
      Result.getOrThrow(
        folder({ load: { redirects: { max: 2 } }, step: { successCriteria: [{ condition }] } }),
      ).workload.businessOperations.flatMap(({ steps }) => steps),
    )
  expect(warned("$statusCode == 302")).toContain("step cart expects a 3xx")
  expect(warned("$statusCode == 200")).toBeUndefined()
})

test("compression: список кодировок доходит до плана, `off` на шаге его снимает", () => {
  const all = ["gzip", "deflate", "br", "zstd"] as const
  const parts = { load: { compression: { lenient: true } }, other: settings({ compression: "off" }) }
  expect(httpOf(parts)).toEqual([{ compression: { accept: all, lenient: true } }, undefined])
  expect(planOf(parts).requires).toEqual(["http.accept-encoding", "http.decompress-br-zstd", "http.decompress-gzip"])
  const gzip = planOf({ step: settings({ compression: { accept: ["gzip"] } }) })
  expect(gzip.requires).toEqual(["http.accept-encoding", "http.decompress-gzip"])
  for (const accept of [["lzma"], [], ["gzip", "gzip"]])
    expect(refusal({ load: { compression: { accept } } })).toContain("/x-capacitylab-load/compression")
})

test("размер ответа сравнивается распакованным: включённое сжатие его не меняет", () => {
  const row = { requests: 10, bytes_in: 200, bytes_decoded: 1000 }
  expect(bodyBytesOf({ ...row, encodings: { br: 10 } })).toBe(1000)
  expect(bodyBytesOf({ ...row, encodings: { br: 9 } })).toBe(200)
  expect(bodyBytesOf({ requests: 10, bytes_in: 1000 })).toBe(1000)
})

const at = (method: string) => ({ operationPath: `{$sourceDescriptions.shop.url}#/paths/~1img${method}` })
const json = { requestBody: { contentType: "application/json", payload: { a: 1 } } }

test("method: чего нет в OpenAPI, называет шаг; план требует новый движок", () => {
  const purge = planOf({ step: { ...at(""), ...settings({ method: "PURGE" }) } })
  expect(purge.operations[0]).toMatchObject({ method: "PURGE", path: "/img" })
  expect(purge.requires).toEqual(["http.methods"])
  expect(planOf({ step: { ...at("/options"), ...json } }).requires).toEqual(["http.body-any-method", "http.methods"])
  expect(planOf({ step: { ...at("/get"), ...json } }).requires).toEqual(["http.body-any-method"])
  expect(planOf({ step: { ...at("/delete"), ...json } }).requires).toBeUndefined()
})

test("method: опечатка, CONNECT, метод дважды и ни разу, тело у HEAD — отказ", () => {
  const named = (method: string, path = at("")) => refusal({ step: { ...path, ...settings({ method }) } })
  expect(named("PSOT")).toContain("did you mean POST?")
  expect(named("PUGE")).toContain("did you mean PURGE?")
  for (const method of ["CONNECT", "purge", "A B"]) expect(named(method)).toContain("except CONNECT")
  expect(named("PURGE", at("/get"))).toContain("already names the method GET")
  expect(refusal({ step: at("") })).toContain("names no method")
  for (const method of ["/head", "/trace"])
    expect(refusal({ step: { ...at(method), ...json } })).toContain("cannot declare a body")
  expect(refusal({ load: { method: "PURGE" } })).toContain("not a setting of the document")
})

test("method: предупреждения о незнакомом методе и теле у GET", () => {
  const warned = (method: string, body?: unknown) => methodWarnings([{ id: "a", method, body }])
  expect(warned("PURGE")).toEqual([])
  expect(warned("GET")).toEqual([])
  expect(warned("WARMUP")[0]).toContain("a (WARMUP)")
  expect(warned("GET", {})[0]).toContain("drop the body")
})

test("query: списки и настройки параметра доходят до плана, обычные параметры остаются в адресе операции", () => {
  const tags = { name: "tag", in: "query", value: ["new", "$inputs.tag"] }
  const plain = { name: "page", in: "query", value: "1" }
  const path = { name: "path", in: "query", value: "a/b:c" }
  const input = { inputs: { type: "object", properties: { tag: { type: "string" } } } }
  const load = { inputs: { buy: { tag: { kind: "uuid" } } } }
  const plan = planOf({
    load,
    workflow: input,
    step: {
      parameters: [tags, plain, path],
      ...settings({ query: { tag: { explode: false }, path: { allowReserved: true } } }),
    },
  })
  expect(plan.operations[0]!.path).toBe("/cart?page=1")
  expect(plan.workflows[0]!.program.steps[0]!.parameters).toEqual([
    { in: "query", name: "tag", value: ["new", "$inputs.tag"], explode: false },
    { in: "query", name: "path", value: "a/b:c", allowReserved: true },
  ])
  expect(plan.requires).toEqual(["http.query-params"])
  expect(planOf({ step: { parameters: [plain, path] } }).requires).toBeUndefined()
})

test("query: имя без параметра, список не в адресе, объект и повтор имени — отказ", () => {
  const one = (parameters: readonly unknown[], query?: Block) =>
    refusal({ step: { parameters, ...(query === undefined ? {} : settings({ query })) } })
  const tag = { name: "tag", in: "query", value: "a" }
  expect(one([tag], { tags: { explode: false } })).toContain("no query parameter `tags`")
  expect(one([tag], { tag: {} })).toContain("/query/tag")
  expect(one([{ ...tag, in: "header", value: ["a"] }])).toContain("Only a query parameter takes a list")
  expect(one([{ ...tag, value: { a: 1 } }])).toContain("/parameters/0")
  expect(one([{ ...tag, value: [{ a: 1 }] }])).toContain("/parameters/0")
  expect(one([{ ...tag, value: Array(101).fill("a") }])).toContain("/parameters/0")
  expect(one([tag, tag])).toContain("write them as one list")
})

test("url: адрес из ответа идёт в план выражением, путь операции заполнять не нужно", () => {
  const cart = { outputs: { next: "$response.body#/next" } }
  const next = (fields: Block, url = "$steps.cart.outputs.next") => ({
    step: cart,
    other: { ...fields, ...settings({ url }) },
  })
  const plan = planOf(next({ operationPath: "{$sourceDescriptions.pay.url}#/paths/~1items~1{id}/get" }))
  expect(plan.workflows[0]!.program.steps[1]!.http).toEqual({ url: "$steps.cart.outputs.next" })
  expect(plan.operations[1]!.path).toBe("/items/{id}")
  expect(plan.requires).toEqual(["http.dynamic-url"])
  const query = (value: unknown) => refusal(next({ parameters: [{ name: "page", in: "query", value }] }))
  expect(query("1")).toContain("`url` is the whole address")
  expect(query("$steps.cart.outputs.next")).toContain("`url` is the whole address")
  expect(refusal(next({}, "$steps.nope.outputs.next"))).toContain("nope")
  expect(refusal(next({}, "$response.header.Location"))).toContain("outside the expression grammar")
})

const post = { operationPath: "{$sourceDescriptions.pay.url}#/paths/~1login/post" }
const loginForm = { from: "$steps.cart", selector: "form#login", submit: "button", fields: { user: "a", old: null } }

test("form: шаг-страница получает скрытый выход, соседи выхода `type: form` — свои", () => {
  const f = { context: "$response.body", type: "form", selector: "form" } as const
  const plan = planOf({
    step: { outputs: { f } },
    other: {
      ...post,
      parameters: [{ name: "X-Action", in: "header", value: "$steps.cart.outputs.f.action" }],
      ...settings({ form: loginForm }),
    },
  })
  const [page, send] = plan.workflows[0]!.program.steps
  expect(page!.outputs).toEqual({
    f,
    "f--action": { ...f, part: "action" },
    "form-charge": {
      context: "$response.body",
      type: "form",
      selector: "form#login",
      part: "whole",
      submit: "button",
    },
  })
  expect(send!.parameters[0]!.value).toBe("$steps.cart.outputs.f--action")
  expect(send!.http).toEqual({ form: { ...loginForm, from: "$steps.cart.outputs.form-charge" } })
  expect(plan.requires).toEqual(["extract.html-form"])
})

test("follow: ссылка из страницы, путь операции заполнять не нужно", () => {
  const follow = { from: "$steps.cart", selector: "a.product", match: "random" } as const
  const plan = planOf({
    other: { operationPath: "{$sourceDescriptions.pay.url}#/paths/~1items~1{id}/get", ...settings({ follow }) },
  })
  const [page, open] = plan.workflows[0]!.program.steps
  expect(page!.outputs).toEqual({
    "follow-charge": { context: "$response.body", type: "links", selector: "a.product" },
  })
  expect(open!.http).toEqual({ follow: { ...follow, from: "$steps.cart.outputs.follow-charge" } })
  expect(plan.requires).toEqual(["extract.html-form"])
})

test("form и follow: отказ называет место в документе", () => {
  const form = (fields: Block, more: Block = {}, step: Block = post) =>
    refusal({ other: { ...step, ...settings({ form: { ...loginForm, ...fields }, ...more }) } })
  expect(form({ from: "$steps.nope" })).toContain("`nope` is no step of this workflow")
  expect(form({ selector: "a:hover" })).toContain("/steps/1/x-capacitylab-load/form/selector")
  expect(form({ choose: "last" })).toContain("/form/choose")
  expect(form({}, { url: "$steps.cart.outputs.f" })).toContain("`form` and `url` do not go together")
  expect(form({}, {}, { ...post, requestBody: { contentType: "application/json", payload: {} } })).toContain(
    "`form` makes the body itself",
  )
  expect(form({}, {}, { operationPath: "{$sourceDescriptions.pay.url}#/paths/~1login/put" })).toContain(
    "and the operation is PUT",
  )
  const output = (value: Block) =>
    refusal({ step: { outputs: { f: { context: "$response.body", type: "form", selector: "form", ...value } } } })
  expect(output({ match: "all" })).toContain("type: form has only")
  expect(output({ submit: "a:hover" })).toContain("CSS selector")
  expect(output({ context: "$statusCode" })).toContain("context is $response.body")
})

test("trace: вид заголовков у шага, спаны итераций от документа, off по имени операции", () => {
  const trace = { propagation: ["w3c", "b3"], baggage: { tenant: "a" }, hosts: ["pay.example"] } as const
  const plan = planOf({ load: { trace: { ...trace, off: ["charge"] } } })
  const steps = plan.workflows[0]!.program.steps
  expect(steps.map(({ http }) => http)).toEqual([{ trace }, { trace: "off" }])
  expect(plan.trace).toEqual({ iterations: true })
  expect(plan.requires).toEqual(["debug.run-trace", "debug.server-trace-link"])
  const step = planOf({ step: settings({ trace: "off" }) })
  expect([step.trace, step.requires]).toEqual([undefined, ["debug.server-trace-link"]])
  const off = planOf({ load: { trace: "off" } })
  expect([off.trace, off.workflows[0]!.program.steps[1]!.http]).toEqual([undefined, { trace: "off" }])
  expect(planOf({}).trace).toBeUndefined()
})

test("trace: секрет в baggage, чужое имя операции, свой заголовок трассы — отказ", () => {
  const why = (trace: unknown, more: Parts = {}) => refusal({ ...more, load: { ...more.load, trace } })
  expect(why({ off: ["nope"] })).toContain("`nope` is no operation")
  expect(why({ propagation: ["zipkin"] })).toContain("/trace/propagation")
  expect(why({ baggage: { "a b": "1" } })).toContain("/trace/baggage")
  expect(why({ propagation: ["b3"] }, { step: { parameters: [{ name: "B3", in: "header", value: "1" }] } })).toContain(
    "`trace` writes the b3 header",
  )
  const secret: Parts = {
    secrets: ["KEY"],
    load: { secrets: ["KEY"], inputs: { buy: { key: { kind: "secret", name: "KEY" } } } },
    workflow: { inputs: { type: "object", properties: { key: { type: "string" } } } },
    step: { parameters: [{ name: "X-Key", in: "header", value: "$inputs.key" }] },
  }
  expect(why({ baggage: { key: "$inputs.key" } }, secret)).toContain("A secret is never put in `baggage`")
})

const image = { path: "data/a.png", contentType: "image/png" }
/** Шаг `cart` с телом `payload` и файлами `data` из README. */
const sending = (requestBody: Block, more: Block = {}) => {
  const dir = folderDir({
    load: { inputs: { buy: { row: { kind: "row", data: "rows", order: "random" } } } },
    workflow: { inputs: { type: "object", properties: { row: { type: "object" } } } },
    step: { operationPath: "{$sourceDescriptions.shop.url}#/paths/~1cart/post", requestBody, ...more },
  })
  mkdirSync(join(dir, "data"))
  writeFileSync(join(dir, "data/a.png"), Uint8Array.of(0, 255, 13))
  writeFileSync(join(dir, "data/rows.json"), JSON.stringify([{ pic: "avatar" }, { pic: "nope" }]))
  const readme = readFileSync(join(dir, "README.md"), "utf8")
  writeFileSync(
    join(dir, "README.md"),
    readme.replace("secrets:", `data: ${JSON.stringify({ avatar: image, rows: "data/rows.json" })}\nsecrets:`),
  )
  return readLoadFolder(dir)
}
const sentPlan = (read: ReturnType<typeof sending>) =>
  Result.getOrThrow(compileExecutionSpec(Result.getOrThrow(read), { targets, rps: 2, durationSeconds: 60 })).plan
const why = (read: ReturnType<typeof sending>) =>
  Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"

test("тело-файл: байты в плане с размером и суммой, выражение с байтами — как base64", () => {
  const plan = sentPlan(sending({ contentType: "image/png", payload: { file: "avatar" } }))
  expect(plan.operations[0]!.body).toEqual({ kind: "binary", value: { file: "avatar" } })
  expect(plan.operations[0]!.headers).toEqual({ "content-type": "image/png" })
  expect(plan.files!["avatar"]).toMatchObject({ filename: "a.png", size: 3 })
  expect(plan.files!["avatar"]!.sha256).toHaveLength(64)
  expect(plan.requires).toEqual(["http.body-binary"])
  const made = sentPlan(sending({ contentType: "image/png", payload: "$fn.base64_decode('AP8N')" }))
  expect(made.operations[0]!.body).toEqual({ kind: "binary", value: { base64: "" } })
  expect(made.workflows[0]!.program.steps[0]!.replacements).toEqual([
    { target: "/base64", value: "$fn.base64($fn.base64_decode('AP8N'))" },
  ])
  expect(why(sending({ contentType: "image/png", payload: { file: "nope" } }))).toContain("names a binary file")
  const picked = { payload: { file: "avatar" }, replacements: [{ target: "/file", value: "$inputs.row#/pic" }] }
  expect(why(sending({ contentType: "image/png", ...picked }))).toContain(
    "Row 2 of data `rows` must name a binary data file",
  )
  expect(why(sending({ payload: { file: "avatar" } }))).not.toContain("binary")
})

test("parts: свойства частей формы, лишний номер, секрет и перевод строки", () => {
  const form = (parts: Block, contentType = "multipart/form-data") =>
    sending(
      {
        contentType,
        payload: [
          { name: "meta", value: "{}" },
          { name: "doc", file: "avatar" },
        ],
      },
      settings({ parts }),
    )
  const parts = { "0": { contentType: "application/json" }, "1": { filename: "отчёт.pdf", headers: { "X-Part": "1" } } }
  const plan = sentPlan(form(parts))
  expect(plan.workflows[0]!.program.steps[0]!.http).toEqual({ parts })
  expect(plan.requires).toEqual(["http.multipart-files", "http.multipart-part-options"])
  expect(sentPlan(form({ "0": { disposition: "inline" } }, "multipart/related")).operations[0]!.headers).toEqual({
    "content-type": "multipart/related",
  })
  expect(why(form({ "2": { contentId: "a" } }))).toContain("has 2 parts")
  expect(why(form({ "0": { headers: { X: "a\r\nB: c" } } }))).toContain("without CR, LF")
  expect(why(form({ "0": { headers: { "Content-Type": "a/b" } } }))).toContain("have their own fields")
  expect(why(sending({ contentType: "image/png", payload: { file: "avatar" } }, settings({ parts })))).toContain(
    "multipart body",
  )
})

test("узлы тела: что уходит в план и что отклоняет check", () => {
  const body = (payload: unknown, contentType = "application/json") => sending({ contentType, payload } as Block)
  const items = { $repeat: { count: { min: 1, max: 20 } }, value: { sku: "$item#/sku", line: "$loop.index" } }
  const maybe = { $if: "$inputs.row#/pic", value: { code: "{$inputs.row#/pic}" } }
  const plan = sentPlan(body({ cart: { items }, extra: { coupon: maybe, a: 1 }, query: { $set: { a: 1 }, $if: 1 } }))
  expect(plan.operations[0]!.body).toEqual({
    kind: "json",
    value: { cart: { items: null }, extra: null, query: { $set: { a: 1 }, $if: 1 } },
  })
  expect(plan.workflows[0]!.program.steps[0]!.replacements).toEqual([
    { target: "/cart/items", value: items },
    { target: "/extra", value: { coupon: maybe, a: 1 } },
  ])
  expect(plan.requires).toEqual(["http.body-template"])
  const text = ["<l>", { $repeat: { count: 2 }, value: "<i>{$loop.index}</i>", join: "" }, "</l>"]
  expect(sentPlan(body(text, "application/xml")).workflows[0]!.program.steps[0]!.replacements).toEqual([
    { target: "", value: text },
  ])
  const refused = (value: unknown, words: string) => expect(why(body({ a: value }))).toContain(words)
  refused({ $repeat: { count: 1001 }, value: 1 }, "0 to 1000")
  refused({ $repeat: { count: 1, of: "$inputs.row" }, value: 1 }, "{of: <list>}")
  refused({ $repeat: { of: "$steps.nope.outputs.x" }, value: 1 }, "nope")
  refused({ $if: "$inputs.row", value: "$item" }, "$item: no `foreach`")
  const deep = (levels: number): unknown => (levels === 0 ? 1 : { $repeat: { count: 1 }, value: deep(levels - 1) })
  refused(deep(4), "at most 3 levels")
  expect(why(body(maybe))).toContain("cannot be the whole body")
  const form = { contentType: "multipart/form-data", payload: [{ name: "a", value: "" }] }
  const replacements = [{ target: "/0/value", value: deep(1) }]
  expect(why(sending({ ...form, replacements } as Block))).toContain("not in a form")
})

test("requestCompression: в план, отказ без тела и при своём Content-Encoding, предупреждение о дорогом теле", () => {
  const packed = settings({ requestCompression: "zstd" })
  const plan = sentPlan(sending(json.requestBody, packed))
  expect(plan.workflows[0]!.program.steps[0]!.http).toEqual({ requestCompression: "zstd" })
  expect(plan.requires).toEqual(["http.body-compression"])
  expect(refusal({ step: settings({ requestCompression: "gzip" }) })).toContain("this step sends none")
  expect(why(sending(json.requestBody, settings({ requestCompression: "br" })))).toContain("requestCompression")
  const own = { parameters: [{ name: "content-encoding", in: "header", value: "gzip" }] }
  expect(why(sending(json.requestBody, { ...packed, ...own }))).toContain("drop one")
  const step = { stepId: "a", operationId: "a", http: { requestCompression: "gzip" }, replacements: [] } as const
  const warned = (kind: string, value: unknown, replacements: readonly unknown[] = []) =>
    packingWarning([{ ...step, replacements }], [{ id: "a", body: { kind, value } }], () => 300_000)
  expect(warned("multipart", [{ name: "f", file: "big" }])).toContain("step a compress")
  expect(warned("binary", { file: "big" }, [{}])).toContain("step a compress")
  expect(warned("binary", { file: "big" })).toBeUndefined()
})

test("cookies: начальные у workflow, правила у шага, чужой домен и незнакомый вход — отказ", () => {
  const initial = [
    { name: "region", value: "eu", domain: "example.com" },
    { name: "session", value: { secret: "SID" } },
  ]
  const cookies = { jar: "admin", set: [{ name: "beta", value: "1" }], delete: ["promo"], clear: "session" }
  const parts = { workflow: settings({ cookies: { initial } }), step: settings({ cookies }), secrets: ["SID"] }
  const plan = planOf(parts)
  expect(plan.workflows[0]!.cookies!.initial).toEqual([
    initial[0]! as never,
    { name: "session", value: { secret: "CAPACITYLAB_SECRET_0" } },
  ])
  expect(httpOf(parts)).toEqual([{ cookies }, undefined] as never)
  expect(plan.requires).toEqual(["http.cookie-jar-control"])
  expect(httpOf({ workflow: settings({ cookies: "off" }) })).toEqual([{ cookies: "off" }, { cookies: "off" }])
  const refused = (block: Block) => {
    const compiled = compileExecutionSpec(Result.getOrThrow(folder(block)), { targets, rps: 2, durationSeconds: 60 })
    return Result.isFailure(compiled) ? compiled.failure : "accepted"
  }
  const one = (cookie: Block) => ({ workflow: settings({ cookies: { initial: [cookie] } }) })
  expect(refused(one({ name: "a", value: "1", domain: "other.com" }))).toContain("covers none of the hosts")
  expect(refused(one({ name: "a", value: "$inputs.nope" }))).toContain("reads only the inputs")
  expect(refusal(one({ name: "token", value: "abc" }))).toContain("A credential cookie")
  expect(refusal(one({ name: "a", value: "a b" }))).toContain("without spaces")
  expect(refusal({ step: settings({ cookies: { set: [{ name: "a", value: "$inputs.nope" }] } }) })).toContain("nope")
})

test("charset: только у шага и только из списка", () => {
  expect(httpOf({ step: settings({ charset: "windows-1251" }) })).toEqual([{ charset: "windows-1251" }, undefined])
  expect(planOf({ step: settings({ charset: "utf-16le" }) }).requires).toEqual(["http.response-charset"])
  expect(refusal({ step: settings({ charset: "koi8-r" }) })).toContain("charset")
})

test("httpVersion: цели документа и источника, h2c, WebSocket — предупреждение, gRPC по 1.1 — отказ", () => {
  const h2 = planOf({ load: { httpVersion: "2", sources: { pay: { httpVersion: "auto" } } } })
  expect(h2.targetOptions).toEqual({ shop: { httpVersion: "2" } })
  expect(h2.requires).toEqual(["http.version-select"])
  expect(planOf({ load: { httpVersion: "auto" } }).requires).toBeUndefined()
  expect([...requirementsOf({ ...h2, targets: { shop: "http://127.0.0.1:1" } }).keys()]).toEqual([
    "http.h2c",
    "http.version-select",
  ])
  expect(httpVersionWarnings(h2)).toEqual([])
  expect(refusal({ load: { httpVersion: "3" } })).toContain("httpVersion")
})

test("resources: блок шага, шесть соединений браузера, запас машины и отказ рядом с host", () => {
  const plain = planOf({ step: settings({ resources: true }) })
  expect(httpOf({ step: settings({ resources: true }) })[0]).toEqual({ resources: {} })
  expect(plain.workflows[0]!.sockets).toEqual({ maxPerHost: 6 })
  expect(plain.requires).toEqual(["http.embedded-resources", "http.per-host-limit"])
  // Страница — один из двух шагов.
  const rate = engineLoadOf(planOf({})).load.requestRate
  expect(engineLoadOf(plain).load.requestRate).toBe(rate + (30 * rate) / 2)
  const own = planOf({
    load: { connections: { maxPerHost: 2 } },
    step: settings({ resources: { exclude: ["*.png"] } }),
  })
  expect(own.workflows[0]!.sockets).toEqual({ maxPerHost: 2 })
  expect(refusal({ step: settings({ resources: { names: "all" } }) })).toContain("names")
  expect(refusal({ step: settings({ resources: false }) })).toContain("resources")
  expect(refusal({ step: settings({ resources: true, host: "a.test" }) })).toContain("`host` hides the real one")
})

test("connections: пределы пула документа и источника, нули, отказ у workflow", () => {
  const limits = { idleTimeout: "30s", maxAge: "5m", maxPerTarget: 200, keepAlive: "30s" }
  const own = { shop: { connections: { maxPerTarget: 4, maxAge: 0 } } }
  const plan = planOf({ load: { connections: { mode: "per-iteration", ...limits }, sources: own } })
  expect(plan.pool).toEqual({ idleTimeoutMs: 30_000, maxAgeMs: 300_000, maxPerTarget: 200, keepAliveMs: 30_000 })
  expect(plan.targetOptions).toEqual({ shop: { pool: { maxPerTarget: 4, maxAgeMs: 0 } } })
  expect(plan.workflows[0]!.connections).toBe("per-iteration")
  expect(plan.requires).toContain("http.pool-limits")
  expect(poolWarnings(plan)[0]).toContain("at most 4 generator threads")
  expect(planOf({ load: { connections: { staleRetry: "off" } } }).requires).toEqual(["http.stale-retry"])
  expect(refusal({ load: { connections: { idleTimeout: "11m" } } })).toContain("from 1s to 10m")
  expect(refusal({ load: { connections: { maxPerTarget: 50_001 } } })).toContain("maxPerTarget")
  expect(
    refusal({ load: { connections: { mode: "per-request" }, sources: { shop: { connections: { mode: "shared" } } } } }),
  ).toContain("mode")
})

test("channels: общие соединения и отказ рядом с другими пределами", () => {
  const plan = planOf({ load: { connections: { channels: 4, onStreamLimit: "wait" } } })
  expect(plan.pool).toEqual({ channels: 4, onStreamLimit: "wait" })
  expect(plan.requires).toContain("rpc.grpc-channels")
  expect(poolWarnings(plan)[0]).toContain("at most 4 generator threads")
  expect(refusal({ load: { connections: { channels: 1025 } } })).toContain("channels")
  for (const [connections, words] of [
    [{ channels: 4, maxPerTarget: 8 }, "remove `maxPerTarget`"],
    [{ channels: 4, mode: "per-iteration" }, "opens a connection of its own"],
    [{ onStreamLimit: "dial" }, "needs `connections.channels`"],
  ] as const)
    expect(() => planOf({ load: { connections } })).toThrow(words)
})

test("cache: режим у workflow, обход и очистка у шага, память пользователя и отказы без режима", () => {
  const planned = (mode: string, step = {}) => planOf({ workflow: settings({ cache: mode }), step: settings(step) })
  expect(planned("conditional").workflows[0]!.cache).toBe("conditional")
  expect(planned("conditional").requires).toEqual(["http.conditional-requests"])
  expect(planned("browser").requires).toEqual(["http.browser-cache"])
  expect(planned("off").workflows[0]!).not.toHaveProperty("cache")
  expect(httpOf({ workflow: settings({ cache: "browser" }), step: settings({ cache: "bypass" }) })[0]).toEqual({
    cache: "bypass",
  })
  const lost = compileExecutionSpec(Result.getOrThrow(folder({ step: settings({ cache: "clear" }) })), {
    targets,
    rps: 2,
    durationSeconds: 60,
  })
  expect(Result.isFailure(lost) ? lost.failure : "accepted").toContain("needs the cache of the workflow")
  expect(refusal({ workflow: settings({ cache: "always" }) })).toContain("cache")
  expect(browserCacheWarnings([planned("browser")])[0]).toContain("fewer requests than the plan names")
  expect(browserCacheWarnings([planned("conditional")])[0]).toContain("8 MiB each")
  expect(browserCacheWarnings([planOf({})])).toEqual([])
})
