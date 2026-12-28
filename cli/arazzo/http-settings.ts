// Настройки HTTP-клиента в `x-capacitylab-load`: как значения пишут в LOAD/ и во что они превращаются в плане.
import { browserCacheBytesOf } from "../../shared/engine-load.js"
import { BROWSER_CACHE_BYTES } from "../../shared/generator-size.js"
import type { LoadPlan } from "../../shared/load-plan.js"
import { Predicate, Schema } from "effect"
import {
  isStatusCriterion,
  statusCriterionHolds,
  type SuccessCriterion,
} from "../../shared/program/business-expressions.js"
import { COMMON_METHODS, httpMethodSchema } from "../../shared/program/operation.js"
import {
  DEFAULT_REDIRECTS,
  DEFAULT_STEP_TIMEOUT_MS,
  ENCODINGS,
  encodingsSchema,
  MAX_REDIRECTS,
  MAX_STEP_TIMEOUT_MS,
  MIN_PHASE_MS,
  PHASE_LIMITS_MS,
  PAGE_RESOURCES_ESTIMATE,
  type PhaseName,
  type QueryStyle,
  queryStyleFields,
  type StepHttp,
} from "../../shared/program/step-http.js"

/** Методы, которые знает `check`: на них он не предупреждает, а по ним узнаёт опечатку. */
const KNOWN_METHODS = [
  ...COMMON_METHODS,
  ...["OPTIONS", "TRACE", "QUERY", "PURGE", "BAN", "SEARCH", "REPORT", "PROPFIND", "PROPPATCH", "MKCOL"],
  ...["COPY", "MOVE", "LOCK", "UNLOCK", "LINK", "UNLINK", "NOTIFY", "SUBSCRIBE", "UNSUBSCRIBE", "MKCALENDAR", "ACL"],
]
/** Одна ли правка между именами: лишняя, пропущенная или другая буква, две соседние местами. */
function oneEditApart(a: string, b: string): boolean {
  let start = 0
  while (start < a.length && a[start] === b[start]) start++
  let end = 0
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++
  const left = a.slice(start, a.length - end)
  const right = b.slice(start, b.length - end)
  return (left.length <= 1 && right.length <= 1) || (left.length === 2 && left === [...right].reverse().join(""))
}
/** `method: PURGE` — метод, которого нет в OpenAPI. */
export const methodSchema = httpMethodSchema.check(
  Schema.makeFilter((method: string) => {
    const meant = KNOWN_METHODS.includes(method)
      ? undefined
      : KNOWN_METHODS.find((known) => oneEditApart(method, known))
    return meant === undefined || `unknown method ${method}: did you mean ${meant}?`
  }),
)

/** `query: {tag: {explode: false}}`: ключ — имя параметра шага с `in: query`. */
export const querySchema = Schema.Record(
  Schema.String,
  Schema.Struct(queryStyleFields).check(Schema.isMinProperties(1)),
).check(Schema.isMinProperties(1), Schema.isMaxProperties(50))
/** Настройки параметра без тех, что ничего не меняют. */
export function planQuery({ style = "form", explode, optional, allowReserved }: QueryStyle): QueryStyle {
  return {
    ...(style === "form" ? {} : { style }),
    ...(explode === undefined || explode === (style === "form") ? {} : { explode }),
    ...(optional === true ? { optional } : {}),
    ...(allowReserved === true ? { allowReserved } : {}),
  }
}

/** Предупреждения о методах и телах, которые цель или прокси перед ней могут не понять. */
export function methodWarnings(
  operations: ReadonlyArray<
    Readonly<{ id: string; method: string; body?: unknown; websocket?: boolean; graphql?: unknown }>
  >,
): string[] {
  const named = (chosen: typeof operations) => chosen.map(({ id, method }) => `${id} (${method})`).join(", ")
  const strange = operations.filter(({ method }) => !KNOWN_METHODS.includes(method))
  const loaded = operations.filter(
    ({ method, body, websocket, graphql }) =>
      ["GET", "OPTIONS"].includes(method) && body !== undefined && websocket !== true && graphql === undefined,
  )
  return [
    ...(strange.length === 0
      ? []
      : [`no standard names these methods, make sure they are not a typo: ${named(strange)}`]),
    ...(loaded.length === 0
      ? []
      : [
          `proxies and CDNs often drop the body of a GET or OPTIONS request, so the target may not see it: ${named(loaded)}`,
        ]),
  ]
}

