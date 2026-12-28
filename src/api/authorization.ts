// Middleware Authorization (shared/auth.ts): ключ и право проверяются до обработчика и до разбора тела.
// Решение — чистое authorize (src/access.ts); здесь только D1 и перевод отказа в ответ.
import { Context, Effect, Layer, Option, Redacted } from "effect"
import { OperatorAuthorization, RunAuthorization, RunToken } from "../../shared/api"
import { Authorization, CurrentKey, Deps, RequiredScope } from "../../shared/auth"
import { asHttpError, bearer, secretsEqual, TokenRejected } from "../http"
import { countRejected } from "../rate-limit"
import { keyOfToken } from "./context"

export const AuthorizationLive = Layer.succeed(
  Authorization,
  Authorization.of({
    bearer: (handler, { credential, endpoint }) =>
      Effect.gen(function* () {
        // Deps кладёт в контекст каждого запроса src/app.ts; без него — ошибка сборки, а не открытая дверь.
        const provided = yield* Effect.serviceOption(Deps)
        if (Option.isNone(provided)) return yield* Effect.die(new Error("Deps are not provided to the request"))
        const deps = provided.value
        const required = Context.get(endpoint.annotations, RequiredScope)
        // Отказ — HttpError, как в обработчиках (run): он сам становится ответом 401/403/500.
        const key = yield* Effect.promise(() =>
          keyOfToken(deps, Redacted.value(credential), required).catch((error: unknown) =>
            Promise.reject(asHttpError(error)),
          ),
        )
        return yield* Effect.provideService(handler, CurrentKey, { key })
      }),
  }),
)

export const RunAuthorizationLive = Layer.succeed(RunAuthorization, (handler) =>
  Effect.gen(function* () {
    const deps = yield* Effect.serviceOption(Deps)
    if (Option.isNone(deps)) return yield* Effect.die(new Error("Deps are not provided to the request"))
    const token = bearer(deps.value.request)
    if (token === null) {
      const refused = new TokenRejected(401, "run_token_required", "A run token is required.")
      // Отказ — HttpError defect'ом, как в Authorization и в обработчиках.
      return yield* Effect.die(yield* Effect.promise(() => countRejected(deps.value.request, deps.value.env, refused)))
    }
    return yield* Effect.provideService(handler, RunToken, token)
  }),
)

/** Токен оператора в запросе — или 401. */
export async function requireOperator(request: Request, env: Env): Promise<void> {
  const presented = bearer(request)
  if (presented === null || !env.ADMIN_TOKEN || !(await secretsEqual(presented, env.ADMIN_TOKEN))) {
    throw new TokenRejected(401, "operator_only", "An operator token is required.")
  }
}

/** Проверка идёт за маршрутом группы admin, а не за строкой пути. */
export const OperatorAuthorizationLive = Layer.succeed(OperatorAuthorization, (handler) =>
  Effect.gen(function* () {
    const deps = yield* Effect.serviceOption(Deps)
    if (Option.isNone(deps)) return yield* Effect.die(new Error("Deps are not provided to the request"))
    const { request, env } = deps.value
    yield* Effect.promise(() =>
      requireOperator(request, env).catch(async (error: unknown) =>
        Promise.reject(await countRejected(request, env, asHttpError(error))),
      ),
    )
    return yield* handler
  }),
)
