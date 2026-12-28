import { Effect, ErrorReporter, Predicate } from "effect"
import { Base64Url, Hex } from "effect/encoding"
import { HttpServerRespondable, HttpServerResponse } from "effect/http"
import { CreditsUnavailable } from "../shared/credits"

/**
 * Ожидаемый отказ: превращается в JSON-ответ с кодом и понятным текстом (вид — shared/api.ts).
 * Брошенный в обработчике API, он сам становится ответом (Respondable) и не попадает в лог.
 */
export class HttpError extends Error implements HttpServerRespondable.Respondable {
  readonly [ErrorReporter.ignore] = true
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
  }
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(HttpServerResponse.fromWeb(errorResponse(this)))
  }
}

/** Отказ из-за негодного токена оператора или машины прогона: такие считает лимит по IP (src/rate-limit.ts). */
export class TokenRejected extends HttpError {}

/** Отказ как есть, а любой другой сбой — в лог и 500 internal_error. */
export function asHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  if (error instanceof CreditsUnavailable) {
    console.error(JSON.stringify({ event: "credits_unavailable", status: error.status, message: error.message }))
    return new HttpError(
      503,
      "credits_unavailable",
      "The credits service did not answer. Retry the same request: it is not applied twice.",
    )
  }
  console.error(
    JSON.stringify({
      event: "unhandled",
      message: String(error),
      stack: Predicate.isError(error) ? error.stack : undefined,
    }),
  )
  return internalError()
}

export const internalError = () =>
  new HttpError(500, "internal_error", "Internal error. No credits are charged without a ledger entry.")

export const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  })

export const errorResponse = (error: HttpError): Response =>
  json(
    error.status,
    { error: { code: error.code, message: error.message, ...error.details } },
    // Панели и клиенты HTTP ждут сами по заголовку, а не по полю.
    typeof error.details["retry_after_s"] === "number" ? { "retry-after": String(error.details["retry_after_s"]) } : {},
  )

export const sha256Hex = async (value: string): Promise<string> =>
  Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))))

/** Случайный токен: base64url без `=`. */
export const randomToken = (bytes = 32): string => Base64Url.encode(crypto.getRandomValues(new Uint8Array(bytes)))

export const bearer = (request: Request): string | null => {
  const header = request.headers.get("authorization") ?? ""
  // Схема без учёта регистра (RFC 9110), как разбирает её Effect в middleware Authorization: иначе
  // `bearer cl_…` прошёл бы проверку ключа, но считался бы лимитом по IP.
  const match = /^bearer +(.*)$/i.exec(header)
  const token = match?.[1]?.trim() ?? ""
  return match === null || token === "" ? null : token
}

/** Сравнение секретов без утечки по времени: сравниваются хэши равной длины. */
export async function secretsEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ])
  return crypto.subtle.timingSafeEqual(ha, hb)
}
