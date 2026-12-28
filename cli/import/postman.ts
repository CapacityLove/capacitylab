/** Коллекции Postman v2.0 и v2.1 со средой и глобальными переменными. Скрипты читает `postman-script.ts`. */
import type { CapabilityId } from "./capabilities.js"
import { DocumentBlock } from "./document.js"
import type { Format, FormatInput } from "./format.js"
import { get, importLimits, isFields, listOf, parseJsonFile, refuse, textOf, type Fields } from "./limits.js"
import {
  emptyPlan,
  joined,
  jsonTree,
  literal,
  literalText,
  Template,
  templateOf,
  type Body,
  type FormPart,
  type Generator,
  type JsonTree,
  type NamedValue,
  type Node,
  type Origin,
  type Plan,
  type Request,
  type Scenario,
  type SourceCheck,
  type Value,
  type Variable,
} from "./model.js"
import { environmentName } from "./names.js"
import { readPostmanScript } from "./postman-script.js"
import { SECRET_FIELD } from "./secrets.js"
import {
  addressOf,
  bodyOf,
  cookiesOf,
  decodedValue,
  FORM,
  headerOf,
  PlanFiles,
  requestNames,
  typeOfFile,
  utf8Of,
} from "./url.js"

const REFERENCE = /\{\{([^{}]+)\}\}/gu
const DYNAMIC: Readonly<Record<string, Generator>> = {
  guid: { kind: "uuid" },
  randomUUID: { kind: "uuid" },
  timestamp: { kind: "date", format: "unix" },
  isoTimestamp: { kind: "date", format: "datetime" },
  randomInt: { kind: "random", min: 0, max: 1000 },
  randomAlphaNumeric: { kind: "random-string", length: 1, alphabet: "abcdefghijklmnopqrstuvwxyz0123456789" },
  randomPassword: { kind: "random-string", length: 15 },
}
const AUTH_ROWS: Readonly<Record<string, CapabilityId>> = {
  digest: "auth_digest",
  oauth2: "auth_oauth2",
  awsv4: "auth_aws",
  jwt: "auth_jwt",
}
const RAW_TYPES: Readonly<Record<string, string>> = {
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  javascript: "application/javascript",
  text: "text/plain",
}

/** Строка с `{{имя}}` и `{{$guid}}`. */
export const postmanValue = (text: string): Value =>
  templateOf(text, REFERENCE, (match) => {
    const name = match[1]!.trim()
    if (!name.startsWith("$")) return [{ _tag: "Variable", name }]
    const generator = DYNAMIC[name.slice(1)] ?? { kind: "fake" as const, what: name.slice(1) }
    return [{ _tag: "Generated", generator }]
  })

/** Настройки, которые запрос получает от папок и коллекции. */
type Inherited = Readonly<{
  auth: unknown
  /** Скрипты папок: проверки каждого запроса внутри. */
  tests: readonly Script[]
  behavior: Fields
}>
type Script = Readonly<{ read: ReturnType<typeof readPostmanScript>; origin: Origin }>

export const postmanFormat: Format = (input) => {
  const { file } = input
  const parsed = parseJsonFile(file.text, file.name)
  // Выгрузка через API Postman оборачивает коллекцию.
  const root = isFields(get(parsed, "collection")) ? get(parsed, "collection") : parsed
  if (Array.isArray(get(root, "requests")) && get(root, "item") === undefined)
    refuse("postman_v1", `${file.name}: a collection of format v1: export it from Postman as Collection v2.1`)
  if (!Array.isArray(get(root, "item")))
    refuse("not_postman", `${file.name}: no item list: this is not a Postman collection`)
  return new Collection(input, root).plan()
}

class Collection {
  private readonly variables: Record<string, Variable> = {}
  private readonly secretNames = new Set<string>()
  private readonly files = new PlanFiles()
  /** Имена, которые ставят скрипты: значение из файла для них устарело. */
  private readonly extracted = new Set<string>()

  constructor(
    private readonly input: FormatInput,
    private readonly root: unknown,
  ) {}

