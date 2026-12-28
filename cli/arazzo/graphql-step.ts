// Шаг GraphQL (`x-capacitylab-load.graphql`): документ проверяется здесь, а в план идёт обычный POST с JSON.
import { createHash } from "node:crypto"
import { Predicate, Result, Schema } from "effect"
import { GraphQLError } from "graphql/error/GraphQLError.js"
import type { DocumentNode, OperationDefinitionNode } from "graphql/language/ast.js"
import { parse } from "graphql/language/parser.js"
import { visit } from "graphql/language/visitor.js"
import { ARAZZO_LOAD_KEY, jsonPointer, type RefusalIssue } from "../contracts/index.js"
import { GRAPHQL_ERRORS, type graphqlRuleSchema } from "../../shared/program/operation.js"
import type { Path } from "./arazzo-document.js"
import {
  authoredSubscriptionsSchema,
  type Connection,
  newConnection,
  type ReadSubscription,
  subscriptionRefusals,
  subscriptionSession,
} from "./graphql-subscriptions.js"

const MAX_DOCUMENT_BYTES = 64 * 1024
/** Длиннее адрес запроса обрежет сервер или прокси. */
const MAX_URL_BYTES = 8 * 1024
/** Столько знаков у имени операции отчёта. */
const NAME_CHARACTERS = 80

export const authoredGraphqlSchema = Schema.Struct({
  document: Schema.String.check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (text: string) => Buffer.byteLength(text) <= MAX_DOCUMENT_BYTES || "A GraphQL document is at most 64 KiB",
    ),
  ),
  operation: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[_A-Za-z][_0-9A-Za-z]*$/u))),
  variables: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  errors: Schema.optionalKey(Schema.Literals(GRAPHQL_ERRORS)),
  persisted: Schema.optionalKey(Schema.Literals(["automatic", "only"])),
  method: Schema.optionalKey(Schema.Literal("GET")),
})
export type AuthoredGraphql = typeof authoredGraphqlSchema.Type
/** Правило операции плана. `only` движку знать незачем: текста нет уже в теле. */
export const graphqlRule = ({
  errors = "any_error",
  persisted,
  method,
}: AuthoredGraphql): Readonly<{ rule: typeof graphqlRuleSchema.Type; get: boolean }> => ({
  rule: { errors, ...(persisted === "automatic" ? { persisted } : {}) },
  get: method === "GET",
})
/** Запрос или подписки одного соединения. */
export const graphqlSettingSchema = Schema.Union([authoredGraphqlSchema, authoredSubscriptionsSchema])

export const isGraphqlPath = (path: string) => /\.(?:graphql|gql)$/u.test(path)

/** Место в тексте документа: строка и колонка с единицы. */
export type GraphqlIssue = Readonly<{
  message: string
  place?: { line: number; column: number } | undefined
  /** Поле блока, к которому относится отказ; без него — сам документ. */
  field?: Path
}>

export function parseGraphql(text: string): Result.Result<DocumentNode, GraphqlIssue> {
  return Result.try({
    try: () => parse(text),
    catch: (error) =>
      error instanceof GraphQLError
        ? { message: error.message, place: error.locations?.[0] }
        : { message: "The GraphQL document cannot be read" },
  })
}

const placeOf = (node: { readonly loc?: { readonly startToken: { line: number; column: number } } | undefined }) =>
  node.loc === undefined ? undefined : { line: node.loc.startToken.line, column: node.loc.startToken.column }

/** Операция документа: единственная или названная. */
export function graphqlOperation(
  document: DocumentNode,
  name: string | undefined,
): Result.Result<OperationDefinitionNode, GraphqlIssue> {
  const operations = document.definitions.filter((one) => one.kind === "OperationDefinition")
  const names = operations.flatMap((one) => (one.name === undefined ? [] : [one.name.value]))
  if (operations.length === 0) return Result.fail({ message: "The GraphQL document has no operation" })
  if (name !== undefined) {
    const found = operations.find((one) => one.name?.value === name)
    return found === undefined
      ? Result.fail({
          message: `No operation "${name}" in the GraphQL document; there are ${names.join(", ") || "only unnamed ones"}`,
          field: ["operation"],
        })
      : Result.succeed(found)
  }
  return operations.length === 1
    ? Result.succeed(operations[0]!)
    : Result.fail({
        message: `The GraphQL document has several operations: name one in \`operation\`: ${names.join(", ")}`,
      })
}

