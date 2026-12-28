/**
 * Общее представление чужого сценария. Формат переводит файл в `Plan` и записи отчёта; отбор, очистка, секреты,
 * имена и запись LOAD/ — общие проходы над ним. Значение хранит части, а не строку с `${…}`: данные, похожие на
 * ссылку, ссылкой не станут.
 */

/** Место в исходнике. */
export type Origin = Readonly<{ file: string; pointer: string; line?: number }>

export type Generator =
  | Readonly<{ kind: "uuid" }>
  | Readonly<{ kind: "iteration" }>
  | Readonly<{ kind: "random"; min: number; max: number; pad?: number }>
  | Readonly<{ kind: "date"; format: "date" | "datetime" | "unix" | "unix_ms"; days?: number }>
  | Readonly<{ kind: "random-string"; length: number; alphabet?: string }>
  | Readonly<{ kind: "fake"; what: string }>
  /** `scope: "user"` — у каждого пользователя свой, `"other"` — начинается заново по правилу, которого в LOAD/ нет. */
  | Readonly<{
      kind: "counter"
      start: number
      step: number
      end?: number
      pad?: number
      scope?: "user" | "other"
    }>
  | Readonly<{ kind: "user" }>

export type Part =
  | Readonly<{ _tag: "Literal"; text: string }>
  /** Имя из исходника: выход прежнего запроса, столбец, переменная плана — что ближе, решает понижение. */
  | Readonly<{ _tag: "Variable"; name: string; pointer?: string }>
  | Readonly<{ _tag: "Column"; table: string; column: string }>
  | Readonly<{ _tag: "Secret"; name: string }>
  | Readonly<{ _tag: "Generated"; generator: Generator }>
  /** Выражение, которого не поняли: до выхода не доживает. */
  | Readonly<{ _tag: "Unknown"; source: string }>
export type Value = readonly Part[]

/** Строковый лист JSON; `raw` — место без кавычек (`{"id": {{id}}}`), тип значения сохраняется. */
export class Template {
  constructor(
    readonly parts: Value,
    readonly raw = false,
  ) {}
}
export type JsonTree = null | boolean | number | Template | readonly JsonTree[] | Readonly<{ [key: string]: JsonTree }>

export type NamedValue = Readonly<{ name: string; value: Value }>
/** Часть multipart: значение или файл из `Plan.files`. */
export type FormPart = Readonly<{ name: string; value?: Value; file?: string }>
export type Body =
  | Readonly<{ kind: "json"; contentType: string; value: JsonTree }>
  | Readonly<{ kind: "form"; fields: readonly NamedValue[] }>
  | Readonly<{ kind: "multipart"; parts: readonly FormPart[] }>
  | Readonly<{ kind: "text"; contentType: string; value: Value }>
  /** Двоичное тело (`file` — имя в `Plan.files`) или тело, которое в сценарий не помещается. */
  | Readonly<{ kind: "opaque"; contentType: string; bytes: number; file?: string; capability?: string }>

export type Check =
  | Readonly<{ kind: "json"; pointer: string; expected: string | number | boolean | null }>
  | Readonly<{ kind: "present"; pointer: string }>
  | Readonly<{ kind: "text"; contains: string }>
  | Readonly<{ kind: "header"; name: string; expected: string }>
  /** Проверка, которой в LOAD/ пока нет: строка таблицы возможностей и её подробности. */
  | Readonly<{ kind: "other"; capability: string; detail: Readonly<Record<string, unknown>> }>
/** `name` — как проверку назвал исходник. */
export type SourceCheck = Readonly<{ check: Check; soft: boolean; origin: Origin; element: string; name?: string }>

export type Extract =
  | Readonly<{ kind: "json"; pointer: string }>
  | Readonly<{ kind: "header"; name: string }>
  | Readonly<{ kind: "status" }>
  | Readonly<{ kind: "xpath"; selector: string }>
  | Readonly<{ kind: "other"; capability: string; detail: Readonly<Record<string, unknown>> }>
/** `match` — которое из совпадений (нет — первое), `fallback` — значение, если в ответе его нет. */
export type SourceExtract = Readonly<{
  name: string
  from: Extract
  match?: number | "random" | "all"
  fallback?: string
  /** Преобразования найденного значения (load-format 3.6). */
  transform?: readonly (string | Readonly<{ url: Readonly<{ param: string }> }>)[]
  origin: Origin
  element: string
}>

