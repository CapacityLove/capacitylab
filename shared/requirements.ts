// Требования сценария к движку: какие возможности сверх движка Go нужны плану (`requires`) и умеет ли их движок.
// Имена — id реестра возможностей движка на Blood. Новая возможность — строка в REQUIREMENTS и её id в
// blood-capabilities.json (копия списка `loadgen capabilities`, её сверяет oracle/capabilities.sh движка).
import { targetEntries } from "./target-urls"
import { roleEntries } from "./plan-roles"
import { hasBytesConditions, hasRichConditions } from "./program/session-conditions"
import { hasBodyNode } from "./program/body-nodes"
import { userSides } from "./program/user-care"
import { pauseShapesOf } from "./program/client"
import { hasOwnSchedules, isChained } from "./engine-load"
import bloodCapabilities from "./blood-capabilities.json" with { type: "json" }
import { Predicate } from "effect"
import { ARMED_START } from "./armed"
import { isEscaped } from "./program/business-expressions"
import { FUNCTIONS, functionIdsOf } from "./program/functions"
import { isJsonSelector, isOptionalOutput, isAttributeXPath, selectionKind } from "./program/json-selection"
import { branchesOf, isCheckExpression, type CheckBranch } from "./program/response-checks"
import { COMMON_METHODS } from "./program/operation"
import { poolFields } from "./program/connections"
import { checkLimits, metricLimits, receiversOf, type LoadPlan, type ProgramNode } from "./load-plan"
import { allNodes, nodeId } from "./workflow-nodes"

/** Есть ли где-нибудь внутри значения объект, на который смотрит правило. */
const anywhere = (value: unknown, rule: (object: Readonly<Record<string, unknown>>) => boolean): boolean =>
  Predicate.isObjectOrArray(value) &&
  ((Predicate.isObject(value) && rule(value)) || Object.values(value).some((item) => anywhere(item, rule)))
const isRegexSelector = (value: Readonly<Record<string, unknown>>): boolean =>
  isJsonSelector(value) && value.type === "regex"

const isBetweenSelector = (value: Readonly<Record<string, unknown>>): boolean =>
  isJsonSelector(value) && value.type === "between"

export type PlanStep = LoadPlan["workflows"][number]["program"]["steps"][number]
type PlanOperation = LoadPlan["operations"][number]

/** По чему в готовом плане видно, что возможность использована: по шагу (отказ назовёт его) или по плану целиком. */
export type Requirement = Readonly<{
  step?: (step: PlanStep, operation: PlanOperation | undefined) => boolean
  /** По узлу структурной программы: блок, цикл, условие. */
  node?: (node: ProgramNode) => boolean
  plan?: (plan: LoadPlan) => boolean
}>

/** Читает ли сценарий номер пользователя закрытой модели: сам или в своих вложенных workflow. */
export const readsUser = (program: LoadPlan["workflows"][number]["program"]): boolean =>
  [program, ...Object.values(program.program?.workflows ?? {})].some(({ inputs }) =>
    // Схема ставит пустые inputs сама; план, собранный мимо неё, может прийти без них.
    Object.values(inputs ?? {}).some(({ kind }) => kind === "user" || kind === "userIteration"),
  )

/** Входы `row` плана: возможность видна по их полям. */
const rowInputs = (rule: (row: Extract<PlanInput, { kind: "row" }>) => boolean): Requirement =>
  planInputs((input) => input.kind === "row" && rule(input))
const planInputs = (rule: (input: PlanInput) => boolean): Requirement => ({
  plan: (plan) =>
    [...plan.workflows, ...roleEntries(plan), ...userSides(plan)].some((entry) =>
      [entry.program, ...Object.values(entry.program.program?.workflows ?? {})].some(({ inputs }) =>
        Object.values(inputs ?? {}).some(rule),
      ),
    ),
})
type PlanInput = LoadPlan["workflows"][number]["program"]["inputs"][string]

const isTreeXPath = (value: Readonly<Record<string, unknown>>): boolean =>
  isJsonSelector(value) && selectionKind(value.type) === "xpath" && !isAttributeXPath(value)
const isCssSelector = (value: Readonly<Record<string, unknown>>): boolean =>
  isJsonSelector(value) && value.type === "css"
/** Селектор по тексту (regex, css, xpath), который читает не тело ответа. */
const readsOther = (value: Readonly<Record<string, unknown>>): boolean =>
  isJsonSelector(value) &&
  ["regex", "css", "xpath"].includes(selectionKind(value.type)) &&
  value.context !== "$response.body"
const picks = (value: Readonly<Record<string, unknown>>): boolean =>
  "context" in value && "type" in value && value["match"] !== undefined
/** Читает ли значение хоть где-нибудь одно из этих выражений ответа. */
const mentions = (value: unknown, expression: RegExp): boolean =>
  typeof value === "string"
    ? value.includes("$response.") && expression.test(value)
    : Predicate.isObjectOrArray(value) && Object.values(value).some((item) => mentions(item, expression))

/** Читает ли значение память пользователя закрытой модели. */
const readsState = (value: unknown): boolean =>
  typeof value === "string"
    ? /\$user\.[A-Za-z]/u.test(value)
    : Predicate.isObjectOrArray(value) && Object.values(value).some(readsState)
/** Читает ли значение сведения о прогоне (`$run.*`, `$workflow.id`, `$step.id`). */
const RUN_FACT = /(?:^|[^A-Za-z0-9_$])\$(?:run\.[a-z]|workflow\.id|step\.id)|^\$(?:run\.[a-z]|workflow\.id|step\.id)/u
const readsRun = (value: unknown): boolean =>
  typeof value === "string"
    ? RUN_FACT.test(value)
    : Predicate.isObjectOrArray(value) && Object.values(value).some(readsRun)
const COOKIE = /^\$(?:cookies|response\.cookie)\./u
const readsCookie = (value: unknown): boolean =>
  typeof value === "string"
    ? COOKIE.test(value)
    : Predicate.isObjectOrArray(value) && Object.values(value).some(readsCookie)
const transforms = (value: Readonly<Record<string, unknown>>): readonly unknown[] =>
  "context" in value && Array.isArray(value["transform"]) ? value["transform"] : []
const takesUrlPart = (value: Readonly<Record<string, unknown>>): boolean =>
  transforms(value).some((step) => Predicate.isObject(step) && "url" in step)