/** Фрагменты и переменные: всё, что видно без схемы сервера. */
export function graphqlIssues(
  document: DocumentNode,
  operation: OperationDefinitionNode,
  variables: Readonly<Record<string, unknown>>,
): readonly GraphqlIssue[] {
  const fragments = new Map(
    document.definitions.flatMap((one) => (one.kind === "FragmentDefinition" ? [[one.name.value, one] as const] : [])),
  )
  const declared = new Map((operation.variableDefinitions ?? []).map((one) => [one.variable.name.value, one]))
  const issues: GraphqlIssue[] = []
  const seen = new Set<string>()
  const read = (node: OperationDefinitionNode | DocumentNode["definitions"][number]): void => {
    visit(node, {
      Variable(variable) {
        if (!declared.has(variable.name.value))
          issues.push({ message: `Variable $${variable.name.value} is not declared`, place: placeOf(variable) })
      },
      FragmentSpread(spread) {
        const name = spread.name.value
        if (seen.has(name)) return
        seen.add(name)
        const fragment = fragments.get(name)
        if (fragment === undefined) issues.push({ message: `No fragment "${name}"`, place: placeOf(spread) })
        else read(fragment)
      },
    })
  }
  read(operation)
  for (const name of Object.keys(variables))
    if (!declared.has(name))
      issues.push({
        message: `The operation declares no variable $${name}${declared.size === 0 ? "" : `; there are ${[...declared.keys()].map((one) => `$${one}`).join(", ")}`}`,
        field: ["variables", name],
      })
  for (const [name, definition] of declared)
    if (
      definition.type.kind === "NonNullType" &&
      definition.defaultValue === undefined &&
      (!Object.hasOwn(variables, name) || variables[name] === null)
    )
      issues.push({ message: `The operation needs the variable $${name}`, field: ["variables"] })
  return issues
}

/** Имя строки отчёта: вид и имя операции, у безымянной — корневые поля. */
export function graphqlLabel({ operation, name, selectionSet }: OperationDefinitionNode): string {
  const roots = selectionSet.selections.map((one) =>
    one.kind === "Field" ? one.name.value : one.kind === "FragmentSpread" ? `...${one.name.value}` : "...",
  )
  return shortened(`${operation} ${name?.value ?? `{${roots.join(", ")}}`}`)
}
/** До 80 знаков; хвост длинного — хеш целого, иначе два имени совпали бы. */
const shortened = (name: string) =>
  name.length <= NAME_CHARACTERS
    ? name
    : `${name.slice(0, NAME_CHARACTERS - 9)}-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`

const decodeGraphql = Schema.decodeUnknownResult(authoredGraphqlSchema, { onExcessProperty: "error" })
const decodeSubscriptions = Schema.decodeUnknownResult(authoredSubscriptionsSchema, { onExcessProperty: "error" })
/** Что автор может добавить к соединению подписок сам: остальное пишет слой. */
const OWN_SOCKET = new Set(["heartbeat", "ping", "close", "sendQueue", "compression", "compressMin", "tally"])

type Read = Readonly<{ text: string; node: OperationDefinitionNode; label: string }>

