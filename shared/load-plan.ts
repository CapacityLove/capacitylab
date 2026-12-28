// План нагрузки `capacitylab.load-plan/1`: что выдаёт компилятор LOAD/, что принимает Worker и что исполняет
// движок. Частота — фазами в тысячных итерации в секунду, параллельность — ограничением итераций в полёте
// (openspec/changes/archive/2026-12-13-own-generator, «План нагрузки»).
import { DATA_FILE_LIMITS, PlanDataFile } from "./program/data-file.js"
import { workflowCookiesSchema } from "./program/step-cookies"
import { browserCacheSchema } from "./program/step-http"
import { awsNameSchema } from "./program/http-settings.js"
import { Schema } from "effect"
import { ArmedWait } from "./armed"
import { MAX_TAGS, RUN_LIMITS } from "./run-limits"
import { intBetween, text } from "./schema-fields"
import { connectionModeSchema, planPoolSchema, planSocketsSchema } from "./program/connections"
import { planTlsSchema } from "./program/tls"
import {
  businessRefusalSchema,
  expectedStatusesSchema,
  graphqlRuleSchema,
  cloudServiceSchema,
  soapRuleSchema,
  httpMethodSchema,
  maxResponseBytesSchema,
  requestBodySchema,
} from "./program/operation"
import { businessOperationIdSchema } from "./program/ids"
import { businessOperationFields, protobufTypesSchema, type WorkflowNode } from "./program/program"
import { planLabelsSchema, planMetricsSchema } from "./program/observations"
import { answerSchemasSchema, redactNamesSchema, responseCheckSchema } from "./program/response-checks"
import { dnsSchema, hostsSchema, targetOptionsSchema } from "./program/network-settings"
import { planProxiesSchema, proxyIdSchema } from "./program/proxy"
import { allowHostsSchema } from "./program/allow-hosts"
import { userOptionsSchema } from "./program/user-care"
import { userStateSchema } from "./program/step-effects"
import { samplesSchema } from "./program/samples"
import { captureFilesSchema } from "./program/capture-files"
import { helpersSchema } from "./program/helpers"
import { readySchema } from "./program/ready"
import { browserSchema } from "./program/browser"
import { planDeliveriesSchema } from "./program/deliveries"
import { planStoresSchema } from "./program/stores"
import { wireEndpointSchema, wireProtocolSchema, wireVerbSchema } from "./program/wire"
import { PauseShape } from "./program/client"
import { PlanSecretData, SECRET_TABLE_LIMITS } from "./program/secret-table"
import { accountSecretNameSchema, secretRefSchema } from "./program/secrets"
import type { WorkflowAction } from "./program/workflow-model"

/**
 * Метрики, которые ограничивает SLO, в порядке показа: время ответа; до первого события, видимого текста и вызова
 * инструмента потоков; на выходной токен; ход голосового агента; ответ на сообщение WebSocket или команду потока.
 */
export const SLO_METRICS = ["latency", "first_event", "first_text", "first_tool", "tpot", "turn", "reply"] as const
export type SloMetric = (typeof SLO_METRICS)[number]

/** Операций в плане: столько же строк по операциям держат сводка, её склейка и снимок базы. */
export const PLAN_OPERATIONS_MAX = 256

/** Граница SLO: перцентиль метрики не выше `maxMs`. */
const SloBound = Schema.Struct({
  metric: Schema.Literals(SLO_METRICS),
  percentile: Schema.Literals([50, 90, 95, 99]),
  maxMs: intBetween(1, 600_000),
})
export type SloBound = typeof SloBound.Type

const LIMITS_MAX = 8
/** Меток в одном условии. */
export const CONDITION_LABELS_MAX = 4
/** Строк «сценарий и операция» у всех условий ступени. */
export const SCOPE_ROWS_MAX = 64

/** Путь группы: до 8 имён по 64 знака через `/`. */
const GROUP_PATH_MAX = 519
/** Групп в одном пределе — сколько их бывает в прогоне. */
const LIMIT_GROUPS_MAX = 64
/** Метрики прохода группы шагов: по часам и время, когда шёл хоть один её запрос. */
export const isGroupMetric = (metric: string): boolean => metric === "group_duration" || metric === "group_response"

/** Доставка судится за весь прогон: операции и сценария у неё нет. */
export const isDeliveryMetric = (metric: string): boolean => metric.startsWith("delivery:")

/** Предел любой метрики: каким должно быть значение, чтобы цель держалась. Мс, байты, штуки, в секунду, доля 0…1. */
const Limit = Schema.Struct({
  metric: text(48),
  /** Перцентиль `p1`…`p99.99`, `avg`, `min`, `max`, `count`, `sum`, `rate`, `share` или `last`. */
  stat: text(8),
  op: Schema.Literals(["lt", "le", "gt", "ge", "between"]),
  value: Schema.Finite,
  high: Schema.optionalKey(Schema.Finite),
  /** У `iteration`: от начала до конца или только запросы, без пауз. */
  time: Schema.optionalKey(Schema.Literals(["full", "active"])),
  /** У `group_duration` и `group_response`: пути групп (`checkout/pay`); их проходы судятся вместе. */
  groups: Schema.optionalKey(
    Schema.Array(text(GROUP_PATH_MAX).check(Schema.isMinLength(1))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(LIMIT_GROUPS_MAX),
    ),
  ),
}).check(
  Schema.makeFilter(
    ({ metric, groups }) =>
      isGroupMetric(metric) === (groups !== undefined) ||
      "groups goes with group_duration and group_response, and only with them",
  ),
  Schema.makeFilter(
    ({ op, value, high }) =>
      (op === "between" ? high !== undefined && high >= value : high === undefined) ||
      "high goes with between and is not below value",
  ),
  Schema.makeFilter(({ metric }) => metric !== "checks" || "checks takes stat share, op lt and a value within 0 and 1"),
)
export type Limit = typeof Limit.Type

/** Предел на долю проваленных среди выполненных проверок ответа; без `check` — всех проверок. Знак — цель. */
const CheckLimit = Schema.Struct({
  metric: Schema.Literal("checks"),
  stat: Schema.Literal("share"),
  op: Schema.Literal("lt"),
  value: Schema.Finite.check(Schema.isBetween({ minimum: 0.0001, maximum: 0.9999 })),
  check: Schema.optionalKey(text(128).check(Schema.isMinLength(1))),
})
export type CheckLimit = typeof CheckLimit.Type

const isCheckLimit = (limit: Limit | CheckLimit): limit is CheckLimit => limit.metric === "checks"
/** Пределы на проверки судятся своим счётом, остальные — строками `scopes`. */
export const checkLimits = ({ limits = [] }: Readonly<{ limits?: ReadonlyArray<Limit | CheckLimit> }>) =>
  limits.filter(isCheckLimit)
