// Большой план нагрузки (обычно из-за таблиц данных) не помещается в строку D1: её предел —
// 2 000 000 байт вместе с секретами и остальными полями. Такой spec лежит в R2, а D1 хранит ссылку.
import { Option, Schema } from "effect"
import { HttpError, sha256Hex } from "./http"

/** Spec, чей JSON длиннее, уходит в R2; меньший остаётся в D1, как прежде. */
export const INLINE_SPEC_MAX_BYTES = 1_000_000

/** Ссылка на spec в R2 вместо самого spec. */
export const SpecRef = Schema.Struct({ $r2: Schema.String })
export type SpecRef = typeof SpecRef.Type

/** Ссылка — только объект из одного `$r2`: spec с таким полем ссылкой не считается. */
const decodeSpecRef = Schema.decodeUnknownOption(SpecRef, { onExcessProperty: "error" })
export const isSpecRef = (value: unknown): value is SpecRef => Option.isSome(decodeSpecRef(value))

/**
 * Spec как есть, если он мал (и не `always`), иначе ссылка на объект R2 `specs/<sha256>.json`.
 * `always` — для строки, где лежат несколько spec: каждый меньше предела, а вместе больше. Ключ — хеш
 * содержимого: повтор того же spec перезаписывает тот же объект, и ни одна строка не удаляет
 * объект, который нужен другой. Объекты `specs/` удаляет через 30 дней правило бакета `specs-30d` (deploy.yml):
 * расписание стартует не позже чем через 7 дней, а прогон забирает задание при запуске.
 */
export async function stashSpec<T>(bucket: R2Bucket, spec: T, always = false): Promise<T | SpecRef> {
  const text = JSON.stringify(spec)
  // Байт UTF-8 не больше 3 на символ UTF-16: короткую строку незачем кодировать.
  const small =
    text.length * 3 <= INLINE_SPEC_MAX_BYTES || new TextEncoder().encode(text).byteLength <= INLINE_SPEC_MAX_BYTES
  if (small && !always) return spec
  const key = `specs/${await sha256Hex(text)}.json`
  await bucket.put(key, text, { httpMetadata: { contentType: "application/json" } })
  return { $r2: key }
}

/** Spec из хранимого значения: сам spec или объект R2 по ссылке. Нет объекта — 503, повтор позже. */
export async function unstashSpec<T>(bucket: R2Bucket, stored: T | SpecRef): Promise<T> {
  if (!isSpecRef(stored)) return stored
  const object = await bucket.get(stored.$r2)
  if (object === null) {
    throw new HttpError(503, "spec_unavailable", "The run's spec is not in storage yet: retry shortly.")
  }
  return (await object.json()) as T
}
