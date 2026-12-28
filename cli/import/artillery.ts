/** Импорт Artillery: YAML или JSON с `config` и `scenarios`. Файл `processor` не читается, шаблоны не исполняются. */
import { nearestName } from "../../shared/analysis/suggest.js"
import type { CapabilityId } from "./capabilities.js"
import { pointerOfJsonPath, xpathOfCss } from "./expressions.js"
import { testOf } from "./conditions.js"
import { fakeType } from "./fake-names.js"
import type { Format, FormatInput } from "./format.js"
import { messageTree } from "./har.js"
import { literalOf, parseScript } from "./js.js"
import {
  fieldsOf,
  get,
  isFields,
  listOf,
  numberOf,
  parseJsonFile,
  parseYamlFile,
  refuse,
  textOf,
  type Fields,
} from "./limits.js"
import { composeLoad, secondsOf, type Ramp } from "./load-schedule.js"
import {
  emptyPlan,
  joined,
  jsonTree,
  literal,
  literalText,
  templateOf,
  Template,
  variable,
  type Body,
  type Check,
  type Extract,
  type FormPart,
  type JsonTree,
  type Load,
  type NamedValue,
  type Node,
  type Origin,
  type Plan,
  type Request,
  type Scenario,
  type SocketMessage,
  type SourceCheck,
  type SourceExtract,
  type Table,
  type Test,
  type Value,
  type Variable,
} from "./model.js"
import { cleanName, environmentName } from "./names.js"
import { columnValue, csvRows, numericColumns, tableName, tableOf } from "./tables.js"
import { addressOf, basicAuthorization, bodyOf, headerOf, PlanFiles, requestNames, typeOfFile } from "./url.js"

const TEMPLATE = /\{\{\s*([^{}]*?)\s*\}\}/gu
const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"]
const PERCENTILES = { p50: "p50", median: "p50", p90: "p90", p95: "p95", p99: "p99" } as const

const REQUEST_KEYS = [
  "url",
  "uri",
  "name",
  "qs",
  "headers",
  "json",
  "body",
  "form",
  "formData",
  "auth",
  "cookie",
  "capture",
  "expect",
  "match",
  "beforeRequest",
  "afterResponse",
  "ifTrue",
  "followRedirect",
  "gzip",
  "timeout",
  "think",
  "throw",
  "allowHTTPErrors",
  "http2",
] as const
const STEP_KEYS = [
  ...METHODS,
  "think",
  "log",
  "loop",
  "count",
  "over",
  "whileTrue",
  "parallel",
  "function",
  "probability",
  "ifTrue",
  "send",
  "connect",
  "emit",
  "setAttribute",
  "name",
  "namespace",
  "acknowledge",
  "limit",
  "variable",
] as const
/** Известные ключи по местам: незнакомый в чужом файле — опечатка, которая никогда не работала. */
const KNOWN: Readonly<Record<"file" | "config" | "phase" | "scenario", readonly string[]>> = {
  file: ["config", "scenarios", "before", "after"],
  config: [
    "target",
    "phases",
    "environments",
    "http",
    "ws",
    "socketio",
    "tls",
    "defaults",
    "payload",
    "variables",
    "plugins",
    "processor",
    "ensure",
    "engines",
    "statsInterval",
    "includeFiles",
    "bundling",
    "timeout",
    "mode",
    "verbose",
    "dotenv",
    "apdex",
  ],
  phase: ["duration", "arrivalRate", "arrivalCount", "rampTo", "pause", "maxVusers", "name", "mode"],
  scenario: [
    "name",
    "flow",
    "weight",
    "engine",
    "beforeRequest",
    "afterResponse",
    "beforeScenario",
    "afterScenario",
    "onError",
    "variables",
    "flowFunction",
    "testFunction",
    "expect",
    "retry",
  ],
}
/** Плагины, у которых есть своё место здесь или которые ничего не шлют. */
const QUIET_PLUGINS = new Set(["expect", "ensure", "metrics-by-endpoint", "apdex", "fake-data"])

type Defaults = Readonly<{ headers: readonly NamedValue[]; timeoutMs?: number }>

export const artilleryFormat: Format = (input) => new Artillery(input).plan()

class Artillery {
  private readonly root: Fields
  private readonly config: Fields
  private readonly variables: Record<string, Variable> = {}
  /** Переменные сценария, чьё имя уже занято другим значением. */
  private readonly local = new Map<string, string>()
  private readonly tables: Record<string, Table> = {}
  private readonly files = new PlanFiles()
  /** Списки `variables`: их обходит `loop.over`. */
  private readonly lists = new Map<string, readonly unknown[]>()
  private readonly defaults: Defaults
  private readonly target: string