export const metricLimits = ({ limits = [] }: Readonly<{ limits?: ReadonlyArray<Limit | CheckLimit> }>) =>
  limits.filter((limit): limit is Limit => !isCheckLimit(limit))

/** `checks` или `check "есть цена"`. */
export const checkLimitName = ({ check }: Pick<CheckLimit, "check">): string =>
  check === undefined ? "checks" : `check ${JSON.stringify(check)}`

/** Отрезков по всем ступеням и условиям с `during`: у части прогона каждый уходит в сводку. */
export const TIME_SLICES_MAX = 3600

/** Условие остановки по SLO (`--stop-when` / x-capacitylab-load.stop), уже скомпилированное CLI. */
export const StopCondition = Schema.Struct({
  label: text(400).check(Schema.isMinLength(1)),
  bounds: Schema.Array(SloBound).check(Schema.isMaxLength(SLO_METRICS.length)),
  /** 1 — ошибки не судить: порога по умолчанию (5 %) тоже нет. */
  errorRatio: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.0001, maximum: 1 }))),
  limits: Schema.optionalKey(
    Schema.Array(Schema.Union([CheckLimit, Limit])).check(Schema.isMinLength(1), Schema.isMaxLength(LIMITS_MAX)),
  ),
  workflows: Schema.optionalKey(Schema.Array(text(128)).check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  operations: Schema.optionalKey(
    Schema.Array(text(128)).check(Schema.isMinLength(1), Schema.isMaxLength(PLAN_OPERATIONS_MAX)),
  ),
  /** Имя группы шагов (`metrics.groups`) вместо сценариев. */
  group: Schema.optionalKey(text(128)),
  /** Только запросы, у которых метки равны этим. */
  labels: Schema.optionalKey(
    Schema.Record(Schema.String, text(64)).check(
      Schema.makeFilter((labels) => {
        const n = Object.keys(labels).length
        return (n >= 1 && n <= CONDITION_LABELS_MAX) || `1 to ${CONDITION_LABELS_MAX} labels`
      }),
    ),
  ),
  /** Условие проверяется отдельно на каждой операции или сценарии из своего списка. */
  each: Schema.optionalKey(Schema.Literals(["operation", "workflow"])),
  /** `warn` виден, но не останавливает прогон и не меняет вердикт. */
  severity: Schema.optionalKey(Schema.Literals(["fail", "warn"])),
  /** `during`: условие держится, если в норме такая доля отрезков ступени. */
  timeShare: Schema.optionalKey(
    Schema.Struct({
      share: Schema.Finite.check(Schema.isBetween({ minimum: 0.5, maximum: 0.9999 })),
      sliceSeconds: intBetween(1, 3600),
    }),
  ),
}).check(
  Schema.makeFilter(
    ({ timeShare, limits, each }) =>
      timeShare === undefined ||
      (limits === undefined && each === undefined) ||
      "timeShare goes with bounds and errorRatio only, without each",
  ),
  Schema.makeFilter(
    ({ each, operations, workflows }) =>
      each === undefined ||
      (each === "operation" ? operations : workflows) !== undefined ||
      "A condition with each names the operations or workflows it is checked on",
  ),
  Schema.makeFilter(
    ({ bounds, errorRatio, limits }) =>
      ((bounds.length > 0 || errorRatio !== undefined || limits !== undefined) &&
        new Set(bounds.map((bound) => bound.metric)).size === bounds.length) ||
      "A stop condition sets bounds, each metric once, errorRatio, limits or several of them",
  ),
  Schema.makeFilter(
    ({ limits, group, labels }) =>
      (group === undefined && labels === undefined) ||
      limits?.some(isCheckLimit) !== true ||
      "checks are counted by operation, not by group or label",
  ),
  Schema.makeFilter(
    ({ limits, group, labels, operations }) =>
      (group === undefined && labels === undefined && operations === undefined) ||
      limits?.some(({ metric }) => isGroupMetric(metric)) !== true ||
      "group_duration and group_response take workflows, not operations, group or labels",
  ),
  Schema.makeFilter(
    ({ limits, group, labels, operations, workflows }) =>
      (group === undefined && labels === undefined && operations === undefined && workflows === undefined) ||
      limits?.some(({ metric }) => isDeliveryMetric(metric)) !== true ||
      "delivery is of the whole run: it takes no workflows, operations, group or labels",
  ),
  Schema.makeFilter(
    ({ group, workflows }) => group === undefined || workflows === undefined || "A condition takes workflows or group",
  ),
)

/** Условие не на все запросы и не на операции: его судят по своим строкам в сводке. */
export const narrowed = (condition: Pick<StopCondition, "workflows" | "group" | "labels">): boolean =>
  condition.workflows !== undefined || condition.group !== undefined || condition.labels !== undefined
/** Условие на все запросы прогона. */
export const onAllRequests = (condition: StopCondition): boolean =>
  !narrowed(condition) && condition.operations === undefined

/** Граница условия по метрике; undefined — её нет. */
export const boundOf = (condition: Pick<StopCondition, "bounds">, metric: SloMetric): SloBound | undefined =>
  condition.bounds.find((bound) => bound.metric === metric)

/** Перцентиль границы, как его пишут `--slo` и `--stop-when`: `p95`, `first_event_p95`. */
export const percentileName = ({ metric, percentile }: Pick<SloBound, "metric" | "percentile">): string =>
  metric === "latency" ? `p${percentile}` : `${metric}_p${percentile}`

export const StopConditions = Schema.Struct({
  windowSeconds: intBetween(5, 3600),
  conditions: Schema.Array(StopCondition).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  /** Окно, начавшееся раньше, прогон не останавливает. */
  delaySeconds: Schema.optionalKey(intBetween(0, 3600)),
  /** Окно, где у условия меньше запросов, не судит. */
  minSamples: Schema.optionalKey(intBetween(1, 1_000_000)),
})
export type StopConditions = typeof StopConditions.Type
export type StopCondition = typeof StopCondition.Type

/** Название единицы поиска комнат: одна и несколько (`units` сценария). */
export const UnitNames = Schema.Struct({
  one: text(40).check(Schema.isMinLength(1)),
  many: text(40).check(Schema.isMinLength(1)),
})
export type UnitNames = typeof UnitNames.Type

export const LOAD_PLAN_SCHEMA = "capacitylab.load-plan/1"

