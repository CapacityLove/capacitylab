// Сквозная доставка (`messaging.correlation`): дошло ли отправленное шагом до получателя и за сколько.
import { Schema } from "effect"

const DELIVERIES_MAX = 8
/** Имя входит в метрику `delivery:<имя>`. */
export const deliveryNameSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]{0,31}$/u, {
    message: "A delivery name is lower-case letters, digits, `-` and `_`, up to 32, from a letter",
  }),
)
const name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
/** Где в сообщении ключ. */
export const deliveryKeySchema = Schema.Union([
  Schema.Struct({
    pointer: Schema.String.check(Schema.isPattern(/^(?:\/(?:[^~]|~[01])*)?$/u), Schema.isMaxLength(1024)),
  }),
  Schema.Struct({ header: name }),
  Schema.Struct({ property: name }),
  Schema.Struct({ messageKey: Schema.Literal(true) }),
])
export const planDeliveriesSchema = Schema.Record(
  deliveryNameSchema,
  Schema.Struct({
    key: deliveryKeySchema,
    target: Schema.String,
    topic: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    qos: Schema.optionalKey(Schema.Literals([0, 1, 2])),
    version: Schema.optionalKey(Schema.Literal(5)),
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600_000 })),
  }),
).check(Schema.isMinProperties(1), Schema.isMaxProperties(DELIVERIES_MAX))

const key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
/** Настройка шага `delivers`: доставка → ключ того, что он отправил. */
export const deliversSchema = Schema.Record(deliveryNameSchema, key).check(
  Schema.isMinProperties(1),
  Schema.isMaxProperties(DELIVERIES_MAX),
)
export const deliverFields = { delivery: deliveryNameSchema, key }
