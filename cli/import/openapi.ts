/** Описание OpenAPI 3.0, 3.1 или Swagger 2.0: каждая операция — workflow из одного шага, остальное решает человек. */
import type { Format, FormatInput } from "./format.js"
import { pathMask } from "./filter.js"
import { fieldsOf, get, isFields, listOf, refuse, textOf, type Fields } from "./limits.js"
import {
  emptyPlan,
  joined,
  jsonTree,
  literal,
  literalText,
  Template,
  type Body,
  type FormPart,
  type JsonTree,
  type NamedValue,
  type Origin,
  type Request,
  type Scenario,
  type Value,
} from "./model.js"
import { cleanName } from "./names.js"
import { businessOperationBounds } from "../../shared/program/business-expressions.js"
import { SchemaValues, type SchemaNotes, type SchemaValue } from "./json-schema-value.js"
import { parseTree, References, textAt, type Located } from "./refs.js"
import { addressOf, bodyOf, FORM } from "./url.js"

const METHODS = ["get", "head", "post", "put", "patch", "delete"] as const
const OTHER_METHODS = ["options", "trace", "query"]
const OPERATIONS_MAX = businessOperationBounds.businessOperations
/** Слова, после которых запрос двигает деньги: такие операции не включаются сами. */
const MONEY = /^(?:pay|pays|payments?|charges?|refunds?|checkouts?)$/u
const JSON_TYPE = /^application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/iu

type Operation = Readonly<{
  id: string
  method: (typeof METHODS)[number]
  path: string
  tags: readonly string[]
  at: Located
  item: Located
  origin: Origin
}>
type Parameter = Readonly<{ name: string; in: string; at: Located; spec: Fields }>
type Media = Readonly<{ type: string; at: Located }>
/** Что вышло из операции; `waits` — почему она ждёт решения. */
type Draft = { request: Request; waits: string[] }

export const openapiFormat: Format = (input) => {
  const tree = parseTree(input.file.text, input.file.name)
  const version = textAt(tree, "openapi") ?? textAt(tree, "swagger") ?? ""
  if (!/^(?:3\.[01](?:\.|$)|2\.0$|2$)/u.test(version))
    refuse(
      "openapi_version",
      `${input.file.name}: OpenAPI 3.0, 3.1 and Swagger 2.0 are read, not ${version.slice(0, 20) || "a file without a version"}`,
    )
  return new Description(input, tree, version.startsWith("2")).plan()
}

class Description {
  private readonly references: References
  private readonly notes: SchemaNotes = { patterns: [], binary: [] }
  private readonly values: SchemaValues

  constructor(
    private readonly input: FormatInput,
    private readonly tree: unknown,
    private readonly swagger: boolean,
  ) {
    this.references = new References(input.file, tree, input.neighbours)
    this.values = new SchemaValues(this.references, this.notes)
  }

  plan() {
    const { file, report, options } = this.input
    const all = this.operations()
    const chosen = all.filter((operation) => this.isChosen(operation))
    if (chosen.length === 0)
      refuse(
        "nothing_to_import",
        `${file.name}: none of ${all.length} operations matches --tag, --operation and --path (tags: ${tagCounts(all)})`,
      )
    if (chosen.length > OPERATIONS_MAX)
      refuse(
        "too_many_operations",
        `${chosen.length} operations, at most ${OPERATIONS_MAX} in one run: choose with --tag, --operation or --path (${tagCounts(chosen)})`,
      )
    // Первой строкой отчёта стоит главное, а числа для неё известны в конце.
    const later: (() => void)[] = []
    const scenarios = chosen.map((operation): Scenario => {
      const { request, waits } = this.request(operation, later)
      return {
        name: operation.id,
        weight: 1,
        nodes: [request],
        origin: operation.origin,
        ...(waits.length === 0 ? {} : { disabled: `decide: ${waits.join("; ")}` }),
      }
    })
    const enabled = scenarios.filter(({ disabled }) => disabled === undefined).length
    const title = textAt(get(this.tree, "info"), "title") ?? file.name
    report.add({
      code: "equal_weights",
      level: "changed",
      origin: this.at(""),
      element: `${all.length} operations → ${chosen.length} workflows: ${enabled} in the mix, ${chosen.length - enabled} wait for a decision`,
      reason: "equal weights are not a load: a description does not say how often users call each operation",
      action: "take the shares from the access log (`capacitylab-load profile-from-log`) or from the team",
      ask: true,
    })
    for (const run of later) run()
    return {
      ...emptyPlan(title),
      scenarios,
      ...(options.descriptionPath === undefined ? {} : { description: options.descriptionPath }),
    }
  }