const PACK_WARN_BYTES = 256 * 1024
/** Предупреждение о шагах, чьё тело с файлами движок сжимает заново для каждого запроса. */
export function packingWarning(
  steps: ReadonlyArray<
    Readonly<{ stepId: string; operationId: string; http?: StepHttp; replacements: readonly unknown[] }>
  >,
  operations: ReadonlyArray<Readonly<{ id: string; body?: Readonly<{ kind: string; value: unknown }> }>>,
  sizeOf: (file: string) => number,
): string | undefined {
  const costly = steps.filter(({ operationId, http, replacements }) => {
    const body = operations.find(({ id }) => id === operationId)?.body
    if (http?.requestCompression === undefined || (body?.kind === "binary" && replacements.length === 0)) return false
    const parts = Array.isArray(body?.value) ? body.value : [body?.value]
    const bytes = parts.reduce(
      (sum: number, part) =>
        sum + (Predicate.isObject(part) && "file" in part ? sizeOf(String((part as { file: unknown }).file)) : 0),
      0,
    )
    return bytes > PACK_WARN_BYTES
  })
  if (costly.length === 0) return undefined
  return `${costly.length === 1 ? "step" : "steps"} ${costly.map(({ stepId }) => stepId).join(", ")} compress more than 256 KiB again for every request: the runner's CPU may limit the load before the target does`
}

const UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000 }
export function durationMs(text: string): number | undefined {
  const match = /^(\d{1,9})(ms|s|m)$/u.exec(text)
  return match === null ? undefined : Number(match[1]) * UNIT_MS[match[2]!]!
}

/** Срок с единицей в пределах, мс. */
const within = (least: number, most: number, words: string) =>
  Schema.String.check(
    Schema.makeFilter((text: string) => {
      const ms = durationMs(text)
      return (ms !== undefined && ms >= least && ms <= most) || words
    }),
  )
const abortMoment = within(1, MAX_STEP_TIMEOUT_MS, "1ms…10m, written with ms, s or m, e.g. 800ms")
const SHARE = /^(\d{1,3}(?:\.\d{1,2})?)%$/u
const shareOf = (text: string) => Number(SHARE.exec(text)?.[1]) / 100
/** `abort: {after: 800ms, share: 10%}`; `after: {min: 200ms, max: 2s}` — случайный миг. */
export const abortSchema = Schema.Struct({
  after: Schema.Union([abortMoment, Schema.Struct({ min: abortMoment, max: abortMoment })]),
  share: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((text: string) => (shareOf(text) >= 0.01 && shareOf(text) <= 1) || "a share is 1%…100%"),
    ),
  ),
})
export const planAbort = ({ after, share }: typeof abortSchema.Type): StepHttp => ({
  abort: {
    minMs: durationMs(typeof after === "string" ? after : after.min)!,
    maxMs: durationMs(typeof after === "string" ? after : after.max)!,
    ...(share === undefined || shareOf(share) === 1 ? {} : { share: shareOf(share) }),
  },
})
/** Сколько тело ждёт согласия сервера, если срок не назван. */
const EXPECT_MS = 1000
/** `expectContinue: true` или `{after: 2s}`. */
export const expectSchema = Schema.Union([
  Schema.Literal(true),
  Schema.Struct({ after: within(0, 10_000, "0s…10s, written with ms or s") }),
])
export const planExpect = (written: typeof expectSchema.Type): StepHttp => ({
  expectContinue: { afterMs: written === true ? EXPECT_MS : durationMs(written.after)! },
})

