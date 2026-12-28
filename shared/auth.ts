// Ключи-классы авторизации JSON API: на них ссылается описание (shared/api.ts), реализация — в Worker
// (src/api/authorization.ts). Поля сервисов Deps и CurrentKey описывает Worker (`declare module` в
// src/api/context.ts): CLI их не видит и не тянет за собой типы Worker.
import { Context } from "effect"
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import type { RequiredScope as Needed } from "./scopes"

/** Право, которое нужно эндпоинту за Authorization. Без аннотации — undefined, и ответ 500: забытая аннотация не открывает дверь. */
export const RequiredScope = Context.Reference<Needed | undefined>("capacitylab-edge/shared/auth/RequiredScope", {
  defaultValue: () => undefined,
})

/** Всё, что обработчику нужно от запроса; поля — в src/api/context.ts. */
export interface RequestDeps {}
export class Deps extends Context.Service<Deps, RequestDeps>()("capacitylab-edge/shared/auth/Deps") {}

/** Ключ запроса после проверки; поля — в src/api/context.ts. */
export interface CurrentKeyValue {}
export class CurrentKey extends Context.Service<CurrentKey, CurrentKeyValue>()(
  "capacitylab-edge/shared/auth/CurrentKey",
) {}

/**
 * Проверка ключа и права до обработчика и до разбора тела: 401 — ключ не годится, 403 — нет права.
 * Deps middleware берёт из контекста запроса, а не из `requires`: требование middleware HttpApi
 * становится требованием слоя группы, а Deps появляется только на запрос (src/app.ts).
 */
export class Authorization extends HttpApiMiddleware.Service<Authorization, { provides: CurrentKey }>()(
  "capacitylab-edge/shared/auth/Authorization",
  {
    security: { bearer: HttpApiSecurity.bearer },
  },
) {}
