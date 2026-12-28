// Лимит по IP для запросов генератора и /admin с негодным токеном. Годный токен не считается и не ждёт счётчика:
// с одного IP бывает много машин, и ход они шлют раз в секунду.
import { HttpError, TokenRejected } from "./http"

export const tooManyRequests = (message: string): HttpError =>
  new HttpError(429, "rate_limited", message, { retry_after_s: 60 })

/** Счётчик недоступен: сервис важнее лимита. Пропускаем и пишем в лог. */
export const limiterDown = (error: unknown): void =>
  console.log(JSON.stringify({ event: "rate_limit_unavailable", cause: String(error) }))

/** Тот же отказ, а негодный токен сверх предела с этого IP — 429. */
export async function countRejected(request: Request, env: Env, error: HttpError): Promise<HttpError> {
  if (!(error instanceof TokenRejected)) return error
  try {
    const { success } = await env.API_LIMIT.limit({
      key: `rejected:${request.headers.get("cf-connecting-ip") ?? "unknown"}`,
    })
    if (success) return error
  } catch (cause) {
    limiterDown(cause)
    return error
  }
  return tooManyRequests(
    "Too many requests with a wrong token from this address: at most 300 a minute. Wait a minute and retry.",
  )
}

/** Ряды для панелей (`GET /v1/metrics`): до 20 сводок из R2 за запрос, поэтому темп свой — 60 в минуту на аккаунт. */
export async function limitMetrics(env: Env, keyId: string): Promise<void> {
  try {
    if ((await env.METRICS_LIMIT.limit({ key: `metrics:${keyId}` })).success) return
  } catch (cause) {
    limiterDown(cause)
    return
  }
  throw tooManyRequests("Too many metric requests: at most 60 a minute per key. Wait a minute and retry.")
}