/** Скорости и оборот линий, как их задаёт WebPageTest. */
const NETWORKS = {
  "3g": { downBps: 1_600_000, upBps: 750_000, rttMs: 150 },
  "4g": { downBps: 9_000_000, upBps: 4_000_000, rttMs: 60 },
  dsl: { downBps: 8_000_000, upBps: 1_000_000, rttMs: 30 },
} as const
const RATE = /^(\d{1,6}(?:\.\d{1,3})?)([kMG])bps$/u
const RATE_UNIT: Readonly<Record<string, number>> = { k: 1e3, M: 1e6, G: 1e9 }
const bpsOf = (text: string) => {
  const match = RATE.exec(text)
  return match === null ? Number.NaN : Math.round(Number(match[1]) * RATE_UNIT[match[2]!]!)
}
const rateText = Schema.String.check(
  Schema.makeFilter(
    (text: string) =>
      (bpsOf(text) >= 8_000 && bpsOf(text) <= 1e9) || "a speed is 8kbps…1Gbps in bits, e.g. 1.6Mbps or 750kbps",
  ),
)
const lineFields = { down: rateText, up: rateText, rtt: within(0, 2000, "0ms…2s, written with ms or s") }
const networkName = Schema.Literals(["3g", "4g", "dsl"])
const weight = Schema.Finite.check(Schema.isGreaterThan(0))
/** `network: 3g`, `{down, up, rtt}` или доли: `[{profile: 4g, weight: 70}, …]`. */
export const networkSchema = Schema.Union([
  networkName,
  Schema.Struct(lineFields),
  Schema.Array(
    Schema.Union([Schema.Struct({ profile: networkName, weight }), Schema.Struct({ ...lineFields, weight })]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
])
export function planNetwork(written: typeof networkSchema.Type): StepHttp {
  const shares =
    typeof written === "string"
      ? [{ profile: written, weight: 1 }]
      : "down" in written
        ? [{ ...written, weight: 1 }]
        : written
  return {
    network: shares.map((share) =>
      "profile" in share
        ? { name: share.profile, weight: share.weight, ...NETWORKS[share.profile] }
        : {
            name: `${share.down}/${share.up}/${share.rtt}`,
            weight: share.weight,
            downBps: bpsOf(share.down),
            upBps: bpsOf(share.up),
            rttMs: durationMs(share.rtt)!,
          },
    ),
  }
}
/** Оборот линии в задержку не входит, и порог SLO его не видит. */
export function networkWarning(
  steps: ReadonlyArray<Readonly<{ stepId: string; http?: StepHttp }>>,
): string | undefined {
  const slow = steps.filter(({ http }) => http?.network !== undefined).map(({ stepId }) => stepId)
  return slow.length === 0
    ? undefined
    : `${slow.join(", ")}: the latency and its SLO include the slow transfer but not the round trips of the network; \`network.delay_ms\` of the summary shows those. Lost packets are not simulated`
}

/** Обрыв позже срока шага не случится никогда; при доле в 100 % ответа не увидит ни один критерий. */
export function abortIssue(http: StepHttp | undefined, stepMs: number): string | undefined {
  if (http?.abort === undefined || http.abort.maxMs < stepMs) return undefined
  return `abort.after (${http.abort.maxMs} ms) is not shorter than the request of this step may take (${stepMs} ms): raise the step's \`timeout\` or lower \`abort.after\``
}
export function abortWarning(
  steps: ReadonlyArray<Readonly<{ stepId: string; http?: StepHttp; outputs: Readonly<Record<string, unknown>> }>>,
): string | undefined {
  const cut = steps.filter(({ http }) => http?.abort !== undefined)
  const never = cut.filter(({ http }) => (http?.abort?.share ?? 1) === 1).map(({ stepId }) => stepId)
  const unread = cut.filter(({ outputs }) => Object.keys(outputs).length > 0).map(({ stepId }) => stepId)
  const notes = [
    never.length === 0
      ? ""
      : `every request of ${never.join(", ")} still open at \`abort.after\` is broken off, and its criteria are not judged`,
    unread.length === 0
      ? ""
      : `a request that is broken off has no outputs: a later step that reads those of ${unread.join(", ")} fails in that iteration`,
  ].filter((note) => note !== "")
  return notes.length === 0 ? undefined : notes.join("; ")
}

const phaseLimit = (name: PhaseName) =>
  Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((text: string) => {
        const ms = durationMs(text)
        return (
          (ms !== undefined && ms >= MIN_PHASE_MS && ms <= PHASE_LIMITS_MS[name]) ||
          `${name} is ${MIN_PHASE_MS}ms…${PHASE_LIMITS_MS[name] / 60_000}m, written with ms, s or m, e.g. 5s`
        )
      }),
    ),
  )
/** `timeouts: {connect: 2s, firstByte: 5s}`. */
export const timeoutsSchema = Schema.Struct({
  dns: phaseLimit("dns"),
  connect: phaseLimit("connect"),
  tls: phaseLimit("tls"),
  firstByte: phaseLimit("firstByte"),
  idle: phaseLimit("idle"),
}).check(Schema.isMinProperties(1))
export const planTimeouts = (written: typeof timeoutsSchema.Type): StepHttp => ({
  timeouts: Object.fromEntries(Object.entries(written).map(([name, text]) => [name, durationMs(text)!])),
})

/** `redirects: {max: 5}` или `off`. */
export const redirectsSchema = Schema.Union([
  Schema.Literal("off"),
  Schema.Struct({
    max: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_REDIRECTS }))),
    keepMethodOn302: Schema.optionalKey(Schema.Boolean),
    allowDowngrade: Schema.optionalKey(Schema.Boolean),
  }),
])
export const planRedirects = (written: typeof redirectsSchema.Type): StepHttp =>
  written === "off"
    ? {}
    : {
        redirects: {
          max: written.max ?? DEFAULT_REDIRECTS,
          ...(written.keepMethodOn302 === true ? { keepMethodOn302: true } : {}),
          ...(written.allowDowngrade === true ? { allowDowngrade: true } : {}),
        },
      }