/** Экранированы ли где-нибудь в значении знаки выражения: `$$` в начале или `{$$`. */
const escapes = (value: unknown): boolean =>
  typeof value === "string" ? isEscaped(value) : Predicate.isObjectOrArray(value) && Object.values(value).some(escapes)
const WHOLE_RESPONSE = /\$response\.headers(?![A-Za-z0-9_-])/u
const FINAL_URL = /\$response\.(?:url|redirects)(?![A-Za-z0-9_-])/u
const CONNECTION_FACT = /\$response\.(?:tls\.(?:version|cipher)|remoteAddress)(?![A-Za-z0-9_-])/u
const BODY_VALUE = /\$response\.body(?:Text|Length)(?![A-Za-z0-9_-])/u
/** Возможность видна по значениям шага или по выражениям структурного сценария вокруг него. */
const inValues = (rule: (value: unknown) => boolean): Requirement => ({
  step: ({ outputs, parameters, replacements, successCriteria, checks }) =>
    rule([outputs, parameters, replacements, successCriteria, checks]),
  plan: (plan) =>
    [...plan.workflows, ...roleEntries(plan), ...userSides(plan)].some((entry) => rule(entry.program.program)),
})

/** Возможности функций `$fn`: по одной строке на каждый id таблицы. */
const calls = (value: unknown, id: string): boolean =>
  typeof value === "string"
    ? functionIdsOf(value).includes(id)
    : Predicate.isObjectOrArray(value) && Object.values(value).some((item) => calls(item, id))
const functionRequirements = Object.fromEntries(
  [...new Set(FUNCTIONS.map(({ id }) => id))].map((id): [string, Requirement] => [
    id,
    {
      step: (step) => calls(step, id),
      plan: (plan) => calls([...plan.workflows, ...roleEntries(plan), ...userSides(plan)], id),
    },
  ]),
)

/** Возможность — вид проверки шага. */
const checkOf = (kind: CheckBranch["kind"]): Requirement => ({
  step: ({ checks }) => checks?.flatMap(branchesOf).some((check) => check.kind === kind) === true,
})

const shapesOf = (step: PlanStep): readonly string[] =>
  pauseShapesOf(step).flatMap(([, shape]) => (shape === undefined ? [] : [shape.kind]))

const limitsOf = (plan: LoadPlan) => plan.stopConditions?.conditions.flatMap(metricLimits) ?? []
/** Какой возможности нужен предел: время ответа, штуки и частота, длительность итерации или прочие метрики. */
const limitKind = ({ metric, stat }: ReturnType<typeof limitsOf>[number]): string =>
  metric === "iteration"
    ? "slo.iteration-duration"
    : metric === "latency"
      ? "slo.percentile-bounds"
      : ["errors", "requests", "iterations"].includes(metric) && stat !== "share"
        ? "slo.count-bounds"
        : "slo.any-metric"

