// Шаги не по HTTP (`socket` … в `x-capacitylab-load` шага) и их цели (`endpoints` документа). Такой шаг становится
// обычным шагом документа: цель — источником, вычисляемые значения — телом, — поэтому выражения, секреты, выходы,
// критерии, условия и повторы у него те же, что у HTTP. Постоянная часть едет в план отдельно (`steps[].wire`).
import { Predicate, Result, Schema } from "effect"
import type { ProtoSchema } from "../protobuf-schema.js"
import {
  ARAZZO_LOAD_KEY,
  decodeStrictResult,
  jsonPointer,
  schemaRefusalIssues,
  type RefusalIssue,
} from "../contracts/index.js"
import { settingSecrets } from "../../shared/program/http-settings.js"
import { WIRE_PROTOCOLS, wireConnectionSchema } from "../../shared/program/wire.js"
import type { Json, JsonObject, Path } from "./arazzo-document.js"
import { ownValue } from "./arazzo-document.js"
import type { LoadSettings } from "./load-settings.js"
import type { WireProtocol } from "./wire/protocol.js"
import { mqtt } from "./wire/mqtt.js"
import { kafka } from "./wire/kafka.js"
import { redis } from "./wire/redis.js"
import { sql } from "./wire/sql.js"
import { socket } from "./wire/socket.js"
import { udp } from "./wire/udp.js"

/** Ключ шага → протокол. Новый протокол — запись здесь и имя в shared/program/wire.ts. */
const PROTOCOLS: Readonly<Record<(typeof WIRE_PROTOCOLS)[number], WireProtocol>> = {
  socket,
  redis,
  udp,
  mqtt,
  sql,
  kafka,
}
const KEYS = Object.keys(PROTOCOLS) as readonly (typeof WIRE_PROTOCOLS)[number][]

const addressesSchema = Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(32))

/** Протоколы, чью цель называет `url`. */
const BY_URL = Object.values(PROTOCOLS).filter(({ addresses }) => addresses === undefined)

type Values = Readonly<Record<string, unknown>>
const objectOf = (value: unknown): Values => (Predicate.isObject(value) ? (value as Values) : {})
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

/** Цель протокола: адрес для движка и её поля в плане; секреты — `{secret: ИМЯ}`. */
export type WireTarget = Readonly<{
  url: string
  config: JsonObject
  /** Адрес из `--target имя=…` в форме движка. */
  resolve: (raw: string) => Result.Result<string, string>
}>
export type WirePlan = Readonly<{
  endpoints: Readonly<Record<string, WireTarget>>
  /** По id операции: чем она названа в отчёте. */
  operations: Readonly<
    Record<string, Readonly<{ protocol: string; deploymentId: string; method: string; path: string }>>
  >
  /** Операции без времени: отправка без подтверждения. */
  untimed: readonly string[]
}>
export type WireSteps = Readonly<{
  issues: readonly RefusalIssue[]
  notes: readonly string[]
  /** Документ, где шаги протоколов — обычные шаги. */
  document: Values
  /** Умолчания заголовков и query к таким шагам не относятся. */
  clean: (document: Values) => Values
  settings: (settings: LoadSettings) => LoadSettings
  place: (pointer: string) => string
}>