/** `compression: {accept: [gzip, br]}`, `{}` — все кодировки, `off` — никаких. */
export const compressionSchema = Schema.Union([
  Schema.Literal("off"),
  Schema.Struct({ accept: Schema.optionalKey(encodingsSchema), lenient: Schema.optionalKey(Schema.Boolean) }),
])
export const planCompression = (written: typeof compressionSchema.Type): StepHttp =>
  written === "off"
    ? {}
    : { compression: { accept: written.accept ?? ENCODINGS, ...(written.lenient === true ? { lenient: true } : {}) } }

/** Предупреждение о шагах, которые ходят по переходам, а ждут сам переход. */
export function redirectWarning(
  steps: ReadonlyArray<Readonly<{ stepId: string; http?: StepHttp; successCriteria: readonly SuccessCriterion[] }>>,
): string | undefined {
  const waiting = steps.filter(({ http, successCriteria }) => {
    const criteria = successCriteria.filter(isStatusCriterion)
    if (http?.redirects === undefined || criteria.length === 0) return false
    const expected = STATUSES.filter((status) => criteria.every((criterion) => statusCriterionHolds(criterion, status)))
    return expected.length > 0 && expected.every((status) => status >= 300 && status < 400)
  })
  if (waiting.length === 0) return undefined
  return `${waiting.length === 1 ? "step" : "steps"} ${waiting.map(({ stepId }) => stepId).join(", ")} expect${waiting.length === 1 ? "s" : ""} a 3xx, but \`redirects\` follows it, so the status is that of the page behind it: write \`redirects: off\` on the step`
}

/** Ответ из кеша — не запрос: частота ниже плана, а память растёт с числом пользователей. */
export function browserCacheWarnings(plans: readonly LoadPlan[]): readonly string[] {
  return [
    ...new Set(
      plans.flatMap(({ workflows }) =>
        workflows.flatMap((workflow) => {
          const { id, cache } = workflow
          if (cache === undefined) return []
          const memory = `the caches of its users take up to ${browserCacheBytesOf(workflow) / 2 ** 20} MiB of the generator, at most ${BROWSER_CACHE_BYTES / 2 ** 20} MiB each`
          return [
            cache === "browser"
              ? `${id}: a fresh answer comes from the browser cache and is no request, so the target gets fewer requests than the plan names; \`browser_cache.hits\` of the summary counts them; ${memory}`
              : `${id}: ${memory}`,
          ]
        }),
      ),
    ),
  ]
}

/** Сколько ресурсов на странице, до запуска не знает никто: машина берётся по оценке. */
export function pageResourcesWarning(
  steps: ReadonlyArray<Readonly<{ stepId: string; http?: StepHttp }>>,
): string | undefined {
  const pages = [...new Set(steps.flatMap(({ stepId, http }) => (http?.resources === undefined ? [] : [stepId])))]
  if (pages.length === 0) return undefined
  return `every page of ${pages.join(", ")} brings its files with it: the target gets more requests than the plan names, and the size of the generator counts ${PAGE_RESOURCES_ESTIMATE} for a page; \`check --live\` shows how many there are`
}
const STATUSES = Array.from({ length: 400 }, (_, index) => 200 + index)

/** Этап, чей срок больше срока всего запроса: он не сработал бы никогда. */
export function timeoutsIssue(http: StepHttp | undefined, stepMs: number): string | undefined {
  const late = Object.entries(http?.timeouts ?? {}).find(([, ms]) => ms > stepMs)
  return late === undefined
    ? undefined
    : `timeouts.${late[0]} (${late[1]} ms) is longer than the whole request of this step may take (${stepMs} ms): raise the step's \`timeout\` or lower \`timeouts.${late[0]}\``
}

/** Предупреждение `check` о шагах, которые могут ждать ответа дольше минуты. */
export function longTimeoutWarning(
  steps: ReadonlyArray<Readonly<{ stepId: string; timeoutMilliseconds?: number; stream?: unknown }>>,
): string | undefined {
  const long = steps.filter(
    ({ stream, timeoutMilliseconds }) => stream === undefined && (timeoutMilliseconds ?? 0) > DEFAULT_STEP_TIMEOUT_MS,
  )
  if (long.length === 0) return undefined
  const most = Math.max(...long.map(({ timeoutMilliseconds }) => timeoutMilliseconds ?? 0)) / 1000
  return `${long.length === 1 ? "step" : "steps"} ${long.map(({ stepId }) => stepId).join(", ")} may wait up to ${most}s for a response: a cloud run finishes that much later than its schedule, and its price includes that time. The cloud engine (Go) stops waiting after 60s; longer waits need the Blood engine`
}
