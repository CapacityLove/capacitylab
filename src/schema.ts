// Разбор тел запросов в Worker. Формы тел общие с CLI и живут в shared/requests.ts;
// здесь — чтение тела с пределом размера и отказы invalid_json / invalid_request.
import { Result, Schema } from "effect"
import { HttpError } from "./http"
import { intBetween, text } from "../shared/schema-fields"

export * from "../shared/requests"

export type ReadJsonOptions = {
  maxBytes?: number
  /** Что делать клиенту, когда тело больше maxBytes: дописывается к ответу 413. */
  tooLargeHint?: string
  /** По умолчанию лишние поля запрещены; для внутреннего колбэка генератора можно игнорировать ради обратной совместимости. */
  onExcessProperty?: "error" | "ignore"
  /** Поправить разобранный JSON до схемы (`seriesChecked` сводки генератора). */
  prepare?: (parsed: unknown) => unknown
}

/** Разобрать JSON-тело запроса по схеме или отказать с 400. */
/** Тело запроса как текст, не больше maxBytes байт: сверх предела — tooLarge, не дочитывая. */
export async function readCapped(request: Request, maxBytes: number, tooLarge: () => Error): Promise<string> {
  if (request.body === null) return ""
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw tooLarge()
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

export async function readJson<S extends Schema.Top & { readonly DecodingServices: never }>(
  request: Request,
  schema: S,
  options: ReadJsonOptions = {},
): Promise<S["Type"]> {
  const maxBytes = options.maxBytes ?? 65_536
  const onExcessProperty = options.onExcessProperty ?? "error"
  const tooLarge = () =>
    new HttpError(
      413,
      "body_too_large",
      `The request body is larger than ${maxBytes} bytes.${options.tooLargeHint === undefined ? "" : ` ${options.tooLargeHint}`}`,
      {
        max_bytes: maxBytes,
      },
    )
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge()
  // Тело без Content-Length (chunked) читается потоком и обрывается на пределе, а не целиком в память.
  const raw = await readCapped(request, maxBytes, tooLarge)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, "invalid_json", "The request body is not JSON.")
  }
  const decoded = Schema.decodeUnknownResult(schema, { onExcessProperty })(
    options.prepare === undefined ? parsed : options.prepare(parsed),
  )
  if (Result.isFailure(decoded)) {
    throw new HttpError(400, "invalid_request", String(decoded.failure))
  }
  return decoded.success
}

/** Опрос агента региона без Fly (POST /agent/poll): свободные слоты, идущие и закончившиеся задания. */
export const AgentPoll = Schema.Struct({
  agent_id: text(64).check(Schema.isMinLength(1)),
  region: text(16).check(Schema.isMinLength(1)),
  free: intBetween(0, 8),
  running: Schema.optionalKey(Schema.Array(text(64)).check(Schema.isMaxLength(32))),
  finished: Schema.optionalKey(Schema.Array(text(64)).check(Schema.isMaxLength(32))),
})