/** Ступень нужной длины: первые секунды полки — переход, в вердикт не входят. */
export const ADAPTIVE_HOLD_TRANSITION_SECONDS = 5
/** Полка короче перехода и трёх окон стабильности по 5 s стабильной не станет: она идёт по расписанию. */
export const ADAPTIVE_HOLD_SHORTEST_SECONDS = 20
/** `hold.min` лестницы с `--adaptive-hold`. */
export const ADAPTIVE_HOLD_MIN_SECONDS = 20

/** Точность поиска ёмкости (доля): та же проверка в движке (`internal/search`). */
export const SEARCH_PRECISION = { min: 0.01, max: 0.5 } as const

/** Пауза без нагрузки перед ступенью поиска комнат после провала (`search.Pause` движка). */
export const SEARCH_PAUSE_SECONDS = 10
/** Верхний предел паузы восстановления rate-поиска. */
export const SEARCH_PAUSE_MAX_CAP_SECONDS = 30

/** PauseMax rate-поиска: [10 s, 30 s], не больше половины hold.max. */
export const searchPauseMaxSeconds = (holdMaxSeconds: number): number =>
  Math.min(SEARCH_PAUSE_MAX_CAP_SECONDS, Math.max(10, Math.floor(holdMaxSeconds / 2)))

/**
 * Сколько ступеней поиска движок разворачивает заранее (`search.Expand`): удвоений не больше ⌈log2(to/from)⌉ + 1,
 * делений не больше ⌈log2(1/precision)⌉, одна — запас на округление.
 */
export const searchStageCount = (search: {
  readonly fromMilli: number
  readonly toMilli: number
  readonly precision: number
  readonly unit?: "rooms"
  readonly roomStartEveryMs?: number
}): number =>
  search.unit === "rooms"
    ? 1 +
      Math.ceil(Math.log2(search.toMilli / search.fromMilli) - 1e-9) +
      Math.ceil(Math.log2(search.toMilli / 1000) - 1e-9)
    : Math.ceil(Math.log2(search.toMilli / search.fromMilli) - 1e-9) + Math.ceil(Math.log2(1 / search.precision)) + 2

/** Сколько ступень поиска комнат ждёт рассадки своих комнат, прежде чем провалиться (`roomSeatLimit` движка). */
export const ROOM_SEAT_LIMIT_SECONDS = 180

/** Сколько провальных пауз может быть у rate-поиска: не больше ступеней и не больше, чем нужно бисекции с запасом. */
export const searchMaxFailPauses = (search: Parameters<typeof searchStageCount>[0]): number =>
  Math.min(searchStageCount(search), Math.ceil(Math.log2(1.5 / search.precision)) + 2)

/**
 * Верхняя граница длительности поиска без setup и teardown. У rate-поиска: каждая ступень — hold.max и до 1 s на закрытие,
 * до maxFailPauses пауз восстановления по PauseMax. У поиска комнат — прежняя формула: рассадка до 3 минут, hold.max,
 * пауза 10 s и до 1 s на закрытие. По ней цена, срок машины и допуск.
 */
export const searchBoundSeconds = (search: Parameters<typeof searchStageCount>[0], holdMaxSeconds: number): number =>
  search.unit === "rooms"
    ? searchStageCount(search) * (ROOM_SEAT_LIMIT_SECONDS + holdMaxSeconds + SEARCH_PAUSE_SECONDS + 1) +
      roomStartsSeconds(search)
    : searchStageCount(search) * (holdMaxSeconds + 1) +
      searchMaxFailPauses(search) * searchPauseMaxSeconds(holdMaxSeconds)

/**
 * Поиск комнат стартует комнаты ступени с темпом сценария (`roomStartEveryMs`, не чаще раза в секунду), и лимит рассадки
 * идёт от старта последней: сверх 3 минут на ступень — время стартов. Подъёмы уровня за поиск добавляют не больше
 * `to` комнат при удвоении и `to / 2` при делении пополам.
 */
export const roomStartsSeconds = (search: Parameters<typeof searchStageCount>[0]): number =>
  search.unit === "rooms" ? Math.ceil((1.5 * (search.toMilli / 1000) * (search.roomStartEveryMs ?? 1000)) / 1000) : 0

/** hold.max поиска: длительность единственной полки нагрузочных workflow плана. */
export const searchHoldMaxSeconds = (plan: {
  readonly workflows: ReadonlyArray<{
    readonly role: string
    readonly phases: ReadonlyArray<{ readonly durationSeconds: number }>
  }>
}): number =>
  Math.max(
    0,
    ...plan.workflows
      .filter((workflow) => workflow.role === "load")
      .map((workflow) => workflow.phases[0]?.durationSeconds ?? 0),
  )

/** Заголовков приёмника OTLP не больше этого: каждый — секрет прогона. */
export const OTLP_HEADERS_MAX = 16
/** Доли трасс по умолчанию: 1% клиентских span в OTLP, флаг sampled в traceparent у всех (как без телеметрии). */
export const TELEMETRY_DEFAULTS = { exportRatio: 0.01, propagateSampled: 1 } as const

const share = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

export const OTLP_RULES_MAX = 32
export const OTLP_ATTRIBUTES_MAX = 16
export const OTLP_INTERVAL_MAX_S = 60
/** Порог отбора трасс, мс. */
export const OTLP_SLOWER_MS = { minimum: 1, maximum: 600_000 } as const
/** Сколько секунд без единой удачной отправки терпит прогон с обязательным экспортом. */
export const OTLP_MAX_LOSS_S = { minimum: 5, maximum: 600 } as const
/** Правило отбора: имя целиком или с `*` только в начале либо в конце. */
const otlpRules = Schema.Array(
  text(128).check(
    Schema.makeFilter(
      (rule) => /^(?:\*|\*?[^*]+|[^*]+\*)$/u.test(rule) || "a rule is a name, with * only at its start or its end",
    ),
  ),
).check(Schema.isMaxLength(OTLP_RULES_MAX))
const otlpFilter = { include: Schema.optionalKey(otlpRules), exclude: Schema.optionalKey(otlpRules) }
/** Какие метрики уходят приёмнику; `detail: totals` убирает из их атрибутов шаг, шаблон и ступень. */
export const TelemetryMetrics = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  ...otlpFilter,
  steps: Schema.optionalKey(Schema.Struct(otlpFilter)),
  detail: Schema.optionalKey(Schema.Literals(["steps", "totals"])),
})
export type TelemetryMetrics = typeof TelemetryMetrics.Type
export const OtlpTemporality = Schema.Literals(["delta", "cumulative"])
/** Начало имён своих метрик вместо `custom.`. */
export const OtlpMetricPrefix = Schema.String.check(
  Schema.isPattern(/^(?!capacitylab\.)[A-Za-z][A-Za-z0-9_.-]{0,31}$/u, {
    message: "metricPrefix is up to 32 letters, digits and . _ -, starts with a letter and is not capacitylab.",
  }),
)
export const OtlpServiceName = text(256).check(Schema.isMinLength(1))
/** Имя атрибута, которое экспорт пишет сам. */
export const isOwnAttribute = (name: string): boolean =>
  ["service.name", "service.instance.id", "cloud.region"].includes(name) || name.startsWith("capacitylab.")