  plan() {
    const { root, input } = this
    this.readVariables()
    const title = textOf(get(root, "info", "name")) ?? input.file.name
    const origin = this.at("")
    const top = this.inherit({ auth: undefined, tests: [], behavior: {} }, root, "")
    const scenarios =
      input.options.folder === undefined
        ? this.scenarios(get(root, "item"), top)
        : [this.folder(input.options.folder, top)]
    for (const name of this.extracted) delete this.variables[name]
    this.hideSecrets()
    input.report.add({
      code: "order_from_collection",
      level: "changed",
      origin,
      element: title,
      reason: "a collection is a reference, not a path of a user: the requests go in the order of the file",
      action: "keep the requests a user makes and put them in the order users make them",
      ask: true,
    })
    return {
      ...emptyPlan(title),
      scenarios,
      variables: this.variables,
      files: this.files.files,
      document: this.block.fields,
      environments: this.environments(),
    }
  }

  private readonly block = new DocumentBlock()
  /** Файлы сред: значения первой идут в сценарий, от каждой берутся адреса серверов. */
  private readonly alternates: {
    name: string
    origin: Origin
    values: ReadonlyMap<string, Value>
    servers: Record<string, string>
    odd: Set<string>
  }[] = []
  /** Имена, из которых сложены адреса. */
  private readonly inAddress = new Set<string>()

  /** Адрес того же запроса в каждой среде; путь у всех один, раз он записан в шагах. */
  private otherAddresses(start: Value, server: string, path: Value): void {
    for (const { values, servers, odd } of this.alternates) {
      const lookup = (name: string) => {
        this.inAddress.add(name)
        return values.get(name) ?? this.variables[name]?.value
      }
      const other = addressOf(start, lookup)
      if (other === undefined || other.unresolved !== undefined || !/^https?:/u.test(other.server)) continue
      const isSame =
        JSON.stringify(other.path) === JSON.stringify(path) && (servers[server] ?? other.server) === other.server
      if (isSame) servers[server] = other.server
      else odd.add(`address ${other.server}`)
    }
  }

  private environments(): Plan["environments"] {
    const [first, ...others] = this.alternates
    if (first === undefined) return {}
    const secretOf = (name: string) => {
      const [part] = this.variables[name]?.value ?? []
      return part?._tag === "Secret" ? part.name : undefined
    }
    for (const { name, values, origin, odd } of others) {
      for (const [key, value] of values)
        if (!this.inAddress.has(key) && secretOf(key) === undefined && !this.extracted.has(key))
          if (JSON.stringify(this.variables[key]?.value) !== JSON.stringify(value)) odd.add(key)
      if (odd.size > 0) this.input.report.row(this.input.table.environments, origin, `${name}: ${[...odd].join(", ")}`)
    }
    return Object.fromEntries(
      this.alternates.map(({ name, values, servers }, index) => {
        const own = environmentName(name)
        const prefix = own
          .replaceAll("-", "_")
          .toUpperCase()
          .replace(/^(?=\d)/u, "ENV_")
        const secrets = [...values.keys()].flatMap((key) => {
          const secret = secretOf(key)
          return index === 0 || secret === undefined ? [] : [[secret, `${prefix}_${secret}`.slice(0, 64)] as const]
        })
        return [own, { servers, ...(secrets.length === 0 ? {} : { secrets: Object.fromEntries(secrets) }) }]
      }),
    )
  }

  private at(pointer: string): Origin {
    return { file: this.input.file.name, pointer }
  }

  // ---- Переменные ----