/** Документ, где тело шагов GraphQL уже написано; `file` отдаёт текст записи `data` и её путь в LOAD/. */
export function writeGraphqlBodies(
  document: unknown,
  file: (name: string) => Readonly<{ path: string; text: string }> | undefined,
) {
  const issues: (RefusalIssue & { readonly path?: string })[] = []
  /** Шаг → подписка, чьё тело несёт сообщение i; у запроса — пусто. */
  const written = new Map<string, readonly (number | undefined)[]>()
  // Имя операции отчёта одно на `stepId`.
  const owners = new Map<string, string>()
  const stepNames = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(stepNames)
    if (!Predicate.isObject(value)) return
    const { stepId, description } = value as Record<string, unknown>
    if (typeof stepId === "string") owners.set(typeof description === "string" ? description : stepId, stepId)
    Object.values(value).forEach(stepNames)
  }
  stepNames(document)
  /** Именованная операция → её текст и место: два разных документа под одним именем сложились бы в одно. */
  const named = new Map<string, Readonly<{ text: string; pointer: string }>>()
  const sessions = new Map<string, Connection>()

  /** Документ запроса или подписки по месту `place`; `undefined` — отказ записан. */
  const read = (
    authored: Readonly<{ document: string; operation?: string; variables?: Readonly<Record<string, unknown>> }>,
    place: Path,
    kind: "request" | "subscription",
    own: boolean,
  ): Read | undefined => {
    const source = file(authored.document)
    const text = source?.text ?? authored.document
    const refuse = (issue: GraphqlIssue): undefined => {
      const where = issue.place === undefined ? "" : `${issue.place.line}:${issue.place.column}: `
      const inFile = source !== undefined && issue.field === undefined
      issues.push({
        pointer: inFile ? "" : jsonPointer([...place, ...(issue.field ?? ["document"])]),
        message: `${where}${issue.message}`,
        ...(inFile ? { path: source.path } : {}),
      })
    }
    if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) return refuse({ message: "A GraphQL document is at most 64 KiB" })
    // Одно слово — имя записи, а не запрос: разбор ругался бы не на то.
    if (source === undefined && /^[A-Za-z0-9_.-]+$/u.test(authored.document))
      return refuse({ message: `No data entry "${authored.document}" with a .graphql file in README.md` })
    const parsed = parseGraphql(text)
    if (Result.isFailure(parsed)) return refuse(parsed.failure)
    const operation = graphqlOperation(parsed.success, authored.operation)
    if (Result.isFailure(operation)) return refuse(operation.failure)
    const node = operation.success
    if ((node.operation === "subscription") !== (kind === "subscription"))
      return refuse({
        message:
          kind === "request"
            ? "A subscription is a stream over WebSocket, not a request: put it in graphql.subscriptions of a GET step"
            : `A ${node.operation} is a request, not a subscription: give it a POST step with graphql.document`,
        place: placeOf(node),
      })
    const found = graphqlIssues(parsed.success, node, authored.variables ?? {})
    if (found.length > 0) {
      found.forEach(refuse)
      return undefined
    }
    const label = graphqlLabel(node)
    if (node.name !== undefined && !own) {
      const pointer = jsonPointer([...place, "document"])
      const same = named.get(label)
      if (same !== undefined && same.text !== text)
        return refuse({
          message: `Two documents are both named \`${label}\`, here and at ${same.pointer}: their numbers would mix; rename one or give the step a description`,
          field: ["document"],
        })
      named.set(label, { text, pointer })
    }
    return { text, node, label }
  }
  /** Свободное имя операции: занятое другим шагом дополняет `stepId`. */
  const describe = (label: string, id: string): string => {
    const name = (owners.get(label) ?? id) === id ? label : shortened(`${label} (${id})`)
    owners.set(name, id)
    return name
  }
  const requestStep = (value: Record<string, unknown>, authored: AuthoredGraphql, at: Path) => {
    if (value["requestBody"] !== undefined) {
      issues.push({
        pointer: jsonPointer([...at, "requestBody"]),
        message: "A GraphQL step writes its body itself: drop `requestBody`",
      })
      return value
    }
    const own = typeof value["description"] === "string"
    const found = read(authored, [...at, ARAZZO_LOAD_KEY, "graphql"], "request", own)
    if (found === undefined) return value
    const place = [...at, ARAZZO_LOAD_KEY, "graphql"]
    const get = authored.method === "GET"
    if (get && found.node.operation === "mutation")
      issues.push({ pointer: jsonPointer([...place, "method"]), message: "A mutation is never sent with GET" })
    const payload = {
      ...(authored.persisted === "only" ? {} : { query: found.text }),
      ...(authored.variables === undefined ? {} : { variables: authored.variables }),
      ...(found.node.name === undefined ? {} : { operationName: found.node.name.value }),
      ...(authored.persisted === undefined
        ? {}
        : {
            extensions: {
              persistedQuery: { version: 1, sha256Hash: createHash("sha256").update(found.text).digest("hex") },
            },
          }),
    }
    const length = get
      ? encodeURIComponent(
          Object.values(payload)
            .map((one) => JSON.stringify(one))
            .join(""),
        ).length
      : 0
    if (length > MAX_URL_BYTES)
      issues.push({
        pointer: jsonPointer([...place, "method"]),
        message: `The address of this GET would be ${length} bytes, the limit is ${MAX_URL_BYTES}: use POST, or \`persisted: only\` when the server already stores the query`,
      })
    written.set(jsonPointer(at), [])
    const parameters = Array.isArray(value["parameters"]) ? (value["parameters"] as readonly unknown[]) : []
    return {
      ...(own ? {} : { description: describe(found.label, value["stepId"] as string) }),
      ...value,
      ...(get
        ? { parameters: [...parameters, { name: "Apollo-Require-Preflight", in: "header", value: "true" }] }
        : {}),
      requestBody: { contentType: "application/json", payload },
    }
  }
  const subscriptionStep = (
    value: Record<string, unknown>,
    authored: typeof authoredSubscriptionsSchema.Type,
    at: Path,
  ) => {
    const place = [...at, ARAZZO_LOAD_KEY, "graphql"]
    const { graphql: _, ...load } = value[ARAZZO_LOAD_KEY] as Record<string, unknown>
    const own = typeof value["description"] === "string"
    const socket = value["x-capacitylab-websocket"]
    const extra = Predicate.isObject(socket) ? Object.keys(socket).filter((key) => !OWN_SOCKET.has(key)) : []
    for (const key of extra)
      issues.push({
        pointer: jsonPointer([...at, "x-capacitylab-websocket", key]),
        message: `graphql.subscriptions writes ${key} itself; beside it a step sets only ${[...OWN_SOCKET].join(", ")}`,
      })
    const documents = authored.subscriptions.map((one, index) =>
      read(one, [...place, "subscriptions", index], "subscription", own),
    )
    const ready = documents.flatMap((found, index): readonly ReadSubscription[] =>
      found === undefined ? [] : [{ ...authored.subscriptions[index]!, ...found }],
    )
    if (extra.length > 0 || ready.length < documents.length) return value
    const labels = ready.map(({ label }) => label)
    const twice = labels.findIndex((label, index) => labels.indexOf(label) !== index)
    if (twice !== -1) {
      issues.push({
        pointer: jsonPointer([...place, "subscriptions", twice]),
        message: `\`${labels[twice]}\` is subscribed twice on one connection: give the operation another name`,
      })
      return value
    }
    const session = Predicate.isObject(load["session"]) ? (load["session"] as Record<string, unknown>) : {}
    const uses = typeof session["use"] === "string" ? session["use"] : undefined
    const opens = typeof session["open"] === "string" ? session["open"] : undefined
    const connection = (uses === undefined ? undefined : sessions.get(uses)) ?? newConnection(authored)
    const stays = uses !== undefined || opens !== undefined
    const refusals = subscriptionRefusals(ready, connection, stays)
    for (const { index, field, message } of refusals)
      issues.push({ pointer: jsonPointer([...place, "subscriptions", index, field]), message })
    if (opens !== undefined) sessions.set(opens, connection)
    if (refusals.length > 0) return value
    for (const key of uses === undefined ? [] : (["protocol", "connectionParams", "errors"] as const))
      if (authored[key] !== undefined)
        issues.push({
          pointer: jsonPointer([...place, key]),
          message: `${key} belongs to the step that opens the session`,
        })
    const { sends, session: messages } = subscriptionSession(authored, ready, connection, {
      opens: uses === undefined,
      stays,
    })
    written.set(jsonPointer(at), sends)
    const { [ARAZZO_LOAD_KEY]: _load, ...rest } = value
    return {
      ...(own ? {} : { description: describe(shortened(labels.join(", ")), value["stepId"] as string) }),
      successCriteria: [{ condition: "$statusCode == 101" }],
      ...rest,
      ...(Object.keys(load).length === 0 ? {} : { [ARAZZO_LOAD_KEY]: load }),
      "x-capacitylab-websocket": { ...(Predicate.isObject(socket) ? socket : {}), ...messages },
    }
  }
  const step = (value: Record<string, unknown>, at: Path): Record<string, unknown> => {
    const block = value[ARAZZO_LOAD_KEY]
    const authored = Predicate.isObject(block) ? (block as Record<string, unknown>)["graphql"] : undefined
    if (authored === undefined) return value
    // Форму блока назовёт схема настроек.
    if (Predicate.isObject(authored) && "subscriptions" in authored) {
      const decoded = decodeSubscriptions(authored)
      return Result.isFailure(decoded) ? value : subscriptionStep(value, decoded.success, at)
    }
    const decoded = decodeGraphql(authored)
    return Result.isFailure(decoded) ? value : requestStep(value, decoded.success, at)
  }
  const walk = (value: unknown, at: Path): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, [...at, index]))
    if (!Predicate.isObject(value)) return value
    const inner = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, [...at, key])]))
    return typeof inner["stepId"] === "string" ? step(inner, at) : inner
  }
  const body = /^(.*)\/requestBody(?:\/payload(.*))?$/u
  const socket =
    /^(.*)\/x-capacitylab-websocket\/(?:messages(?:\/(\d+)(?:\/send(.*))?.*)?|(?:subprotocol|strictSubprotocol|error|answer|capture).*)$/u
  const variables = (rest: string | undefined) => /^\/variables(?:\/.*)?$/u.exec(rest ?? "")?.[0]
  return {
    document: walk(document, []),
    issues,
    /** Место в документе автора: тела, которое написал компилятор, там нет. */
    origin: (pointer: string): string => {
      const [, at, rest] = body.exec(pointer) ?? []
      const sends = at === undefined ? undefined : written.get(at)
      if (sends !== undefined && sends.length === 0)
        return `${at}/${ARAZZO_LOAD_KEY}/graphql${variables(rest) ?? "/document"}`
      const [, message, inner] = /^\/(\d+)(.*)$/u.exec(rest ?? "") ?? []
      const [, step, number, value] = sends === undefined ? (socket.exec(pointer) ?? []) : ["", at, message, inner]
      const list = step === undefined ? undefined : written.get(step)
      if (list === undefined || list.length === 0) return pointer
      const place = `${step}/${ARAZZO_LOAD_KEY}/graphql`
      const index = number === undefined ? undefined : list[Number(number)]
      if (index === undefined) return number === "0" && list[0] === undefined ? `${place}/connectionParams` : place
      return `${place}/subscriptions/${index}${variables(value?.replace(/^\/payload/u, "")) ?? ""}`
    },
  }
}