  private at(pointer: string): Origin {
    return { file: this.input.file.name, pointer }
  }

  // ---- Операции ----

  private operations(): readonly Operation[] {
    const paths = fieldsOf(get(this.tree, "paths"))
    if (Object.keys(paths).length === 0)
      refuse("nothing_to_import", `${this.input.file.name}: no paths in the description`)
    return Object.keys(paths).flatMap((path) => {
      if (!path.startsWith("/")) return []
      const item = this.references.follow(this.references.child(this.references.located(this.tree, ""), "paths", path))
      const pointer = `/paths/${path.replaceAll("~", "~0").replaceAll("/", "~1")}`
      for (const method of OTHER_METHODS)
        if (get(item.value, method) !== undefined)
          this.input.report.row(
            this.input.table.method,
            this.at(`${pointer}/${method}`),
            `${method.toUpperCase()} ${path}`,
          )
      return METHODS.flatMap((method): readonly Operation[] => {
        const operation = get(item.value, method)
        if (!isFields(operation)) return []
        return [
          {
            id: textOf(operation["operationId"]) ?? `${method}_${path}`,
            method,
            path,
            tags: listOf(operation["tags"]).flatMap((tag) => textOf(tag) ?? []),
            at: this.references.child(item, method),
            item,
            origin: this.at(`${pointer}/${method}`),
          },
        ]
      })
    })
  }

  /** Одинаковые флаги — «или», разные — «и». */
  private isChosen({ id, path, tags }: Operation): boolean {
    const { options } = this.input
    return (
      (options.tags.length === 0 || options.tags.some((tag) => tags.includes(tag))) &&
      (options.operations.length === 0 || options.operations.includes(id)) &&
      (options.paths.length === 0 || options.paths.some((mask) => pathMask(mask).test(path)))
    )
  }

  // ---- Запрос ----

  private request(operation: Operation, later: (() => void)[]): Draft {
    const { method, path, at, origin } = operation
    const { report, table } = this.input
    const spec = fieldsOf(at.value)
    const waits: string[] = []
    this.notes.patterns = []
    this.notes.binary = []
    const words = [operation.id, path]
      .join(" ")
      .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
      .toLowerCase()
      .split(/[^a-z]+/u)
    if (method === "delete") waits.push("DELETE destroys data")
    else if (words.some((word) => MONEY.test(word))) waits.push("it may move money")
    else if (method !== "get") waits.push(`${method.toUpperCase()} may change data`)

    const { server, prefix } = this.server(operation)
    const query: NamedValue[] = []
    const headers: NamedValue[] = []
    const cookies: NamedValue[] = []
    const segments = new Map<string, Value>()
    for (const parameter of this.parameters(operation)) {
      const required = parameter.in === "path" || parameter.spec["required"] === true
      const found = this.parameterValue(parameter)
      if (!required && (found === undefined || found.invented || !hasExample(parameter.spec, this.schemaOf(parameter))))
        continue
      if (found === undefined) {
        waits.push(`no value for ${parameter.name}`)
        continue
      }
      if (found.invented) waits.push(`${parameter.name} has no example`)
      const { name } = parameter
      if (parameter.in === "path") segments.set(name, textValue(found.value, ","))
      if (parameter.in === "query") query.push(...this.queryPairs(parameter, found.value))
      // `Accept`, `Content-Type` и `Authorization` описание параметрами не задаёт.
      if (parameter.in === "header" && !/^(?:accept|content-type|authorization)$/iu.test(name))
        headers.push({ name, value: textValue(found.value, ",") })
      if (parameter.in === "cookie") cookies.push({ name, value: textValue(found.value, ",") })
    }
    const body = this.body(operation, headers, waits, later)
    let auth: Request["auth"]
    this.authorize(operation, { headers, query, cookies, sign: (found) => (auth = found) }, waits, later)

    const statuses = Object.keys(fieldsOf(spec["responses"]))
      .filter((status) => /^2\d\d$/u.test(status))
      .map(Number)
    const filled = joined(
      `${prefix}${path}`.split(/(\{[^{}]+\})/u).flatMap((piece) => {
        const name = /^\{(.+)\}$/u.exec(piece)?.[1]
        return name === undefined ? literal(piece) : encodeSegment(segments.get(name) ?? literal(name))
      }),
    )
    for (const name of new Set(this.notes.patterns))
      later.push(() => report.rowOnce(table.pattern_ignored, origin, name, operation.id))
    const summary = textOf(spec["summary"])
    return {
      waits,
      request: {
        _tag: "Request",
        name:
          summary === undefined || summary.trim() === ""
            ? `${method.toUpperCase()} ${path}`
            : summary.trim().slice(0, 200),
        stepId: cleanName(operation.id, method),
        method: method.toUpperCase(),
        server,
        path: filled,
        ...(auth === undefined ? {} : { auth }),
        query,
        headers,
        cookies,
        ...(body === undefined ? {} : { body }),
        expect: statuses,
        checks: [],
        extracts: [],
        origin,
      },
    }
  }

