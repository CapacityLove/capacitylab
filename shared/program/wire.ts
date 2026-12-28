// Шаги не по HTTP в плане: точки соединения (`endpoints`) и постоянная часть шага (`steps[].wire`). Значения, которые
// меняются от итерации к итерации, едут телом операции. Форму частей задаёт компилятор (cli/arazzo/wire/), их
// значения ещё раз проверяет движок (src/wire/plan.blood).
import { Schema } from "effect"

export const WIRE_PROTOCOLS = ["socket", "redis", "udp", "mqtt", "sql", "kafka"] as const
export const wireProtocolSchema = Schema.Literals(WIRE_PROTOCOLS)
export type WireProtocolName = typeof wireProtocolSchema.Type
const fields = Schema.Record(Schema.String, Schema.Json)

/** Имя соединения, которое живёт до конца итерации. */
export const wireConnectionSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u, {
    message: "A connection name starts with a letter and has at most 32 letters, digits, _ and -",
  }),
)
export const wireStepSchema = Schema.StructWithRest(
  Schema.Struct({ kind: wireProtocolSchema, connection: Schema.optionalKey(wireConnectionSchema) }),
  [fields],
)
export const wireEndpointSchema = Schema.StructWithRest(Schema.Struct({ protocol: wireProtocolSchema }), [fields])

/** Глагол операции для отчёта: `SOCKET`, `GET`, `PUBLISH`. */
export const wireVerbSchema = Schema.String.check(
  Schema.isPattern(/^[A-Z][A-Z0-9_]{0,15}$/u, { message: "An operation verb has capital letters" }),
)

/** `tcp://`, `tls://`, `udp://` и `ws(s)://` с портом; логина нет, путь — только у WebSocket. */
export function wireTarget(raw: string): URL | undefined {
  if (!/^(?:(?:tcp|tls|udp):\/\/[^/?#@\s\\]+:\d{1,5}|wss?:\/\/[^/?#@\s\\]+:\d{1,5}(?:\/[^#\s]*)?)$/u.test(raw))
    return undefined
  try {
    const url = new URL(raw)
    // URL забывает обычный порт схемы: 80 у ws, 443 у wss.
    return url.port === "0" || (url.port === "" && !url.protocol.startsWith("ws")) ? undefined : url
  } catch {
    return undefined
  }
}

/** Брокеры, базы и сокеты работают только на машине пользователя: облачный прогон с ними не принимается. */
export const wireCloudRefusal = (plan: {
  readonly endpoints?: Readonly<Record<string, unknown>>
}): string | undefined =>
  plan.endpoints === undefined
    ? undefined
    : `Endpoints ${Object.keys(plan.endpoints).sort().join(", ")} speak a protocol other than HTTP: such a scenario runs only on your own machine, with the local engine`