export const REQUIREMENTS: Readonly<Record<string, Requirement>> = {
  /** Values that are not a string or a number, or rows with different columns. */
  "auth.basic": { step: (step) => step.http?.auth?.type === "basic" },
  "auth.digest": { step: (step) => step.http?.auth?.type === "digest" },
  "auth.jwt": { step: (step) => step.http?.auth?.type === "jwt" },
  "data.fake": planInputs(({ kind }) => kind === "fake"),
  "auth.oauth2-code": planInputs(({ kind }) => kind === "pkce"),
  "auth.totp": planInputs(({ kind }) => kind === "totp"),
  "slo.for-each": { plan: (plan) => plan.stopConditions?.conditions.some((c) => c.each !== undefined) === true },
  "slo.severity": { plan: (plan) => plan.stopConditions?.conditions.some((c) => c.severity !== undefined) === true },
  "slo.time-share": { plan: (plan) => plan.stopConditions?.conditions.some((c) => c.timeShare !== undefined) === true },
  "slo.stop-delay": {
    plan: ({ stopConditions: stop }) => stop?.delaySeconds !== undefined || stop?.minSamples !== undefined,
  },
  "data.iteration-number": {
    plan: (plan) =>
      [...plan.workflows, ...roleEntries(plan)].some((entry) => entry !== undefined && readsUser(entry.program)),
  },
  "metrics.groups": { node: ({ controls }) => controls.group !== undefined },
  "data.user-state": {
    step: ({ effects, ...step }) => effects?.some((effect) => effect.do === "user") === true || readsState(step),
    plan: ({ workflows }) => workflows.some((entry) => entry.user !== undefined || readsState(entry.program)),
  },
  "metrics.exclude-warmup": {
    plan: (plan) => plan.workflows.some(({ phases }) => phases.some(({ measure }) => measure === false)),
  },
  "load-model.profile-shapes": {
    plan: (plan) => plan.workflows.some(({ phases }) => phases.some(({ shape }) => shape !== undefined)),
  },
  "load-model.closed-stages": {
    plan: (plan) => plan.workflows.some(({ arrivals }) => arrivals.kind === "closed" && arrivals.stages !== undefined),
  },
  "load-model.independent-schedules": { plan: hasOwnSchedules },
  "load-model.iteration-budget": {
    plan: (plan) =>
      plan.workflows.some(({ arrivals }) => arrivals.kind !== "once" && arrivals.iterations !== undefined),
  },
  "load-model.count-over-window": {
    plan: (plan) => plan.workflows.some(({ phases }) => phases.some(({ count }) => count !== undefined)),
  },
  "load-model.burst": {
    plan: (plan) => plan.workflows.some(({ phases }) => phases.some(({ burst }) => burst !== undefined)),
  },
  "load-model.step-jump": {
    plan: (plan) =>
      plan.workflows.some(({ phases }) => {
        const last = phases.at(-1)!
        return last.startRateMilli + last.rateMilli === 0 && last.measure === false
      }),
  },
  "http.multipart-files": {
    step: (_, operation) =>
      operation?.body?.kind === "multipart" && operation.body.value.some((part) => "file" in part),
  },
  "http.redirect-safety": { plan: (plan) => plan.allowHosts !== undefined },
  "http.redirects": { step: (step) => step.http?.redirects !== undefined },
  "http.stale-retry": { plan: (plan) => plan.pool?.staleRetry === "off" },
  "tls-net.dns-spread": { plan: (plan) => plan.dns?.select !== undefined },
  ...functionRequirements,
  "check.body-hash": {
    step: (step) =>
      step.checks?.flatMap(branchesOf).some((check) => check.kind === "hash") === true ||
      /\$response\.body\.(?:sha256|sha1|md5)\b/u.test(JSON.stringify(step)),
  },
  "check.body-size": checkOf("body_size"),
  "check.bytes": checkOf("bytes"),
  "check.xml": checkOf("xml"),
  "check.cdn-hit": checkOf("cache"),
  "check.conditional": { step: ({ checks }) => checks?.some(({ when }) => when !== undefined) === true },
  "check.content-type": checkOf("content_type"),
  "check.dynamic-expected": {
    step: ({ checks }) =>
      checks?.flatMap(branchesOf).some((check) => "expected" in check && isCheckExpression(check.expected)) === true,
  },
  "check.named-results": { step: ({ checks }) => checks !== undefined },
  "check.json-schema": checkOf("json_schema"),
  "check.negate-any": {
    step: ({ checks }) => checks?.some((check) => "any" in check || check.not === true) === true,
  },
  "check.soft": { step: ({ checks }) => checks?.some(({ severity }) => severity === "warn") === true },
  "check.regex": checkOf("text_matches"),
  "check.response-time": checkOf("duration"),
  "debug.failed-samples": { step: ({ capture }) => capture !== undefined },
  "debug.single-user": { plan: (plan) => plan.debug !== undefined },
  // Флаги движка (`--log-level`): план их не просит.
  "debug.log-options": {},
  "debug.step-message": { step: ({ log }) => log !== undefined },
  "debug.variables": {},
  "debug.redaction": { plan: (plan) => plan.redact !== undefined },
  "extract.body-value": inValues((value) => mentions(value, BODY_VALUE)),
  "extract.cookie": inValues(readsCookie),
  "extract.default": { step: ({ outputs }) => Object.values(outputs).some(isOptionalOutput) },
  "extract.match-selection": inValues((value) => anywhere(value, picks)),
  "extract.regex": inValues((value) => anywhere(value, isRegexSelector)),
  "extract.transform": inValues((value) => anywhere(value, (object) => transforms(object).length > 0)),
  "extract.url-parts": inValues((value) => anywhere(value, takesUrlPart)),
  "extract.sources": inValues((value) => mentions(value, WHOLE_RESPONSE) || anywhere(value, readsOther)),
  "flow.background-steps": { node: ({ kind }) => kind === "background" || kind === "stop-background" },
  "flow.block": { node: (node) => node.kind === "block" },
  "flow.during": { node: ({ controls }) => controls.repetition.kind === "during" },
  "flow.last-outcome": {
    node: (node) =>
      /\$(?:steps\.[A-Za-z0-9_-]+\.(?:outcome|ok)|iteration\.failed)(?![A-Za-z0-9_.-])/u.test(JSON.stringify(node)),
  },
  "flow.loop-control": {
    node: ({ controls }) =>
      [...controls.onSuccess, ...controls.onFailure].some(({ kind }) => kind === "break" || kind === "continue"),
  },
  "flow.rendezvous": { node: ({ kind }) => kind === "gather" },
  "flow.on-error": { node: ({ controls }) => (controls.onError ?? "end") !== "end" },
  "flow.pause-distributions": {
    step: (step) => shapesOf(step).some((kind) => kind !== "value"),
    node: (node) =>
      node.kind === "wait" &&
      node.simulate === undefined &&
      node.pause !== undefined &&
      node.pause.shape?.kind !== "value",
    plan: (plan) =>
      plan.workflows.some(({ arrivals }) => arrivals.kind === "closed" && arrivals.thinkShape !== undefined),
  },
  "flow.pause-from-value": {
    step: (step) => shapesOf(step).includes("value"),
    node: (node) => node.kind === "wait" && node.pause?.shape?.kind === "value",
  },
  "flow.foreach-parallel": {
    node: ({ controls: { repetition } }) =>
      repetition.kind === "foreach" &&
      [repetition.concurrency, repetition.offset, repetition.end, repetition.onItemError, repetition.indexInput].some(
        (value) => value !== undefined,
      ),
  },
  "flow.random-branch": { node: (node) => node.kind === "choose" },
  "flow.repeat": { node: ({ controls }) => controls.repetition.kind === "times" },
  "flow.stop-run": {
    node: ({ controls }) => [...controls.onSuccess, ...controls.onFailure].some(({ kind }) => kind === "stop"),
  },
  "flow.when": { node: ({ controls }) => controls.when !== undefined },
  "load-model.pause-factor": { plan: (plan) => plan.pauseFactor !== undefined },
  "output.raw-samples": { plan: ({ samples }) => samples !== undefined },
  "output.raw-files": { plan: ({ samples }) => samples?.maxBytes !== undefined || samples?.split !== undefined },
  "output.raw-selection": {
    plan: ({ samples }) => samples?.only !== undefined || samples?.steps !== undefined || samples?.fields !== undefined,
  },
  "report.summary-detail-file": { plan: ({ detail }) => detail === true },
  "report.error-text": { step: ({ errorText, errorValues }) => errorText !== undefined || errorValues !== undefined },
  "robustness.block-retry": { node: ({ controls }) => controls.blockRetry !== undefined },
  "rpc.graphql-apq": { step: (_, operation) => operation?.graphql?.persisted !== undefined },
  "rpc.graphql-errors": { step: (_, operation) => operation?.graphql !== undefined },
  "rpc.graphql-get": { step: (_, operation) => operation?.graphql !== undefined && operation.method === "GET" },
  "rpc.graphql-request": { step: (_, operation) => operation?.graphql !== undefined },
  "rpc.aws-lambda": { step: (_, operation) => operation?.cloud === "lambda" },
  "messaging.cloud-queues": {
    step: (_, operation) => operation?.cloud !== undefined && operation.cloud !== "lambda" && operation.cloud !== "s3",
  },
  "other-protocol.mcp-http": { step: ({ mcp }) => mcp !== undefined },
  "other-protocol.s3": { step: (_, operation) => operation?.cloud === "s3" },
  "other-protocol.s3-multipart": { step: (_, operation) => operation?.cloud === "s3" && operation.method === "POST" },
  "rpc.soap": { step: (_, operation) => operation?.soap !== undefined },
  "rpc.proto-schemas": { plan: ({ protobuf }) => protobuf !== undefined },
  "rpc.protobuf-http": { step: ({ protobuf }) => protobuf !== undefined },
  "websocket.background-session": {
    step: ({ session, stream }) => session !== undefined && session.op !== "close" && stream === undefined,
  },
  "websocket.lookback": { step: ({ session }) => session?.lookback !== undefined },
  "websocket.protobuf": {
    step: ({ websocket }) => websocket?.codec !== undefined && "schema" in websocket.codec.protobuf,
  },
  "websocket.send-backpressure": { step: ({ websocket }) => websocket?.sendQueueBytes !== undefined },
  "flow.while": { node: ({ controls }) => controls.repetition.kind === "while" },
  "robustness.timeouts": { step: (step) => step.http?.timeouts !== undefined },
  "cli.params": { plan: ({ variables }) => variables !== undefined },
  "data.json-rows": {
    plan: ({ data }) =>
      Object.values(data ?? {}).some((rows) => {
        const width = Object.keys(rows[0] ?? {}).length
        return rows.some((row) => {
          const cells = Object.values(row)
          return cells.length !== width || cells.some((cell) => typeof cell !== "string" && typeof cell !== "number")
        })
      }),
  },
  "rpc.grpc-health": { plan: ({ ready }) => ready !== undefined },
  "scripting.helper-step": { plan: ({ helpers }) => helpers !== undefined },
  "scripting.response-transform": { step: ({ decode }) => decode !== undefined },
  "data.capture-file": { plan: ({ captures }) => captures !== undefined },
  "messaging.correlation": { plan: ({ deliveries }) => deliveries !== undefined },
  "data.queue": { plan: ({ stores = {} }) => Object.values(stores).some(({ kind }) => kind === "queue") },
  "data.store": { plan: ({ stores = {} }) => Object.values(stores).some(({ kind }) => kind === "map") },
  "data.rows-batch": rowInputs((row) => row.count !== undefined || row.all !== undefined || row.groupBy !== undefined),
  "data.rows-per-user": rowInputs((row) => row.scope !== undefined || row.block !== undefined),
  "data.rows-unique": rowInputs((row) => ["once", "shuffle"].includes(row.order) || row.onExhausted !== undefined),
  "metrics.detail-control": { step: ({ measure }) => measure !== undefined },
  "http.accept-encoding": { step: (step) => step.http?.compression !== undefined },
  "http.decompress-br-zstd": {
    step: (step) => step.http?.compression?.accept.some((name) => name === "br" || name === "zstd") === true,
  },
  "http.decompress-gzip": {
    step: (step) => step.http?.compression?.accept.some((name) => name === "gzip" || name === "deflate") === true,
  },
  "http.body-any-method": {
    step: (_, operation) =>
      operation?.body !== undefined &&
      operation.websocket !== true &&
      operation.protocol === undefined &&
      !["POST", "PUT", "PATCH", "DELETE"].includes(operation.method),
  },
  "http.dynamic-url": { step: (step) => step.http?.url !== undefined },
  "http.methods": {
    step: (_, operation) =>
      operation !== undefined && operation.protocol === undefined && !COMMON_METHODS.includes(operation.method),
  },
  "http.query-params": {
    step: ({ parameters }) =>
      parameters.some(
        ({ value, style, explode, optional, allowReserved }) =>
          Array.isArray(value) || [style, explode, optional, allowReserved].some((field) => field !== undefined),
      ),
  },
  "auth.oauth2-token": { step: (step) => step.http?.auth?.type === "oauth2" },
  "flow.user-setup": {
    plan: ({ workflows }) =>
      workflows.some(({ userSetup, userTeardown }) => userSetup !== undefined || userTeardown !== undefined),
  },
  // Прыжок умеют оба движка; окно без стартов в конце расписания выдерживает только новый.
  "load-model.rate-in-requests": { plan: ({ requestRateMilli }) => requestRateMilli !== undefined },
  "load-model.target-balancing": { plan: ({ targetPools }) => targetPools !== undefined },
  "load-model.request-rate-cap": { plan: ({ requestCaps }) => requestCaps !== undefined },
  "load-model.seed": { plan: (plan) => plan.seed !== undefined },
  "http.host-header": { step: (step) => step.http?.host !== undefined },
  "robustness.dns-warmup": { plan: (plan) => plan.dns?.warmup !== undefined },
  "tls-net.bandwidth-limit": { step: ({ http }) => http?.network !== undefined },
  "tls-net.dns-cache": { plan: (plan) => plan.dns?.ttlMs !== undefined },
  "tls-net.host-aliases": { plan: (plan) => plan.hosts !== undefined },
  "tls-net.ip-family": { plan: (plan) => plan.dns?.family !== undefined },
  "rpc.grpc-channels": {
    plan: (plan) =>
      [plan.pool, ...Object.values(plan.targetOptions ?? {}).map(({ pool }) => pool)].some(
        (pool) => pool?.channels !== undefined,
      ),
  },
  "http.pool-limits": {
    plan: (plan) =>
      Object.keys(plan.pool ?? {}).some((key) => key in poolFields) ||
      Object.values(plan.targetOptions ?? {}).some(({ pool }) => pool !== undefined),
  },
  "http.per-host-limit": { plan: (plan) => plan.workflows.some(({ sockets }) => sockets?.maxPerHost !== undefined) },
  "http.version-select": {
    plan: (plan) => Object.values(plan.targetOptions ?? {}).some(({ httpVersion }) => httpVersion !== undefined),
  },
  "http.h2c": {
    plan: (plan) =>
      Object.entries(plan.targetOptions ?? {}).some(
        ([name, { httpVersion }]) =>
          httpVersion === "2" && targetEntries(plan).some(([id, url]) => id === name && url.startsWith("http://")),
      ),
  },
  "tls-net.sni": {
    plan: (plan) => Object.values(plan.targetOptions ?? {}).some(({ tls }) => tls?.serverName !== undefined),
  },
  // Спрашивает сервис, когда делит закрытую модель между машинами: плану это не видно.
  "distributed.closed-many": {},
  // Доля плана вместо доли пачки: по ней сервис решает, делить ли прогон на машины одного региона.
  "distributed.split": {},
  [ARMED_START]: { plan: (plan) => plan.start !== undefined },
  "distributed.continue-without-part": { plan: (plan) => plan.onPartLost !== undefined },
  "check.jmespath": {
    plan: (plan) => anywhere(plan.workflows, (object) => object["kind"] === "jmespath" && "condition" in object),
  },
  "extract.jmespath": inValues((value) =>
    anywhere(value, (object) => isJsonSelector(object) && object.type === "jmespath"),
  ),
  "extract.css": inValues((value) => anywhere(value, isCssSelector)),
  "extract.css-relations": inValues((value) =>
    anywhere(value, (object) => isCssSelector(object) && /[>+~]|:[a-z]/iu.test(String(object["selector"]))),
  ),
  "extract.regex-groups": inValues((value) =>
    anywhere(value, (object) => isRegexSelector(object) && ("groups" in object || "template" in object)),
  ),
  "extract.final-url": inValues((value) => mentions(value, FINAL_URL)),
  "extract.xpath": inValues((value) => anywhere(value, isTreeXPath)),
  "load-model.busy-policy": {
    plan: (plan) => plan.workflows.some(({ arrivals }) => arrivals.kind === "open" && arrivals.onBusy !== undefined),
  },
  "load-model.graceful-stop": {
    plan: (plan) => plan.workflows.some(({ hardDrainSeconds }) => hardDrainSeconds !== undefined),
  },
  "load-model.pacing": {
    node: ({ controls }) => controls.paceMaxMs !== undefined,
    plan: (plan) =>
      plan.workflows.some(({ arrivals }) => arrivals.kind === "closed" && arrivals.paceMaxMs !== undefined),
  },
  "cli.environments": { plan: ({ environment }) => environment !== undefined },
  "metrics.server-timing": { step: ({ serverTiming }) => serverTiming === true },
  "check.grpc": { step: ({ grpc, ...step }) => grpc !== undefined && JSON.stringify(step).includes("$response.grpc.") },
  "rpc.grpc-deadline": { step: ({ grpc }) => grpc !== undefined },
  "rpc.grpc-limits": {
    step: ({ grpc }) =>
      grpc?.maxReceiveBytes !== undefined || grpc?.maxSendBytes !== undefined || grpc?.compression !== undefined,
  },
  "rpc.grpc-metadata": {
    step: ({ grpc, ...step }) =>
      grpc !== undefined &&
      (grpc.authority !== undefined ||
        step.parameters.some(({ in: place }) => place === "header") ||
        JSON.stringify(step).includes("$response.trailer.")),
  },
  "rpc.grpc-raw-codec": { step: ({ grpc }) => grpc?.codec !== undefined },
  "rpc.grpc-status": { step: ({ grpc }) => grpc !== undefined },
  "rpc.grpc-unary": { step: ({ grpc }) => grpc?.kind === "unary" },
  "http.body-binary": { step: (_, operation) => operation?.body?.kind === "binary" },
  "http.multipart-part-options": {
    step: (step, operation) =>
      step.http?.parts !== undefined ||
      (operation?.body?.kind === "multipart" &&
        !Object.values(operation.headers ?? {}).some((value) => value.toLowerCase() === "multipart/form-data")),
  },
  "data.set": { node: (node) => node.kind === "set" || ("set" in node && node.set !== undefined) },
  "data.replace-structure": {
    step: ({ replacements }) =>
      replacements.some(
        ({ value, mode }) =>
          mode !== undefined || (Predicate.isObjectOrArray(value) && !isJsonSelector(value) && !hasBodyNode(value)),
      ),
  },
  "data.literal-escape": inValues(escapes),
  "data.output-size": {
    plan: ({ workflows, setup, teardown }) =>
      [...workflows, setup, teardown].some((entry) => entry?.program.outputLimits !== undefined),
  },
  "data.context": {
    plan: ({ workflows, setup, teardown }) =>
      [...workflows, setup, teardown].some((entry) => entry !== undefined && readsRun(entry.program)),
  },
  "data.counter": planInputs(({ kind }) => kind === "counter"),
  "data.random-decimal": planInputs(
    (input) => input.kind === "random" && (input.digits !== undefined || input.as !== undefined),
  ),
  "data.random-string": planInputs(({ kind }) => kind === "string" || kind === "bytes"),
  "data.choice": planInputs(({ kind }) => kind === "choice"),
  "http.connection-per-request": {
    plan: (plan) => plan.workflows.some(({ connections }) => connections === "per-request"),
  },
  "tls-net.socket-options": { plan: (plan) => plan.workflows.some(({ sockets }) => sockets?.close !== undefined) },
  "tls-net.proxy-protocol": {
    plan: (plan) => plan.workflows.some(({ sockets }) => sockets?.proxyProtocol !== undefined),
  },
  "tls-net.mtls-per-user": {
    plan: (plan) => plan.workflows.some(({ sockets }) => sockets?.clientCertificate !== undefined),
  },
  "tls-net.tls-versions": {
    plan: ({ tls }) => tls?.min !== undefined || tls?.max !== undefined || tls?.ciphers !== undefined,
  },
  "tls-net.key-groups": { plan: ({ tls }) => tls?.groups !== undefined },
  "tls-net.session-resumption": { plan: ({ tls }) => tls?.resume === true },
  // Сводка несёт сертификаты сама, ключи пишет флаг локального запуска.
  "tls-net.certificate-info": {},
  "debug.tls-keylog": {},
  // Флаг локального запуска: в плане его не видно, незнакомый флаг движок отклоняет сам.
  "tls-net.source-addresses": {},
  /** Свойство машины, не сценария: флаг движка `--response-memory`. */
  "robustness.response-memory": {},
  "flow.at-most-every": { node: ({ controls }) => controls.every !== undefined },
  "flow.limited-times": { node: ({ controls }) => controls.limit !== undefined },
  "flow.round-robin": { node: (node) => node.kind === "choose" && node.pick === "cycle" },
  "flow.shuffle": { node: ({ controls }) => controls.shuffle === true },
  "flow.dummy": { node: (node) => node.kind === "wait" && node.simulate !== undefined },
  "flow.group-outcome": {
    node: ({ controls }) => controls.successWhen !== undefined || controls.failWhen !== undefined,
  },
  "flow.scenario-setup": { plan: ({ setups, teardowns }) => setups !== undefined || teardowns !== undefined },
  "flow.setup-options": {
    plan: ({ setups = [], teardowns = [] }) =>
      [...setups, ...teardowns].some(
        ({ required, timeoutSeconds, for: serves }) => !required || timeoutSeconds !== 60 || serves !== undefined,
      ),
  },
  "data.fuzz-strings": planInputs(({ kind }) => kind === "naughty"),
  "data.skewed-choice": planInputs(
    (input) =>
      ((input.kind === "row" || input.kind === "pick") && (input.skew !== undefined || input.weight !== undefined)) ||
      (input.kind === "random" && (input.distribution ?? "uniform") !== "uniform"),
  ),
  "http.cookie-jar-control": {
    step: ({ http }) => http?.cookies !== undefined,
    plan: ({ workflows }) => workflows.some(({ cookies }) => cookies !== undefined),
  },
  "http.response-charset": { step: ({ http }) => http?.charset !== undefined },
  "http.body-compression": { step: ({ http }) => http?.requestCompression !== undefined },
  "http.body-template": { step: ({ replacements }) => replacements.some(({ value }) => hasBodyNode(value)) },
  "metrics.cardinality": { plan: ({ labels }) => labels !== undefined },
  "metrics.custom": { plan: ({ metrics }) => metrics !== undefined },
  "metrics.labels": { plan: ({ labels }) => labels !== undefined },
  "metrics.metadata": { step: ({ metadata }) => metadata !== undefined },
  "output.multiple": { plan: ({ telemetryMore }) => telemetryMore !== undefined },
  "output.otlp-attributes": {
    plan: (plan) =>
      receiversOf(plan).some((t) =>
        [t.serviceName, t.attributes, t.metricPrefix, t.tags].some((value) => value !== undefined),
      ),
  },
  "output.otlp-cumulative": { plan: (plan) => receiversOf(plan).some(({ otlp }) => otlp.temporality === "cumulative") },
  "output.otlp-filter": {
    plan: (plan) => receiversOf(plan).some((t) => t.metrics !== undefined || t.traces.enabled !== undefined),
  },
  "output.otlp-interval": { plan: (plan) => receiversOf(plan).some(({ otlp }) => otlp.intervalSeconds !== undefined) },
  "output.otlp-tls": {
    plan: (plan) => receiversOf(plan).some(({ otlp }) => (otlp.tls ?? otlp.allowPrivateAddress) !== undefined),
  },
  "output.run-events": { plan: (plan) => receiversOf(plan).some(({ events }) => events !== undefined) },
  "output.trace-thresholds": { plan: (plan) => receiversOf(plan).some((t) => t.traces.slowerThanMs !== undefined) },
  // Приёмник проверяется у любого плана с экспортом: старый движок просто не проверит.
  "output.receiver-check": {},
  "tls-net.custom-ca": {
    plan: (plan) => Object.values(plan.targetOptions ?? {}).some(({ tls }) => tls?.ca !== undefined),
  },
  "tls-net.mtls": {
    plan: (plan) => Object.values(plan.targetOptions ?? {}).some(({ tls }) => tls?.client !== undefined),
  },
  "extract.html-form": {
    step: ({ http, outputs }) =>
      http?.form !== undefined ||
      http?.follow !== undefined ||
      Object.values(outputs).some(
        (output) => typeof output !== "string" && ["form", "links"].includes(String(output.type)),
      ),
  },
  "extract.link-follow": {
    step: ({ http }) => (http?.follow?.path ?? http?.follow?.exclude) !== undefined,
  },
  "cli.preview-features": { plan: ({ preview }) => preview !== undefined },
  "check.slo": { plan: (plan) => plan.stopConditions?.conditions.some((c) => checkLimits(c).length > 0) === true },
  "tls-net.connection-facts": inValues((value) => mentions(value, CONNECTION_FACT)),
  // Причина отказа сертификату: код `incomplete_chain` в `failures[].transport[].certificate`.
  "tls-net.incomplete-chain": {},
  "auth.secret-table": { plan: ({ secretData }) => Object.keys(secretData ?? {}).length > 0 },
  "http.h2-tuning": { plan: (plan) => plan.pool?.http2 !== undefined },
  // Движок помнит версию цели сам, план об этом молчит.
  "http.h2-learned": {},
  "robustness.export-failure": { plan: (plan) => receiversOf(plan).some(({ required }) => required !== undefined) },
  "robustness.overload-stop": { plan: (plan) => plan.overload !== undefined },
  // Записи журнала: их даёт уже `debug`.
  "debug.run-trace": { plan: ({ trace }) => trace !== undefined },
  "debug.server-trace-link": { step: ({ http }) => http?.trace !== undefined },
  "extract.boundary": inValues((value) => anywhere(value, isBetweenSelector)),
  "messaging.mqtt-connect": { step: ({ wire }) => wire?.kind === "mqtt" && wire["action"] === "connect" },
  "messaging.mqtt-will": {
    step: ({ wire }) => wire?.kind === "mqtt" && (wire["action"] === "abort" || wire["willQos"] !== undefined),
  },
  "messaging.mqtt-publish": { step: ({ wire }) => wire?.kind === "mqtt" && wire["action"] === "publish" },
  "messaging.mqtt-subscribe": { step: ({ wire }) => wire?.kind === "mqtt" && wire["action"] === "subscribe" },
  "check.mqtt": {
    step: ({ wire }) => wire?.kind === "mqtt" && (wire["action"] === "expect" || wire["action"] === "await"),
  },
  "messaging.mqtt-v5": { step: ({ wire }) => wire?.kind === "mqtt" && wire["version"] === 5 },
  "messaging.mqtt-ws": {
    plan: ({ endpoints }) =>
      Object.values(endpoints ?? {}).some((one) => one.protocol === "mqtt" && one["ws"] === true),
  },
  "database.sql-query": { step: ({ wire }) => wire?.kind === "sql" && wire["action"] === "query" },
  "database.sql-params": {
    step: ({ wire }, operation) => {
      const body =
        operation?.body?.kind === "json" ? (operation.body.value as { params?: readonly unknown[] }) : undefined
      return wire?.kind === "sql" && (body?.params?.length ?? 0) > 0
    },
  },
  "database.sql-results": {
    step: ({ wire }) => wire?.kind === "sql" && (wire["maxRows"] !== undefined || wire["fetch"] !== undefined),
  },
  "check.sql": {
    step: ({ wire }, operation) =>
      wire?.kind === "sql" &&
      operation?.body?.kind === "json" &&
      (operation.body.value as { expect?: unknown }).expect !== undefined,
  },
  "database.sql-timeouts": {
    step: ({ wire }) => wire?.kind === "sql" && wire["readMs"] !== undefined,
    plan: ({ endpoints }) =>
      Object.values(endpoints ?? {}).some((one) => one.protocol === "sql" && one["readMs"] !== undefined),
  },
  "database.sql-pool": {
    plan: ({ endpoints }) => Object.values(endpoints ?? {}).some((one) => one.protocol === "sql"),
  },
  "database.sql-hooks": {
    plan: ({ endpoints }) =>
      Object.values(endpoints ?? {}).some(
        (one) => one.protocol === "sql" && (one["pool"] as { init?: unknown } | undefined)?.init !== undefined,
      ),
  },
  "database.sql-transactions": { step: ({ wire }) => wire?.kind === "sql" && wire["action"] === "begin" },
  "database.redis": { step: ({ wire }) => wire?.kind === "redis" },
  "other-protocol.tcp": { step: ({ wire }) => wire?.kind === "socket" },
  "other-protocol.udp": { step: ({ wire }) => wire?.kind === "udp" },
  "metrics.grpc": { step: ({ grpc }) => grpc !== undefined && grpc.kind !== "unary" },
  "rpc.grpc-client-bidi-stream": { step: ({ grpc }) => grpc?.kind === "client" || grpc?.kind === "bidi" },
  "rpc.grpc-server-stream": { step: ({ grpc }) => grpc?.kind === "server" },
  "load-model.sequential-scenarios": { plan: isChained },
  "data.external-files": { plan: ({ dataFiles }) => dataFiles !== undefined },
  "slo.any-metric": { plan: (plan) => limitsOf(plan).some((limit) => limitKind(limit) === "slo.any-metric") },
  "slo.count-bounds": { plan: (plan) => limitsOf(plan).some((limit) => limitKind(limit) === "slo.count-bounds") },
  "slo.iteration-duration": { plan: (plan) => limitsOf(plan).some(({ metric }) => metric === "iteration") },
  "slo.percentile-bounds": {
    plan: (plan) => limitsOf(plan).some((limit) => limitKind(limit) === "slo.percentile-bounds"),
  },
  // Условие только с `workflows` требования не несёт: прежний движок им останавливает прогон.
  "slo.scope": { plan: (plan) => plan.stopConditions?.conditions.some((c) => c.group !== undefined) === true },
  "slo.tag-filter": { plan: (plan) => plan.stopConditions?.conditions.some((c) => c.labels !== undefined) === true },
  // Просят не планом, а командой: сервис смотрит на неё сам (`shared/live-control.ts`).
  "load-model.live-control": {},
  "messaging.kafka-consume": { step: ({ wire }) => wire?.kind === "kafka" && wire["action"] === "expect" },
  "check.kafka": { step: ({ wire }) => wire?.kind === "kafka" && wire["action"] === "expect" },
  "messaging.kafka-produce": { step: ({ wire }) => wire?.kind === "kafka" && wire["action"] === "produce" },
  "http.conditional-requests": { plan: ({ workflows }) => workflows.some(({ cache }) => cache === "conditional") },
  "http.browser-headers": { plan: ({ workflows }) => workflows.some(({ browser }) => browser?.headers === true) },
  "http.cors-preflight": { plan: ({ workflows }) => workflows.some(({ browser }) => browser?.cors !== undefined) },
  "http.browser-cache": { plan: ({ workflows }) => workflows.some(({ cache }) => cache === "browser") },
  "http.client-abort": { step: ({ http }) => http?.abort !== undefined },
  "http.expect-continue": { step: ({ http }) => http?.expectContinue !== undefined },
  "http.embedded-resources": { step: ({ http }) => http?.resources !== undefined },
  "tls-net.dns-servers": { plan: (plan) => plan.dns?.servers !== undefined },
  "websocket.binary": {
    step: ({ websocket }) =>
      [websocket?.messages, websocket?.onConnected].some(
        (list) => list?.some((message) => "sendBytes" in message) === true,
      ) || hasBytesConditions(websocket),
  },
  "websocket.script-control": {
    step: ({ websocket, grpc }) =>
      [websocket?.messages, grpc?.messages].some(
        (list) =>
          list?.some((message) => "repeatStart" in message || "holdMaxMs" in message || "value" in message) === true,
      ),
  },
  "websocket.compression": { step: ({ websocket }) => websocket?.compression !== undefined },
  "websocket.reconnect": {
    step: ({ websocket }) => websocket?.reconnect !== undefined || websocket?.onConnected !== undefined,
  },
  "websocket.ping-rtt": { step: ({ websocket }) => websocket?.ping !== undefined },
  "websocket.close-code": { step: ({ websocket }) => websocket?.close !== undefined },
  "websocket.capture-outputs": {
    step: ({ websocket, grpc, outputs }) =>
      (websocket !== undefined && Object.keys(outputs).length > 0) ||
      [websocket, grpc].some((one) => one?.capture?.some(({ on }) => on !== undefined) === true),
  },
  "websocket.rich-conditions": {
    step: ({ websocket, grpc, streamConfig }) =>
      [websocket, grpc, streamConfig].some(hasRichConditions) ||
      [websocket?.messages, grpc?.messages].some((list) => list?.some((message) => "severity" in message) === true),
  },
  "auth.aws-sigv4": { step: (step) => step.http?.auth?.type === "aws-sigv4" },
  "auth.request-signing": { step: (step) => step.http?.sign !== undefined },
  "tls-net.http-proxy": { plan: (plan) => plan.proxies !== undefined },
  "tls-net.proxy-auth": { plan: (plan) => plan.proxies?.some(({ auth }) => auth !== undefined) === true },
  "tls-net.socks-proxy": {
    plan: (plan) => plan.proxies?.some(({ urls = [] }) => urls.some((url) => /^socks/iu.test(url))) === true,
  },
  "tls-net.proxy-rotation": {
    plan: (plan) => plan.proxies?.some(({ url, urls = [] }) => url !== undefined || urls.length > 1) === true,
  },
  // Сессия идёт через прокси той же дорогой, что и запрос.
  "websocket.proxy": {
    plan: (plan) =>
      plan.proxies !== undefined && stepsOf(plan.workflows).some(({ websocket }) => websocket !== undefined),
  },
  "distributed.part-identity": { plan: (plan) => receiversOf(plan).some((t) => t.partAttribute === true) },
  "output.aws-sigv4": { plan: (plan) => receiversOf(plan).some(({ otlp }) => otlp.auth !== undefined) },
  // Закрытие не знает, что закрывает: о виде сессии говорят её открытие и работа.
  "streaming.background-stream": { step: ({ session, stream }) => session !== undefined && stream !== undefined },
  // Команды без переподключения движок знал и раньше.
  "streaming.commands": {
    step: ({ streamConfig }) => streamConfig?.commands !== undefined && streamConfig.reconnect !== undefined,
  },
  "websocket.graphql-subscriptions": {
    step: ({ websocket }) =>
      websocket?.error !== undefined ||
      websocket?.strictSubprotocol !== undefined ||
      websocket?.messages?.some((message) => "collect" in message) === true,
  },
  "media.clips": {
    step: ({ voice }) => voice?.turns.some((turn) => turn.kind === "say" && turn.clip.startsWith("speech-")) === true,
    plan: (plan) =>
      Object.values(plan.files ?? {}).some((file) => file.contentType.toLowerCase() === "audio/wav") &&
      plan.workflows.some((flow) =>
        (flow.program.steps as readonly { voice?: unknown }[]).some((step) => step.voice !== undefined),
      ),
  },
  "streaming.llm-usage-detail": {
    step: ({ stream, streamConfig, ...step }) =>
      stream !== undefined &&
      (/"(?:cache_read|cache_write|reasoning)_per_mtok"|\/usage\/(?:cache|reasoning)/u.test(
        JSON.stringify(streamConfig ?? {}),
      ) ||
        /\$stream\.usage\.(?:cache|reasoning)/u.test(JSON.stringify(step))),
  },
  "streaming.socketio": { step: ({ websocket }) => websocket?.socketio !== undefined },
  "streaming.socketio-ack": {
    step: ({ websocket }) =>
      [websocket?.messages, websocket?.onConnected, websocket?.answers].some(
        (list) => list?.some((one) => "ack" in one) === true,
      ),
  },
}

