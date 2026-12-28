// Очереди и карты, общие для сценариев одной машины (`data.queue`, `data.store`): блок `stores` и действие шага `put`.
import { Schema } from "effect"
import { ID, NAME } from "./ids"

export const STORES_MAX = 16
export const STORE_KEY_MAX = 256
export const QUEUE_MAX = 100_000
export const MAP_MAX = 10_000
/** Без поля `capacity`. */
export const STORE_CAPACITY = { queue: 10_000, map: 1000 } as const

export const storeNameSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/u, {
    message: "A store name is lower-case letters, digits, `-` and `_`, up to 64, from a letter",
  }),
)
/** Выход setup целиком. */
const setupOutput = Schema.String.check(
  Schema.isPattern(new RegExp(`^\\$steps\\.${ID}\\.outputs\\.${NAME}$`, "u"), {
    message: "Expected a whole output of the setup workflow: $steps.<stepId>.outputs.<name>",
  }),
)
const workflow = Schema.optionalKey(Schema.String.check(Schema.isPattern(new RegExp(`^${ID}$`, "u"))))
const capacity = (most: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: most }))
export const onFullSchema = Schema.Literals(["drop-oldest", "drop-new", "wait"])
export const queueSeedSchema = Schema.Union([
  Schema.Struct({ data: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)) }),
  Schema.Struct({ from: setupOutput, workflow }),
])
export const mapSeedSchema = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(STORE_KEY_MAX)),
  from: setupOutput,
  workflow,
})

/** Хранилище в плане: значения по умолчанию уже подставлены. */
export const planStoreSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("queue"),
    capacity: capacity(QUEUE_MAX),
    onFull: onFullSchema,
    seed: Schema.optionalKey(queueSeedSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("map"),
    capacity: capacity(MAP_MAX),
    ttlMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 86_400_000 }))),
    seed: Schema.optionalKey(mapSeedSchema),
  }),
])
export type PlanStore = typeof planStoreSchema.Type
export const planStoresSchema = Schema.Record(storeNameSchema, planStoreSchema).check(
  Schema.isMinProperties(1),
  Schema.isMaxProperties(STORES_MAX),
)

const expression = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
/** Что шаг делает с хранилищем: положить, прибавить к числу по ключу или удалить ключ. */
export const storePutFields = {
  on: Schema.optionalKey(Schema.Literals(["success", "failure", "always"])),
  store: storeNameSchema,
  key: Schema.optionalKey(expression),
  value: Schema.optionalKey(Schema.Json),
  add: Schema.optionalKey(Schema.Union([Schema.Finite, expression])),
  delete: Schema.optionalKey(Schema.Literal(true)),
  /** Имя выхода шага, где окажется новое число. */
  as: Schema.optionalKey(Schema.String.check(Schema.isPattern(new RegExp(`^${NAME}$`, "u")))),
}
type Put = Readonly<{ key?: string; value?: unknown; add?: unknown; delete?: true; as?: string }>
export const onePut = Schema.makeFilter((put: Put) => {
  const named = [put.value, put.add, put.delete].filter((field) => field !== undefined).length
  if (named !== 1) return "Expected one of `value`, `add` and `delete`"
  if (put.key === undefined && put.value === undefined)
    return "`add` and `delete` change one key of a map: name it in `key`"
  return put.as === undefined || put.add !== undefined || "`as` names the number that `add` makes: use it with `add`"
})
export const storePutSchema = Schema.Struct(storePutFields).check(onePut)
export type StorePut = typeof storePutSchema.Type

const waitMs = Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 })))
const atEmpty = Schema.Literals(["skip", "fail"])
/** Входы из хранилища: значение берётся перед шагом, который первым его читает, и держится всю итерацию. */
export const storeInputSchemas = [
  Schema.Struct({
    kind: Schema.Literals(["take", "peek"]),
    store: storeNameSchema,
    waitMs,
    onEmpty: Schema.optionalKey(atEmpty),
    default: Schema.optionalKey(Schema.Json),
  }),
  Schema.Struct({ kind: Schema.Literal("size"), store: storeNameSchema }),
  Schema.Struct({
    kind: Schema.Literal("get"),
    store: storeNameSchema,
    key: Schema.optionalKey(expression),
    /** Любой из ключей, какие есть. */
    random: Schema.optionalKey(Schema.Literal(true)),
    waitMs,
    onEmpty: Schema.optionalKey(atEmpty),
    default: Schema.optionalKey(Schema.Json),
  }).check(
    Schema.makeFilter(
      (get) => (get.key === undefined) !== (get.random === undefined) || "Expected one of `key` and `random: true`",
    ),
    Schema.makeFilter(
      (get) => get.random === undefined || get.waitMs === undefined || "`random` takes what is there: drop `wait`",
    ),
  ),
] as const
export const STORE_INPUTS: ReadonlySet<string> = new Set(["take", "peek", "size", "get"])