/** Ответ из записи: нужен отбору и корреляции, в LOAD/ не пишется никогда. */
export type Recorded = Readonly<{
  status: number
  mimeType: string
  headers: readonly Readonly<{ name: string; value: string }>[]
  body?: string
  /** Начало и длительность запроса и страница, с которой он ушёл: по ним запись делится на действия. */
  startedMs?: number
  timeMs?: number
  page?: Readonly<{ id: string; title: string }>
}>

/** Сообщение сессии WebSocket: отправка с ожиданием ответа, ожидание или пауза. */
export type SocketMatch = Readonly<{ contains: string } | { pointer: string; equals: string | number | boolean }>
export type SocketMessage =
  | Readonly<{ kind: "send"; data: JsonTree; reply?: SocketMatch; timeoutMs?: number }>
  | Readonly<{ kind: "expect"; match: SocketMatch }>
  | Readonly<{ kind: "hold"; ms: number }>
export type Socket = Readonly<{ subprotocol?: string; messages: readonly SocketMessage[] }>

export type Request = Readonly<{
  _tag: "Request"
  name: string
  /** Имя шага, если исходник назвал его сам. */
  stepId?: string
  method: string
  /** Адрес сервера без пути: `https://shop.example.com`. */
  server: string
  path: Value
  query: readonly NamedValue[]
  headers: readonly NamedValue[]
  cookies: readonly NamedValue[]
  body?: Body
  /** Запрос открывает WebSocket: тела, проверок и выходов у него нет. */
  socket?: Socket
  /** Ожидаемые статусы; нет — исходник их не назвал. */
  expect?: readonly number[]
  /** Правило инструмента, когда статусы не названы: `200..399`. */
  success?: string
  /** Статусы, которые различает условие сценария: ошибкой они не считаются. */
  alsoExpect?: readonly number[]
  checks: readonly SourceCheck[]
  extracts: readonly SourceExtract[]
  timeoutMs?: number
  /** Вход, который ведёт генератор: `secret` — пароль или ключ подписи, `settings` — остальные поля `auth`. */
  auth?: Readonly<{
    type: "digest" | "jwt" | "oauth2"
    username?: Value
    secret: Value
    /** Пароль человека, когда секретов два: `secret` тогда — ключ клиента OAuth2. */
    password?: Value
    settings?: Readonly<Record<string, JsonTree>>
  }>
  /** Вызов gRPC: тело — сообщение, `schema` — имя схемы среди файлов, `ok` — коды успеха. */
  grpc?: Readonly<{ schema: string; ok?: readonly string[] }>
  /** Клиент исходника сам идёт по 3xx. */
  followsRedirects?: boolean
  /** Возможности шага, которых в LOAD/ пока нет: строка таблицы → подробности. */
  needs?: readonly Readonly<{ capability: string; detail: Readonly<Record<string, unknown>>; element: string }>[]
  recorded?: Recorded
  disabled?: string
  origin: Origin
}>

/** Сторона сравнения; `remainder` — остаток от деления, `lastOk` — удался ли последний запрос. */
export type Operand =
  | Readonly<{ value: Value }>
  | Readonly<{ literal: string | number | boolean | null }>
  | Readonly<{ remainder: Value; by: number }>
  | Readonly<{ lastOk: true }>
/** Условие, которое понято; `present` — значение есть. */
export type Test =
  | Readonly<{ op: "==" | "!=" | "<" | "<=" | ">" | ">="; left: Operand; right: Operand }>
  | Readonly<{ all: readonly Test[] }>
  | Readonly<{ any: readonly Test[] }>
  | Readonly<{ not: Test }>
  | Readonly<{ present: Value }>

export type Node =
  | Request
  /** `normal` — нормальное распределение с этими границами, `from` — длина из значения сценария. */
  | Readonly<{
      _tag: "Pause"
      minMs: number
      maxMs: number
      normal?: Readonly<{ meanMs: number; stddevMs: number }>
      from?: Readonly<{ value: Value; unit: "ms" | "s" }>
      origin: Origin
    }>
  /** `once` — один раз на пользователя: перед его первой итерацией. */
  | Readonly<{ _tag: "Group"; name: string; once?: true; children: readonly Node[]; origin: Origin }>
  | Readonly<{
      _tag: "Loop"
      count?: number
      /** Известный список: переменная → значения по проходам. */
      over?: Readonly<{ variable: string; values: readonly string[] }>
      while?: string
      /** Понятое условие; `until` — проверяется после прохода и кончает цикл. */
      test?: Test
      until?: boolean
      duringMs?: number
      /** Список, который станет известен в прогоне: переменная → его элементы. */
      each?: Readonly<{ variable: string; list: Value }>
      /** Имя номера прохода и первый номер. */
      index?: string
      from?: number
      children: readonly Node[]
      origin: Origin
    }>
  /** `known` — условие, которое решилось при импорте. */
  | Readonly<{
      _tag: "If"
      condition: string
      known?: boolean
      test?: Test
      then: readonly Node[]
      otherwise: readonly Node[]
      origin: Origin
    }>
  | Readonly<{
      _tag: "Choose"
      /** По очереди, а не случайно. */
      rotate?: boolean
      branches: readonly Readonly<{ weight: number; name: string; children: readonly Node[] }>[]
      origin: Origin
    }>
  | Readonly<{ _tag: "Parallel"; children: readonly Node[]; origin: Origin }>
  /** Непереносимый элемент; `provides` — имена, которые читали бы следующие шаги. */
  | Readonly<{
      _tag: "Unsupported"
      capability: string
      element: string
      provides: readonly string[]
      origin: Origin
    }>