const otlpAttributes = Schema.Record(text(64).check(Schema.isMinLength(1)), text(256)).check(
  Schema.isMaxProperties(OTLP_ATTRIBUTES_MAX),
  Schema.makeFilter(
    (attributes) =>
      !Object.keys(attributes).some(isOwnAttribute) || "telemetry.attributes has a name the export writes itself.",
  ),
)

/** Приёмников на прогон. */
export const OTLP_RECEIVERS_MAX = 3
export const OtlpReceiverName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,32}$/u, { message: "a name of a receiver is 1 to 32 letters, digits, - and _" }),
)

const otlpAddress = (field: string) =>
  text(2048).check(
    Schema.makeFilter((raw) => {
      try {
        const url = new URL(raw)
        return (
          (url.protocol === "https:" && !url.username && !url.password && !/[?#]/.test(raw)) ||
          `${field} must be an https:// URL without credentials, query or fragment.`
        )
      } catch {
        return `${field} must be an https:// URL.`
      }
    }),
  )

const otlpSlot = text(64).check(Schema.isPattern(/^CAPACITYLAB_SECRET_\d+$/u))

const slowerMs = Schema.optionalKey(Schema.Int.check(Schema.isBetween(OTLP_SLOWER_MS)))
const PlanTraceLimits = Schema.Struct({ total: slowerMs, ttfb: slowerMs, connect: slowerMs, tls: slowerMs }).check(
  Schema.makeFilter(
    (limits: object) => Object.keys(limits).length > 0 || "telemetry.traces.slowerThanMs needs at least one limit.",
  ),
)

/**
 * Живой экспорт OTLP/HTTP клиенту из движка (internal/telemetry): базовый адрес приёмника (только https; частные
 * адреса движок не соединяет), заголовки — из слотов секретов прогона (`env` — слот `CAPACITYLAB_SECRET_n`, его
 * значение приходит в `secrets` задания); `exportRatio` — доля трасс, чьи клиентские span уходят в OTLP (медленные и
 * ошибки уходят всегда), `propagateSampled` — доля трасс с флагом sampled в traceparent.
 */
export const PlanTelemetry = Schema.Struct({
  /** Имя в сводке, когда приёмников несколько. */
  name: Schema.optionalKey(OtlpReceiverName),
  otlp: Schema.Struct({
    endpoint: otlpAddress("telemetry.otlp.endpoint"),
    headers: Schema.Array(
      Schema.Struct({
        name: text(80).check(Schema.isMinLength(1)),
        env: otlpSlot,
      }),
    ).check(Schema.isMaxLength(OTLP_HEADERS_MAX)),
    temporality: Schema.optionalKey(OtlpTemporality),
    /** Период отправки метрик. */
    intervalSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: OTLP_INTERVAL_MAX_S })),
    ),
    /** Слоты с PEM: корень приёмника сверх системных, сертификат генератора для него и ключ. */
    tls: Schema.optionalKey(
      Schema.Struct({
        ca: Schema.optionalKey(otlpSlot),
        cert: Schema.optionalKey(otlpSlot),
        key: Schema.optionalKey(otlpSlot),
      }).check(
        Schema.makeFilter(
          ({ cert, key }: { readonly cert?: string; readonly key?: string }) =>
            (cert === undefined) === (key === undefined) || "telemetry.otlp.tls: cert and key go together.",
        ),
      ),
    ),
    /** Приёмник в частной сети: только на своей машине. */
    allowPrivateAddress: Schema.optionalKey(Schema.Boolean),
    /** Подпись AWS каждой отправки: ключи — слоты. */
    auth: Schema.optionalKey(
      Schema.Struct({
        kind: Schema.Literal("aws_sigv4"),
        region: awsNameSchema,
        service: awsNameSchema,
        accessKey: otlpSlot,
        secretKey: otlpSlot,
        sessionToken: Schema.optionalKey(otlpSlot),
      }),
    ),
  }).check(
    Schema.makeFilter(
      ({ auth, headers }: { readonly auth?: unknown; readonly headers: ReadonlyArray<{ readonly name: string }> }) =>
        auth === undefined ||
        !headers.some(({ name }) => name.toLowerCase() === "authorization") ||
        "telemetry.otlp.auth writes the authorization header, and headers has it too.",
    ),
  ),
  traces: Schema.Struct({
    exportRatio: share,
    propagateSampled: share,
    enabled: Schema.optionalKey(Schema.Boolean),
    /** Итерация с запросом дольше порога (или упавшим) уходит целиком; плавающий p99 тогда не действует. */
    slowerThanMs: Schema.optionalKey(PlanTraceLimits),
  }),
  serviceName: Schema.optionalKey(OtlpServiceName),
  /** Атрибуты ресурса сверх своих. */
  attributes: Schema.optionalKey(otlpAttributes),
  /** Метки прогона: кладёт тот, кто запускает, в самой папке их нет. */
  tags: Schema.optionalKey(Schema.Array(text(64)).check(Schema.isMaxLength(MAX_TAGS))),
  metricPrefix: Schema.optionalKey(OtlpMetricPrefix),
  /** Номер машины прогона признаком `capacitylab.part`. */
  partAttribute: Schema.optionalKey(Schema.Boolean),
  metrics: Schema.optionalKey(TelemetryMetrics),
  /** Без приёмника прогон не начинается, а потеряв его дольше `maxLossSeconds` (30) — встаёт. */
  required: Schema.optionalKey(Schema.Boolean),
  maxLossSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween(OTLP_MAX_LOSS_S))),
  /** События прогона: журналом приёмнику (так и без поля), никуда или отметкой в Grafana; `token` — слот. */
  events: Schema.optionalKey(
    Schema.Union([
      Schema.Literals(["otlp", "off"]),
      Schema.Struct({ grafana: Schema.Struct({ url: otlpAddress("telemetry.events.grafana.url"), token: otlpSlot }) }),
    ]),
  ),
}).check(
  Schema.makeFilter(
    ({ required, maxLossSeconds }: { readonly required?: boolean; readonly maxLossSeconds?: number }) =>
      maxLossSeconds === undefined || required === true || "telemetry.maxLossSeconds needs telemetry.required.",
  ),
)
export type PlanTelemetry = typeof PlanTelemetry.Type

