// Настройки `x-capacitylab-load` по уровням: документ → `sources.<имя>` → workflow → шаг. Ближний к шагу уровень
// заменяет ключ целиком, вложенные объекты не сливаются. Движок уровней не знает: компилятор пишет ему готовые значения.
import { Predicate, Result, Schema } from "effect"
import {
  ARAZZO_LOAD_KEY,
  ARAZZO_LOAD_FIELDS,
  decodeStrictResult,
  jsonPointer,
  schemaRefusalIssues,
  type RefusalIssue,
} from "../contracts/index.js"
import {
  captureFields,
  errorTextSchema,
  measureLevelSchema,
  stepLogSchema,
  stepDecodeSchema,
  stepProtobufSchema,
} from "../../shared/program/program.js"
import { authoredAuthSchema, planAuth } from "../../shared/program/http-settings.js"
import { userChangeSchema, userStateSchema, type UserState } from "../../shared/program/step-effects.js"
import { type StepCookies, stepCookiesSchema, workflowCookiesSchema } from "../../shared/program/step-cookies.js"
import {
  labelsSchema,
  labelValuesSchema,
  metadataSchema,
  metricsSettingSchema,
  recordsSchema,
} from "../../shared/program/observations.js"
import { planRecord } from "../contracts/step-observations.js"
import { redactNamesSchema } from "../../shared/program/response-checks.js"
import {
  partsSchema,
  type QueryStyle,
  requestCompressionSchema,
  charsetSchema,
  pageResourcesSchema,
  browserCacheSchema,
  stepCacheSchema,
  requestUrlSchema,
  stepFollowSchema,
  stepFormSchema,
} from "../../shared/program/step-http.js"
import {
  BROWSER_PER_HOST,
  documentConnectionsSchema,
  planConnections,
  planPool,
  sourceConnectionsSchema,
  workflowConnectionsSchema,
} from "../../shared/program/connections.js"
import {
  compressionSchema,
  durationMs,
  methodSchema,
  planCompression,
  planRedirects,
  planTimeouts,
  querySchema,
  redirectsSchema,
  timeoutsSchema,
  abortSchema,
  expectSchema,
  networkSchema,
  planNetwork,
  planAbort,
  planExpect,
} from "./http-settings.js"
import { authoredSessionSchema, planSession } from "./session-step.js"
import { type AuthoredGrpc, authoredGrpcSchema } from "./grpc-step.js"
import { apdexSchema, apdexStepSchema } from "../apdex.js"
import { type AuthoredGraphql, graphqlRule, graphqlSettingSchema } from "./graphql-step.js"
import { authoredSocketioSchema } from "./socketio-step.js"
import { type AuthoredAws, authoredAwsSchema, authoredPubsubSchema, awsServiceOf } from "./aws-step.js"
import { authoredS3Schema } from "./s3-step.js"
import { authoredMcpSchema, planMcp } from "./mcp-step.js"
import type { CloudService } from "../../shared/program/operation.js"
import { type AuthoredSoap, authoredSoapSchema } from "./soap-step.js"
import { captureFilesSchema, saveSchema } from "../../shared/program/capture-files.js"
import { helpersSchema } from "../../shared/program/helpers.js"
import { authoredBrowserSchema, planBrowser } from "../../shared/program/browser.js"
import { deliversSchema, deliveryNameSchema } from "../../shared/program/deliveries.js"
import { deliveriesSetting, planDeliveries } from "./delivery-settings.js"
import { planPuts, planStores, putSetting, storesSetting } from "./store-settings.js"
import { authoredReadySchema, planReady } from "./ready-setting.js"
import { userOptionsOf, userSetupSetting, userTeardownSetting } from "./user-steps.js"
import { planTls } from "../../shared/program/tls.js"
import { defaultChecksSetting, expectedStatusesSetting, tagsSetting, type DefaultRule } from "./default-checks.js"
import {
  authoredDnsSchema,
  authoredHostsSchema,
  documentTlsSchema,
  planDns,
  httpVersionSchema,
  planHosts,
  stepHostSchema,
  sourceTlsSchema,
  splitTls,
} from "../../shared/program/network-settings.js"
import { authoredProxySchema, planProxy, sourceProxySchema } from "../../shared/program/proxy.js"
import { stepSignSchema } from "../../shared/program/signing-settings.js"
import { stepTraceSchema, traceSettingSchema } from "../../shared/program/trace-settings.js"
import { allowHostsSchema } from "../../shared/program/allow-hosts.js"
import { balanceSchema } from "../spec-target.js"
import { planRequestCaps, requestCapSchema } from "../request-cap.js"
import { type JsonObject, type Path, ownValue } from "./arazzo-document.js"
import type { WirePlan } from "./wire-step.js"

