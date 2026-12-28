// Помощники сценария (`scripting.helper-step`): свои сервисы, чьи запросы и время в результат цели не идут.
import { Schema } from "effect"

const HELPERS_MAX = 4
/** Запросов разом на машину, если `concurrency` не назван. */
export const HELPER_CONCURRENCY = 32

export const helperSchema = Schema.Struct({
  concurrency: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
})
export const helpersSchema = Schema.Record(Schema.String, helperSchema).check(
  Schema.isMinProperties(1),
  Schema.isMaxProperties(HELPERS_MAX),
)
