// Общее для протоколов кроме HTTP: чем протокол отличается и какими кусками он ложится в план.
import { Schema } from "effect"
import type { ProtoSchema } from "../../protobuf-schema.js"
import type { WireProtocolName } from "../../../shared/program/wire.js"
import { settingDuration, settingMs } from "../../../shared/program/http-settings.js"
import type { Json, JsonObject, Path } from "../arazzo-document.js"
import type { StepIssue } from "../websocket-step.js"

export type WireContext<E> = Readonly<{
  endpoint: E
  /** Схема URL цели: `tls`, `redis`… */
  scheme: string
  connection: string | undefined
  protos: ReadonlyMap<string, ProtoSchema>
  /** Блоки того же протокола, цели и соединения в этом workflow, вместе со своим. */
  siblings: readonly unknown[]
  /** У workflow есть блок `user`: его люди живут дольше итерации. */
  lasting: boolean
  issue: (path: Path, message: string) => void
  /** Предупреждение `check`: план годен, но скорее всего сделает не то. */
  warn: (message: string) => void
}>
/** Шаг в плане: постоянная часть, вычисляемые значения, глагол и подпись операции (без подставленных значений);
 * `untimed` — шаг кончается отправкой, времени у него нет. */
export type WireParts = Readonly<{ wire: JsonObject; input: Json; verb: string; label?: string; untimed?: true }>

export type WireProtocol<S = unknown, E = unknown> = Readonly<{
  protocol: WireProtocolName
  /** Схемы URL и то, чем соединяется движок. */
  schemes: Readonly<Record<string, "tcp" | "tls" | "udp" | "ws" | "wss">>
  /** Порт, если он не написан. */
  port?: Readonly<Record<string, number>>
  /** Поля цели сверх `url`. */
  endpoint: Schema.ConstraintDecoder<E>
  /** Поля шага сверх `target` и `connection`. */
  step: Schema.ConstraintDecoder<S>
  /** `connection` в шаге не имеет смысла. */
  unnamed?: true
  /** Есть ли у протокола общий пул соединений: его размер без `pool.size` — предел итераций разом. */
  pooled?: true
  /** Адрес с путём и настройками: `url` для общего разбора и поля цели из него; строка — чем он не годится. */
  split?: (raw: string) => Readonly<{ url: string; fields: Readonly<Record<string, unknown>> }> | string
  /** Поле цели с секретом, в котором весь адрес: `url` тогда не пишут. */
  fromSecret?: string
  /** Поле цели со списком адресов: `url` тогда не пишут. */
  addresses?: string
  /** Чем не годятся поля цели при такой схеме адреса. */
  check?(endpoint: E, scheme: string): string | undefined
  // Методы, а не поля-функции: таблица держит протоколы с разными типами.
  plan(endpoint: E, scheme: string): JsonObject
  compile(step: S, context: WireContext<E>): WireParts
}>
export const wireProtocol = <S, E>(protocol: WireProtocol<S, E>): WireProtocol => protocol as WireProtocol

export type { StepIssue }
export const ms = (text: string | undefined, absent: number): number =>
  text === undefined ? absent : (settingMs(text) ?? absent)
/** Срок одного ожидания: 1 мс – 600 с. */
export const waitSchema = settingDuration("1ms", "600s")
export const intBetween = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
export const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))
export const list = <A, I>(item: Schema.Codec<A, I>, max: number, min = 1) =>
  Schema.Array(item).check(Schema.isMinLength(min), Schema.isMaxLength(max))

const HEX = /^(?:\s*[0-9A-Fa-f]{2})*\s*$/u
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/u
const inserts = (value: string) => value.includes("$")
const hex = Schema.Struct({
  hex: Schema.String.check(
    Schema.makeFilter((value) => inserts(value) || HEX.test(value) || "hex is pairs of 0-9 and a-f, spaces allowed"),
  ),
})
const base64 = Schema.Struct({
  base64: Schema.String.check(
    Schema.makeFilter((value) => inserts(value) || BASE64.test(value) || "This is no base64"),
  ),
})
/** Байты сообщения: текст, `{hex}` или `{base64}`. */
export const bytesSchema = Schema.Union([Schema.String, hex, base64])
export type Bytes = typeof bytesSchema.Type
/** Сколько байт в буквальном значении; с вычисляемыми кусками — неизвестно. */
export function byteLength(value: Bytes): number | undefined {
  const written = typeof value === "string" ? value : "hex" in value ? value.hex : value.base64
  if (/\{?\$(?:inputs|steps|fn|user|room|iteration|outputs|workflows)\b/u.test(written)) return undefined
  if (typeof value === "string") return Buffer.byteLength(value)
  return "hex" in value ? value.hex.replaceAll(/\s/gu, "").length / 2 : Buffer.from(value.base64, "base64").length
}
/** Условие на принятое сообщение. */
export const expectSchema = Schema.Union([
  Schema.Struct({ contains: text(4096) }),
  Schema.Struct({ exactly: Schema.String }),
  hex,
  Schema.Struct({ pointer: Schema.String, equals: Schema.Json }),
  Schema.Struct({ any: Schema.Literal(true) }),
])

/** Условия на разобранное сообщение — те же, что у WebSocket; список — все сразу. */
const pointer = Schema.String.check(
  Schema.makeFilter(
    (value) => value === "" || value.startsWith("/") || "pointer is a JSON Pointer: empty or starting with /",
  ),
)
const sessionName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_]{1,32}$/u, { message: "A name is [A-Za-z0-9_], at most 32 characters" }),
)
const conditionSchema = Schema.Union([
  Schema.Struct({ contains: text(4096) }),
  Schema.Struct({ exactly: Schema.String }),
  Schema.Struct({ pointer, equals: Schema.Json }),
  Schema.Struct({ pointer, in: list(Schema.Json, 64) }),
  Schema.Struct({ pointer, present: Schema.Boolean }),
  Schema.Struct({ session: sessionName, equals: Schema.Json }),
  Schema.Struct({ session: sessionName, in: list(Schema.Json, 64) }),
])
export const matchSchema = Schema.Union([conditionSchema, list(conditionSchema, 16)])
export const tallySchema = Schema.Record(sessionName, matchSchema).check(Schema.isMaxProperties(8))
export const captureSchema = list(
  Schema.Struct({ when: Schema.optionalKey(matchSchema), set: Schema.Record(sessionName, pointer) }),
  32,
)

/** Общий пул соединений цели. */
export const poolSchema = Schema.Struct({
  size: Schema.optionalKey(intBetween(1, 10_000)),
  idleTimeout: Schema.optionalKey(settingDuration("1s", "1h")),
  waitTimeout: Schema.optionalKey(settingDuration("1ms", "600s")),
})
export const planPool = (pool: typeof poolSchema.Type | undefined): JsonObject => ({
  // 0 — размер выберет сборка плана: предел одновременных итераций.
  pool: { size: pool?.size ?? 0, idleMs: ms(pool?.idleTimeout, 60_000), waitMs: ms(pool?.waitTimeout, 5000) },
})
export const connectSchema = settingDuration("10ms", "60s")
export const secretSchema = Schema.Struct({
  secret: Schema.String.check(
    Schema.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/u, {
      message: "Write {secret: NAME}: a literal password does not belong in LOAD/",
    }),
  ),
})
