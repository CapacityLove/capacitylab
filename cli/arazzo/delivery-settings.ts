// Блок `deliveries` документа LOAD/: где в сообщении ключ, кто его принимает и сколько ждать.
import { Schema } from "effect"
import { deliveryKeySchema, deliveryNameSchema, planDeliveriesSchema } from "../../shared/program/deliveries.js"
import { settingDuration } from "../../shared/program/http-settings.js"
import { filterIssue } from "./wire/mqtt.js"
import { topicSchema } from "./wire/kafka.js"
import { ms, text } from "./wire/protocol.js"

const TIMEOUT_MS = 60_000
const deliverySetting = Schema.Struct({
  key: deliveryKeySchema,
  receive: Schema.Union([
    Schema.Struct({
      mqtt: Schema.Struct({
        target: Schema.String,
        topic: text(4096),
        qos: Schema.optionalKey(Schema.Literals([0, 1, 2])),
        version: Schema.optionalKey(Schema.Literals(["3.1.1", "5"])),
      }),
    }),
    Schema.Struct({ kafka: Schema.Struct({ target: Schema.String, topic: topicSchema }) }),
  ]),
  timeout: Schema.optionalKey(settingDuration("1ms", "600s")),
})
type DeliverySetting = typeof deliverySetting.Type

function wrongKey({ key, receive }: DeliverySetting): string | undefined {
  if ("kafka" in receive) return "property" in key ? "`property` belongs to MQTT: for Kafka use `header`" : undefined
  if ("header" in key || "messageKey" in key)
    return "`header` and `messageKey` belong to Kafka: for MQTT use `pointer` or `property`"
  if ("property" in key && receive.mqtt.version === "3.1.1") return "`property` needs MQTT 5"
  if (receive.mqtt.topic.includes("$inputs") || receive.mqtt.topic.includes("{$"))
    return "`topic` of the receiver is the same for the whole run: write it without expressions"
  return filterIssue(receive.mqtt.topic)
}

export const deliveriesSetting = Schema.Record(deliveryNameSchema, deliverySetting).check(
  Schema.isMinProperties(1),
  Schema.isMaxProperties(8),
  Schema.makeFilter((deliveries) => {
    for (const [name, delivery] of Object.entries(deliveries)) {
      const why = wrongKey(delivery)
      if (why !== undefined) return `\`${name}\`: ${why}`
    }
    return true
  }),
)

export const planDeliveries = (
  deliveries: Readonly<Record<string, DeliverySetting>>,
): typeof planDeliveriesSchema.Type =>
  Object.fromEntries(
    Object.entries(deliveries).map(([name, { key, receive, timeout }]) => {
      const timeoutMs = ms(timeout, TIMEOUT_MS)
      if ("kafka" in receive) return [name, { key, ...receive.kafka, timeoutMs }]
      const { version, ...from } = receive.mqtt
      const five = version === "5" || "property" in key
      return [name, { key, ...from, ...(five ? { version: 5 as const } : {}), timeoutMs }]
    }),
  )