export type Engine = Readonly<{ name: string; capabilities: ReadonlyArray<string> }>

export const ENGINES = {
  /** Движок облака: он — точка отсчёта, поэтому список пуст, а поле `requires` ему незнакомо. */
  go: { name: "The cloud engine", capabilities: [] },
  blood: { name: "The Blood engine", capabilities: bloodCapabilities },
} satisfies Record<string, Engine>
export type EngineId = keyof typeof ENGINES
/**
 * Возможности движка только для своих машин: брокеры, базы и сырые сокеты ходят по адресам, владение которыми сервис
 * не проверяет, а ключи TLS облачная машина записала бы на диск, который исчезнет вместе с ней.
 */
const LOCAL_ONLY = /^(?:messaging|database|other-protocol)\.|^check\.(?:mqtt|sql|kafka)$|^debug\.tls-keylog$/u
/** Движок таким, каким его даёт облако. */
export const cloudEngineOf = (engine: EngineId): Engine => {
  const { name, capabilities }: Engine = ENGINES[engine]
  return { name, capabilities: capabilities.filter((id) => !LOCAL_ONLY.test(id)) }
}
/** Какой движок исполняет облачный прогон: по нему судят допуск сервиса и `check`. */
export const CLOUD_ENGINE: EngineId = "go"
export const engineCan = (capability: string): boolean =>
  (ENGINES[CLOUD_ENGINE] as Engine).capabilities.includes(capability)