export type Scenario = Readonly<{
  name: string
  weight: number
  nodes: readonly Node[]
  origin: Origin
  /** Имя сценария до того, как случайный выбор в корне разнёс его по ветвям. */
  source?: string
  disabled?: string
  /** Провал запроса итерацию не кончает. */
  goesOn?: boolean
  /** Пользователь несёт cookie из итерации в итерацию. */
  keepsCookies?: boolean
}>

export type Table = Readonly<{
  columns: readonly string[]
  rows: readonly (readonly string[])[]
  /** `once` — строка один раз за прогон, `user` — у каждого пользователя своя. */
  order: "random" | "sequential" | "once" | "user"
  /** Числовые столбцы: таблица пишется JSON, чтобы лист тела остался числом. */
  numeric?: ReadonlySet<string>
}>
export type PlanFile = Readonly<{
  filename: string
  contentType: string
  bytes: Uint8Array
  /** Схема protobuf: своё место в папке; `imported` — её берёт `import` другой схемы, в README она не стоит. */
  schema?: Readonly<{ path: string; imported: boolean }>
}>
/** Переменная исходника; `broken` — значение есть, но перенести его нельзя: строка таблицы возможностей. */
export type Variable = Readonly<{ value?: Value; broken?: string; origin: Origin }>

/** Профиль прогона в форме `x-capacitylab-load.runs`. */
export type LoadProfile = Readonly<Record<string, unknown>>
export type Load = Readonly<{
  model:
    | Readonly<{ kind: "open"; nominalRate: number; arrivals?: "poisson" }>
    | Readonly<{ kind: "closed"; users: number; maxRate: number; rampUp?: string }>
  runs: Readonly<Record<string, LoadProfile>>
}>
export type Slo = Readonly<{
  latency?: Readonly<{ percentile: "p50" | "p90" | "p95" | "p99"; maxMs: number }>
  errorRatio?: number
}>

export type Plan = Readonly<{
  title: string
  scenarios: readonly Scenario[]
  setup?: Scenario
  teardown?: Scenario
  tables: Readonly<Record<string, Table>>
  files: Readonly<Record<string, PlanFile>>
  variables: Readonly<Record<string, Variable>>
  load?: Load
  slo?: Slo
  stop?: Readonly<Record<string, unknown>>
  /** Готовые поля блока документа: `hosts`, `dns`, `allowHosts`. */
  document?: Readonly<Record<string, unknown>>
  /** Окружения исходника: адрес сервера сценария → адрес в окружении, секрет → имя его значения. */
  environments?: Readonly<
    Record<
      string,
      Readonly<{
        servers: Readonly<Record<string, string>>
        profile?: string
        secrets?: Readonly<Record<string, string>>
      }>
    >
  >
  /** Путь к описанию OpenAPI для README. */
  description?: string
}>

export const emptyPlan = (title: string): Plan => ({ title, scenarios: [], tables: {}, files: {}, variables: {} })

// ---- Значения ----

export const literal = (text: string): Value => (text === "" ? [] : [{ _tag: "Literal", text }])
export const variable = (name: string): Value => [{ _tag: "Variable", name }]
export const generated = (generator: Generator): Value => [{ _tag: "Generated", generator }]
/** Текст значения, если оно целиком буквальное. */
export function literalText(value: Value): string | undefined {
  return value.every((part) => part._tag === "Literal")
    ? value.map((part) => (part as { text: string }).text).join("")
    : undefined
}
/** Склейка с соседними литералами в один. */
export function joined(parts: Value): Value {
  const out: Part[] = []
  for (const part of parts) {
    const last = out.at(-1)
    if (part._tag === "Literal" && part.text === "") continue
    if (part._tag === "Literal" && last?._tag === "Literal")
      out[out.length - 1] = { _tag: "Literal", text: last.text + part.text }
    else out.push(part)
  }
  return out
}

