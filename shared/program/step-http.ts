// Настройки HTTP-клиента шага в плане (`steps[].http`): компилятор пишет готовые значения, движок уровней не знает.
import { Schema } from "effect"
import { authSchema } from "./http-settings"
import { stepCookiesSchema } from "./step-cookies"
import { cssSelectorIssues } from "./css-selector"
import { FORM_CHOICES } from "./json-selection"
import { stepTraceSchema } from "./trace-settings"
import { utf8ByteLength } from "./utf8"
import { stepHostSchema } from "./network-settings"
import { stepSignSchema } from "./signing-settings"

const ms = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

/** Самый долгий срок шага, мс; столько же движок ждёт ответа. */
export const MAX_STEP_TIMEOUT_MS = 600_000
/** Срок запроса, если шаг своего не задал. */
export const DEFAULT_STEP_TIMEOUT_MS = 60_000

/** Сроки этапов запроса, мс: сколько самое большее можно задать каждому. */
export const PHASE_LIMITS_MS = { dns: 60_000, connect: 60_000, tls: 60_000, firstByte: 600_000, idle: 600_000 } as const
export type PhaseName = keyof typeof PHASE_LIMITS_MS
export const MIN_PHASE_MS = 100

export const ENCODINGS = ["gzip", "deflate", "br", "zstd"] as const
export const encodingsSchema = Schema.Array(Schema.Literals(ENCODINGS)).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(ENCODINGS.length),
  Schema.isUnique(),
)
export const MAX_REDIRECTS = 20
/** Сколько переходов проходит шаг, который назвал `redirects` без `max`. */
export const DEFAULT_REDIRECTS = 10

export const QUERY_STYLES = ["form", "spaceDelimited", "pipeDelimited"] as const
/** Как параметр адреса пишется, если не как `имя=значение`. */
export const queryStyleFields = {
  style: Schema.optionalKey(Schema.Literals(QUERY_STYLES)),
  explode: Schema.optionalKey(Schema.Boolean),
  optional: Schema.optionalKey(Schema.Boolean),
  allowReserved: Schema.optionalKey(Schema.Boolean),
}
export type QueryStyle = Schema.Struct<typeof queryStyleFields>["Type"]

/** Самый длинный адрес, который движок отправит, байт. */
export const MAX_URL_BYTES = 8192
export const requestUrlSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_URL_BYTES))

const partText = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^[^\r\n\0]*$/u, { expected: "text without CR, LF and NUL" }),
)
const PART_HEADERS = /^(?!content-(?:disposition|type|id)$)[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/iu
/** Свойства частей multipart: ключ — номер части в списке `payload`, значения — выражения шага. */
export const partsSchema = Schema.Record(
  Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d?)$/u, { expected: "the number of a part, from 0" })),
  Schema.Struct({
    contentType: Schema.optionalKey(partText),
    filename: Schema.optionalKey(
      partText.check(
        Schema.makeFilter((name: string) => name.startsWith("$") || utf8ByteLength(name) <= 255 || "at most 255 bytes"),
      ),
    ),
    contentId: Schema.optionalKey(partText),
    disposition: Schema.optionalKey(Schema.Literals(["form-data", "attachment", "inline"])),
    headers: Schema.optionalKey(
      Schema.Record(Schema.String, partText).check(
        Schema.isMinProperties(1),
        Schema.isMaxProperties(8),
        Schema.makeFilter(
          (headers: Readonly<Record<string, string>>) =>
            Object.keys(headers).every((name) => PART_HEADERS.test(name)) ||
            "a key is a header name; Content-Type, Content-ID and Content-Disposition have their own fields",
        ),
      ),
    ),
  }).check(Schema.isMinProperties(1)),
).check(Schema.isMinProperties(1))

/** Чем сжать тело запроса: `br` движок не пишет. */
/** Кодировка тела ответа вместо той, что в `Content-Type`. */
export const charsetSchema = Schema.Literals(["utf-8", "iso-8859-1", "windows-1251", "utf-16", "utf-16le", "utf-16be"])
export const requestCompressionSchema = Schema.Literals(["gzip", "deflate", "zstd"])

const cssSchema = Schema.String.check(
  Schema.makeFilter((selector: string) => cssSelectorIssues(selector).join("; ") || true),
)
/** Запрос, который сделала бы форма страницы; `null` убирает поле. */
export const stepFormSchema = Schema.Struct({
  from: requestUrlSchema,
  selector: cssSchema,
  submit: Schema.optionalKey(cssSchema),
  choose: Schema.optionalKey(Schema.Literals(FORM_CHOICES)),
  fields: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
      Schema.Union([Schema.Null, Schema.Boolean, Schema.Finite, Schema.String.check(Schema.isMaxLength(65_536))]),
    ).check(Schema.isMaxProperties(256)),
  ),
})
const pathMasks = Schema.optionalKey(
  Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
  ),
)
/** Запрос по ссылке страницы. С `path`, `exclude` или случайным выбором чужие хосты и выход из сессии отброшены. */
export const stepFollowSchema = Schema.Struct({
  from: requestUrlSchema,
  selector: cssSchema,
  match: Schema.optionalKey(
    Schema.Union([
      Schema.Literals(["first", "last", "random"]),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9999 })),
    ]),
  ),
  path: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  exclude: pathMasks,
})