  private server({ at, item }: Operation): Readonly<{ server: string; prefix: string }> {
    let text: string
    if (this.swagger) {
      const schemes = listOf(get(at.value, "schemes") ?? get(this.tree, "schemes"))
      const host = textAt(this.tree, "host")
      const scheme = schemes.includes("https") || schemes.length === 0 ? "https" : String(schemes[0])
      text = `${host === undefined ? "" : `${scheme}://${host}`}${textAt(this.tree, "basePath") ?? ""}`
    } else {
      const server = [at.value, item.value, this.tree]
        .map((owner) => listOf(get(owner, "servers"))[0])
        .find((found) => found !== undefined)
      text = (textAt(server, "url") ?? "").replace(
        /\{([^{}]+)\}/gu,
        (_, name: string) => textOf(get(server, "variables", name, "default")) ?? "",
      )
    }
    const address = addressOf(literal(text === "" ? "/" : text), () => undefined)
    if (address === undefined || (address.server !== "" && !/^https?:/u.test(address.server)))
      return refuse("openapi_server", `${this.input.file.name}: the address of the server is not an http(s) URL`)
    return { server: address.server, prefix: (literalText(address.path) ?? "").replace(/\/+$/u, "") }
  }

  // ---- Параметры ----

  /** Параметры пути и операции; у операции старшинство. В 2.0 тело и форма описаны здесь же. */
  private parameters({ at, item }: Operation, body = false): readonly Parameter[] {
    const found = new Map<string, Parameter>()
    for (const owner of [item, at])
      for (const index of listOf(get(owner.value, "parameters")).keys()) {
        const located = this.references.follow(this.references.child(owner, "parameters", index))
        const spec = fieldsOf(located.value)
        const name = textOf(spec["name"])
        const place = textOf(spec["in"])
        if (name === undefined || place === undefined) continue
        if (body === (place === "body" || place === "formData"))
          found.set(`${place} ${name}`, { name, in: place, at: located, spec })
      }
    return [...found.values()]
  }

  private schemaOf({ at, spec }: Parameter): Located {
    if (spec["schema"] !== undefined) return this.references.child(at, "schema")
    const [type] = Object.keys(fieldsOf(spec["content"]))
    return type === undefined ? at : this.references.child(at, "content", type, "schema")
  }

  private parameterValue(parameter: Parameter): SchemaValue | undefined {
    const [type] = Object.keys(fieldsOf(parameter.spec["content"]))
    const media = type === undefined ? undefined : this.exampleOf(this.references.child(parameter.at, "content", type))
    return this.exampleOf(parameter.at) ?? media ?? this.values.of(this.schemaOf(parameter), parameter.name)
  }

  /** `example` или первый из `examples` у параметра и вида содержимого. */
  private exampleOf(owner: Located): SchemaValue | undefined {
    const own = get(owner.value, "example")
    if (own !== undefined) return { value: jsonTree(own), invented: false }
    const examples = get(owner.value, "examples")
    const [name] = Object.keys(fieldsOf(examples))
    if (name === undefined || Array.isArray(examples)) return undefined
    const value = get(this.references.follow(this.references.child(owner, "examples", name)).value, "value")
    return value === undefined ? undefined : { value: jsonTree(value), invented: false }
  }