  /** По старшинству: среда, коллекция, глобальные; первое найденное имя побеждает. */
  private readVariables(): void {
    const files = this.input.options.environments.map((file) => ({
      file: file.name,
      tree: parseJsonFile(file.text, file.name),
    }))
    for (const { file, tree } of files)
      if (!Array.isArray(get(tree, "values")))
        refuse("not_environment", `${file}: --with takes a Postman environment or globals file`)
    const isGlobal = (tree: unknown) => get(tree, "_postman_variable_scope") === "globals"
    const lists = [
      ...files
        .filter(({ tree }) => !isGlobal(tree))
        .map(({ file, tree }) => ({ file, at: "/values", list: get(tree, "values") })),
      { file: this.input.file.name, at: "/variable", list: get(this.root, "variable") },
      ...files
        .filter(({ tree }) => isGlobal(tree))
        .map(({ file, tree }) => ({ file, at: "/values", list: get(tree, "values") })),
    ]
    for (const { file, tree } of files)
      if (!isGlobal(tree)) {
        const name = textOf(get(tree, "name")) ?? file.replace(/\..*$/u, "")
        const values = listOf(get(tree, "values")).flatMap((item) => {
          const key = textOf(get(item, "key"))
          return key === undefined || key === "" || get(item, "enabled") === false
            ? []
            : [[key, postmanValue(textOf(get(item, "value")) ?? "")] as const]
        })
        this.alternates.push({
          name,
          origin: { file, pointer: "" },
          values: new Map(values),
          servers: {},
          odd: new Set(),
        })
      }
    for (const { file, at, list } of lists)
      listOf(list).forEach((item, index) => {
        const name = textOf(get(item, "key")) ?? textOf(get(item, "id"))
        if (name === undefined || name === "" || get(item, "enabled") === false || get(item, "disabled") === true)
          return
        if (Object.hasOwn(this.variables, name)) return
        const text = textOf(get(item, "value")) ?? ""
        this.variables[name] = { value: postmanValue(text), origin: { file, pointer: `${at}/${index}` } }
        if (get(item, "type") === "secret") this.secretNames.add(name)
      })
  }

  /** Переменная вида `secret` или с опасным именем: значение уходит в секреты, пустое — только имя. */
  private hideSecrets(): void {
    const { secrets } = this.input
    for (const [name, variable] of Object.entries(this.variables)) {
      if (!this.secretNames.has(name) && !SECRET_FIELD.test(name)) continue
      const text = literalText(variable.value ?? [])
      if (text === undefined) continue
      const secret =
        text === "" ? secrets.declare(name, variable.origin) : secrets.claim(text, name, "field", variable.origin)
      this.variables[name] = { ...variable, value: [{ _tag: "Secret", name: secret }] }
    }
  }

  /** Значение, если все его переменные известны заранее. */
  private known(value: Value, depth = 0): string | undefined {
    if (depth > importLimits.variableDepth) return undefined
    const parts = value.map((part) => {
      if (part._tag === "Literal") return part.text
      if (part._tag !== "Variable" || this.extracted.has(part.name)) return undefined
      const inner = this.variables[part.name]?.value
      return inner === undefined || inner.length === 0 ? undefined : this.known(inner, depth + 1)
    })
    return parts.includes(undefined) ? undefined : parts.join("")
  }

  // ---- Дерево ----

  private scenarios(items: unknown, top: Inherited): readonly Scenario[] {
    const loose: Node[] = []
    const folders: Scenario[] = []
    listOf(items).forEach((item, index) => {
      const pointer = `/item/${index}`
      if (!Array.isArray(get(item, "item"))) loose.push(...this.request(item, top, pointer))
      else folders.push(this.scenario(item, top, pointer))
    })
    return [
      ...(loose.length === 0 ? [] : [{ name: "collection", weight: 1, nodes: loose, origin: this.at("/item") }]),
      ...folders.filter(({ nodes }) => nodes.length > 0),
    ]
  }

  private scenario(item: unknown, above: Inherited, pointer: string): Scenario {
    return {
      name: textOf(get(item, "name")) ?? "folder",
      weight: 1,
      nodes: this.nodes(item, this.inherit(above, item, pointer), pointer),
      origin: this.at(pointer),
    }
  }

  private nodes(folder: unknown, inherited: Inherited, at: string): readonly Node[] {
    return listOf(get(folder, "item")).flatMap((item, index): readonly Node[] => {
      const pointer = `${at}/item/${index}`
      if (!Array.isArray(get(item, "item"))) return this.request(item, inherited, pointer)
      const children = this.nodes(item, this.inherit(inherited, item, pointer), pointer)
      return children.length === 0
        ? []
        : [{ _tag: "Group", name: textOf(get(item, "name")) ?? "folder", children, origin: this.at(pointer) }]
    })
  }