function nodesOf(plan: LoadPlan): readonly ProgramNode[] {
  return [...plan.workflows, ...roleEntries(plan), ...userSides(plan)].flatMap((entry) =>
    Object.values(entry?.program.program?.workflows ?? {}).flatMap(({ steps }) => allNodes<ProgramNode>(steps)),
  )
}

/** Шаги-запросы: и простой список, и узлы структурной программы. */
export function stepsOf(
  entries: ReadonlyArray<Pick<LoadPlan["workflows"][number], "program"> | undefined>,
): PlanStep[] {
  return entries.flatMap((entry) =>
    entry === undefined
      ? []
      : [
          ...entry.program.steps,
          ...Object.values(entry.program.program?.workflows ?? {}).flatMap(({ steps }) =>
            allNodes<ProgramNode>(steps).flatMap((node) => (node.kind === "request" ? [node.request] : [])),
          ),
        ],
  )
}

/** Возможности, которыми пользуется план, по алфавиту, и шаги, где они нужны (нет шагов — настройка всего плана). */
export function requirementsOf(plan: LoadPlan, table = REQUIREMENTS): ReadonlyMap<string, readonly string[]> {
  const steps = stepsOf([...plan.workflows, ...roleEntries(plan), ...userSides(plan)])
  const operations = new Map(plan.operations.map((operation) => [operation.id, operation]))
  const nodes = nodesOf(plan)
  const found = new Map<string, readonly string[]>()
  for (const id of Object.keys(table).sort()) {
    const rule = table[id]!
    const at = [
      ...steps
        .filter((step) => rule.step?.(step, operations.get(step.operationId)) === true)
        .map((step) => step.stepId as string),
      ...nodes.filter((node) => rule.node?.(node) === true).map((node) => nodeId(node) ?? ""),
    ]
    if (at.length > 0 || rule.plan?.(plan) === true) found.set(id, [...new Set(at)])
  }
  return found
}