  private queryPairs({ name, spec }: Parameter, value: JsonTree): readonly NamedValue[] {
    if (spec["content"] !== undefined) return [{ name, value: literal(plainJson(value)) }]
    const style = textOf(spec["style"]) ?? "form"
    const format = textOf(spec["collectionFormat"])
    const explode = this.swagger
      ? format === "multi"
      : spec["explode"] === undefined
        ? style === "form"
        : spec["explode"] === true
    if (Array.isArray(value)) {
      if (explode) return (value as readonly JsonTree[]).map((item) => ({ name, value: textValue(item, ",") }))
      const separator =
        style === "spaceDelimited" || format === "ssv"
          ? " "
          : style === "pipeDelimited" || format === "pipes"
            ? "|"
            : ","
      return [{ name, value: textValue(value, separator) }]
    }
    if (isTree(value)) {
      if (style === "deepObject")
        return Object.entries(value).map(([key, item]) => ({ name: `${name}[${key}]`, value: textValue(item, ",") }))
      if (explode) return Object.entries(value).map(([key, item]) => ({ name: key, value: textValue(item, ",") }))
    }
    return [{ name, value: textValue(value, ",") }]
  }

  // ---- Тело ----

  private body(operation: Operation, headers: NamedValue[], waits: string[], later: (() => void)[]): Body | undefined {
    const media = this.media(operation)
    if (media === undefined) return undefined
    const { type, at } = media
    const { report, table } = this.input
    const isForm = type === FORM || /^multipart\/form-data/iu.test(type)
    const written = this.exampleOf(at)
    if (!isForm && !JSON_TYPE.test(type)) {
      const text = written?.value
      const schema = text === undefined ? this.references.follow(this.references.child(at, "schema")).value : undefined
      const example =
        text ?? (textAt(schema, "example") === undefined ? undefined : jsonTree(textAt(schema, "example")))
      if (example instanceof Template) {
        if (!/^text\/plain/iu.test(type)) headers.push({ name: "content-type", value: literal(type) })
        return bodyOf(example.parts, type)
      }
      waits.push(`its ${type} body has no example`)
      return undefined
    }
    const found = written ?? this.values.of(this.references.child(at, "schema"))
    if (found === undefined) {
      waits.push("its body refers to itself in required fields")
      return undefined
    }
    if (found.invented) waits.push("some fields of its body have no example")
    if (!isForm) return { kind: "json", contentType: type, value: found.value }
    const fields = isTree(found.value) ? Object.entries(found.value) : []
    const pairs = fields.flatMap(([name, value]): readonly NamedValue[] =>
      Array.isArray(value)
        ? (value as readonly JsonTree[]).map((item) => ({ name, value: textValue(item, ",") }))
        : [{ name, value: isTree(value) ? literal(plainJson(value)) : textValue(value, ",") }],
    )
    if (type === FORM) return { kind: "form", fields: pairs }
    const { binary } = this.notes
    if (binary.length > 0) {
      waits.push(`the file for the field ${binary[0]} is not in the description`)
      later.push(() => report.row(table.file_missing, operation.origin, `the field ${binary.join(", ")}`))
    }
    return { kind: "multipart", parts: pairs satisfies readonly FormPart[] }
  }

  private media(operation: Operation): Media | undefined {
    if (this.swagger) return this.swaggerMedia(operation)
    const body = this.references.follow(this.references.child(operation.at, "requestBody"))
    const content = this.references.child(body, "content")
    const type = bestType(Object.keys(fieldsOf(content.value)))
    return type === undefined ? undefined : { type, at: this.references.child(content, type) }
  }

  /** Тело 2.0 — параметр `body`; поля формы складываются в схему объекта. */
  private swaggerMedia(operation: Operation): Media | undefined {
    const parts = this.parameters(operation, true)
    if (parts.length === 0) return undefined
    const consumes = listOf(get(operation.at.value, "consumes") ?? get(this.tree, "consumes")).flatMap(
      (type) => textOf(type) ?? [],
    )
    const whole = parts.find((part) => part.in === "body")
    if (whole !== undefined) return { type: bestType(consumes) ?? "application/json", at: whole.at }
    const files = parts.some(({ spec }) => spec["type"] === "file")
    const multipart = files || (consumes.includes("multipart/form-data") && !consumes.includes(FORM))
    const schema = {
      type: "object",
      required: parts.filter(({ spec }) => spec["required"] === true).map(({ name }) => name),
      properties: Object.fromEntries(
        parts.map(({ name, spec }) => [name, spec["type"] === "file" ? { type: "string", format: "binary" } : spec]),
      ),
    }
    return {
      type: multipart ? "multipart/form-data" : FORM,
      at: { value: { schema }, file: operation.at.file, at: `${operation.at.at}/formData` },
    }
  }

  // ---- Авторизация ----