/** Приёмники плана по порядку. */
export const receiversOf = (plan: {
  readonly telemetry?: PlanTelemetry
  readonly telemetryMore?: ReadonlyArray<PlanTelemetry>
}): readonly PlanTelemetry[] => (plan.telemetry === undefined ? [] : [plan.telemetry, ...(plan.telemetryMore ?? [])])

/** Почему эти приёмники вместе нельзя; правила те же, что у движка. */
export function receiversRefusal(receivers: readonly PlanTelemetry[]): string | undefined {
  if (receivers.length < 2) return undefined
  if (receivers.length > OTLP_RECEIVERS_MAX) return `telemetry has more than ${OTLP_RECEIVERS_MAX} receivers`
  const names = receivers.map(({ name }) => name)
  if (names.includes(undefined)) return "telemetry: every receiver of a list needs a name"
  if (new Set(names).size < names.length) return "telemetry: two receivers have one name"
  if (receivers.reduce((sum, { otlp }) => sum + otlp.headers.length, 0) > OTLP_HEADERS_MAX)
    return `telemetry: the receivers have more than ${OTLP_HEADERS_MAX} headers together`
  if (new Set(receivers.map(({ traces }) => traces.propagateSampled)).size > 1)
    return "telemetry: traces.propagateSampled is one for the run, write the same for every receiver"
  const sent = receivers.map(({ otlp, metrics, traces }) =>
    [otlp.endpoint, metrics?.enabled !== false, traces.enabled !== false].join(" "),
  )
  return new Set(sent).size < sent.length ? "telemetry: two receivers get the same signals at one address" : undefined
}

/** Слоты секретов экспорта: значения заголовков и PEM. */
export const telemetrySlots = ({ otlp, events }: PlanTelemetry): string[] => [
  ...otlp.headers.map(({ env }) => env),
  ...Object.values(otlp.tls ?? {}),
  ...(otlp.auth === undefined
    ? []
    : [
        otlp.auth.accessKey,
        otlp.auth.secretKey,
        ...(otlp.auth.sessionToken === undefined ? [] : [otlp.auth.sessionToken]),
      ]),
  ...(typeof events === "object" ? [events.grafana.token] : []),
]

/** Пользователей закрытой модели на весь прогон. */
export const MAX_RUN_VUS = 2500
/** Сессий WebSocket и SSE на машину к одному адресу цели: больше итераций (участников) в полёте не бывает. */
export const ENGINE_MAX_SESSIONS = 25_000
/** Итераций без сессий в полёте на машину движка (generator/engine/internal/dispatch DefaultInFlight) и предел `--max-vus`. */
export const ENGINE_MAX_IN_FLIGHT = 10_000

/** Без пробелов и кавычек: зерно печатается готовой командой. */
export const seedSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9._:-]{1,64}$/u, { message: "A seed is 1 to 64 letters, digits and . _ : -" }),
)
const id = text(128).check(Schema.isMinLength(1))
const milliRate = intBetween(0, 100_000_000)
const seconds = intBetween(0, 86_400)

/** HTTP-операция цели: что движок шлёт и какой ответ ждёт. */
export const PlanOperation = Schema.Struct({
  id,
  deploymentId: Schema.optionalKey(id),
  /** Имя операции для отчётов и кабинета: `description` шага Arazzo, иначе id. */
  name: Schema.optionalKey(text(80)),
  /** У операции не по HTTP — глагол протокола для отчёта, а `path` — её подпись. */
  method: Schema.Union([httpMethodSchema, wireVerbSchema]),
  protocol: Schema.optionalKey(wireProtocolSchema),
  path: text(2048).check(Schema.isMinLength(1)),
  headers: Schema.optionalKey(Schema.Record(text(128), text(4096)).check(Schema.isMaxProperties(64))),
  body: Schema.optionalKey(requestBodySchema),
  websocket: Schema.optionalKey(Schema.Literal(true)),
  maxResponseBytes: Schema.optionalKey(maxResponseBytesSchema),
  /** Операция GraphQL: какие `errors` в ответе — провал. */
  graphql: Schema.optionalKey(graphqlRuleSchema),
  /** Операция SOAP: Fault в ответе — провал или то, чего ждут. */
  soap: Schema.optionalKey(soapRuleSchema),
  /** Чей это запрос, если шаг написал помощник облака. */
  cloud: Schema.optionalKey(cloudServiceSchema),
  expectedStatuses: expectedStatusesSchema,
  responseChecks: Schema.Array(responseCheckSchema).check(Schema.isMaxLength(50)),
  businessRefusals: Schema.Array(businessRefusalSchema).check(Schema.isMaxLength(10)),
})

/**
 * Скомпилированная программа workflow: та же схема, которой её проверяет компилятор (shared/program), без `unit` —
 * единицу поиска комнат план несёт в `search.units`.
 */
const { unit: _unit, ...programFields } = businessOperationFields
export const PlanProgram = Schema.Struct({ id: businessOperationIdSchema, ...programFields })
export type PlanProgram = typeof PlanProgram.Type
export type ProgramNode = WorkflowNode
export type ProgramAction = WorkflowAction

/** Куда операция кладёт секрет: значение приходит отдельно, в слоте `env`. */
const PlanSecret = Schema.Struct({
  operationId: id,
  name: accountSecretNameSchema,
  env: text(64),
  placement: secretRefSchema.fields.placement,
})

/** Двоичный файл `LOAD/data`: содержимое — base64. */
const PlanFile = Schema.Struct({
  format: Schema.Literal("binary"),
  filename: Schema.String,
  contentType: Schema.String,
  content: Schema.String,
  /** Есть, если файл бывает телом запроса: движок сверяет их перед прогоном. */
  size: Schema.optionalKey(Schema.Int),
  sha256: Schema.optionalKey(Schema.String),
})

/** Отрезок расписания: частота меняется линейно от `startRateMilli` до `rateMilli`. */
export const Phase = Schema.Struct({
  id: text(32).check(Schema.isMinLength(1)),
  startsAfterSeconds: seconds,
  durationSeconds: intBetween(1, 86_400),
  startRateMilli: milliRate,
  rateMilli: milliRate,
  /** `false` — разогрев: идёт и стоит как все, но в `measured` сводки не входит и SLO его не судят. */
  measure: Schema.optionalKey(Schema.Boolean),
  /** Имя формы (`spike`, `bell`, `smooth`), частью которой служит отрезок: отчёт показывает её одной строкой. */
  shape: Schema.optionalKey(text(32).check(Schema.isMinLength(1))),
  /** Ровно столько итераций за фазу; частоты дают форму и средний темп. Вместе с `burst` нельзя. */
  count: Schema.optionalKey(intBetween(1, 100_000_000)),
  /** Залп: `size` итераций разом в начале фазы и дальше каждые `everySeconds`; частоты — средние. */
  burst: Schema.optionalKey(
    Schema.Struct({ size: intBetween(1, 25_000), everySeconds: Schema.optionalKey(intBetween(1, 86_400)) }),
  ),
})
export type Phase = typeof Phase.Type

