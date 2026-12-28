// Файлы из полученных значений (`data.capture-file`): блок `captures` и действие шага `save`.
import { Schema } from "effect"

const CAPTURES_MAX = 8
const SAVE_FIELDS_MAX = 32
/** На прогон, все файлы вместе. */
export const CAPTURE_MAX_BYTES = 16 * 1024 * 1024

/** Имя — как у таблицы `data`: им же следующий прогон файл и прочтёт. */
export const captureNameSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/u, {
    message:
      "A file name is lower-case letters, digits, `-` and `_`, up to 64, from a letter; the ending is its format",
  }),
)
export const captureFormatSchema = Schema.Literals(["jsonl", "csv"])
export const captureFileSchema = Schema.Struct({
  format: captureFormatSchema,
  maxRows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))),
  maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: CAPTURE_MAX_BYTES }))),
})
export const captureFilesSchema = Schema.Record(captureNameSchema, captureFileSchema).check(
  Schema.isMinProperties(1),
  Schema.isMaxProperties(CAPTURES_MAX),
)

/** Одна строка файла; на имена полей смотрит `captureRefusal`: они станут столбцами таблицы. */
export const saveFields = {
  on: Schema.optionalKey(Schema.Literals(["success", "failure", "always"])),
  file: captureNameSchema,
  fields: Schema.Record(Schema.String, Schema.Json).check(
    Schema.isMinProperties(1),
    Schema.isMaxProperties(SAVE_FIELDS_MAX),
  ),
}
export const saveSchema = Schema.Struct(saveFields)