/** `capture`: which requests to keep whole. */
const captureSetting = Schema.Union([
  Schema.Literal("off"),
  Schema.Struct({
    on: Schema.Literal("failure"),
    perStep: Schema.optionalKey(captureFields.perStep),
    maxBytes: Schema.optionalKey(captureFields.maxBytes),
  }),
])

const errorTextSetting = Schema.Union([Schema.Literals(["off", "graphql"]), errorTextSchema])
/** The first message of a GraphQL answer. */
const GRAPHQL_ERROR = "/errors/0/message"

/** `overload`: сколько терпеть нехватку самого генератора и что потом. */
const overloadSchema = Schema.Struct({
  after: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((text: string) => {
        const ms = durationMs(text) ?? 0
        return (ms >= 5000 && ms <= 300_000 && ms % 1000 === 0) || "`after` is 5s to 300s in whole seconds, e.g. 15s"
      }),
    ),
  ),
  action: Schema.optionalKey(Schema.Literals(["warn", "stop"])),
}).check(Schema.isMinProperties(1))

type UserChange = typeof userChangeSchema.Type
export type SettingLevel = "document" | "source" | "workflow" | "step"

/** Поля одного объекта плана; `{}` — ничего не писать. */
type Fields = Readonly<Record<string, unknown>>

/** Один ключ блока. Методы, а не поля-функции: таблица держит настройки с разными типами значений. */
export type LoadSetting<A = unknown> = Readonly<{
  /** Где ключ разрешён и как там выглядит его значение (с `off`, если ключ выключается). */
  levels: Readonly<Partial<Record<SettingLevel, Schema.ConstraintDecoder<A>>>>
  /** Значение — список, и в план идёт объединение списков всех уровней: ближний не заменяет дальний. */
  union?: true
  /** Сессии (WebSocket, голос) настройка не касается: на таком шаге ключ — ошибка, а унаследованное значение не пишется. */
  requestsOnly?: true
  /** Значение документа делится: часть идёт в корень плана, часть — каждой цели. */
  documentToTargets?: true
  /** Куда значение ложится в плане: каждый метод возвращает поля своего объекта. */
  plan: Readonly<{
    /** Корень плана: значение документа. */
    run?(value: A): Fields
    /** `targetOptions.<цель>`: значение `sources.<имя>`, а без `run` — и значение документа. */
    target?(value: A): Fields
    /** Workflow смеси или фона: своё значение, иначе документа. */
    workflow?(value: A): Fields
    /** Шаг: своё значение, иначе workflow, цели шага, документа. Поля объектов (`http`) разных ключей складываются. */
    step?(value: A): Fields
  }>
}>
/** Запись таблицы: тип значения выводится из схем уровней. */
export const loadSetting = <A>(setting: LoadSetting<A>): LoadSetting => setting

const httpVersionSetting = Schema.Union([Schema.Literal("auto"), httpVersionSchema])
const signSetting = Schema.Union([stepSignSchema, Schema.Literal("none")])
const authSetting = Schema.Union([authoredAuthSchema, Schema.Literal("none")])