const iterationCount = intBetween(1, 100_000_000)

/**
 * Как приходят итерации workflow:
 * - `open` — по фазам, независимо от того, как быстро отвечает цель; `intervals: poisson` — тики в случайные моменты
 *   с той же частотой (экспоненциальные интервалы, засев от id прогона), нет поля или `uniform` — равный шаг;
 * - `closed` — постоянное население `maxInFlight` пользователей с паузой и потолком частоты;
 * - `once` — одна итерация (smoke).
 */
export const Arrivals = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("open"),
    intervals: Schema.optionalKey(Schema.Literals(["uniform", "poisson"])),
    /** Занятый слот в момент старта: ждать его (по умолчанию) или пропустить старт. */
    onBusy: Schema.optionalKey(Schema.Literals(["wait", "skip"])),
    /** Расписание кончается на этой итерации. */
    iterations: Schema.optionalKey(Schema.Struct({ total: iterationCount })),
    maxDurationSeconds: Schema.optionalKey(intBetween(1, 86_400)),
  }),
  Schema.Struct({
    kind: Schema.Literal("closed"),
    maxRateMilli: intBetween(1, 100_000_000),
    thinkMinMs: intBetween(0, 600_000),
    thinkMaxMs: intBetween(0, 600_000),
    thinkShape: Schema.optionalKey(PauseShape),
    /** Темп: от начала до начала итераций пользователя; с паузой действует больший срок. */
    paceMinMs: Schema.optionalKey(intBetween(1, 86_400_000)),
    paceMaxMs: Schema.optionalKey(intBetween(1, 86_400_000)),
    rampUpSeconds: seconds,
    holdSeconds: intBetween(1, 86_400),
    /** Через сколько после начала нагрузки приходят люди; фазы при этом отсчитываются от начала нагрузки. */
    startAfterSeconds: Schema.optionalKey(intBetween(1, 86_400)),
    /** Население по ступеням, по одной на фазу; `rampUpSeconds` и `holdSeconds` тогда говорят только о длине. */
    stages: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          startUsers: intBetween(0, 2_500),
          users: intBetween(0, 2_500),
          durationSeconds: intBetween(1, 86_400),
        }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    ),
    /** Сколько ждать итерацию лишнего пользователя, прежде чем оборвать. */
    rampDownGraceSeconds: Schema.optionalKey(intBetween(0, 600)),
    /** Прогон кончается числом итераций: на всех или на каждого пользователя. */
    iterations: Schema.optionalKey(
      Schema.Union([Schema.Struct({ total: iterationCount }), Schema.Struct({ perUser: iterationCount })]),
    ),
    /** Обязателен с `iterations`: дольше новые не начинаются. */
    maxDurationSeconds: Schema.optionalKey(intBetween(1, 86_400)),
  }),
  Schema.Struct({ kind: Schema.Literal("once") }),
])
export type Arrivals = typeof Arrivals.Type

export const PlanWorkflow = Schema.Struct({
  id,
  deploymentId: id,
  operationId: id,
  program: PlanProgram,
  /** `background` — вне смеси: своя частота весь прогон, отдельно в отчёте. */
  role: Schema.Literals(["load", "background"]),
  arrivals: Arrivals,
  phases: Schema.Array(Phase).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  maxInFlight: intBetween(1, ENGINE_MAX_SESSIONS),
  /** Секунд на доработку итераций в полёте после конца расписания. */
  drainSeconds: intBetween(0, 600),
  /** Через сколько после расписания оборвать итерации в полёте; нет — их ждут. */
  hardDrainSeconds: Schema.optionalKey(intBetween(0, 3600)),
  /** Начать, когда кончится другой workflow; фазы — от своего начала. Не дождались — не начинать. */
  after: Schema.optionalKey(Schema.Struct({ workflow: id, maxWaitSeconds: intBetween(1, 3600) })),
  /** Комната (`rooms` LOAD/): итерация — `size` участников с общим `$room.id`; `maxInFlight` — в участниках. */
  room: Schema.optionalKey(Schema.Struct({ size: intBetween(2, 64) })),
  /** Соединения: `shared` (по умолчанию) — из общего пула, `per-iteration` — свои у итерации, `per-request` — у каждого запроса. */
  connections: Schema.optionalKey(connectionModeSchema),
  /** Закрытие сбросом и заголовок PROXY. */
  sockets: Schema.optionalKey(planSocketsSchema),
  /** Память пользователя закрытой модели между его итерациями. */
  user: Schema.optionalKey(userStateSchema),
  /** Cookie, с которыми начинается каждая итерация. */
  cookies: Schema.optionalKey(workflowCookiesSchema),
  /** Кеш браузера: `conditional` — только условные запросы, `browser` — свежее не запрашивается. */
  cache: Schema.optionalKey(browserCacheSchema),
  /** Запросы как у скрипта страницы: `Referer`, `Origin`, вопрос CORS перед чужим адресом. */
  browser: Schema.optionalKey(browserSchema),
  /** Шаги до первой и после последней итерации пользователя: вне ступеней и SLO. */
  userSetup: Schema.optionalKey(PlanProgram),
  userTeardown: Schema.optionalKey(PlanProgram),
  userOptions: Schema.optionalKey(userOptionsSchema),
})
export type PlanWorkflow = typeof PlanWorkflow.Type

/** Workflow, который идёт один раз до или после нагрузки, вне вердикта. */
const RoleWorkflow = Schema.Struct({ id, deploymentId: id, program: PlanProgram })
/** Строка `setups` или `teardowns`: `for` — сценарии, для которых она нужна, `dependsOn` — подготовки, которых ждёт. */
const RoleRow = Schema.Struct({
  ...RoleWorkflow.fields,
  for: Schema.optionalKey(Schema.Array(id).check(Schema.isMaxLength(64))),
  required: Schema.Boolean,
  timeoutSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
  dependsOn: Schema.Array(id).check(Schema.isMaxLength(64)),
})
const RoleRows = Schema.Array(RoleRow).check(Schema.isMinLength(1), Schema.isMaxLength(16))