function addressOf(raw: string, protocol: WireProtocol): Result.Result<{ url: string; scheme: string }, string> {
  const schemes = Object.keys(protocol.schemes)
  const [, scheme = "", rest = ""] = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/su.exec(raw) ?? []
  const wire = ownValue(protocol.schemes, scheme)
  const port = ownValue(protocol.port ?? {}, scheme)
  const form = `${schemes.join(":// or ")}://host${port === undefined ? "" : "["}:port${port === undefined ? "" : "]"}`
  if (wire === undefined) return Result.fail(`The address is ${form}`)
  if (rest.includes("@")) return Result.fail("The address cannot embed credentials: write them as {secret: NAME}")
  // Путь есть только у WebSocket.
  const slash = wire.startsWith("ws") ? rest.indexOf("/") : -1
  const path = slash < 0 ? "" : rest.slice(slash)
  if (/[\s#]/u.test(path)) return Result.fail("The path of the address has no spaces and no #")
  const found = /^((?:\[[0-9A-Fa-f:.]+\])|[A-Za-z0-9._-]+)(?::(\d{1,5}))?\/?$/u.exec(
    slash < 0 ? rest : rest.slice(0, slash),
  )
  const number = found?.[2] === undefined ? port : Number(found[2])
  if (found === null || number === undefined || number < 1 || number > 65_535)
    return Result.fail(`The address is ${form}, without a path or a query`)
  return Result.succeed({ url: `${wire}://${found[1]}:${number}${path}`, scheme })
}

function replaced(raw: string, protocol: WireProtocol) {
  const parts = protocol.split?.(raw)
  return typeof parts === "string" ? Result.fail(parts) : addressOf(parts?.url ?? raw, protocol)
}

const HTTP_ONLY = ["auth", "sign", "redirects", "timeouts", "expectedStatuses", "defaultChecks"]
const READS_HTTP = /\$(?:statusCode|response\.header(?:s|\.)|response\.url|cookies\.|response\.cookie\.)/u

/** Шаг без вложенных блоков: ссылки на HTTP ищутся в нём самом. */
const httpReference = (value: unknown): string | undefined => {
  if (typeof value === "string") return READS_HTTP.exec(value)?.[0].replace(/\.$/u, "")
  if (!Predicate.isObjectOrArray(value)) return undefined
  for (const item of Object.values(value)) {
    const found = httpReference(item)
    if (found !== undefined) return found
  }
  return undefined
}

export function wireSteps(document: Values, protos: ReadonlyMap<string, ProtoSchema> = new Map()): WireSteps {
  const root = objectOf(document[ARAZZO_LOAD_KEY])
  const workflows = listOf(document["workflows"])
  const blockOf = (step: unknown) => objectOf(objectOf(step)[ARAZZO_LOAD_KEY])
  const uses = workflows.some((workflow) =>
    listOf(objectOf(workflow)["steps"]).some((step) => KEYS.some((key) => blockOf(step)[key] !== undefined)),
  )
  if (root["endpoints"] === undefined && !uses)
    return {
      issues: [],
      notes: [],
      document,
      clean: (value) => value,
      settings: (settings) => settings,
      place: (pointer) => pointer,
    }

  const issues: RefusalIssue[] = []
  const notes: string[] = []
  const issue = (path: Path, message: string) => issues.push({ pointer: jsonPointer(path), message })
  const places = new Map<string, string>()
  const { endpoints: _endpoints, ...restRoot } = root
  const written = objectOf(root["endpoints"])
  const endpointsAt = [ARAZZO_LOAD_KEY, "endpoints"]
  if (root["endpoints"] !== undefined && !Predicate.isObject(root["endpoints"]))
    issue(endpointsAt, 'Expected an object: {<name>: {url: "tcp://host:port"}}')
  const sources = listOf(document["sourceDescriptions"])
  const endpoints: Record<string, WireTarget> = {}
  const decoded = new Map<string, { protocol: WireProtocol; value: unknown; scheme: string }>()
  for (const [name, raw] of Object.entries(written)) {
    const at = [...endpointsAt, name]
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(name)) issue(at, "An endpoint name has letters, digits, _ and -")
    if (sources.some((source) => objectOf(source)["name"] === name))
      issue(at, `\`${name}\` is a sourceDescription already: give the endpoint another name`)
    if (objectOf(root["sources"])[name] !== undefined)
      issue([ARAZZO_LOAD_KEY, "sources", name], "Settings of an endpoint stand in `endpoints` next to its url")
    const { url: direct, ...own } = objectOf(raw)
    // Адрес целиком в секрете: движок достанет его на машине пользователя.
    const secret = Object.values(PROTOCOLS).find(
      ({ fromSecret }) => fromSecret !== undefined && own[fromSecret] !== undefined,
    )
    if (secret !== undefined && direct !== undefined)
      issue([...at, "url"], `The address is already in \`${secret.fromSecret}\``)
    // Кластер: все адреса списком, первый из них — адрес цели.
    const cluster = Object.values(PROTOCOLS).find(
      ({ addresses }) => addresses !== undefined && own[addresses] !== undefined,
    )
    if (cluster?.addresses !== undefined) {
      const field = cluster.addresses
      const { [field]: given, ...rest } = own
      const written = Schema.decodeUnknownResult(addressesSchema)(given)
      if (direct !== undefined) issue([...at, "url"], `The addresses are already in \`${field}\``)
      if (Result.isFailure(written)) {
        issue([...at, field], `\`${field}\` lists every address of the cluster, 1 to 32: ["tls://host:9094"]`)
        continue
      }
      const found = written.success.map((one) => addressOf(one, cluster))
      found.forEach((one, index) => {
        if (Result.isFailure(one)) issue([...at, field, index], one.failure)
      })
      const known = found.flatMap((one) => (Result.isSuccess(one) ? [one.success] : []))
      const [first] = known
      if (first === undefined || known.length < found.length) continue
      if (known.some(({ scheme }) => scheme !== first.scheme))
        issue([...at, field], "All addresses start with tcp://, or all with tls://")
      const fields = decodeStrictResult(cluster.endpoint, rest)
      if (Result.isFailure(fields)) {
        for (const failure of schemaRefusalIssues(fields.failure))
          issues.push({ pointer: `${jsonPointer(at)}${failure.pointer}`, message: failure.message })
        continue
      }
      const wrong = cluster.check?.(fields.success, first.scheme)
      if (wrong !== undefined) issue(at, wrong)
      decoded.set(name, { protocol: cluster, value: fields.success, scheme: first.scheme })
      endpoints[name] = {
        url: first.url,
        config: {
          protocol: cluster.protocol,
          [field]: known.map(({ url }) => url),
          ...cluster.plan(fields.success, first.scheme),
        },
        // Одним адресом список не заменить: остальные остались бы прежними.
        resolve: () =>
          Result.fail(`${name} has a list of addresses: change ${ARAZZO_LOAD_KEY}.endpoints.${name}.${field}`),
      }
      continue
    }
    const place = secret === undefined ? direct : `${Object.keys(secret.schemes)[0]}://in-secret.invalid`
    const parts =
      typeof place !== "string"
        ? undefined
        : Object.values(PROTOCOLS)
            .find((one) => Object.hasOwn(one.schemes, /^([a-z][a-z0-9+.-]*):/u.exec(place)?.[1] ?? ""))
            ?.split?.(place)
    if (typeof parts === "string") {
      issue([...at, "url"], parts)
      continue
    }
    const url = parts?.url ?? place
    const rest = { ...parts?.fields, ...own }
    if (typeof url !== "string") {
      issue([...at, "url"], "An endpoint names its address, for example tcp://host:7000")
      continue
    }
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//u.exec(url)?.[1] ?? ""
    const protocol = BY_URL.find((one) => Object.hasOwn(one.schemes, scheme))
    if (protocol === undefined) {
      const known = BY_URL.flatMap((one) => Object.keys(one.schemes))
      issue([...at, "url"], `An endpoint address starts with one of ${known.map((one) => `${one}://`).join(", ")}`)
      continue
    }
    const address = addressOf(url, protocol)
    if (Result.isFailure(address)) {
      issue([...at, "url"], address.failure)
      continue
    }
    const fields = decodeStrictResult(protocol.endpoint, rest)
    if (Result.isFailure(fields)) {
      for (const failure of schemaRefusalIssues(fields.failure))
        issues.push({ pointer: `${jsonPointer(at)}${failure.pointer}`, message: failure.message })
      continue
    }
    decoded.set(name, { protocol, value: fields.success, scheme })
    endpoints[name] = {
      url: address.success.url,
      config: { protocol: protocol.protocol, ...protocol.plan(fields.success, scheme) },
      resolve: (target) =>
        Result.flatMap(replaced(target, protocol), ({ url, scheme: other }) =>
          other === scheme || protocol.split !== undefined
            ? Result.succeed(url)
            : Result.fail(`The address of ${name} starts with ${scheme}://`),
        ),
    }
  }

  const operations: Record<string, { protocol: string; deploymentId: string; method: string; path: string }> = {}
  const untimed: string[] = []
  const wires = new Map<string, JsonObject>()
  const nextWorkflows = workflows.map((rawWorkflow, workflowIndex) => {
    const workflow = objectOf(rawWorkflow)
    if (!Array.isArray(workflow["steps"])) return rawWorkflow
    const all: readonly unknown[] = workflow["steps"]
    const steps = all.map((rawStep, stepIndex) => {
      const step = objectOf(rawStep)
      const block = blockOf(step)
      const [key, second] = KEYS.filter((one) => block[one] !== undefined)
      if (key === undefined) return rawStep
      const at = ["workflows", workflowIndex, "steps", stepIndex]
      const here = [...at, ARAZZO_LOAD_KEY, key]
      const blocks = all.map((other) => objectOf(blockOf(other)[key]))
      const stepId = String(step["stepId"])
      if (second !== undefined) issue([...at, ARAZZO_LOAD_KEY, second], `The step is already a ${key} step`)
      for (const field of ["operationPath", "operationId", "requestBody", "parameters", "workflowId"])
        if (step[field] !== undefined)
          issue([...at, field], `A ${key} step sends no HTTP request: drop ${field}, its target is ${key}.target`)
      for (const field of ["x-capacitylab-websocket", "x-capacitylab-voice", "x-capacitylab-stream"])
        if (step[field] !== undefined) issue([...at, field], `A step is either ${key} or ${field}, not both`)
      for (const field of HTTP_ONLY)
        if (block[field] !== undefined)
          issue(
            [...at, ARAZZO_LOAD_KEY, field],
            `\`${field}\` is a setting of HTTP requests, and this is a ${key} step`,
          )
      const { [key]: raw, ...rest } = block
      const reference = httpReference([step["outputs"], step["successCriteria"], step["onSuccess"], step["onFailure"]])
      if (reference !== undefined) issue(at, `step ${stepId}: ${reference} exists only for HTTP`)
      const { target, connection, ...fields } = objectOf(raw)
      const endpoint = typeof target === "string" ? decoded.get(target) : undefined
      const protocol = PROTOCOLS[key]
      if (typeof target !== "string")
        issue([...here, "target"], `A ${key} step names its target from ${ARAZZO_LOAD_KEY}.endpoints`)
      else if (!Object.hasOwn(written, target))
        issue(
          [...here, "target"],
          `No endpoint ${target}: ${ARAZZO_LOAD_KEY}.endpoints has ${Object.keys(written).join(", ") || "none"}`,
        )
      else if (endpoint !== undefined && endpoint.protocol !== protocol)
        issue(
          [...here, "target"],
          protocol.addresses !== undefined || endpoint.protocol.addresses !== undefined
            ? `${target} is an endpoint of another protocol: a ${key} step needs ${protocol.addresses ?? "url"} there`
            : `A ${key} step needs an address ${Object.keys(protocol.schemes).join(":// or ")}://, and ${target} is ${endpoint.scheme}://`,
        )
      const named = connection === undefined ? undefined : decodeStrictResult(wireConnectionSchema, connection)
      if (named !== undefined && (Result.isFailure(named) || protocol.unnamed === true))
        issue(
          [...here, "connection"],
          Result.isFailure(named)
            ? "A connection name starts with a letter and has at most 32 letters, digits, _ and -"
            : `A ${key} step has no named connection`,
        )
      const parsed = decodeStrictResult(protocol.step, fields)
      if (Result.isFailure(parsed))
        for (const failure of schemaRefusalIssues(parsed.failure))
          issues.push({ pointer: `${jsonPointer(here)}${failure.pointer}`, message: failure.message })
      const parts =
        Result.isFailure(parsed) || endpoint === undefined || endpoint.protocol !== protocol
          ? undefined
          : protocol.compile(parsed.success, {
              endpoint: endpoint.value,
              scheme: endpoint.scheme,
              connection: typeof connection === "string" ? connection : undefined,
              protos,
              lasting: objectOf(workflow[ARAZZO_LOAD_KEY])["user"] !== undefined,
              siblings: blocks.filter(
                (block) => block["target"] === target && (block["connection"] ?? "") === (connection ?? ""),
              ),
              issue: (path, message) => issue([...here, ...path], message),
              warn: (message) => notes.push(`warning: ${String(workflow["workflowId"])}.${stepId}: ${message}`),
            })
      const operationId = String(
        ownValue(objectOf(ownValue(objectOf(root["stepOperations"]), String(workflow["workflowId"]))), stepId) ??
          stepId,
      )
      if (parts !== undefined) {
        if (parts.untimed === true) untimed.push(operationId)
        operations[operationId] = {
          protocol: key,
          deploymentId: String(target),
          method: parts.verb,
          path: (parts.label ?? String(target)).slice(0, 64),
        }
        wires.set(`${workflowIndex}/${stepIndex}`, {
          kind: key,
          ...(typeof connection === "string" ? { connection } : {}),
          ...parts.wire,
        })
      }
      for (const field of ["requestBody", "operationPath"]) places.set(jsonPointer([...at, field]), jsonPointer(here))
      return {
        ...step,
        operationPath: `{$sourceDescriptions.${String(target)}.url}#/paths/~1wire~1${stepId.replaceAll("~", "~0").replaceAll("/", "~1")}/post`,
        requestBody: { contentType: "application/json", payload: (parts?.input ?? []) as Json },
        // Исход транспорта судит сам шаг; статус 200 движок ставит любому ответу протокола.
        successCriteria: [...listOf(step["successCriteria"]), { condition: "$statusCode == 200" }],
        [ARAZZO_LOAD_KEY]: rest,
      }
    })
    return { ...workflow, steps }
  })

  const names = Object.keys(endpoints)
  for (const [index, name] of names.entries())
    places.set(jsonPointer(["sourceDescriptions", sources.length + index]), jsonPointer([...endpointsAt, name]))
  const isWire = (workflowIndex: number, stepIndex: number) => wires.has(`${workflowIndex}/${stepIndex}`)
  return {
    issues,
    notes,
    document: {
      ...document,
      sourceDescriptions: [...sources, ...names.map((name) => ({ name, url: `https://${name}.invalid` }))],
      workflows: nextWorkflows,
      [ARAZZO_LOAD_KEY]: restRoot,
    },
    clean: (value) => ({
      ...value,
      workflows: listOf(value["workflows"]).map((workflow, workflowIndex) => ({
        ...objectOf(workflow),
        steps: listOf(objectOf(workflow)["steps"]).map((step, stepIndex) => {
          if (!isWire(workflowIndex, stepIndex)) return step
          const { parameters: _parameters, ...rest } = objectOf(step)
          return rest
        }),
      })),
    }),
    settings: (settings) => ({
      ...settings,
      step: (workflowIndex, stepIndex, source) => {
        const wire = wires.get(`${workflowIndex}/${stepIndex}`)
        const fields = settings.step(workflowIndex, stepIndex, source)
        if (wire === undefined) return fields
        const { http: _http, ...rest } = fields
        return { ...rest, wire }
      },
      compile: {
        ...settings.compile,
        step: (workflowIndex, stepIndex) => {
          const own = settings.compile.step(workflowIndex, stepIndex)
          return isWire(workflowIndex, stepIndex) ? { ...own, defaultChecks: false } : own
        },
      },
      plan: { ...settings.plan, wire: { endpoints, operations, untimed } },
    }),
    place: (pointer) => {
      for (let end = pointer.length; end > 0; end = pointer.lastIndexOf("/", end - 1)) {
        const found = places.get(pointer.slice(0, end))
        if (found !== undefined) return found
      }
      return pointer
    },
  }
}

/** Секреты целей протоколов. */
export const wireSecrets = (wire: WirePlan | undefined): readonly string[] =>
  Object.values(wire?.endpoints ?? {}).flatMap(({ config }) => settingSecrets(config))