/** Строка исходника с вставками: совпадение `pattern` превращает `read`, остальное — буквальный текст. */
export function templateOf(text: string, pattern: RegExp, read: (match: RegExpExecArray) => Value): Value {
  const out: Part[] = []
  let offset = 0
  for (const match of text.matchAll(pattern)) {
    out.push(...literal(text.slice(offset, match.index)), ...read(match))
    offset = match.index + match[0].length
  }
  return joined([...out, ...literal(text.slice(offset))])
}

/** Разобранный JSON как дерево: строки читает `read`. */
export function jsonTree(value: unknown, read: (text: string) => Value = literal): JsonTree {
  if (typeof value === "string") return new Template(read(value))
  if (Array.isArray(value)) return value.map((item) => jsonTree(item, read))
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonTree(item, read)]))
  return value as null | boolean | number
}

/** Текст JSON со вставками, в том числе без кавычек; undefined — не JSON. */
export function jsonTemplate(
  text: string,
  pattern: RegExp,
  read: (match: RegExpExecArray) => Value,
): JsonTree | undefined {
  const bare: Value[] = []
  // Вставка вне строки JSON: её место занимает метка, которой в данных не бывает.
  const marked = text.replace(/"(?:[^"\\]|\\.)*"|[^"]+/gsu, (piece) =>
    piece.startsWith('"')
      ? piece
      : piece.replace(new RegExp(pattern.source, pattern.flags), (found) => {
          const match = new RegExp(pattern.source, pattern.flags.replace("g", "")).exec(found)
          bare.push(match === null ? literal(found) : read(match))
          return `"\\u0000${bare.length - 1}\\u0000"`
        }),
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(marked)
  } catch {
    return undefined
  }
  const walk = (value: unknown): JsonTree => {
    if (typeof value === "string") {
      const mark = /^\0(\d+)\0$/u.exec(value)
      return mark === null ? new Template(templateOf(value, pattern, read)) : new Template(bare[Number(mark[1])]!, true)
    }
    if (Array.isArray(value)) return value.map(walk)
    if (typeof value === "object" && value !== null)
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]))
    return value as null | boolean | number
  }
  return walk(parsed)
}

// ---- Обход ----

/** Где стоит значение: имя поля решает, секрет ли это, место — можно ли туда секрет. */
export type Place = Readonly<{
  in: "path" | "query" | "header" | "cookie" | "form" | "part" | "json" | "text"
  name: string
  /** Указатель внутри JSON-тела. */
  pointer?: string
}>

const token = (key: string | number) => String(key).replaceAll("~", "~0").replaceAll("/", "~1")

/** Дерево JSON с заменёнными листьями; числа и логические проходят через `scalar`. */
export function mapTree(
  tree: JsonTree,
  leaf: (template: Template, place: Place) => JsonTree,
  scalar: (value: number | boolean, place: Place) => JsonTree = (value) => value,
  pointer = "",
  name = "",
): JsonTree {
  const place: Place = { in: "json", name, pointer }
  if (tree instanceof Template) return leaf(tree, place)
  if (Array.isArray(tree))
    return (tree as readonly JsonTree[]).map((item, index) => mapTree(item, leaf, scalar, `${pointer}/${index}`, name))
  if (tree === null) return null
  if (typeof tree === "object")
    return Object.fromEntries(
      Object.entries(tree).map(([key, item]) => [key, mapTree(item, leaf, scalar, `${pointer}/${token(key)}`, key)]),
    )
  return scalar(tree as number | boolean, place)
}

