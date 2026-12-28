// Чтение сохранённого JSON через Effect Schema: испорченная строка бросает ошибку, как JSON.parse.
// Сводки и spec прогона лежат с любой прошлой версии генератора и Worker, поэтому у них
// проверяется только, что это объект (как у сводки в ответах API, shared/api.ts).
import { Predicate, Schema } from "effect"

/** Любой объект, без проверки полей. */
export const looseObject = <T>() => Schema.declare((value: unknown): value is T => Predicate.isObject(value))

/** Синхронный разбор JSON-строки по схеме. */
export const jsonReader = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(schema))

/** JSON-объект любой формы: `runs.summary`, `runs.spec`. */
export const looseObjectReader = <T>(): ((json: string) => T) => jsonReader(looseObject<T>())
