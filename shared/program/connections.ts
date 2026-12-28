// Соединения сценария: когда открываются, как закрываются и кем называются за балансировщиком.
import { Schema } from "effect"
import { settingDuration, settingMs } from "./http-settings"

export const connectionModeSchema = Schema.Literals(["shared", "per-iteration", "per-request"])
export type ConnectionMode = typeof connectionModeSchema.Type

const INPUT = /^\$inputs\.[A-Za-z0-9_-]{1,64}$/u
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?!$)|$)){4}$/u
const isAddress = (text: string): boolean =>
  IPV4.test(text) || (/^[0-9a-f:.]*:[0-9a-f:.]*$/iu.test(text) && URL.canParse(`http://[${text}]/`))

/** Заголовок PROXY перед TLS: `source` — чьим адресом назваться. */
export const proxyProtocolSchema = Schema.Struct({
  version: Schema.Literals([1, 2]),
  source: Schema.String.check(
    Schema.makeFilter(
      (text: string) => INPUT.test(text) || isAddress(text) || "`source` is an IP address or a whole input: $inputs.ip",
    ),
  ),
})

/** Чей сертификат предъявить: вход со строкой таблицы `secretData`, где есть столбцы `cert` и `key`. */
const rowInputSchema = Schema.String.check(
  Schema.makeFilter((text: string) => INPUT.test(text) || "`clientCertificate` is a whole input: $inputs.<name>"),
)

const window = Schema.Int.check(
  Schema.makeFilter(
    (bytes: number) => (bytes >= 65_535 && bytes <= 2_147_483_647) || "a window is 65535..2147483647 bytes",
  ),
)
/** HTTP/2 к целям: окна приёма в байтах, запросов разом на соединении; `prior` — ждать первое соединение, не зная ещё версии. */
export const http2Schema = Schema.Struct({
  streamWindow: Schema.optionalKey(window),
  connectionWindow: Schema.optionalKey(window),
  maxConcurrentStreams: Schema.optionalKey(
    Schema.Int.check(
      Schema.makeFilter((count: number) => (count >= 1 && count <= 1000) || "`maxConcurrentStreams` is 1..1000"),
    ),
  ),
  prior: Schema.optionalKey(Schema.Boolean),
})
const between = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
const orZero = (minimum: number, maximum: number) => Schema.Union([Schema.Literal(0), between(minimum, maximum)])
/** `pool` плана и цели: чего нет у цели, берётся из общего. `maxPerTarget` — на весь прогон. */
export const poolFields = {
  idleTimeoutMs: Schema.optionalKey(between(1000, 600_000)),
  maxAgeMs: Schema.optionalKey(orZero(10_000, 86_400_000)),
  maxPerTarget: Schema.optionalKey(orZero(1, 50_000)),
  keepAliveMs: Schema.optionalKey(orZero(10_000, 3_600_000)),
  /** Общих соединений HTTP/2 с целью на весь прогон; `maxPerTarget` с ними не пишут. */
  channels: Schema.optionalKey(between(1, 1024)),
  /** Потоки сервера кончились на всех каналах: открыть соединение сверх `channels` (без ключа) или ждать. */
  onStreamLimit: Schema.optionalKey(Schema.Literals(["dial", "wait"])),
}
const authoredPool = {
  idleTimeout: Schema.optionalKey(settingDuration("1s", "10m")),
  maxAge: Schema.optionalKey(Schema.Union([Schema.Literal(0), settingDuration("10s", "24h")])),
  maxPerTarget: poolFields.maxPerTarget,
  keepAlive: Schema.optionalKey(Schema.Union([Schema.Literal(0), settingDuration("10s", "1h")])),
  channels: poolFields.channels,
  onStreamLimit: poolFields.onStreamLimit,
}
/** `sources.<имя>.connections`: пределы одной цели. */
export const sourceConnectionsSchema = Schema.Struct(authoredPool)

const planLimits = ({
  idleTimeout,
  maxAge,
  maxPerTarget,
  keepAlive,
  channels,
  onStreamLimit,
}: typeof sourceConnectionsSchema.Type) => {
  const ms = (value: string | 0) => (value === 0 ? 0 : settingMs(value)!)
  return {
    ...(idleTimeout === undefined ? {} : { idleTimeoutMs: ms(idleTimeout) }),
    ...(maxAge === undefined ? {} : { maxAgeMs: ms(maxAge) }),
    ...(maxPerTarget === undefined ? {} : { maxPerTarget }),
    ...(keepAlive === undefined ? {} : { keepAliveMs: ms(keepAlive) }),
    ...(channels === undefined ? {} : { channels }),
    ...(onStreamLimit === undefined ? {} : { onStreamLimit }),
  }
}

const document = {
  staleRetry: Schema.optionalKey(Schema.Literals(["on", "off"])),
  http2: Schema.optionalKey(http2Schema),
}
/** `pool` плана. */
export const planPoolSchema = Schema.Struct({ ...document, ...poolFields })

/** `sockets` сценария в плане. */
export const planSocketsSchema = Schema.Struct({
  close: Schema.optionalKey(Schema.Literal("reset")),
  maxPerHost: Schema.optionalKey(between(1, 256)),
  proxyProtocol: Schema.optionalKey(proxyProtocolSchema),
  clientCertificate: Schema.optionalKey(rowInputSchema),
})

/** Столько соединений HTTP/1.1 с одним хостом открывают Chrome, Firefox и Safari. */
export const BROWSER_PER_HOST = 6
const authored = {
  mode: Schema.optionalKey(connectionModeSchema),
  close: Schema.optionalKey(Schema.Literals(["fin", "reset"])),
  maxPerHost: Schema.optionalKey(Schema.Union([Schema.Literal("browser"), between(1, 256)])),
  proxyProtocol: Schema.optionalKey(proxyProtocolSchema),
  clientCertificate: Schema.optionalKey(rowInputSchema),
}
/** `connections` workflow и документа: правило повтора и пределы — на весь прогон, у workflow их нет. */
export const workflowConnectionsSchema = Schema.Struct(authored)
export const documentConnectionsSchema = Schema.Struct({
  ...document,
  ...authoredPool,
  ...authored,
})

/** `pool` плана; «on» и `prior: false` — то, что движок делает и так: план без нужды нового движка не требует. */
export function planPool({ staleRetry, http2 = {}, ...limits }: typeof documentConnectionsSchema.Type): {
  pool?: typeof planPoolSchema.Type
} {
  const { prior, ...sizes } = http2
  const tuning = { ...sizes, ...(prior === true ? { prior } : {}) }
  const pool = {
    ...(staleRetry === "off" ? { staleRetry } : {}),
    ...(Object.keys(tuning).length === 0 ? {} : { http2: tuning }),
    ...planLimits(limits),
  }
  return Object.keys(pool).length === 0 ? {} : { pool }
}

/** Поля workflow плана; что движок делает и так, в план не пишется. */
export function planConnections({
  mode,
  close,
  maxPerHost,
  proxyProtocol,
  clientCertificate,
}: typeof workflowConnectionsSchema.Type) {
  const sockets = {
    ...(close === "reset" ? { close } : {}),
    ...(maxPerHost === undefined ? {} : { maxPerHost: maxPerHost === "browser" ? BROWSER_PER_HOST : maxPerHost }),
    ...(proxyProtocol === undefined ? {} : { proxyProtocol }),
    ...(clientCertificate === undefined ? {} : { clientCertificate }),
  }
  return {
    ...(mode === undefined || mode === "shared" ? {} : { connections: mode }),
    ...(Object.keys(sockets).length === 0 ? {} : { sockets }),
  }
}