/** Запрос, в котором каждое значение прошло через `change`; `scalar` — числа и логические JSON-тела. */
export function mapValues(
  request: Request,
  change: (value: Value, place: Place) => Value,
  scalar?: (value: number | boolean, place: Place) => JsonTree,
): Request {
  const named = (list: readonly NamedValue[], where: Place["in"]) =>
    list.map((item) => ({ ...item, value: change(item.value, { in: where, name: item.name }) }))
  const { body } = request
  const changed = (): Body | undefined => {
    if (body === undefined) return undefined
    switch (body.kind) {
      case "json":
        return {
          ...body,
          value: mapTree(body.value, (leaf, place) => new Template(change(leaf.parts, place), leaf.raw), scalar),
        }
      case "form":
        return { ...body, fields: named(body.fields, "form") }
      case "multipart":
        return {
          ...body,
          parts: body.parts.map((part) =>
            part.value === undefined ? part : { ...part, value: change(part.value, { in: "part", name: part.name }) },
          ),
        }
      case "text":
        return { ...body, value: change(body.value, { in: "text", name: "" }) }
      case "opaque":
        return body
    }
  }
  const next = changed()
  const { auth, socket } = request
  const messages = socket?.messages.map((message) =>
    message.kind === "send"
      ? {
          ...message,
          data: mapTree(message.data, (leaf, place) => new Template(change(leaf.parts, place), leaf.raw), scalar),
        }
      : message,
  )
  return {
    ...request,
    path: change(request.path, { in: "path", name: "" }),
    query: named(request.query, "query"),
    headers: named(request.headers, "header"),
    cookies: named(request.cookies, "cookie"),
    ...(next === undefined ? {} : { body: next }),
    ...(socket === undefined ? {} : { socket: { ...socket, messages: messages! } }),
    ...(auth === undefined
      ? {}
      : {
          auth: {
            ...auth,
            ...(auth.username === undefined
              ? {}
              : { username: change(auth.username, { in: "json", name: "username" }) }),
            ...(auth.password === undefined
              ? {}
              : { password: change(auth.password, { in: "header", name: "password" }) }),
            secret: change(auth.secret, { in: "header", name: auth.type === "digest" ? "password" : "jwt_secret" }),
            ...(auth.settings === undefined
              ? {}
              : {
                  settings: mapTree(
                    auth.settings,
                    // Адрес выдачи токена — не токен.
                    (leaf, place) =>
                      auth.type === "oauth2" && place.name === "tokenUrl"
                        ? leaf
                        : new Template(change(leaf.parts, place), leaf.raw),
                    scalar,
                  ) as Readonly<Record<string, JsonTree>>,
                }),
          },
        }),
  }
}

/** Дерево сценария, в котором каждый запрос прошёл через `change`; undefined — запрос уходит. */
export function mapRequests(
  nodes: readonly Node[],
  change: (request: Request) => Request | undefined,
): readonly Node[] {
  return nodes.flatMap((node): readonly Node[] => {
    switch (node._tag) {
      case "Request": {
        const next = change(node)
        return next === undefined ? [] : [next]
      }
      case "Group":
      case "Loop":
      case "Parallel":
        return [{ ...node, children: mapRequests(node.children, change) }]
      case "If":
        return [{ ...node, then: mapRequests(node.then, change), otherwise: mapRequests(node.otherwise, change) }]
      case "Choose":
        return [
          {
            ...node,
            branches: node.branches.map((branch) => ({ ...branch, children: mapRequests(branch.children, change) })),
          },
        ]
      case "Pause":
      case "Unsupported":
        return [node]
    }
  })
}

export function requestsOf(nodes: readonly Node[]): readonly Request[] {
  const out: Request[] = []
  mapRequests(nodes, (request) => {
    out.push(request)
    return request
  })
  return out
}

/** Все сценарии плана, с подготовкой и уборкой. */
export const allScenarios = (plan: Plan): readonly Scenario[] => [
  ...(plan.setup === undefined ? [] : [plan.setup]),
  ...plan.scenarios,
  ...(plan.teardown === undefined ? [] : [plan.teardown]),
]
export function mapScenarios(plan: Plan, change: (scenario: Scenario) => Scenario): Plan {
  return {
    ...plan,
    scenarios: plan.scenarios.map(change),
    ...(plan.setup === undefined ? {} : { setup: change(plan.setup) }),
    ...(plan.teardown === undefined ? {} : { teardown: change(plan.teardown) }),
  }
}
export const mapPlanRequests = (
  plan: Plan,
  change: (request: Request, scenario: Scenario) => Request | undefined,
): Plan =>
  mapScenarios(plan, (scenario) => ({
    ...scenario,
    nodes: mapRequests(scenario.nodes, (request) => change(request, scenario)),
  }))

/** Имена, которые дал бы непереносимый элемент. */
export function providedBy(nodes: readonly Node[]): readonly string[] {
  return nodes.flatMap((node): readonly string[] => {
    switch (node._tag) {
      case "Unsupported":
        return node.provides
      case "Group":
      case "Loop":
      case "Parallel":
        return providedBy(node.children)
      case "If":
        return [...providedBy(node.then), ...providedBy(node.otherwise)]
      case "Choose":
        return node.branches.flatMap(({ children }) => providedBy(children))
      case "Request":
      case "Pause":
        return []
    }
  })
}