  constructor(private readonly input: FormatInput) {
    const { name, text } = input.file
    this.root = fieldsOf(/^\s*\{/u.test(text) ? parseJsonFile(text, name) : parseYamlFile(text, name))
    this.config = fieldsOf(this.root["config"])
    if (this.root["scenarios"] === undefined)
      refuse("not_artillery", `${name}: no scenarios: this is not an Artillery file`)
    this.unknown(this.root, KNOWN.file, "")
    this.unknown(this.config, KNOWN.config, "/config")
    this.target = textOf(this.config["target"]) ?? ""
    this.readData()
    const http = fieldsOf(this.config["http"])
    const timeout = numberOf(http["timeout"])
    this.defaults = {
      headers: [
        ...this.named(get(this.config, "defaults", "headers")),
        ...this.named(get(http, "defaults", "headers")),
      ],
      ...(timeout === undefined || timeout <= 0 ? {} : { timeoutMs: timeout * 1000 }),
    }
  }

  plan(): Plan {
    const { root, input } = this
    this.settings()
    // Список сценариев бывает и картой `имя: сценарий`.
    const source = root["scenarios"]
    const listed: readonly (readonly [string, unknown])[] = Array.isArray(source)
      ? source.map((item, index) => [String(index), item] as const)
      : Object.entries(fieldsOf(source))
    const scenarios = listed.map(([key, item], index) =>
      this.scenario(
        item,
        `/scenarios/${key}`,
        textOf(get(item, "name")) ?? (Array.isArray(source) ? `scenario ${index + 1}` : key),
      ),
    )
    const role = (key: "before" | "after"): Scenario | undefined => {
      if (root[key] === undefined) return undefined
      this.row("setup_once", this.at(`/${key}`), key)
      return this.scenario(root[key], `/${key}`, key)
    }
    const [setup, teardown] = [role("before"), role("after")]
    const load = this.load(this.config["phases"], "/config/phases", "artillery")
    const { load: all, environments } = this.environments(load)
    const limits = this.limits()
    return {
      ...emptyPlan(input.file.name.replace(/\.[^.]+$/u, "")),
      scenarios,
      ...(setup === undefined ? {} : { setup }),
      ...(teardown === undefined ? {} : { teardown }),
      variables: this.variables,
      tables: this.tables,
      files: this.files.files,
      ...(all === undefined ? {} : { load: gated(all, limits.slo?.errorRatio) }),
      environments,
      ...limits,
    }
  }

  private at(pointer: string): Origin {
    return { file: this.input.file.name, pointer }
  }
  private row(id: CapabilityId, origin: Origin, element: string): void {
    this.input.report.rowOnce(this.input.table[id], origin, element)
  }

  private unknown(value: Fields, known: readonly string[], pointer: string): void {
    for (const key of Object.keys(value)) {
      if (known.includes(key)) continue
      const near = nearestName(key, known)
      this.input.report.add({
        code: "unknown_key",
        level: "lost",
        origin: this.at(`${pointer}/${key}`),
        element: key,
        reason: `Artillery has no such setting here${near === undefined ? "" : `: did you mean ${near}?`}`,
        action: "check the spelling: it may never have worked",
        ask: true,
      })
    }
  }

  // ---- Значения ----

  private value(source: unknown): Value {
    return templateOf(textOf(source) ?? "", TEMPLATE, (match) => this.expression(match[1]!))
  }

  private expression(source: string): Value {
    const call = /^\$(\w+)\(\s*([^()]*)\s*\)$/u.exec(source)
    const args =
      call?.[2] === "" ? [] : (call?.[2]?.split(",").map((arg) => arg.trim().replace(/^(['"])(.*)\1$/u, "$2")) ?? [])
    const name = call?.[1] ?? /^\$(\w+)$/u.exec(source)?.[1]
    if (name === "randomNumber" || name === "randomInt") {
      const [min, max] = [numberOf(args[0]), numberOf(args[1])]
      if (min !== undefined && max !== undefined && min >= 0 && max >= min)
        return [{ _tag: "Generated", generator: { kind: "random", min, max } }]
    }
    if (name === "randomString")
      return [{ _tag: "Generated", generator: { kind: "random-string", length: numberOf(args[0]) ?? 10 } }]
    if (name === "uuid" || name === "randUuid") return [{ _tag: "Generated", generator: { kind: "uuid" } }]
    if (name === "loopCount") return variable("$loop.index")
    if (name === "loopElement") return variable("$loopElement")
    if (/^\$loopElement(?:\.\w+)+$/u.test(source)) return variable(source)
    const environment = /^\$(?:env|processEnvironment)\.(\w+)$/u.exec(source)?.[1]
    if (environment !== undefined) {
      const known = this.input.options.env[environment]
      return known === undefined ? variable(environment) : literal(known)
    }
    // Плагин fake-data: `$randFullName()`.
    if (call !== null && args.length === 0 && /^rand[A-Z]/u.test(name!) && fakeType(name!) !== undefined)
      return [{ _tag: "Generated", generator: { kind: "fake", what: name! } }]
    if (call !== null || !/^[\w.-]+$/u.test(source)) return [{ _tag: "Unknown", source }]
    return variable(this.local.get(source) ?? source)
  }

  /** Лист целиком из вставки сохраняет тип значения: так делает и Artillery. */
  private tree(source: unknown): JsonTree {
    if (typeof source === "string") {
      const whole = /^\{\{\s*[^{}]*?\s*\}\}$/u.test(source.trim())
      return new Template(this.value(whole ? source.trim() : source), whole)
    }
    if (Array.isArray(source)) return source.map((item) => this.tree(item))
    if (isFields(source)) return Object.fromEntries(Object.entries(source).map(([key, item]) => [key, this.tree(item)]))
    return jsonTree(source)
  }

  private named(source: unknown): readonly NamedValue[] {
    return Object.entries(fieldsOf(source)).flatMap(([name, item]) =>
      Array.isArray(item) ? item.map((one) => ({ name, value: this.value(one) })) : [{ name, value: this.value(item) }],
    )
  }

  // ---- Данные ----

  private readData(): void {
    for (const [name, value] of Object.entries(fieldsOf(this.config["variables"]))) {
      const origin = this.at(`/config/variables/${name}`)
      if (!Array.isArray(value)) {
        this.variables[name] = { value: this.value(value), origin }
        continue
      }
      this.lists.set(name, value)
      const texts = value.map(textOf)
      // Из списка каждый пользователь берёт случайный элемент.
      if (texts.length > 0 && texts.every((text): text is string => text !== undefined))
        this.table(
          cleanName(name, "values", 40),
          [name],
          texts.map((text) => [text]),
          "random",
          origin,
        )
      else this.variables[name] = { broken: "unknown_expression", origin }
    }
    const payload = this.config["payload"]
    ;(Array.isArray(payload) ? payload : payload === undefined ? [] : [payload]).forEach((item, index) =>
      this.payload(item, this.at(Array.isArray(payload) ? `/config/payload/${index}` : "/config/payload")),
    )
  }

  private payload(source: unknown, origin: Origin): void {
    const path = textOf(get(source, "path")) ?? ""
    const fields = listOf(get(source, "fields")).map((field) => textOf(field) ?? "")
    if (get(source, "loadAll") === true) {
      const name = textOf(get(source, "name")) ?? path
      this.row("load_all", origin, name)
      this.variables[name] = { broken: "load_all", origin }
      return
    }
    const bytes = this.input.neighbours.read(path)
    const rows =
      bytes === undefined
        ? undefined
        : csvRows(new TextDecoder().decode(bytes), textOf(get(source, "delimiter")) ?? ",")
    const own = get(source, "skipHeader") === true ? rows?.slice(1) : rows
    if (own === undefined || own.length === 0) {
      for (const field of fields) this.variables[field] = { broken: "file_missing", origin }
      this.row("file_missing", origin, path)
      return
    }
    this.table(
      tableName(path),
      fields,
      own,
      get(source, "order") === "sequence" ? "sequential" : "random",
      origin,
      get(source, "cast") !== false,
    )
  }

  private table(
    wanted: string,
    header: readonly string[],
    rows: readonly (readonly string[])[],
    order: Table["order"],
    origin: Origin,
    cast = true,
  ): void {
    let name = wanted
    for (let index = 2; this.tables[name] !== undefined; index++) name = `${wanted}_${index}`
    const { table, columns } = tableOf(header, rows, {
      order,
      ...(cast ? { numeric: numericColumns(header, rows) } : {}),
    })
    this.tables[name] = table
    for (const [field, column] of columns) this.variables[field] = { value: columnValue(name, column), origin }
  }

  // ---- Сценарий ----

  private scenario(source: unknown, pointer: string, name: string): Scenario {
    const spec = fieldsOf(source)
    this.unknown(spec, KNOWN.scenario, pointer)
    const origin = this.at(pointer)
    const nodes: Node[] = []
    const engine = textOf(spec["engine"]) ?? "http"
    for (const hook of ["beforeScenario", "beforeRequest", "afterResponse", "afterScenario", "onError"])
      if (spec[hook] !== undefined)
        nodes.push({
          _tag: "Unsupported",
          capability: "script",
          element: `${hook}: ${listOf(spec[hook]).join(", ") || textOf(spec[hook]) || "?"}`,
          provides: [],
          origin: this.at(`${pointer}/${hook}`),
        })
    this.local.clear()
    const taken = JSON.stringify(spec["flow"] ?? null)
    for (const [key, value] of Object.entries(fieldsOf(spec["variables"]))) {
      const own = { value: this.value(value), origin: this.at(`${pointer}/variables/${key}`) }
      const known = this.variables[key]
      // У другого сценария или у плана под этим именем другое значение; имя, которое достаёт запрос, — его.
      const isOther = known !== undefined && JSON.stringify(known.value) !== JSON.stringify(own.value)
      if (isOther && !taken.includes(`"as":${JSON.stringify(key)}`)) {
        const named = `${name}.${key}`
        this.variables[named] = own
        this.local.set(key, named)
      } else this.variables[key] ??= own
    }
    if (engine === "ws") nodes.push(...this.socket(spec["flow"], pointer))
    else if (engine === "http") nodes.push(...this.flow(spec["flow"], `${pointer}/flow`))
    else
      nodes.push({
        _tag: "Unsupported",
        capability:
          engine === "socketio" || engine === "socketio-v3"
            ? "socketio"
            : engine === "playwright"
              ? "browser"
              : "unsupported_element",
        element: `engine ${engine}`,
        provides: [],
        origin,
      })
    const weight = numberOf(spec["weight"]) ?? 1
    return {
      name,
      weight: weight > 0 ? weight : 1,
      nodes,
      origin,
      ...(weight > 0 ? {} : { disabled: "its weight is 0 in the source" }),
    }
  }

  private flow(source: unknown, pointer: string): readonly Node[] {
    return listOf(source).flatMap((step, index) => this.step(step, `${pointer}/${index}`))
  }

  private step(source: unknown, pointer: string): readonly Node[] {
    const spec = fieldsOf(source)
    const origin = this.at(pointer)
    this.unknown(spec, STEP_KEYS, pointer)
    const nodes = this.action(spec, pointer, origin)
    const chance = numberOf(spec["probability"])
    const inner: readonly Node[] =
      chance === undefined || chance >= 100
        ? nodes
        : [
            {
              _tag: "Choose",
              origin,
              branches: [
                { weight: chance, name: "then", children: nodes },
                { weight: 100 - chance, name: "skip", children: [] },
              ],
            },
          ]
    const method = METHODS.find((name) => spec[name] !== undefined)
    const condition = textOf(spec["ifTrue"]) ?? (method === undefined ? undefined : textOf(get(spec[method], "ifTrue")))
    if (condition === undefined) return inner
    const test = this.test(condition)
    return [{ _tag: "If", condition, ...(test === undefined ? {} : { test }), then: inner, otherwise: [], origin }]
  }

  /** Выражение `ifTrue`: имена в нём — переменные сценария. */
  private test(source: string): Test | undefined {
    const [statement] = parseScript(`(${source})`)?.body ?? []
    if (statement?.type !== "ExpressionStatement") return undefined
    return testOf(statement.expression, (node) => {
      if (node.type === "Identifier") return { value: this.expression(node.name) }
      const literal = literalOf(node)
      return literal === undefined ? undefined : { literal }
    })
  }

  private action(spec: Fields, pointer: string, origin: Origin): readonly Node[] {
    const method = METHODS.find((name) => spec[name] !== undefined)
    if (method !== undefined) return this.request(method, fieldsOf(spec[method]), `${pointer}/${method}`)
    if (spec["think"] !== undefined) return this.think(spec["think"], origin)
    if (spec["loop"] !== undefined) return this.loop(spec, pointer, origin)
    if (spec["parallel"] !== undefined)
      return [{ _tag: "Parallel", children: this.flow(spec["parallel"], `${pointer}/parallel`), origin }]
    if (spec["log"] !== undefined) return []
    const [name = "?"] = Object.keys(spec)
    return [
      {
        _tag: "Unsupported",
        capability: spec["function"] === undefined ? "unsupported_element" : "script",
        element: `${name}: ${textOf(spec[name]) ?? ""}`,
        provides: [],
        origin,
      },
    ]
  }

  private think(source: unknown, origin: Origin): readonly Node[] {
    const text = textOf(source) ?? ""
    const seconds = secondsOf(source, "s") ?? secondsOf(literalText(this.known(text)), "s")
    const value = this.known(text)
    if (seconds === undefined && value.length === 1 && value[0]!._tag === "Variable")
      return [{ _tag: "Pause", minMs: 0, maxMs: 0, from: { value, unit: "s" }, origin }]
    if (seconds === undefined)
      return [{ _tag: "Unsupported", capability: "pause_distribution", element: `think ${text}`, provides: [], origin }]
    const jitter =
      textOf(get(this.config, "defaults", "think", "jitter")) ??
      textOf(get(this.config, "http", "defaults", "think", "jitter")) ??
      ""
    const share = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/u.exec(jitter)
    const spread =
      share === null
        ? (secondsOf(/^\d+(?:\.\d+)?$/u.test(jitter) ? `${jitter}ms` : jitter, "s") ?? 0)
        : (seconds * Number(share[1])) / 100
    return [{ _tag: "Pause", minMs: Math.max(0, seconds - spread) * 1000, maxMs: (seconds + spread) * 1000, origin }]
  }

  /** Шаблон, все переменные которого известны до прогона. */
  private known(text: string): Value {
    return joined(
      this.value(text).flatMap((part) =>
        part._tag === "Variable" ? (this.variables[part.name]?.value ?? [part]) : [part],
      ),
    )
  }

  private loop(spec: Fields, pointer: string, origin: Origin): readonly Node[] {
    const children = this.flow(spec["loop"], `${pointer}/loop`)
    const { over } = spec
    if (over !== undefined) {
      const list = Array.isArray(over) ? over : this.lists.get(textOf(over) ?? "")
      const values = list?.map(textOf)
      return values?.every((value): value is string => value !== undefined)
        ? [{ _tag: "Loop", over: { variable: "$loopElement", values }, children, origin }]
        : [
            {
              _tag: "Loop",
              while: `over ${textOf(over) ?? "a list of the answer"}`,
              ...(typeof over === "string" ? { each: { variable: "$loopElement", list: variable(over) } } : {}),
              children,
              origin,
            },
          ]
    }
    if (spec["whileTrue"] !== undefined)
      return [{ _tag: "Loop", while: textOf(spec["whileTrue"]) ?? "?", children, origin }]
    const count = literalText(this.known(textOf(spec["count"]) ?? ""))
    const range = /^(\d+)\s*-\s*(\d+)$/u.exec(count ?? "")
    if (range !== null) {
      const [from, to] = [Number(range[1]), Number(range[2])]
      return [{ _tag: "Loop", count: Math.max(0, to - from), from, children, origin }]
    }
    const times = numberOf(count)
    return [
      {
        _tag: "Loop",
        ...(times === undefined ? { while: `count ${textOf(spec["count"]) ?? "without a limit"}` } : { count: times }),
        children,
        origin,
      },
    ]
  }

  // ---- Запрос ----

  private request(verb: string, spec: Fields, pointer: string): readonly Node[] {
    const origin = this.at(pointer)
    this.unknown(spec, REQUEST_KEYS, pointer)
    const method = verb.toUpperCase()
    const lookup = (name: string) => this.variables[name]?.value
    const base = addressOf(this.value(this.target.replace(/\/+$/u, "")), lookup)
    const text = textOf(spec["url"]) ?? textOf(spec["uri"]) ?? "/"
    const isAbsolute = /^(?:[a-z][a-z0-9+.-]*:\/\/|\{\{)/iu.test(text)
    // Путь `target` относительный адрес не заменяет: он приписан к хосту.
    const address =
      addressOf(
        this.value(isAbsolute ? text : `${this.target.replace(/\/+$/u, "")}${text.startsWith("/") ? "" : "/"}${text}`),
        lookup,
      ) ?? base
    if (address === undefined)
      return [
        { _tag: "Unsupported", capability: "unsupported_element", element: `${verb} ${text}`, provides: [], origin },
      ]
    if (address.unresolved !== undefined) this.row("target_unknown", origin, address.unresolved)
    const headers = this.headers(spec)
    const auth = fieldsOf(spec["auth"])
    if (auth["user"] !== undefined || auth["username"] !== undefined) {
      this.row("auth_basic", origin, "basic authorization")
      headers.push({
        name: "Authorization",
        value: basicAuthorization(
          this.known(textOf(auth["user"] ?? auth["username"]) ?? ""),
          this.known(textOf(auth["pass"] ?? auth["password"]) ?? ""),
        ),
      })
    }
    const names = requestNames(method, address.path)
    const name = textOf(spec["name"])
    const timeout = numberOf(spec["timeout"])
    const extracts = this.captures(spec["capture"], pointer)
    const hooks = ["beforeRequest", "afterResponse"].flatMap((hook) =>
      spec[hook] === undefined
        ? []
        : [
            {
              capability: "script",
              detail: {},
              element: `${hook}: ${listOf(spec[hook]).join(", ") || textOf(spec[hook]) || "?"}`,
            },
          ],
    )
    const { statuses, checks } = this.expectations(spec["expect"], `${pointer}/expect`)
    if (spec["match"] !== undefined) checks.push(...this.expectations([spec["match"]], `${pointer}/match`).checks)
    const request: Request = {
      _tag: "Request",
      name: name ?? names.name,
      stepId: name === undefined ? names.stepId : cleanName(name, names.stepId),
      method,
      server: address.server,
      path: address.path,
      // `qs` заменяет query адреса целиком: сверено с самим Artillery.
      query: spec["qs"] === undefined ? address.query : this.named(spec["qs"]),
      headers,
      cookies: this.named(spec["cookie"]),
      ...this.body(spec, headers, origin),
      ...(statuses === undefined ? {} : { expect: statuses }),
      checks,
      extracts,
      ...(timeout === undefined || timeout <= 0
        ? this.defaults.timeoutMs === undefined
          ? {}
          : { timeoutMs: this.defaults.timeoutMs }
        : { timeoutMs: timeout * 1000 }),
      ...(spec["followRedirect"] === true ? { followsRedirects: true } : {}),
      ...(hooks.length === 0 ? {} : { needs: hooks }),
      origin,
    }
    return [request]
  }

  private headers(spec: Fields): NamedValue[] {
    const own = this.named(spec["headers"])
    const has = (name: string) => own.some((header) => header.name.toLowerCase() === name.toLowerCase())
    return [...this.defaults.headers.filter(({ name }) => !has(name)), ...own]
  }

  private body(
    spec: Fields,
    headers: readonly NamedValue[],
    origin: Origin,
  ): Readonly<{ body?: Body; disabled?: string }> {
    const type = literalText(headerOf(headers, "content-type") ?? [])
    if (spec["json"] !== undefined)
      return { body: { kind: "json", contentType: type || "application/json", value: this.tree(spec["json"]) } }
    if (spec["form"] !== undefined) return { body: { kind: "form", fields: this.named(spec["form"]) } }
    if (spec["formData"] !== undefined) {
      let disabled: string | undefined
      const parts = Object.entries(fieldsOf(spec["formData"])).map(([name, item]): FormPart => {
        const path = textOf(get(item, "fromFile"))
        if (path === undefined) return { name, value: this.value(isFields(item) ? item["value"] : item) }
        const bytes = this.input.neighbours.read(path)
        if (bytes !== undefined)
          return {
            name,
            file: this.files.add(
              textOf(get(item, "filename")) ?? path,
              textOf(get(item, "contentType")) ?? typeOfFile(path),
              bytes,
            ),
          }
        this.row("file_missing", origin, path)
        disabled = "a file of its form is missing"
        return { name, value: [] }
      })
      return { body: { kind: "multipart", parts }, ...(disabled === undefined ? {} : { disabled }) }
    }
    const body = bodyOf(this.value(spec["body"]), type || "text/plain")
    return body === undefined ? {} : { body }
  }

  // ---- Ответ ----

  private captures(source: unknown, pointer: string): readonly SourceExtract[] {
    return (Array.isArray(source) ? source : source === undefined ? [] : [source]).flatMap(
      (item, index): readonly SourceExtract[] => {
        const spec = fieldsOf(item)
        const name = textOf(spec["as"])
        const at = this.at(`${pointer}/capture${Array.isArray(source) ? `/${index}` : ""}`)
        const kind = ["json", "header", "regexp", "selector", "xpath"].find((key) => spec[key] !== undefined)
        if (name === undefined || kind === undefined) {
          this.input.report.row(this.input.table.unsupported_element, at, `capture ${Object.keys(spec).join(", ")}`)
          return []
        }
        const text = textOf(spec[kind]) ?? ""
        return [
          {
            name,
            from: extractOf(kind, text, spec),
            ...(spec["strict"] === false ? { fallback: "" } : {}),
            origin: at,
            element: `${kind} ${text} as ${name}`,
          },
        ]
      },
    )
  }

  /** `expect` у Artillery отмечает провал, но запрос не проваливает: проверки мягкие. */
  private expectations(
    source: unknown,
    pointer: string,
  ): Readonly<{ statuses: readonly number[] | undefined; checks: SourceCheck[] }> {
    let statuses: readonly number[] | undefined
    const checks: SourceCheck[] = []
    for (const [index, item] of (Array.isArray(source) ? source : source === undefined ? [] : [source]).entries())
      for (const [key, value] of Object.entries(fieldsOf(item))) {
        const origin = this.at(`${pointer}${Array.isArray(source) ? `/${index}` : ""}/${key}`)
        if (key === "statusCode") {
          statuses = (Array.isArray(value) ? value : [value]).map(numberOf).filter((status) => status !== undefined)
          continue
        }
        checks.push({
          check: checkOf(key, value, fieldsOf(item)),
          soft: true,
          origin,
          element: `${key} ${textOf(value) ?? JSON.stringify(value)}`,
        })
        if (key === "json" || key === "value") break
      }
    return { statuses, checks }
  }

  // ---- WebSocket ----

  private socket(flow: unknown, pointer: string): readonly Node[] {
    const messages: SocketMessage[] = []
    const lost: Node[] = []
    let connect: unknown
    listOf(flow).forEach((step, index) => {
      const spec = fieldsOf(step)
      const origin = this.at(`${pointer}/flow/${index}`)
      if (spec["connect"] !== undefined) connect = spec["connect"]
      else if (spec["send"] !== undefined) {
        const data = spec["send"]
        const value = textOf(data)
        // Строка с JSON внутри уходит структурой: вставки в ней видны.
        messages.push({
          kind: "send",
          data:
            value === undefined
              ? this.tree(data)
              : value.includes("{{")
                ? new Template(this.value(value))
                : messageTree(value),
        })
      } else if (spec["think"] !== undefined) {
        const [pause] = this.think(spec["think"], origin)
        if (pause?._tag === "Pause")
          messages.push({ kind: "hold", ms: Math.max(1, Math.round((pause.minMs + pause.maxMs) / 2)) })
      } else if (spec["log"] === undefined)
        lost.push({
          _tag: "Unsupported",
          capability: spec["function"] === undefined ? "unsupported_element" : "script",
          element: Object.keys(spec).join(", "),
          provides: [],
          origin,
        })
    })
    const url = textOf(connect) ?? textOf(get(connect, "target")) ?? this.target
    const address = addressOf(this.value(url.replace(/^http/iu, "ws")), (name) => this.variables[name]?.value)
    const origin = this.at(pointer)
    if (address === undefined || messages.length === 0) return lost
    if (messages.some(({ kind }) => kind === "send")) this.row("websocket_reply", origin, "ws scenarios")
    // Сессия кончается с последним сообщением: последнему ответу нужно время.
    if (messages.at(-1)!.kind === "send") messages.push({ kind: "hold", ms: 1000 })
    const names = requestNames("WS", address.path)
    const subprotocol = textOf(listOf(get(connect, "subprotocols") ?? get(this.config, "ws", "subprotocols"))[0])
    return [
      ...lost,
      {
        _tag: "Request",
        name: names.name,
        stepId: names.stepId,
        method: "GET",
        server: address.server,
        path: address.path,
        query: address.query,
        headers: [...this.named(get(this.config, "ws", "headers")), ...this.named(get(connect, "headers"))],
        cookies: [],
        expect: [101],
        checks: [],
        extracts: [],
        socket: { messages, ...(subprotocol === undefined ? {} : { subprotocol }) },
        origin,
      },
    ]
  }

  // ---- Нагрузка ----

  private load(source: unknown, pointer: string, profile: string): Load | undefined {
    const phases = Array.isArray(source) ? source : source === undefined ? [] : [source]
    if (phases.length === 0) return undefined
    let poisson = false
    const caps = new Set<number | undefined>()
    const ramps = phases.map((item, index): Ramp => {
      const spec = fieldsOf(item)
      const at = `${pointer}${Array.isArray(source) ? `/${index}` : ""}`
      this.unknown(spec, KNOWN.phase, at)
      poisson ||= spec["mode"] === "poisson"
      const number = (key: string) => numberOf(literalText(this.known(textOf(spec[key]) ?? "")))
      const time = (key: string) => secondsOf(literalText(this.known(textOf(spec[key]) ?? "")), "s")
      const pause = time("pause")
      if (spec["pause"] !== undefined && pause !== undefined) return { seconds: pause, from: 0, to: 0 }
      caps.add(number("maxVusers"))
      const seconds = time("duration")
      const [rate, count, rampTo] = [number("arrivalRate"), number("arrivalCount"), number("rampTo")]
      if (
        seconds === undefined ||
        seconds <= 0 ||
        (rate === undefined && count === undefined && rampTo === undefined)
      ) {
        const near = Object.keys(spec).flatMap((key) =>
          KNOWN.phase.includes(key) ? [] : [`${key} → ${nearestName(key, KNOWN.phase) ?? "?"}`],
        )
        return refuse(
          "phase_without_rate",
          `${this.input.file.name}${at}: a phase needs duration and arrivalRate as numbers${near.length === 0 ? "" : ` (unknown_key: ${near.join(", ")})`}`,
        )
      }
      if (rate === undefined && count !== undefined) {
        if (phases.length > 1)
          this.input.report.row(this.input.table.count_over_window, this.at(at), `${count} arrivals in ${seconds}s`)
        return { seconds, from: count / seconds, to: count / seconds, count }
      }
      const from = rate ?? 0
      return { seconds, from, to: rampTo ?? from }
    })
    const limits = [...caps].filter((cap) => cap !== undefined)
    const origin = this.at(pointer)
    if (limits.length > 0) {
      this.row("overflow_counted", origin, "maxVusers")
      if (caps.size > 1)
        this.input.report.add({
          code: "max_vus_merged",
          level: "changed",
          origin,
          element: "maxVusers",
          reason: `phases have limits of their own, a run has one: ${Math.max(...limits)}`,
          action: "check that no phase relied on a smaller limit",
        })
    }
    const composed = composeLoad(
      [
        {
          name: profile,
          origin,
          startSeconds: 0,
          schedule: { kind: "open", ramps, ...(limits.length === 0 ? {} : { maxVUs: Math.max(...limits) }) },
        },
      ],
      profile,
      this.input.table,
      this.input.report,
    )
    if (composed === undefined) return undefined
    const { load } = composed
    return poisson && load.model.kind === "open" ? { ...load, model: { ...load.model, arrivals: "poisson" } } : load
  }

  /** Окружения: свой адрес и свои фазы — профиль с именем окружения; остальное писать некуда. */
  private environments(base: Load | undefined): Pick<Plan, "load" | "environments"> {
    let load = base
    const lookup = (name: string) => this.variables[name]?.value
    const originOf = (target: unknown) => {
      const address = addressOf(this.value(target), lookup)
      return address === undefined || address.unresolved !== undefined || address.server === ""
        ? undefined
        : { server: address.server, path: literalText(address.path)?.replace(/\/+$/u, "") }
    }
    const main = originOf(this.target)
    const found: Record<string, NonNullable<Plan["environments"]>[string]> = {}
    for (const [name, item] of Object.entries(fieldsOf(this.config["environments"]))) {
      const pointer = `/config/environments/${name}`
      const profile = cleanName(name, "environment", 40)
      const own = this.load(get(item, "phases"), `${pointer}/phases`, profile)
      if (own !== undefined) load = { ...own, ...load, runs: { ...load?.runs, ...own.runs } }
      const target = originOf(get(item, "target"))
      const isCarried = main !== undefined && target !== undefined && target.path === main.path
      if (isCarried)
        found[environmentName(name)] = {
          servers: { [main.server]: target.server },
          ...(own === undefined ? {} : { profile }),
        }
      const rest = Object.keys(fieldsOf(item)).filter((key) => key !== "phases" && !(key === "target" && isCarried))
      if (rest.length > 0)
        this.input.report.row(this.input.table.environments, this.at(pointer), `${name}: ${rest.join(", ")}`)
    }
    return { ...(load === undefined ? {} : { load }), environments: found }
  }

  // ---- Пороги и прочее ----

  private limits(): Pick<Plan, "slo"> {
    const { config, input } = this
    const at = config["ensure"] === undefined ? "/config/plugins/ensure" : "/config/ensure"
    const ensure = fieldsOf(config["ensure"] ?? get(config, "plugins", "ensure"))
    let errorRatio: number | undefined
    const latencies = new Map<string, number>()
    const threshold = (metric: string, limit: number | undefined, pointer: string, text: string) => {
      const name = /(?:^|\.)(p50|median|p90|p95|p99)$/u.exec(metric)?.[1] as keyof typeof PERCENTILES | undefined
      const isTime = metric === name || /^http\.response_time\./u.test(metric)
      if (isTime && name !== undefined && limit !== undefined && limit > 0)
        latencies.set(PERCENTILES[name], Math.max(1, Math.round(limit)))
      else input.report.row(input.table.slo_metric, this.at(pointer), text)
    }
    for (const [key, value] of Object.entries(ensure)) {
      const pointer = `${at}/${key}`
      if (key === "maxErrorRate") {
        const share = numberOf(value)
        if (share !== undefined && share > 0 && share < 100) errorRatio = share / 100
        else input.report.row(input.table.slo_metric, this.at(pointer), `maxErrorRate ${textOf(value) ?? ""}`)
      } else if (key === "thresholds")
        listOf(value).forEach((item, index) => {
          for (const [metric, limit] of Object.entries(fieldsOf(item)))
            threshold(metric, numberOf(limit), `${pointer}/${index}`, `${metric} ${textOf(limit) ?? ""}`)
        })
      else if (key === "conditions")
        listOf(value).forEach((item, index) => {
          const text = textOf(get(item, "expression")) ?? textOf(item) ?? ""
          const parts = text
            .split(/\s+and\s+/iu)
            .map((part) => /^\(?\s*([\w.]+)\s*<=?\s*(\d+(?:\.\d+)?)\s*\)?$/u.exec(part.trim()))
          if (parts.every((part) => part !== null))
            for (const part of parts) threshold(part![1]!, Number(part![2]), `${pointer}/${index}`, part![0])
          else
            input.report.add({
              code: "ensure_expression",
              level: "lost",
              origin: this.at(`${pointer}/${index}`),
              element: text,
              reason: "only `metric < number` joined with `and` is read",
              action: "write the limits as `slo` (load-format 8)",
              ask: true,
            })
        })
      else threshold(key, numberOf(value), pointer, `${key} ${textOf(value) ?? ""}`)
    }
    if (get(config, "plugins", "apdex") !== undefined || config["apdex"] !== undefined)
      this.row("slo_apdex", this.at("/config/plugins/apdex"), "apdex")
    const [percentile, maxMs] =
      [...latencies].sort(([left], [right]) => Number(right === "p95") - Number(left === "p95"))[0] ?? []
    for (const [other, limit] of latencies)
      if (other !== percentile)
        input.report.row(input.table.slo_metric, this.at(at), `${other} ${limit}ms beside ${percentile}`)
    if (percentile === undefined && errorRatio === undefined) return {}
    if (errorRatio !== undefined) this.row("failure_definition", this.at(at), "maxErrorRate")
    return {
      slo: {
        ...(percentile === undefined ? {} : { latency: { percentile: percentile as "p95", maxMs: maxMs! } }),
        ...(errorRatio === undefined ? {} : { errorRatio }),
      },
    }
  }

  private settings(): void {
    const { config, input } = this
    if (config["processor"] !== undefined)
      this.row("script", this.at("/config/processor"), `processor ${textOf(config["processor"]) ?? ""}`)
    for (const name of Object.keys(fieldsOf(config["plugins"])))
      if (!QUIET_PLUGINS.has(name))
        this.row(
          name === "publish-metrics" ? "observability" : "unsupported_element",
          this.at(`/config/plugins/${name}`),
          `plugin ${name}`,
        )
    if (get(config, "tls", "rejectUnauthorized") === false)
      input.report.add({
        code: "run_flag",
        level: "changed",
        origin: this.at("/config/tls"),
        element: "tls.rejectUnauthorized: false",
        reason: "certificates are a choice of a run, not of the scenario",
        action: "pass --insecure to `run` if the stand needs it",
      })
  }
}

/** `maxErrorRate` решает код выхода: у прогона это ворота. */
const gated = (load: Load, errors: number | undefined): Load =>
  errors === undefined
    ? load
    : {
        ...load,
        runs: Object.fromEntries(
          Object.entries(load.runs).map(([name, run]) => [
            name,
            { ...run, gate: { errors: `${+(errors * 100).toFixed(4)}%` } },
          ]),
        ),
      }

function extractOf(kind: string, text: string, spec: Fields): Extract {
  switch (kind) {
    case "json": {
      const pointer = pointerOfJsonPath(text)
      return pointer === undefined
        ? { kind: "other", capability: "extract_jsonpath", detail: { path: text } }
        : { kind: "json", pointer }
    }
    case "header":
      return { kind: "header", name: text.toLowerCase() }
    case "xpath":
      return { kind: "xpath", selector: text }
    case "regexp":
      return {
        kind: "other",
        capability: "extract_regex",
        detail: { pattern: text, group: numberOf(spec["group"]) ?? 0, flags: textOf(spec["flags"]) ?? "" },
      }
    default: {
      const attribute = textOf(spec["attr"])
      const selector = xpathOfCss(text, attribute)
      return selector === undefined
        ? { kind: "other", capability: "extract_css", detail: { selector: text, attribute } }
        : { kind: "xpath", selector }
    }
  }
}

const other = (capability: CapabilityId, detail: Fields): Check => ({ kind: "other", capability, detail })
function checkOf(key: string, value: unknown, item: Fields): Check {
  const text = textOf(value) ?? ""
  switch (key) {
    case "hasProperty": {
      const pointer = pointerOfJsonPath(text)
      return pointer === undefined || pointer === ""
        ? other("check_condition", { hasProperty: text })
        : { kind: "present", pointer }
    }
    // `match: {json: "$.a", value: "x"}`.
    case "json": {
      const pointer = pointerOfJsonPath(text)
      const expected = item["value"]
      return pointer && expected !== undefined && typeof expected !== "object" && !String(expected).includes("{{")
        ? { kind: "json", pointer, expected: expected as string | number | boolean }
        : other("check_condition", item)
    }
    case "notStatusCode":
      return other("check_negate", { statuses: Array.isArray(value) ? value : [value] })
    case "notHasProperty":
      return other("check_negate", { property: pointerOfJsonPath(text) })
    case "contentType":
      return other("check_content_type", { contentType: text })
    case "matchesRegexp":
      return other("check_regex", { pattern: text })
    case "cdnHit":
      return other("check_cdn", { hit: value === true })
    case "hasHeader":
      return other("check_condition", { header: text })
    default:
      return other("check_condition", { [key]: value })
  }
}