  private authorize(
    { at, origin }: Operation,
    into: Readonly<{
      headers: NamedValue[]
      query: NamedValue[]
      cookies: NamedValue[]
      sign: (auth: Request["auth"]) => void
    }>,
    waits: string[],
    later: (() => void)[],
  ): void {
    const { report, table, secrets } = this.input
    // Первый из вариантов; пустой вариант — вход не обязателен.
    const requirement = listOf(get(at.value, "security") ?? get(this.tree, "security"))[0]
    for (const name of Object.keys(fieldsOf(requirement))) {
      const holder = this.swagger ? ["securityDefinitions", name] : ["components", "securitySchemes", name]
      const scheme = this.references.follow(
        this.references.child(this.references.located(this.tree, ""), ...holder),
      ).value
      const type = textAt(scheme, "type")
      const kind = type === "http" ? (textAt(scheme, "scheme") ?? "").toLowerCase() : type
      const secret = (): Value => [{ _tag: "Secret", name: secrets.declare(name, origin) }]
      const bearer = () => into.headers.push({ name: "authorization", value: [...literal("Bearer "), ...secret()] })
      if (kind === "bearer") bearer()
      else if (kind === "basic")
        into.headers.push({ name: "authorization", value: [...literal("Basic "), ...secret()] })
      else if (kind === "apiKey") {
        const pair = { name: textAt(scheme, "name") ?? name, value: secret() }
        const place = textAt(scheme, "in")
        if (place === "query") {
          into.query.push(pair)
          waits.push(`the key ${pair.name} goes into the address`)
        } else if (place === "cookie") into.cookies.push(pair)
        else into.headers.push(pair)
      } else if (kind === "oauth2" || kind === "openIdConnect") {
        bearer()
        later.push(() => report.rowOnce(table.auth_oauth2, origin, `${name}: ${kind}`))
      } else if (kind === "digest") {
        const username: Value = [{ _tag: "Secret", name: secrets.declare(`${name}_username`, origin) }]
        into.sign({
          type: "digest",
          username,
          secret: [{ _tag: "Secret", name: secrets.declare(`${name}_password`, origin) }],
        })
      } else {
        const row = kind === "mutualTLS" ? table.mtls : table.auth_signing
        waits.push(`the authorization ${name} is not supported yet`)
        later.push(() => report.rowOnce(row, origin, `${name}: ${kind ?? "unknown scheme"}`))
      }
    }
  }
}

/** JSON, затем форма, multipart, текст и только потом остальное. */
function bestType(types: readonly string[]): string | undefined {
  const order = [JSON_TYPE, /^application\/x-www-form-urlencoded/iu, /^multipart\/form-data/iu, /^text\/plain/iu]
  return [...order.map((pattern) => types.find((type) => pattern.test(type))), types[0]].find(
    (type) => type !== undefined,
  )
}

const hasExample = (spec: Fields, schema: Located): boolean =>
  spec["example"] !== undefined ||
  isFields(spec["examples"]) ||
  get(schema.value, "example") !== undefined ||
  listOf(get(schema.value, "examples")).length > 0

const tagCounts = (operations: readonly Operation[]): string => {
  const counts = new Map<string, number>()
  for (const { tags } of operations)
    for (const tag of tags.length === 0 ? ["no tag"] : tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  return [...counts]
    .sort(([, a], [, b]) => b - a)
    .slice(0, 20)
    .map(([tag, count]) => `${tag} ${count}`)
    .join(", ")
}

const isTree = (value: JsonTree): value is Readonly<{ [key: string]: JsonTree }> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Template)

/** Значение параметра текстом; список — через разделитель. */
function textValue(value: JsonTree, separator: string): Value {
  if (value instanceof Template) return value.parts
  if (Array.isArray(value))
    return joined(
      (value as readonly JsonTree[]).flatMap((item, index) => [
        ...(index === 0 ? [] : literal(separator)),
        ...textValue(item, separator),
      ]),
    )
  if (isTree(value))
    return joined(
      Object.entries(value).flatMap(([key, item], index) => [
        ...literal(`${index === 0 ? "" : separator}${key}${separator}`),
        ...textValue(item, separator),
      ]),
    )
  return literal(String(value))
}

const plainJson = (value: JsonTree): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Template ? (literalText(item.parts) ?? "text") : item,
  )

const encodeSegment = (value: Value): Value =>
  value.map((part) => (part._tag === "Literal" ? { ...part, text: encodeURIComponent(part.text) } : part))