  /** `--folder A/B`: одна папка со всем, что она получает от верхних. */
  private folder(path: string, top: Inherited): Scenario {
    let item: unknown = this.root
    let inherited = top
    let pointer = ""
    const names = path.split("/").filter((name) => name !== "")
    for (const [depth, name] of names.entries()) {
      const items = listOf(get(item, "item"))
      const folders = items.filter((child) => Array.isArray(get(child, "item")))
      const index = items.findIndex((child) => Array.isArray(get(child, "item")) && textOf(get(child, "name")) === name)
      if (index === -1)
        refuse(
          "folder_not_found",
          `No folder ${name}; folders here: ${folders.map((child) => textOf(get(child, "name"))).join(", ") || "none"}`,
        )
      item = items[index]
      pointer += `/item/${index}`
      // Последнюю папку наследует сам сценарий.
      if (depth < names.length - 1) inherited = this.inherit(inherited, item, pointer)
    }
    return this.scenario(item, inherited, pointer)
  }

  private inherit(above: Inherited, item: unknown, pointer: string): Inherited {
    const behavior = get(item, "protocolProfileBehavior")
    const scripts = this.scripts(item, pointer)
    const own = scripts.filter(({ listen }) => listen === "test")
    for (const { read, origin } of scripts) {
      // Скрипт папки идёт у каждого запроса, но потерян он один раз; его переменные неизвестны всем.
      if (read.lost.length > 0) this.input.report.row(this.input.table.script, origin, read.lost.join("\n"))
      for (const name of read.provides) this.variables[name] = { broken: "script", origin }
    }
    return {
      auth: get(item, "auth") ?? above.auth,
      tests: [...above.tests, ...own],
      behavior: { ...above.behavior, ...(isFields(behavior) ? behavior : {}) },
    }
  }

  private scripts(item: unknown, pointer: string): readonly (Script & { listen: string })[] {
    return listOf(get(item, "event")).flatMap((event, index) => {
      if (get(event, "disabled") === true) return []
      const exec = get(event, "script", "exec")
      const text = Array.isArray(exec) ? exec.map((line) => textOf(line) ?? "").join("\n") : (textOf(exec) ?? "")
      if (text.trim() === "") return []
      const read = readPostmanScript(text)
      for (const { name } of read.extracts) this.extracted.add(name)
      return [{ read, listen: textOf(get(event, "listen")) ?? "test", origin: this.at(`${pointer}/event/${index}`) }]
    })
  }

  // ---- Запрос ----

  private request(item: unknown, inherited: Inherited, pointer: string): readonly Node[] {
    const { report, table } = this.input
    const source = get(item, "request")
    const origin = this.at(pointer)
    if (source === undefined || source === null) return []
    const spec: Fields = isFields(source) ? source : { url: source }
    const method = (textOf(spec["method"]) ?? "GET").toUpperCase()
    const { path, query, server, unresolved, unnamedQuery, userinfo } = this.address(spec["url"], origin)
    if (unresolved !== undefined) report.rowOnce(table.target_unknown, origin, `{{${unresolved}}}`)
    if (unnamedQuery > 0) report.row(table.unsupported_element, origin, "a query parameter whose name is a variable")

    const auth = this.auth(spec["auth"] ?? inherited.auth, origin)
    const written = this.headers(spec["header"])
    const replaced = new Set(auth.headers.map(({ name }) => name.toLowerCase()))
    const headers = [...written.filter(({ name }) => !replaced.has(name.toLowerCase())), ...auth.headers]
    if (userinfo !== undefined) report.row(table.unsupported_element, origin, "a login in the address")
    const behavior = {
      ...inherited.behavior,
      ...(isFields(get(item, "protocolProfileBehavior")) ? (get(item, "protocolProfileBehavior") as Fields) : {}),
    }
    // GET с телом Postman отправляет, только если его попросили.
    const pruned = (method === "GET" || method === "HEAD") && behavior["disableBodyPruning"] !== true
    const body = pruned ? {} : this.body(spec["body"], headers, origin)

    const own = this.scripts(item, pointer)
    const tests = [...inherited.tests, ...own.filter(({ listen }) => listen === "test")]
    const names = requestNames(method, path)
    const title = textOf(get(item, "name"))
    const request: Request = {
      _tag: "Request",
      name: title === undefined || /^[a-z]+:\/\//iu.test(title) ? names.name : title,
      stepId: names.stepId,
      method,
      server,
      path,
      query: [...query, ...auth.query],
      headers: headers.filter(({ name }) => name.toLowerCase() !== "cookie"),
      cookies: headers.flatMap(({ name, value }) => (name.toLowerCase() === "cookie" ? cookiesOf(value) : [])),
      expect: tests.map(({ read }) => read.expect).findLast((statuses) => statuses.length > 0) ?? [],
      checks: tests.flatMap(({ read, origin: place }) =>
        read.checks.map(({ value, element }): SourceCheck => ({ check: value, soft: true, origin: place, element })),
      ),
      extracts: tests.flatMap(({ read, origin: place }) =>
        read.extracts.map(({ name, value, element }) => ({ name, from: value, origin: place, element })),
      ),
      ...(behavior["followRedirects"] === true ? { followsRedirects: true } : {}),
      ...(behavior["disableCookies"] === true
        ? { needs: [{ capability: "cookie_jar", detail: { jar: false }, element: "disableCookies" }] }
        : {}),
      ...body,
      ...(auth.sign === undefined ? {} : { auth: auth.sign }),
      ...(auth.disabled === undefined ? {} : { disabled: auth.disabled }),
      origin,
    }
    const lost = own.flatMap(({ read, listen, origin: place }) =>
      read.lost.length === 0
        ? []
        : [
            {
              listen,
              node: {
                _tag: "Unsupported" as const,
                capability: "script",
                element: read.lost.join("\n"),
                provides: read.provides,
                origin: place,
              },
            },
          ],
    )
    return [
      ...lost.filter(({ listen }) => listen === "prerequest").map(({ node }) => node),
      request,
      ...lost.filter(({ listen }) => listen === "test").map(({ node }) => node),
    ]
  }