/** Сценарий сам обрывает запрос: через сколько от отправки и какую долю. */
export const planAbortSchema = Schema.Struct({
  minMs: ms(1, MAX_STEP_TIMEOUT_MS),
  maxMs: ms(1, MAX_STEP_TIMEOUT_MS),
  share: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.01, maximum: 1 }))),
}).check(Schema.makeFilter(({ minMs, maxMs }) => minMs <= maxMs || "`after.min` is over `after.max`"))
const bitsPerSecond = Schema.Int.check(Schema.isBetween({ minimum: 8_000, maximum: 1_000_000_000 }))
/** Медленные сети клиента: итерация выбирает одну по весам. */
export const planNetworkSchema = Schema.Array(
  Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
    weight: Schema.Finite.check(Schema.isGreaterThan(0)),
    downBps: bitsPerSecond,
    upBps: bitsPerSecond,
    rttMs: ms(0, 2000),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(4))
/** Тело ждёт ответа 100 столько мс; 0 — уходит сразу за заголовком `Expect`. */
export const expectContinueSchema = Schema.Struct({ afterMs: ms(0, 10_000) })

/** Кеш браузера сценария. */
export const browserCacheSchema = Schema.Literals(["conditional", "browser"])
/** Шаг мимо кеша или с пустым кешем. */
export const stepCacheSchema = Schema.Literals(["bypass", "clear"])

/** Ресурсы страницы, которую вернул шаг: маски `*` по пути. */
export const pageResourcesSchema = Schema.Struct({
  include: pathMasks,
  exclude: pathMasks,
  /** Ошибка ресурса — провал шага. */
  failStep: Schema.optionalKey(Schema.Boolean),
  /** `path` — строка сводки на каждый путь, хеш в имени файла свёрнут. */
  names: Schema.optionalKey(Schema.Literals(["one", "path"])),
})
/** Сколько ресурсов закладывается в размер машины на одну страницу: сколько их на самом деле, видно только на пробе. */
export const PAGE_RESOURCES_ESTIMATE = 30

export const stepHttpSchema = Schema.Struct({
  cookies: Schema.optionalKey(stepCookiesSchema),
  /** `Host` и `:authority` вместо имени из адреса цели. */
  host: Schema.optionalKey(stepHostSchema),
  auth: Schema.optionalKey(authSchema),
  /** Подпись запроса: последний проход перед отправкой. */
  sign: Schema.optionalKey(stepSignSchema),
  /** Адрес запроса целиком вместо пути операции: выражение, которое движок считает перед отправкой. */
  url: Schema.optionalKey(requestUrlSchema),
  form: Schema.optionalKey(stepFormSchema),
  follow: Schema.optionalKey(stepFollowSchema),
  trace: Schema.optionalKey(stepTraceSchema),
  parts: Schema.optionalKey(partsSchema),
  requestCompression: Schema.optionalKey(requestCompressionSchema),
  charset: Schema.optionalKey(charsetSchema),
  resources: Schema.optionalKey(pageResourcesSchema),
  cache: Schema.optionalKey(stepCacheSchema),
  abort: Schema.optionalKey(planAbortSchema),
  expectContinue: Schema.optionalKey(expectContinueSchema),
  network: Schema.optionalKey(planNetworkSchema),
  timeouts: Schema.optionalKey(
    Schema.Struct({
      dns: Schema.optionalKey(ms(MIN_PHASE_MS, PHASE_LIMITS_MS.dns)),
      connect: Schema.optionalKey(ms(MIN_PHASE_MS, PHASE_LIMITS_MS.connect)),
      tls: Schema.optionalKey(ms(MIN_PHASE_MS, PHASE_LIMITS_MS.tls)),
      firstByte: Schema.optionalKey(ms(MIN_PHASE_MS, PHASE_LIMITS_MS.firstByte)),
      idle: Schema.optionalKey(ms(MIN_PHASE_MS, PHASE_LIMITS_MS.idle)),
    }),
  ),
  /** Какие кодировки ответа просить и распаковывать; без поля — никакие. */
  compression: Schema.optionalKey(
    Schema.Struct({ accept: encodingsSchema, lenient: Schema.optionalKey(Schema.Literal(true)) }),
  ),
  /** Сколько переходов 3xx проходит запрос; без поля — ни одного. */
  redirects: Schema.optionalKey(
    Schema.Struct({
      max: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_REDIRECTS })),
      keepMethodOn302: Schema.optionalKey(Schema.Literal(true)),
      allowDowngrade: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
})
export type StepHttp = typeof stepHttpSchema.Type