/** Метки прогона — атрибуты его экспорта OTLP, если движок их знает. */
export function withRunTags(plan: LoadPlan, tags: readonly string[] = [], capabilities: readonly string[]): LoadPlan {
  if (plan.telemetry === undefined || tags.length === 0 || !capabilities.includes("output.otlp-attributes")) return plan
  const own = { tags: [...new Set(tags)] }
  return {
    ...plan,
    telemetry: { ...plan.telemetry, ...own },
    ...(plan.telemetryMore === undefined
      ? {}
      : { telemetryMore: plan.telemetryMore.map((one) => ({ ...one, ...own })) }),
  }
}

/** Чего движок не умеет из нужного плану: и названное в `requires`, и найденное в самом плане. */
export function capabilityRefusal(
  plan: LoadPlan,
  engine: Engine,
  table = REQUIREMENTS,
): Readonly<{ message: string; missing: readonly string[] }> | undefined {
  const used = requirementsOf(plan, table)
  const missing = [...new Set([...(plan.requires ?? []), ...used.keys()])]
    .filter((id) => !engine.capabilities.includes(id))
    .sort()
  if (missing.length === 0) return undefined
  const named = missing.map((id) => {
    const steps = used.get(id) ?? []
    return steps.length === 0 ? id : `${id} (${steps.length === 1 ? "step" : "steps"} ${steps.join(", ")})`
  })
  return { message: `${engine.name} does not support what this scenario uses: ${named.join(", ")}`, missing }
}
