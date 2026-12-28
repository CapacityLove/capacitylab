// Очереди и карты в LOAD/: блок `stores` документа, входы `take`, `peek`, `get` и действие шага `put`.
import { Predicate, Result, Schema } from "effect"
import {
  mapSeedSchema,
  onePut,
  onFullSchema,
  planStoresSchema,
  queueSeedSchema,
  STORE_CAPACITY,
  STORE_INPUTS,
  storeNameSchema,
  storePutFields,
  STORES_MAX,
} from "../../shared/program/stores.js"
import { durationMs } from "./http-settings.js"

/** `ttl` бывает и в часах. */
const ttlMs = (text: string): number | undefined => {
  const hours = /^(\d{1,2})h$/u.exec(text)
  return hours === null ? durationMs(text) : Number(hours[1]) * 3_600_000
}
const storeSetting = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("queue"),
    capacity: Schema.optionalKey(Schema.Int),
    onFull: Schema.optionalKey(onFullSchema),
    seed: Schema.optionalKey(queueSeedSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("map"),
    capacity: Schema.optionalKey(Schema.Int),
    ttl: Schema.optionalKey(
      Schema.String.check(
        Schema.makeFilter((text: string) => {
          const ms = ttlMs(text) ?? 0
          return (ms >= 1000 && ms <= 86_400_000) || "`ttl` is 1s to 24h, e.g. 30m"
        }),
      ),
    ),
    seed: Schema.optionalKey(mapSeedSchema),
  }),
])
type StoreSetting = typeof storeSetting.Type

/** Хранилище с готовыми значениями: ими же его и проверяет схема плана. */
function planStore(store: StoreSetting) {
  const { kind, capacity = STORE_CAPACITY[kind], seed } = store
  return {
    kind,
    capacity,
    ...(store.kind === "queue" ? { onFull: store.onFull ?? "drop-oldest" } : {}),
    ...(store.kind === "map" && store.ttl !== undefined ? { ttlMs: ttlMs(store.ttl) } : {}),
    ...(seed === undefined ? {} : { seed }),
  }
}
export const planStores = (stores: Readonly<Record<string, StoreSetting>>) =>
  Object.fromEntries(Object.entries(stores).map(([name, store]) => [name, planStore(store)]))

export const storesSetting = Schema.Record(storeNameSchema, storeSetting).check(
  Schema.isMinProperties(1),
  Schema.isMaxProperties(STORES_MAX),
  Schema.makeFilter((stores) => {
    const wrong = Object.entries(stores).find(([name, store]) =>
      Result.isFailure(Schema.decodeUnknownResult(planStoresSchema)({ [name]: planStore(store) })),
    )
    return (
      wrong === undefined ||
      `\`${wrong[0]}\`: \`capacity\` is 1 to ${wrong[1].kind === "map" ? "10,000 for a map" : "100,000 for a queue"}`
    )
  }),
)

const put = Schema.Struct(storePutFields).check(onePut)
export const putSetting = Schema.Union([put, Schema.Array(put).check(Schema.isMinLength(1), Schema.isMaxLength(16))])
type Put = typeof put.Type
export const planPuts = (value: Put | readonly Put[]) => ({
  effects: (Array.isArray(value) ? value : [value]).map((one) => ({ do: "put", ...one })),
})

/** Сколько ждать элемента, если автор не сказал. */
const TAKE_WAIT_MS = 5000

/** Вход из хранилища в виде плана: `wait` — в миллисекундах; прочие входы — как есть. */
export function storeInput(binding: unknown): Result.Result<unknown, string> {
  if (!Predicate.isObject(binding) || !STORE_INPUTS.has(String((binding as Fields)["kind"])))
    return Result.succeed(binding)
  const { wait, onMissing, ...rest } = binding as Fields
  const taken = rest["kind"] === "take" || rest["kind"] === "peek"
  const ms = wait === undefined ? (taken ? TAKE_WAIT_MS : undefined) : wait === 0 ? 0 : durationMs(String(wait))
  if (wait !== undefined && (ms === undefined || ms > 60_000)) return Result.fail("`wait` is 0 to 60s, e.g. 5s")
  if (onMissing !== undefined && rest["kind"] !== "get")
    return Result.fail("`onMissing` belongs to `get`: an empty queue is `onEmpty`")
  if (rest["onEmpty"] !== undefined && rest["kind"] === "get")
    return Result.fail("`onEmpty` belongs to `take` and `peek`: a key that is not there is `onMissing`")
  return Result.succeed({
    ...rest,
    ...(ms === undefined ? {} : { waitMs: ms }),
    ...(onMissing === undefined ? {} : { onEmpty: onMissing }),
  })
}
type Fields = Readonly<Record<string, unknown>>