export const LoadPlan = Schema.Struct({
  schema: Schema.Literal(LOAD_PLAN_SCHEMA),
  compilerVersion: text(64),
  loadPlanDigest: id,
  /** Возможности движка сверх `d90ea21c`, нужные плану, по алфавиту (shared/requirements.ts). Нет поля — любой движок. */
  requires: Schema.optionalKey(
    Schema.Array(text(128)).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(128),
      Schema.makeFilter(
        (ids: ReadonlyArray<string>) =>
          ids.every((id, index) => index === 0 || ids[index - 1]! < id) || "requires is sorted and has no repeats.",
      ),
    ),
  ),
  /** Заголовок сценария (`info.title` в LOAD/): имя прогона в кабинете. Нет у планов до cabinet-layout. */
  title: Schema.optionalKey(text(240)),
  /** Значения `$vars` прогона; только для показа: в план они уже подставлены. */
  variables: Schema.optionalKey(Schema.Record(text(40), text(1024)).check(Schema.isMaxProperties(64))),
  /** Имя окружения (`--env`), только для показа. */
  environment: Schema.optionalKey(text(40)),
  /** Нагрузка задана в запросах: тысячных запроса в секунду в среднем за расписание. Частоты фаз — итераций. */
  requestRateMilli: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1_000_000_000)),
  ),
  /** Потолки запросов в секунду: каждая попытка и переход ждут своей очереди, лишние сверх `queue` не уходят. */
  requestCaps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        scope: Schema.Union([
          Schema.Struct({ kind: Schema.Literal("run") }),
          Schema.Struct({ kind: Schema.Literals(["workflow", "host"]), id: text(253).check(Schema.isMinLength(1)) }),
        ]),
        phases: Schema.Array(Phase).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
        queue: Schema.optionalKey(intBetween(1, 100_000)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  /** Возможности в пробной стадии, на которые согласился автор (`preview`), только для показа. */
  preview: Schema.optionalKey(Schema.Array(text(80)).check(Schema.isMaxLength(20))),
  targets: Schema.Record(id, text(2048)).check(Schema.isMinProperties(1), Schema.isMaxProperties(8)),
  /** Все адреса цели, первый — её `targets`: итерация выбирает один чередованием с весами и держится его до конца. */
  targetPools: Schema.optionalKey(
    Schema.Record(
      id,
      Schema.Array(
        Schema.Struct({ url: text(2048), weight: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })) }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
    ).check(Schema.isMinProperties(1), Schema.isMaxProperties(8)),
  ),
  /** Цели не по HTTP по имени из `targets`: протокол, соединения и вход. Только локальный запуск. */
  endpoints: Schema.optionalKey(Schema.Record(id, wireEndpointSchema).check(Schema.isMinProperties(1))),
  operations: Schema.Array(PlanOperation).check(Schema.isMinLength(1), Schema.isMaxLength(PLAN_OPERATIONS_MAX)),
  data: Schema.optionalKey(Schema.Record(text(128), Schema.Array(Schema.Record(Schema.String, Schema.Json)))),
  /** Очереди и карты, общие для сценариев одной машины. */
  stores: Schema.optionalKey(planStoresSchema),
  /** Сквозные доставки: где ключ, кто принимает и сколько ждать. */
  deliveries: Schema.optionalKey(planDeliveriesSchema),
  /** Файлы из полученных значений. */
  captures: Schema.optionalKey(captureFilesSchema),
  /** Файл подробностей рядом со сводкой: строка на секунду, шаг и ступень. Только локальный запуск. */
  detail: Schema.optionalKey(Schema.Literal(true)),
  /** Файл сырых запросов; путь — флаг движка. Только локальный запуск. */
  samples: Schema.optionalKey(samplesSchema),
  /** Цели-помощники по имени из `targets`: в итогах их запросов нет. */
  helpers: Schema.optionalKey(helpersSchema),
  /** Каких служб ждать до setup и нагрузки. */
  ready: Schema.optionalKey(readySchema),
  /** Таблицы вне плана: строки движок читает из файла рядом. */
  dataFiles: Schema.optionalKey(
    Schema.Record(text(128), PlanDataFile).check(
      Schema.isMinProperties(1),
      Schema.isMaxProperties(DATA_FILE_LIMITS.tables),
    ),
  ),
  /** Tables of accounts: columns and the slot of the rows, never a row. */
  secretData: Schema.optionalKey(PlanSecretData),
  files: Schema.optionalKey(Schema.Record(text(256), PlanFile)),
  inputSecretEnvironment: Schema.optionalKey(Schema.Record(Schema.String, text(64))),
  requiredSecretEnv: Schema.Array(text(64)).check(
    Schema.isMaxLength(RUN_LIMITS.secrets.ceiling + SECRET_TABLE_LIMITS.tables),
  ),
  secrets: Schema.Array(PlanSecret),
  correlation: Schema.Struct({
    profile: Schema.Literal("capacitylab_target_telemetry"),
    traceContext: Schema.Literal("w3c"),
    loadRunIdHeader: Schema.Literal("x-capacitylab-load-run-id"),
  }),
  insecureSkipTLSVerify: Schema.optionalKey(Schema.Literal(true)),
  /** Версии, шифры, группы и возобновление TLS к целям; без поля — все известные движку, без возобновления. */
  tls: Schema.optionalKey(planTlsSchema),
  /** Соединения с целью. `staleRetry: off` — обрыв готового соединения становится ошибкой, а не второй отправкой. */
  pool: Schema.optionalKey(planPoolSchema),
  /** Хосты вне `targets`, куда прогону можно ходить: по переходам и служебным запросам. */
  allowHosts: Schema.optionalKey(allowHostsSchema),
  /** Имена целей: `select` — с какого адреса начинает новое соединение (без поля — random), срок ответа, прогрев. */
  dns: Schema.optionalKey(dnsSchema),
  /** Подмены адреса: `Host`, SNI и проверка сертификата остаются по исходному имени. */
  hosts: Schema.optionalKey(hostsSchema),
  /** Прокси перед целями; `proxy` — чей для целей без своего. Только локальный запуск. */
  proxies: Schema.optionalKey(planProxiesSchema),
  proxy: Schema.optionalKey(proxyIdSchema),
  /** Настройки соединений одной цели, по её имени. */
  targetOptions: Schema.optionalKey(targetOptionsSchema),
  /** Пропала одна из машин прогона: `continue` — остальные доводят свою долю, если жива ведущая и не меньше половины. */
  onPartLost: Schema.optionalKey(Schema.Literal("continue")),
  /** Нагрузка начинается по команде; без неё за `max_wait_s` прогона нет. */
  start: Schema.optionalKey(Schema.Struct({ mode: Schema.Literal("command"), max_wait_s: ArmedWait })),
  /** Генератору самому чего-то не хватает `afterSeconds` подряд (15): `stop` — прогон кончается, `warn` — строка в журнал. */
  overload: Schema.optionalKey(
    Schema.Struct({
      afterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 300 }))),
      action: Schema.optionalKey(Schema.Literals(["warn", "stop"])),
    }),
  ),
  stopConditions: Schema.optionalKey(StopConditions),
  /**
   * Ступень нужной длины (`--adaptive-hold`): каждая полка (постоянная частота) нагрузочных workflow закрывается, как
   * только вердикт определён — fail сразу, pass не раньше `minSeconds` и при стабильности; длительность полки в
   * фазах — её верхняя граница `hold.max`, по ней цена и допуск. Только открытая модель и один регион.
   */
  adaptiveHold: Schema.optionalKey(Schema.Struct({ minSeconds: intBetween(ADAPTIVE_HOLD_TRANSITION_SECONDS, 86_400) })),
  /**
   * Поиск ёмкости (движок): удвоение от `fromMilli` до `toMilli`, затем деление пополам до точности `precision`
   * (доля). Нужен `adaptiveHold` (hold.min); у каждого нагрузочного workflow одна полка — её длительность hold.max,
   * её частота задаёт долю workflow в смеси. Ступени и частоты на лету назначает движок.
   */
  search: Schema.optionalKey(
    Schema.Struct({
      fromMilli: intBetween(1, 100_000_000),
      toMilli: milliRate,
      precision: Schema.Finite.check(
        Schema.isBetween({ minimum: SEARCH_PRECISION.min, maximum: SEARCH_PRECISION.max }),
      ),
      /** `rooms` — поиск комнат (room-search): уровень — комнат в игре, from и to — целые комнаты × 1000. */
      unit: Schema.optionalKey(Schema.Literal("rooms")),
      /** Как сценарий называет комнату (`x-capacitylab-load.units` workflow); движок переносит в сводку и живой ход. */
      units: Schema.optionalKey(UnitNames),
      /** Темп старта комнат поиска комнат, ms: из частоты сценария (`nominalRate`), не чаще раза в секунду. */
      roomStartEveryMs: Schema.optionalKey(intBetween(1000, 3_600_000)),
    }).check(
      Schema.makeFilter((search) => search.toMilli >= search.fromMilli || "search.toMilli must be at least fromMilli."),
      Schema.makeFilter(
        (search) =>
          search.unit !== "rooms" ||
          (search.fromMilli % 1000 === 0 && search.toMilli % 1000 === 0) ||
          "search of rooms needs whole rooms: fromMilli and toMilli are multiples of 1000.",
      ),
    ),
  ),
  /** Схемы ответов для проверок `json_schema`: имя → JSON Schema. */
  schemas: Schema.optionalKey(answerSchemasSchema),
  /** Свои имена секретных полей и заголовков (`x-capacitylab-load.redact`): движок скрывает их значения в любом выводе. */
  redact: Schema.optionalKey(redactNamesSchema),
  /** Метки запросов и свои метрики (`metrics.labels`, `metrics.custom`): имена, которые называют шаги. */
  labels: Schema.optionalKey(planLabelsSchema),
  metrics: Schema.optionalKey(planMetricsSchema),
  /** Схемы protobuf по именам `data`: только достижимое из сообщений шагов, одно описание на все шаги. */
  protobuf: Schema.optionalKey(Schema.Record(Schema.String, protobufTypesSchema)),
  /** Живой экспорт OTLP клиенту (только движок Go). */
  telemetry: Schema.optionalKey(PlanTelemetry),
  /** Приёмники сверх первого. */
  telemetryMore: Schema.optionalKey(
    Schema.Array(PlanTelemetry).check(Schema.isMinLength(1), Schema.isMaxLength(OTLP_RECEIVERS_MAX - 1)),
  ),
  /** Живой экспорт отдаёт каждую итерацию отдельным span: корень запросов, ожиданий и переходов. */
  trace: Schema.optionalKey(Schema.Struct({ iterations: Schema.Literal(true) })),
  /** Во сколько раз компилятор изменил паузы сценария (`--pauses`); нет поля — как написаны. */
  pauseFactor: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 10 }))),
  /** Зерно пауз, веток, моментов и строк (`--seed`); нет поля — id прогона. */
  seed: Schema.optionalKey(seedSchema),
  /** Журнал разового прогона (`--debug`): `full` — с телами до `bodyBytes`, иначе 65 536 байт. */
  debug: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Literals(["headers", "full"]),
      bodyBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65_536 }))),
    }),
  ),
  setup: Schema.optionalKey(RoleWorkflow),
  teardown: Schema.optionalKey(RoleWorkflow),
  /** Несколько подготовок и уборок вместо `setup` и `teardown`. */
  setups: Schema.optionalKey(RoleRows),
  teardowns: Schema.optionalKey(RoleRows),
  workflows: Schema.Array(PlanWorkflow).check(Schema.isMinLength(1), Schema.isMaxLength(RUN_LIMITS.workflows.ceiling)),
}).check(
  Schema.makeFilter(
    (plan: { readonly search?: unknown; readonly adaptiveHold?: unknown }) =>
      plan.search === undefined || plan.adaptiveHold !== undefined || "search needs adaptiveHold (hold.min).",
  ),
  Schema.makeFilter(
    (plan: { readonly debug?: unknown; readonly workflows: ReadonlyArray<{ readonly arrivals: Arrivals }> }) =>
      plan.debug === undefined ||
      plan.workflows.every(({ arrivals }) => arrivals.kind === "once") ||
      "debug_needs_single_pass: debug needs every workflow to run once (arrivals.kind: once).",
  ),
  Schema.makeFilter(
    (plan: {
      readonly telemetry?: PlanTelemetry
      readonly telemetryMore?: ReadonlyArray<PlanTelemetry>
      readonly requiredSecretEnv: ReadonlyArray<string>
    }) => {
      if (plan.telemetry === undefined && plan.telemetryMore !== undefined) return "telemetryMore needs telemetry."
      const receivers = receiversOf(plan)
      return (
        receiversRefusal(receivers) ??
        (receivers.flatMap(telemetrySlots).every((slot) => plan.requiredSecretEnv.includes(slot)) ||
          "telemetry.otlp.headers and tls name secret slots that requiredSecretEnv does not list.")
      )
    },
  ),
)
export type LoadPlan = typeof LoadPlan.Type