  private address(url: unknown, origin: Origin) {
    const lookup = (name: string) => this.variables[name]?.value
    const host = this.dotted(get(url, "host"), ".")
    const raw = typeof url === "string" ? url : (textOf(get(url, "raw")) ?? "")
    const protocol = textOf(get(url, "protocol"))
    const port = textOf(get(url, "port"))
    const text =
      host === undefined
        ? raw
        : `${protocol === undefined ? "" : `${protocol.replace(/:?\/*$/u, "")}://`}${host}${port === undefined ? "" : `:${port}`}/${this.dotted(get(url, "path"), "/") ?? ""}`
    const variables = new Map(
      listOf(get(url, "variable")).flatMap((item) => {
        const key = textOf(get(item, "key")) ?? textOf(get(item, "id"))
        return key === undefined || get(item, "disabled") === true
          ? []
          : [[key, textOf(get(item, "value")) ?? ""] as const]
      }),
    )
    // `:id` — параметр пути; двоеточие порта и схемы под образец не подходит.
    const filled = text.replace(/\/:([^/?#{}]+)/gu, (whole, name: string) => {
      const value = variables.get(name)
      return value === undefined || value === "" ? `/{{${name}}}` : `/${value}`
    })
    const start = postmanValue(filled.trim())
    // Без схемы Postman идёт по http; схема может прийти из переменной.
    const head = this.known(joined(start.slice(0, 1)))
    const bare =
      !/^[a-z][a-z0-9+.-]*:\/\//iu.test(filled) && head !== undefined && !/^[a-z][a-z0-9+.-]*:\/\//iu.test(head)
    const whole = bare ? joined([...literal("http://"), ...start]) : start
    const address = addressOf(whole, lookup)
    if (address === undefined || (address.server !== "" && !/^https?:/u.test(address.server)))
      return refuse("postman_url", `${origin.file}${origin.pointer}: the address is not an http(s) URL`)
    if (address.server !== "") this.otherAddresses(whole, address.server, address.path)
    const list = get(url, "query")
    if (!Array.isArray(list)) return address
    const pairs = list.flatMap((item): NamedValue[] => {
      const name = textOf(get(item, "key"))
      if (name === undefined || get(item, "disabled") === true) return []
      return [
        {
          name: literalText(decodedValue(literal(name))) ?? name,
          value: decodedValue(postmanValue(textOf(get(item, "value")) ?? "")),
        },
      ]
    })
    return { ...address, query: pairs, unnamedQuery: 0 }
  }

  /** Список частей или готовая строка; у пути части бывают объектами с `value`. */
  private dotted(value: unknown, separator: string): string | undefined {
    if (typeof value === "string") return value
    if (!Array.isArray(value)) return undefined
    return value.map((part) => textOf(part) ?? textOf(get(part, "value")) ?? "").join(separator)
  }

  private headers(list: unknown): readonly NamedValue[] {
    if (typeof list === "string")
      return list.split(/\r?\n/u).flatMap((line) => {
        const at = line.indexOf(":")
        return at <= 0 ? [] : [{ name: line.slice(0, at).trim(), value: postmanValue(line.slice(at + 1).trim()) }]
      })
    return listOf(list).flatMap((item) => {
      const name = textOf(get(item, "key"))?.trim()
      return name === undefined || name === "" || get(item, "disabled") === true
        ? []
        : [{ name, value: postmanValue(textOf(get(item, "value")) ?? "") }]
    })
  }

  // ---- Авторизация ----

  private auth(
    auth: unknown,
    origin: Origin,
  ): Readonly<{
    headers: readonly NamedValue[]
    query: readonly NamedValue[]
    sign?: Request["auth"]
    disabled?: string
  }> {
    const none = { headers: [], query: [] }
    const type = textOf(get(auth, "type"))
    if (type === undefined || type === "noauth") return none
    const settings = get(auth, type)
    // v2.1 — список пар, v2.0 — объект.
    const setting = (key: string): Value => {
      const found = Array.isArray(settings)
        ? get(
            settings.find((item) => get(item, "key") === key),
            "value",
          )
        : get(settings, key)
      return postmanValue(textOf(found) ?? "")
    }
    switch (type) {
      case "bearer": {
        const token = setting("token")
        return token.length === 0
          ? none
          : {
              ...none,
              headers: [
                { name: "Authorization", value: [...literal("Bearer "), ...this.secret(token, "token", origin)] },
              ],
            }
      }
      case "basic": {
        const [user, password] = [this.known(setting("username")), this.known(setting("password"))]
        if (user !== undefined && password !== undefined)
          return {
            ...none,
            headers: [
              {
                name: "Authorization",
                value: literal(`Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`),
              },
            ],
          }
        this.input.report.rowOnce(this.input.table.auth_basic, origin, "basic authorization")
        const secret = this.input.secrets.declare("basic_credentials", origin)
        return {
          ...none,
          headers: [{ name: "Authorization", value: [...literal("Basic "), { _tag: "Secret", name: secret }] }],
        }
      }
      case "apikey": {
        const name = literalText(setting("key")) ?? ""
        if (name === "") return none
        const pair = { name, value: this.secret(setting("value"), name, origin) }
        return literalText(setting("in")) === "query" ? { headers: [], query: [pair] } : { headers: [pair], query: [] }
      }
      case "digest":
        return {
          ...none,
          sign: {
            type: "digest",
            username: setting("username"),
            secret: this.secret(setting("password"), "password", origin),
          },
        }
      case "jwt": {
        const sign = this.jwt(setting)
        if (sign !== undefined)
          return { ...none, sign: { ...sign, secret: this.secret(sign.secret, "jwt_secret", origin) } }
      }
      // falls through
      case "oauth2": {
        const sign = type === "oauth2" ? this.oauth2(setting, settings, origin) : undefined
        if (sign !== undefined) return sign
      }
      // falls through
      default: {
        const row = this.input.table[AUTH_ROWS[type] ?? "auth_signing"]
        this.input.report.rowOnce(row, origin, `auth ${type}`)
        return { ...none, disabled: `needs the authorization ${type}, which is not carried over` }
      }
    }
  }

  /** Токен, который генератор берёт сам; готовый токен из файла — обычный bearer. */
  private oauth2(
    setting: (key: string) => Value,
    settings: unknown,
    origin: Origin,
  ): Readonly<{ headers: readonly NamedValue[]; query: readonly NamedValue[]; sign?: Request["auth"] }> | undefined {
    const text = (key: string) => this.known(setting(key)) ?? ""
    const none = { headers: [], query: [] }
    if (text("addTokenTo") === "queryParams" || !/^(?:Bearer)?$/u.test(text("headerPrefix").trim())) return undefined
    const tokenUrl = text("accessTokenUrl")
    const ready = setting("accessToken")
    if (tokenUrl === "" && ready.length > 0)
      return {
        ...none,
        headers: [{ name: "Authorization", value: [...literal("Bearer "), ...this.secret(ready, "token", origin)] }],
      }
    const grant = { client_credentials: "client_credentials", password_credentials: "password" }[text("grant_type")]
    if (grant === undefined || !URL.canParse(tokenUrl) || text("clientId") === "") return undefined
    const extra = listOf(
      Array.isArray(settings)
        ? get(
            settings.find((item) => get(item, "key") === "tokenRequestParams"),
            "value",
          )
        : get(settings, "tokenRequestParams"),
    ).filter((item) => get(item, "enabled") !== false)
    if (extra.some((item) => get(item, "send_as") === "request_header")) return undefined
    const params = Object.fromEntries(
      extra.map((item) => [textOf(get(item, "key")) ?? "", this.known(postmanValue(textOf(get(item, "value")) ?? ""))]),
    )
    if (Object.values(params).includes(undefined)) return undefined
    const plain = (value: string) => new Template(literal(value))
    this.block.add({ allowHosts: [new URL(tokenUrl).host] })
    return {
      ...none,
      sign: {
        type: "oauth2",
        secret: this.secret(setting("clientSecret"), "client_secret", origin),
        ...(grant === "password"
          ? { username: setting("username"), password: this.secret(setting("password"), "password", origin) }
          : {}),
        settings: {
          grant: plain(grant),
          tokenUrl: plain(tokenUrl),
          clientId: plain(text("clientId")),
          ...(text("client_authentication") === "body" ? { clientAuth: plain("body") } : {}),
          ...(text("scope") === "" ? {} : { scope: plain(text("scope")) }),
          ...(extra.length === 0
            ? {}
            : { params: Object.fromEntries(Object.entries(params).map(([key, value]) => [key, plain(value!)])) }),
        },
      },
    }
  }

  /** Подпись токена: чего генератор не умеет — undefined. */
  private jwt(setting: (key: string) => Value): NonNullable<Request["auth"]> | undefined {
    const text = (key: string) => literalText(setting(key)) ?? ""
    const alg = text("algorithm") || "HS256"
    const least = { HS256: 32, HS384: 48, HS512: 64 }[alg]
    if ((least === undefined && !/^(?:RS256|PS256|ES256|EdDSA)$/u.test(alg)) || text("addTokenTo") === "queryParam")
      return undefined
    const secret = setting(least === undefined ? "privateKey" : "secret")
    const isBase64 = least !== undefined && text("isSecretBase64Encoded") === "true"
    const known = literalText(secret)
    if (known !== undefined && known !== "" && Buffer.byteLength(known, isBase64 ? "base64" : "utf8") < (least ?? 0))
      return undefined
    const payload = setting("payload")
    const body = payload.length === 0 ? undefined : bodyOf(payload, "application/json")
    if (body !== undefined && (body.kind !== "json" || !isFields(body.value) || body.value instanceof Template))
      return undefined
    const all = (body?.kind === "json" ? body.value : {}) as Readonly<Record<string, JsonTree>>
    // Сроки токена ставит генератор: записанные в файле давно прошли.
    const { exp, iat, nbf: _, ...claims } = all
    const ttl = typeof exp === "number" && typeof iat === "number" ? Math.round(exp - iat) : undefined
    const prefix = text("headerPrefix")
    return {
      type: "jwt",
      secret,
      settings: {
        alg: new Template(literal(alg)),
        ...(isBase64 ? { keyEncoding: new Template(literal("base64")) } : {}),
        ...(ttl === undefined || ttl < 10 || ttl > 86_400 ? {} : { ttl: new Template(literal(`${ttl}s`)) }),
        ...(prefix === "" || prefix === "Bearer" ? {} : { prefix: new Template(literal(prefix)) }),
        ...(Object.keys(claims).length === 0 ? {} : { claims }),
      },
    }
  }

  /** Учётные данные всегда секрет, как бы ни называлось поле; переменную прячет `hideSecrets`. */
  private secret(value: Value, name: string, origin: Origin): Value {
    const text = literalText(value)
    for (const part of value)
      if (part._tag === "Variable" && !this.extracted.has(part.name)) this.secretNames.add(part.name)
    if (text === undefined || text === "") return value
    return [{ _tag: "Secret", name: this.input.secrets.claim(text, name, "field", origin) }]
  }

  // ---- Тело ----

  private body(
    source: unknown,
    headers: readonly NamedValue[],
    origin: Origin,
  ): Readonly<{ body?: Body; disabled?: string }> {
    const mode = textOf(get(source, "mode"))
    if (mode === undefined || mode === "none" || get(source, "disabled") === true) return {}
    const declared = literalText(headerOf(headers, "content-type") ?? [])
    const fields = (list: unknown) =>
      listOf(list).filter((item) => get(item, "disabled") !== true && textOf(get(item, "key")) !== undefined)
    switch (mode) {
      case "raw": {
        const language = textOf(get(source, "options", "raw", "language")) ?? "text"
        const body = bodyOf(
          postmanValue(textOf(get(source, "raw")) ?? ""),
          declared || (RAW_TYPES[language] ?? "text/plain"),
        )
        return body === undefined ? {} : { body }
      }
      case "urlencoded": {
        const list = get(source, "urlencoded")
        if (typeof list === "string") {
          const body = bodyOf(postmanValue(list), FORM)
          return body === undefined ? {} : { body }
        }
        return {
          body: {
            kind: "form",
            fields: fields(list).map((item) => ({
              name: textOf(get(item, "key"))!,
              value: postmanValue(textOf(get(item, "value")) ?? ""),
            })),
          },
        }
      }
      case "graphql": {
        const variables = textOf(get(source, "graphql", "variables")) ?? ""
        const operation = textOf(get(source, "graphql", "operationName"))
        const parsed = variables.trim() === "" ? undefined : bodyOf(postmanValue(variables), "application/json")
        return {
          body: {
            kind: "json",
            contentType: "application/json",
            value: {
              query: jsonTree(textOf(get(source, "graphql", "query")) ?? "", postmanValue),
              ...(operation === undefined || operation === "" ? {} : { operationName: jsonTree(operation) }),
              ...(parsed?.kind === "json" ? { variables: parsed.value } : {}),
            },
          },
        }
      }
      case "file": {
        const read = this.read(textOf(get(source, "file", "src")) ?? textOf(get(source, "file")), origin)
        if (read === undefined) return { disabled: "the file of its body is missing" }
        const text = utf8Of(read.bytes)
        const type = declared || "application/octet-stream"
        const body =
          text === undefined
            ? {
                kind: "opaque" as const,
                contentType: type,
                bytes: read.bytes.length,
                file: this.files.add(read.name, type, read.bytes),
              }
            : bodyOf(literal(text), type)
        return body === undefined ? {} : { body }
      }
      case "formdata": {
        let disabled: string | undefined
        const parts = fields(get(source, "formdata")).flatMap((item): readonly FormPart[] => {
          const name = textOf(get(item, "key"))!
          if (get(item, "type") !== "file") return [{ name, value: postmanValue(textOf(get(item, "value")) ?? "") }]
          const src = get(item, "src")
          return (Array.isArray(src) && src.length > 0 ? listOf(src) : [src]).flatMap((path): readonly FormPart[] => {
            const read = this.read(textOf(path), origin)
            if (read === undefined) {
              disabled = "a file of its form is missing"
              return [{ name, value: [] }]
            }
            return [
              {
                name,
                file: this.files.add(read.name, textOf(get(item, "contentType")) ?? typeOfFile(read.name), read.bytes),
              },
            ]
          })
        })
        return { body: { kind: "multipart", parts }, ...(disabled === undefined ? {} : { disabled }) }
      }
      default:
        this.input.report.row(this.input.table.unsupported_element, origin, `body of the kind ${mode}`)
        return { disabled: `its body of the kind ${mode} is not carried over` }
    }
  }

  private read(path: string | undefined, origin: Origin): Readonly<{ name: string; bytes: Uint8Array }> | undefined {
    const bytes = path === undefined ? undefined : this.input.neighbours.read(path)
    if (path !== undefined && bytes !== undefined) return { name: path, bytes }
    this.input.report.row(this.input.table.file_missing, origin, path ?? "a file that was not chosen")
    return undefined
  }
}