/** Все настройки. Новая — одна запись здесь; поле плана, которое она пишет, объявляет схема плана (shared/). */
export const LOAD_SETTINGS: Readonly<Record<string, LoadSetting>> = {
  onPartLost: loadSetting({
    levels: { document: Schema.Literals(["stop", "continue"]) },
    plan: { run: (mode) => (mode === "continue" ? { onPartLost: mode } : {}) },
  }),
  overload: loadSetting({
    levels: { document: overloadSchema },
    plan: {
      run: ({ after, action }) => ({
        overload: {
          ...(after === undefined ? {} : { afterSeconds: durationMs(after)! / 1000 }),
          ...(action === undefined ? {} : { action }),
        },
      }),
    },
  }),
  allowHosts: loadSetting({ levels: { document: allowHostsSchema }, plan: { run: (allowHosts) => ({ allowHosts }) } }),
  requestCap: loadSetting({ levels: { document: requestCapSchema }, plan: { run: planRequestCaps } }),
  auth: loadSetting({
    levels: { source: authSetting, workflow: authSetting, step: authSetting },
    plan: { step: (auth) => (auth === "none" ? {} : { http: { auth: planAuth(auth) } }) },
  }),
  sign: loadSetting({
    levels: { source: signSetting, workflow: signSetting, step: signSetting },
    plan: { step: (sign) => (sign === "none" ? {} : { http: { sign } }) },
  }),
  compression: loadSetting({
    levels: {
      document: compressionSchema,
      source: compressionSchema,
      workflow: compressionSchema,
      step: compressionSchema,
    },
    requestsOnly: true,
    plan: { step: (compression) => ({ http: planCompression(compression) }) },
  }),
  connections: loadSetting<typeof documentConnectionsSchema.Type>({
    levels: {
      document: documentConnectionsSchema,
      source: sourceConnectionsSchema,
      workflow: workflowConnectionsSchema,
    },
    plan: {
      run: planPool,
      target: planPool,
      workflow: planConnections,
    },
  }),
  cookies: loadSetting<StepCookies | typeof workflowCookiesSchema.Type>({
    levels: { workflow: Schema.Union([Schema.Literal("off"), workflowCookiesSchema]), step: stepCookiesSchema },
    plan: {
      workflow: (cookies) => (cookies !== "off" && "initial" in cookies ? { cookies } : {}),
      // Начальные cookie — дело workflow: в шаг они не идут.
      step: (cookies) => (cookies !== "off" && "initial" in cookies ? {} : { http: { cookies } }),
    },
  }),
  capture: loadSetting({
    levels: { document: captureSetting, workflow: captureSetting, step: captureSetting },
    plan: {
      step: (value) =>
        value === "off" ? {} : { capture: { perStep: value.perStep ?? 5, maxBytes: value.maxBytes ?? 16_384 } },
    },
  }),
  errorText: loadSetting({
    levels: { document: errorTextSetting, workflow: errorTextSetting, step: errorTextSetting },
    requestsOnly: true,
    plan: {
      step: (value) => (value === "off" ? {} : { errorText: value === "graphql" ? GRAPHQL_ERROR : value }),
    },
  }),
  errorValues: loadSetting({
    levels: { document: Schema.Boolean, workflow: Schema.Boolean, step: Schema.Boolean },
    requestsOnly: true,
    plan: { step: (values) => (values ? {} : { errorValues: false }) },
  }),
  dns: loadSetting({
    levels: { document: authoredDnsSchema },
    plan: { run: (dns) => ({ dns: planDns(dns) }) },
  }),
  hosts: loadSetting({
    levels: { document: authoredHostsSchema },
    plan: { run: (hosts) => ({ hosts: planHosts(hosts) }) },
  }),
  // Прокси источника план уносит в общий список (`withSettings`).
  proxy: loadSetting<typeof sourceProxySchema.Type>({
    levels: { document: authoredProxySchema, source: sourceProxySchema },
    plan: {
      run: (proxy) => (proxy === "none" ? {} : { proxies: [planProxy("run", proxy)], proxy: "run" }),
      target: (proxy) => ({ proxy }),
    },
  }),
  tls: loadSetting<typeof documentTlsSchema.Type>({
    levels: { document: documentTlsSchema, source: sourceTlsSchema },
    documentToTargets: true,
    plan: {
      run: (tls) => planTls(splitTls(tls).run),
      target: (value) => {
        const tls = splitTls(value).target
        return Object.keys(tls).length === 0 ? {} : { tls }
      },
    },
  }),
  httpVersion: loadSetting({
    levels: { document: httpVersionSetting, source: httpVersionSetting },
    plan: { target: (httpVersion) => (httpVersion === "auto" ? {} : { httpVersion }) },
  }),
  // Из `targetOptions` план уносит его в `targetPools` (`withSettings`).
  balance: loadSetting({ levels: { source: balanceSchema }, plan: { target: (balance) => ({ balance }) } }),
  host: loadSetting({ levels: { step: stepHostSchema }, plan: { step: (host) => ({ http: { host } }) } }),
  log: loadSetting({ levels: { step: stepLogSchema }, plan: { step: (log) => ({ log }) } }),
  user: loadSetting<UserState | UserChange | readonly UserChange[]>({
    levels: {
      workflow: userStateSchema,
      step: Schema.Union([
        userChangeSchema,
        Schema.Array(userChangeSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
      ]),
    },
    plan: {
      workflow: (user) => ({ user }),
      // Блок workflow — память, а не действие: в шаг он не идёт.
      step: (value) => {
        const changes = (Array.isArray(value) ? value : [value]).filter(
          (change) => "set" in change || "reset" in change,
        )
        return changes.length === 0 ? {} : { effects: changes.map((change) => ({ do: "user", ...change })) }
      },
    },
  }),
  stores: loadSetting({
    levels: { document: storesSetting },
    plan: { run: (stores) => ({ stores: planStores(stores) }) },
  }),
  // После `user`: действия шага идут в этом порядке.
  put: loadSetting({ levels: { step: putSetting }, plan: { step: planPuts } }),
  deliveries: loadSetting({
    levels: { document: deliveriesSetting },
    plan: { run: (deliveries) => ({ deliveries: planDeliveries(deliveries) }) },
  }),
  delivers: loadSetting({
    levels: { step: deliversSchema },
    plan: {
      step: (delivers) => ({
        effects: Object.entries(delivers).map(([delivery, key]) => ({ do: "deliver", delivery, key })),
      }),
    },
  }),
  await: loadSetting({
    levels: { step: deliveryNameSchema },
    plan: { step: (delivery) => ({ effects: [{ do: "await", delivery }] }) },
  }),
  // Шаги помощника импорт сам делает `measure: off`: условия на них нечем судить.
  helpers: loadSetting({ levels: { document: helpersSchema }, plan: { run: (helpers) => ({ helpers }) } }),
  ready: loadSetting({ levels: { document: authoredReadySchema }, plan: { run: planReady } }),
  captures: loadSetting({ levels: { document: captureFilesSchema }, plan: { run: (captures) => ({ captures }) } }),
  save: loadSetting({
    levels: { step: saveSchema },
    plan: { step: (save) => ({ effects: [{ do: "save", ...save }] }) },
  }),
  userSetup: loadSetting({
    levels: { workflow: userSetupSetting },
    plan: { workflow: (setup) => ({ userOptions: userOptionsOf(setup) }) },
  }),
  userTeardown: loadSetting({ levels: { workflow: userTeardownSetting }, plan: {} }),
  redact: loadSetting({
    levels: { document: redactNamesSchema, step: redactNamesSchema },
    union: true,
    plan: { run: (names) => ({ redact: names }) },
  }),
  grpc: loadSetting({
    levels: { step: authoredGrpcSchema },
    requestsOnly: true,
    // Вид вызова и сообщения допишет импорт: они в описании сервиса.
    plan: { step: (grpc) => ({ grpc }) },
  }),
  // Тело написал graphql-step.ts, правило ошибок компилятор кладёт в операцию.
  graphql: loadSetting({ levels: { step: graphqlSettingSchema }, requestsOnly: true, plan: {} }),
  // Границы Apdex: их читает folder.ts, в план они не идут.
  apdex: loadSetting({ levels: { document: apdexSchema, step: apdexStepSchema }, requestsOnly: true, plan: {} }),
  // Конверт написал soap-step.ts, правило о Fault — тоже у операции.
  soap: loadSetting({ levels: { step: authoredSoapSchema }, requestsOnly: true, plan: {} }),
  // Шаг WebSocket написал socketio-step.ts: сюда доходит только блок, который он не прочёл.
  socketio: loadSetting({ levels: { step: authoredSocketioSchema }, plan: {} }),
  // Запрос написали aws-step.ts и s3-step.ts, чей он — у операции.
  aws: loadSetting({ levels: { step: authoredAwsSchema }, requestsOnly: true, plan: {} }),
  pubsub: loadSetting({ levels: { step: authoredPubsubSchema }, requestsOnly: true, plan: {} }),
  s3: loadSetting({ levels: { step: authoredS3Schema }, requestsOnly: true, plan: {} }),
  // Сообщение написал mcp-step.ts: оно тело операции.
  mcp: loadSetting({ levels: { step: authoredMcpSchema }, requestsOnly: true, plan: { step: planMcp } }),
  measure: loadSetting({
    levels: { workflow: measureLevelSchema, step: measureLevelSchema },
    plan: { step: (measure) => ({ measure }) },
  }),
  protobuf: loadSetting({
    levels: { step: stepProtobufSchema },
    requestsOnly: true,
    plan: { step: (protobuf) => ({ protobuf }) },
  }),
  decode: loadSetting({
    levels: { step: stepDecodeSchema },
    requestsOnly: true,
    // Типы сообщений кладёт в план импорт.
    plan: { step: (decode) => ({ decode }) },
  }),
  session: loadSetting({
    levels: { step: authoredSessionSchema },
    plan: { step: (value) => ({ session: planSession(value) }) },
  }),
  serverTiming: loadSetting({
    levels: { document: Schema.Boolean, workflow: Schema.Boolean, step: Schema.Boolean },
    requestsOnly: true,
    plan: { step: (on) => (on ? { serverTiming: true } : {}) },
  }),
  labels: loadSetting({
    levels: { workflow: labelsSchema, step: labelsSchema },
    plan: { step: (labels) => (Object.keys(labels).length === 0 ? {} : { labels }) },
  }),
  labelValues: loadSetting({
    levels: { document: labelValuesSchema },
    plan: { run: (known) => ({ labels: Object.entries(known).map(([name, values]) => ({ name, values })) }) },
  }),
  metadata: loadSetting({
    levels: { workflow: metadataSchema, step: metadataSchema },
    plan: { step: (metadata) => (Object.keys(metadata).length === 0 ? {} : { metadata }) },
  }),
  metrics: loadSetting({
    levels: { document: metricsSettingSchema },
    plan: { run: (metrics) => ({ metrics: Object.entries(metrics).map(([name, metric]) => ({ name, ...metric })) }) },
  }),
  record: loadSetting({
    levels: { step: recordsSchema },
    plan: { step: (records) => ({ record: records.map(planRecord) }) },
  }),
  redirects: loadSetting({
    levels: { document: redirectsSchema, source: redirectsSchema, workflow: redirectsSchema, step: redirectsSchema },
    requestsOnly: true,
    plan: { step: (redirects) => ({ http: planRedirects(redirects) }) },
  }),
  timeouts: loadSetting({
    levels: { document: timeoutsSchema, source: timeoutsSchema, workflow: timeoutsSchema, step: timeoutsSchema },
    plan: { step: (timeouts) => ({ http: planTimeouts(timeouts) }) },
  }),
  // Решает компилятор: в план идут готовые числа и проверки шагов (default-checks.ts).
  expectedStatuses: loadSetting({ levels: { step: expectedStatusesSetting }, plan: {} }),
  defaultChecks: loadSetting<unknown>({
    levels: { document: defaultChecksSetting, step: Schema.Literal("off") },
    plan: {},
  }),
  // Метод, которого нет в указателе `operationPath`: компилятор берёт его в операцию.
  method: loadSetting({ levels: { step: methodSchema }, requestsOnly: true, plan: {} }),
  parts: loadSetting({
    levels: { step: partsSchema },
    requestsOnly: true,
    plan: { step: (parts) => ({ http: { parts } }) },
  }),
  charset: loadSetting({
    levels: { step: charsetSchema },
    plan: { step: (charset) => ({ http: { charset } }) },
  }),
  requestCompression: loadSetting({
    levels: { step: requestCompressionSchema },
    requestsOnly: true,
    plan: { step: (requestCompression) => ({ http: { requestCompression } }) },
  }),
  abort: loadSetting({
    levels: { step: abortSchema },
    requestsOnly: true,
    plan: { step: (abort) => ({ http: planAbort(abort) }) },
  }),
  network: loadSetting({
    levels: { workflow: networkSchema, step: networkSchema },
    requestsOnly: true,
    plan: { step: (network) => ({ http: planNetwork(network) }) },
  }),
  expectContinue: loadSetting({
    levels: { step: expectSchema },
    requestsOnly: true,
    plan: { step: (expect) => ({ http: planExpect(expect) }) },
  }),
  query: loadSetting({ levels: { step: querySchema }, plan: {} }),
  // Адрес из ответа вместо пути операции: движок считает его перед отправкой.
  url: loadSetting({
    levels: { step: requestUrlSchema },
    requestsOnly: true,
    plan: { step: (url) => ({ http: { url } }) },
  }),
  form: loadSetting({
    levels: { step: stepFormSchema },
    requestsOnly: true,
    plan: { step: (form) => ({ http: { form } }) },
  }),
  browser: loadSetting({
    levels: {
      document: authoredBrowserSchema,
      workflow: Schema.Union([Schema.Literal("off"), authoredBrowserSchema]),
    },
    plan: {
      workflow: (browser) => {
        const own = browser === "off" ? {} : planBrowser(browser)
        return Object.keys(own).length === 0 ? {} : { browser: own }
      },
    },
  }),
  cache: loadSetting({
    levels: { workflow: Schema.Union([Schema.Literal("off"), browserCacheSchema]), step: stepCacheSchema },
    requestsOnly: true,
    plan: {
      workflow: (cache) => (cache === "off" ? {} : { cache }),
      // Режим кеша — дело workflow: в шаг он не идёт.
      step: (cache) => (cache === "bypass" || cache === "clear" ? { http: { cache } } : {}),
    },
  }),
  resources: loadSetting({
    levels: { step: Schema.Union([Schema.Literal(true), pageResourcesSchema]) },
    requestsOnly: true,
    plan: { step: (resources) => ({ http: { resources: resources === true ? {} : resources } }) },
  }),
  trace: loadSetting<typeof traceSettingSchema.Type>({
    levels: { document: traceSettingSchema, workflow: traceSettingSchema, step: stepTraceSchema },
    plan: {
      run: (trace) => (trace === "off" ? {} : { trace: { iterations: true } }),
      step: (trace) => ({ http: { trace } }),
    },
  }),
  follow: loadSetting({
    levels: { step: stepFollowSchema },
    requestsOnly: true,
    plan: { step: (follow) => ({ http: { follow } }) },
  }),
  tags: loadSetting({ levels: { workflow: tagsSetting, step: tagsSetting }, plan: {} }),
}

/** Настройки, которые план несёт вне шагов; `targets` — по имени sourceDescription. */
export type PlanSettings = Readonly<{
  run: JsonObject
  targets: Readonly<Record<string, JsonObject>>
  workflows: Readonly<Record<string, JsonObject>>
  /** Цели и операции не по HTTP (wire-step.ts); нет таких шагов — нет поля. */
  wire?: WirePlan
}>
export type LoadSettings = Readonly<{
  issues: readonly RefusalIssue[]
  /** Документ без настроек: остальной блок документа разбирает его схема. */
  document: Readonly<Record<string, unknown>>
  /** Поля плана для шага `stepIndex`, который идёт на цель `source`. */
  step: (workflowIndex: number, stepIndex: number, source: string) => JsonObject
  /** Настройки, которые компилятор разворачивает сам. */
  compile: Readonly<{
    defaultChecks: readonly DefaultRule[]
    step: (
      workflowIndex: number,
      stepIndex: number,
    ) => Readonly<{
      expectedStatuses?: readonly (number | string)[]
      defaultChecks: boolean
      method?: string
      grpc: boolean
      codec: AuthoredGrpc["codec"]
      graphql?: ReturnType<typeof graphqlRule>
      soap?: "fail" | "expect"
      cloud?: CloudService
      query: Readonly<Record<string, QueryStyle>>
      tags: readonly string[]
    }>
  }>
  plan: PlanSettings
}>

const WHERE: Readonly<Record<SettingLevel, string>> = {
  document: "the document",
  source: "sources.<name>",
  workflow: "a workflow",
  step: "a step",
}
const LEVELS = Object.keys(WHERE) as readonly SettingLevel[]

type Values = ReadonlyMap<string, unknown>
const NONE: Values = new Map()
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? ownValue(value as Readonly<Record<string, unknown>>, key) : undefined

const isSession = (step: unknown): boolean =>
  ["x-capacitylab-websocket", "x-capacitylab-voice"].some((key) => field(step, key) !== undefined)

/** Поля двух кусков плана вместе: объекты складываются, действия шага идут подряд, остальное заменяет последний. */
function merged(left: Fields, right: Fields): Fields {
  const out: Record<string, unknown> = { ...left }
  for (const [key, value] of Object.entries(right)) {
    const before = ownValue(left, key)
    if (key === "effects" && Array.isArray(before) && Array.isArray(value)) {
      out[key] = [...before, ...value]
      continue
    }
    out[key] =
      Predicate.isObject(before) && Predicate.isObject(value) && !Array.isArray(before) && !Array.isArray(value)
        ? merged(before as Fields, value as Fields)
        : value
  }
  return out
}

function unknownKey(key: string, level: SettingLevel, table: Readonly<Record<string, LoadSetting>>): string {
  const setting = ownValue(table, key)
  if (setting !== undefined)
    return `\`${key}\` is not a setting of ${WHERE[level]}: write it on ${LEVELS.filter(
      (at) => setting.levels[at] !== undefined,
    )
      .map((at) => WHERE[at])
      .join(", ")}`
  if (Object.hasOwn(ARAZZO_LOAD_FIELDS, key))
    return `\`${key}\` belongs to the document's own ${ARAZZO_LOAD_KEY} block, not to ${WHERE[level]}`
  const known = Object.keys(table).filter((name) => table[name]!.levels[level] !== undefined)
  return `Unknown setting \`${key}\`: ${WHERE[level]} takes ${known.length === 0 ? "none" : known.join(", ")}`
}

/** Разбирает настройки исходного документа; ошибки — с указателем на место. */
export function resolveLoadSettings(
  document: Readonly<Record<string, unknown>>,
  table: Readonly<Record<string, LoadSetting>> = LOAD_SETTINGS,
): LoadSettings {
  const issues: RefusalIssue[] = []
  const issue = (path: Path, message: string) => issues.push({ pointer: jsonPointer(path), message })
  const read = (block: unknown, level: SettingLevel, path: Path): Values => {
    if (block === undefined) return NONE
    if (!Predicate.isObject(block)) {
      issue(path, "Expected an object of settings")
      return NONE
    }
    const values = new Map<string, unknown>()
    for (const [key, raw] of Object.entries(block)) {
      const schema = ownValue(table, key)?.levels[level]
      if (schema === undefined) {
        issue([...path, key], unknownKey(key, level, table))
        continue
      }
      const decoded = decodeStrictResult(schema, raw)
      if (Result.isSuccess(decoded)) values.set(key, decoded.success)
      else
        for (const failure of schemaRefusalIssues(decoded.failure))
          issues.push({ pointer: `${jsonPointer([...path, key])}${failure.pointer}`, message: failure.message })
    }
    return values
  }

  const root = document[ARAZZO_LOAD_KEY]
  const rootBlock = Predicate.isObject(root) ? (root as Readonly<Record<string, unknown>>) : {}
  const isSetting = (key: string) => Object.hasOwn(table, key)
  const own = read(Object.fromEntries(Object.entries(rootBlock).filter(([key]) => isSetting(key))), "document", [
    ARAZZO_LOAD_KEY,
  ])

  const sourceNames = list(document["sourceDescriptions"]).flatMap((source, index) => {
    if (field(source, ARAZZO_LOAD_KEY) !== undefined)
      issue(
        ["sourceDescriptions", index, ARAZZO_LOAD_KEY],
        `Settings of one target go to the document's ${ARAZZO_LOAD_KEY}.sources.<name>`,
      )
    const name = field(source, "name")
    return typeof name === "string" ? [name] : []
  })
  const helpers = Object.keys((own.get("helpers") ?? {}) as Fields)
  for (const name of helpers)
    if (!sourceNames.includes(name))
      issue(
        [ARAZZO_LOAD_KEY, "helpers", name],
        `\`${name}\` is no sourceDescription of this document: ${sourceNames.join(", ")}`,
      )
  const sources = new Map<string, Values>()
  const sourcesBlock = rootBlock["sources"]
  if (sourcesBlock !== undefined && !Predicate.isObject(sourcesBlock))
    issue([ARAZZO_LOAD_KEY, "sources"], "Expected an object: {<sourceDescription name>: {<setting>: ...}}")
  if (Predicate.isObject(sourcesBlock))
    for (const [name, block] of Object.entries(sourcesBlock)) {
      const path = [ARAZZO_LOAD_KEY, "sources", name]
      if (!sourceNames.includes(name))
        issue(path, `\`${name}\` is no sourceDescription of this document: ${sourceNames.join(", ")}`)
      sources.set(name, read(block, "source", path))
    }

  const workflows = list(document["workflows"]).map((workflow, workflowIndex) => {
    const path = ["workflows", workflowIndex]
    return {
      id: field(workflow, "workflowId"),
      values: read(field(workflow, ARAZZO_LOAD_KEY), "workflow", [...path, ARAZZO_LOAD_KEY]),
      steps: list(field(workflow, "steps")).map((step, stepIndex) => {
        const at = [...path, "steps", stepIndex, ARAZZO_LOAD_KEY]
        const values = read(field(step, ARAZZO_LOAD_KEY), "step", at)
        // Запрос шлют шаги вызванного workflow: настройка запроса на самом вызове потерялась бы молча.
        if (field(step, "workflowId") !== undefined)
          for (const key of values.keys())
            if (table[key]!.plan.step !== undefined)
              issue([...at, key], "This step calls a workflow and sends no request: write the setting on that workflow")
        if (isSession(step))
          for (const key of values.keys())
            if (table[key]!.requestsOnly === true)
              issue([...at, key], `\`${key}\` is a setting of HTTP requests, and this step opens a session`)
        return values
      }),
    }
  })

  /** Есть ли у workflow или у тех, кого он вызывает, шаг с ресурсами страницы. */
  const opensPages = (id: unknown, seen: readonly unknown[] = []): boolean =>
    !seen.includes(id) &&
    workflows.some(
      (workflow, index) =>
        workflow.id === id &&
        (workflow.steps.some((values) => values.has("resources")) ||
          list(field(list(document["workflows"])[index], "steps")).some((step) =>
            opensPages(field(step, "workflowId"), [...seen, id]),
          )),
    )
  // Страницу открывают соединениями браузера, если предел не назван.
  const browserLimit = (id: string): Fields => (opensPages(id) ? { sockets: { maxPerHost: BROWSER_PER_HOST } } : {})

  /** Поля одного места плана: каждый ключ — из ближнего уровня, где он назван. */
  const place = (at: keyof LoadSetting["plan"], levelsOf: (setting: LoadSetting) => readonly Values[]): JsonObject =>
    // Значения пришли из JSON документа, а поля потом проверяет схема плана.
    Object.entries(table).reduce<Fields>((fields, [key, setting]) => {
      const nearest = levelsOf(setting).find((values) => values.has(key))
      return nearest === undefined ? fields : merged(fields, setting.plan[at]?.(nearest.get(key)) ?? {})
    }, {}) as JsonObject
  const filled = (entries: readonly (readonly [string, JsonObject])[]) =>
    Object.fromEntries(entries.filter(([, fields]) => Object.keys(fields).length > 0))

  const { sources: _sources, ...rest } = rootBlock
  return {
    issues,
    document: Predicate.isObject(root)
      ? { ...document, [ARAZZO_LOAD_KEY]: Object.fromEntries(Object.entries(rest).filter(([key]) => !isSetting(key))) }
      : document,
    step: (workflowIndex, stepIndex, source) => {
      const workflow = workflows[workflowIndex]
      const levels = [workflow?.steps[stepIndex] ?? NONE, workflow?.values ?? NONE, sources.get(source) ?? NONE, own]
      const session = isSession(list(field(list(document["workflows"])[workflowIndex], "steps"))[stepIndex])
      const { http, ...placed } = place("step", ({ requestsOnly }) => (session && requestsOnly === true ? [] : levels))
      const fields = helpers.includes(source) ? { ...placed, measure: "off" } : placed
      // `off` в одних уровнях и ничего в других: пустой `http` старому движку не нужен.
      return http === undefined || Object.keys(http as JsonObject).length === 0 ? fields : { ...fields, http }
    },
    compile: {
      defaultChecks: (own.get("defaultChecks") ?? []) as readonly DefaultRule[],
      step: (workflowIndex, stepIndex) => {
        const workflow = workflows[workflowIndex]
        const values = workflow?.steps[stepIndex] ?? NONE
        const statuses = values.get("expectedStatuses") as readonly (number | string)[] | undefined
        return {
          ...(statuses === undefined ? {} : { expectedStatuses: statuses }),
          defaultChecks: values.get("defaultChecks") !== "off",
          grpc: values.has("grpc"),
          codec: (values.get("grpc") as AuthoredGrpc | undefined)?.codec,
          ...(values.has("graphql") ? { graphql: graphqlRule(values.get("graphql") as AuthoredGraphql) } : {}),
          ...(values.has("soap")
            ? {
                soap:
                  (values.get("soap") as AuthoredSoap).expectFault === true ? ("expect" as const) : ("fail" as const),
              }
            : {}),
          ...(values.has("aws") ? { cloud: awsServiceOf(values.get("aws") as AuthoredAws) } : {}),
          ...(values.has("pubsub") ? { cloud: "pubsub" as const } : {}),
          ...(values.has("s3") ? { cloud: "s3" as const } : {}),
          ...(values.has("method") ? { method: values.get("method") as string } : {}),
          query: (values.get("query") ?? {}) as Readonly<Record<string, QueryStyle>>,
          tags: [workflow?.values ?? NONE, values].flatMap((level) => list(level.get("tags"))) as string[],
        }
      },
    },
    plan: {
      run: merged(
        place("run", ({ union }) => (union === true ? [] : [own])),
        // Значения всех уровней: блоки шагов и документа.
        Object.entries(table).reduce<Fields>((fields, [key, setting]) => {
          if (setting.union !== true) return fields
          const lists = [own, ...workflows.flatMap(({ values, steps }) => [values, ...steps])].flatMap((values) =>
            list(values.get(key)),
          )
          return lists.length === 0 ? fields : merged(fields, setting.plan.run?.([...new Set(lists)]) ?? {})
        }, {}),
      ) as JsonObject,
      targets: filled(
        sourceNames.map((name) => [
          name,
          place("target", ({ plan, documentToTargets }) => [
            sources.get(name) ?? NONE,
            ...(plan.run === undefined || documentToTargets === true ? [own] : []),
          ]),
        ]),
      ),
      workflows: filled(
        workflows.flatMap(({ id, values }) =>
          typeof id === "string"
            ? [
                [
                  id,
                  merged(
                    browserLimit(id),
                    place("workflow", () => [values, own]),
                  ) as JsonObject,
                ] as const,
              ]
            : [],
        ),
      ),
    },
  }
}
