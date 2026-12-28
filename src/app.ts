// HTTP-поверхность. JSON API — реализация описания shared/api.ts (HttpApiBuilder): для человека с
// ключом, для генератора, для оператора. HTML-страницы (отчёт, инвайт) и агент региона (/agent/*) —
// обычный код в pages(): у них нет JSON-контракта, который стоило бы описывать. Обработчики групп —
// в src/api/ (по файлу на группу shared/api.ts), здесь — сборка, лимит частоты и handle().
import { Context, Effect, ErrorReporter, Layer } from "effect"
import { FindMyWay, HttpRouter, HttpServer, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { dbOf } from "./db"
import { cliOutdated, withCliHeaders } from "./cli-version"
import type { Launcher } from "./fly"
import type { ModelPort } from "./credits"
import { asHttpError, bearer, errorResponse, HttpError, internalError, sha256Hex, TokenRejected } from "./http"
import { countRejected, limiterDown, tooManyRequests } from "./rate-limit"
import { hostProver, type Prover } from "./proof"
import { misplaced, originsOf } from "./origins"
import { Api } from "../shared/api"
import { Deps, run } from "./api/context"
import { RunsLive, SchedulesLive } from "./api/runs"
import { SuitesLive } from "./api/suites"
import { MetricsLive } from "./api/metrics"
import { AccountLive, FeedbackLive } from "./api/account"
import { ServiceLive } from "./api/service"
import { GeneratorLive } from "./api/generator"
import { AdminLive } from "./api/admin"
import { pages } from "./api/pages"
import {
  AuthorizationLive,
  OperatorAuthorizationLive,
  requireOperator,
  RunAuthorizationLive,
} from "./api/authorization"
import { KeysLive } from "./api/keys-api"
import { coordinatorStub } from "./coordinator"
import { FRAME_MAX_BYTES } from "../shared/bucket"

const ACCESS_REQUEST_ORIGIN = "https://capacitylab.dev"

const isAccessRequestsPath = (request: Request): boolean => {
  const path = new URL(request.url).pathname.split("/").filter(Boolean)
  return path.length === 1 && path[0] === "access-requests"
}

function withAccessRequestCors(request: Request, response: Response): Response {
  if (!isAccessRequestsPath(request)) return response
  if (request.headers.get("origin") !== ACCESS_REQUEST_ORIGIN) return response
  const headers = new Headers(response.headers)
  headers.set("access-control-allow-origin", ACCESS_REQUEST_ORIGIN)
  headers.set("access-control-allow-methods", "POST, OPTIONS")
  headers.set("access-control-allow-headers", "content-type")
  headers.set("access-control-max-age", "86400")
  headers.set("vary", "Origin")
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/**
 * Какой счётчик у запроса до его обработки: нет (undefined) — оператор, генератор и preflight заявок с сайта;
 * `costly` — запуск прогона, инвайт, заявка и открытие живого SSE-потока по публичной ссылке;
 * `ipOnly` — счёт по IP, даже с токеном; `bucket: "share"` — отдельная корзина RUNS_LIMIT для `/s/:token/live`.
 */
function limitedRoute(
  method: string,
  pathname: string,
): { costly: boolean; ipOnly: boolean; bucket?: "share" } | undefined {
  // Те же сегменты пути, что у маршрутизатора: `/runs/` и `/runs` — один и тот же запуск.
  const path = pathname.split("/").filter(Boolean)
  const generator =
    path.length === 3 &&
    path[0] === "runs" &&
    (path[2] === "job" || path[2] === "result" || path[2] === "progress" || path[2] === "bucket")
  if (path[0] === "admin" || generator) return undefined
  if (method === "OPTIONS" && path.length === 1 && path[0] === "access-requests") return undefined
  // Инвайт к счёту (`/account/claim`): лимит по IP, как заявки с сайта.
  const claim = method === "POST" && path.length === 2 && path[0] === "account" && path[1] === "claim"
  // Гость страницы инвайта: счёт, проверка хостов, окна и smoke без входа (invite-guest-smoke, invite-hosts-prod) — тоже по IP.
  const guestSmoke =
    method === "POST" &&
    path.length === 3 &&
    path[0] === "i" &&
    (path[2] === "smoke" || path[2] === "check" || path[2] === "windows")
  // Вход: код, его проверка и Google — по IP; точные пределы кодов — в D1 (src/sign-in/limits.ts).
  const signIn = method === "POST" && path[0] === "sign-in"
  const accessRequest = method === "POST" && path.length === 1 && path[0] === "access-requests"
  // Открытие входа CLI — как инвайт; опрос (/cli/login/token) — общий предел: его частоту держит slow_down.
  const cliLogin = method === "POST" && path.length === 2 && path[0] === "cli" && path[1] === "login"
  // Публичные ссылки `/s/*`: всегда по IP; живой SSE-поток — своя корзина `share:<ip>` в RUNS_LIMIT.
  const share = path[0] === "s"
  const shareLive = share && path.length === 3 && path[2] === "live"
  // «Пополнить» создаёт страницу оплаты в Polar, а предел запросов Polar общий на всех клиентов.
  const topUp = method === "POST" && path.join("/") === "account/settings/topup"
  // Кабинет узнаёт человека по cookie: токен в заголовке ему не нужен и второго счётчика не даёт.
  const cabinet = path[0] === "account"
  const costly =
    topUp ||
    claim ||
    signIn ||
    guestSmoke ||
    accessRequest ||
    cliLogin ||
    shareLive ||
    (method === "POST" && path.length === 1 && path[0] === "runs")
  return {
    costly,
    ipOnly: cabinet || claim || signIn || guestSmoke || accessRequest || cliLogin || share,
    ...(shareLive ? { bucket: "share" as const } : {}),
  }
}

/**
 * Отказ 429, если ключ (или IP без ключа) шлёт запросы слишком часто. Без этого ключ, даже без
 * кредитов, мог бы без остановки запускать прогоны: каждый запуск создаёт машину Fly и ходит на
 * хосты из spec за подтверждением. Оператор и генератор с годным токеном не ограничиваются (негодный считает
 * countRejected): у оператора свой токен, а машина шлёт ход раз в секунду. Счётчик ведёт Cloudflare, свой в каждой точке и
 * приблизительный: это защита от потока, а не точная квота.
 */
async function rateLimited(request: Request, env: Env): Promise<HttpError | undefined> {
  const route = limitedRoute(request.method, new URL(request.url).pathname)
  if (route === undefined) return undefined
  const { costly, ipOnly, bucket } = route
  // Ключ счётчика — хэш того же токена, который проверит requireKey: лишние пробелы в заголовке не
  // дают второй счётчик. Секрет в счётчик не кладётся. Без токена, для инвайта, заявок и `/s/*` всегда — IP.
  const token = bearer(request)
  const ipAddr = request.headers.get("cf-connecting-ip") ?? "unknown"
  const ip = `ip:${ipAddr}`
  const actor = token === null || ipOnly ? ip : `key:${await sha256Hex(token)}`
  const costlyActor = bucket === "share" ? `share:${ipAddr}` : actor
  let exceeded: "runs" | "share" | "api" | "address" | undefined
  try {
    if (costly && !(await env.RUNS_LIMIT.limit({ key: costlyActor })).success)
      exceeded = bucket === "share" ? "share" : "runs"
    else if (!(await env.API_LIMIT.limit({ key: actor })).success) exceeded = "api"
    // Токен ещё не проверен, и у каждого выдуманного свой счётчик: все токены одного адреса считаются и вместе.
    else if (actor !== ip && !(await env.ADDRESS_LIMIT.limit({ key: ip })).success) exceeded = "address"
  } catch (error) {
    limiterDown(error)
    return undefined
  }
  if (exceeded === undefined) return undefined
  return tooManyRequests(
    exceeded === "share"
      ? "Too many live report connections from this address: at most 20 a minute. Wait a minute and retry."
      : exceeded === "runs"
        ? "Too many requests of this kind: at most 20 a minute per key or address. Wait a minute and retry."
        : exceeded === "address"
          ? "Too many requests from this address: at most 3000 a minute with all its keys. Wait a minute and retry."
          : "Too many requests: at most 300 a minute per key. Wait a minute and retry.",
  )
}

/** Сбой вне обработчиков (например, ответ не прошёл свою схему) — в лог, а не молча 500. */
const LogDefects = ErrorReporter.layer([
  ErrorReporter.make(({ error }) =>
    console.error(JSON.stringify({ event: "unhandled", message: String(error), stack: error.stack })),
  ),
])

// Собирается один раз при загрузке модуля: в Workers так и надо (см. HttpRouter.toWebHandler).
const app = HttpRouter.toWebHandler(
  Layer.mergeAll(
    HttpApiBuilder.layer(Api).pipe(
      Layer.provide([
        RunsLive,
        MetricsLive,
        SchedulesLive,
        SuitesLive,
        AccountLive,
        KeysLive,
        FeedbackLive,
        ServiceLive,
        GeneratorLive,
        AdminLive,
      ]),
      Layer.provide([AuthorizationLive, RunAuthorizationLive, OperatorAuthorizationLive]),
    ),
    HttpRouter.add("*", "*", run(pages).pipe(Effect.map(HttpServerResponse.fromWeb))),
  ).pipe(Layer.provide(HttpServer.layerServices), Layer.provideMerge(LogDefects)),
  // Путь понимается буквально: `/ADMIN/keys` и `/%61dmin/keys` — не `/admin/keys`, иначе они прошли бы мимо
  // requireOperator и limitedRoute. Хост в /me/windows/:host бывает длиннее умолчания в 100 символов.
  { disableLogger: true, routerConfig: { ...FindMyWay.strictConfig, maxParamLength: 4096 } },
)

/** Ответ API: JSON без кэша, как и все ответы сервиса; пустой 500 (сбой вне обработчика) — internal_error. */
function withApiHeaders(response: Response): Response {
  if (response.status === 500 && response.headers.get("content-type") === null) return errorResponse(internalError())
  if (response.headers.get("content-type") !== "application/json") return response
  const out = new Response(response.body, response)
  out.headers.set("content-type", "application/json; charset=utf-8")
  out.headers.set("cache-control", "no-store")
  return out
}

export async function handle(
  request: Request,
  env: Env,
  /** Внешние системы запроса: машины Fly и модель счёта. Тесты подставляют подделки (test/helpers.ts). */
  { launcher, credits, fetcher = fetch }: { launcher: Launcher; credits: ModelPort; fetcher?: typeof fetch },
  now = Date.now(),
  prove: Prover = hostProver(),
  /** `ctx.waitUntil`: работа, которая должна дойти до конца, даже если клиент оборвал соединение. */
  defer?: (work: Promise<unknown>) => void,
): Promise<Response> {
  let response: Response
  try {
    const outdated = cliOutdated(request, env)
    if (outdated) throw outdated
    const origins = originsOf(env)
    const elsewhere = misplaced(request, origins)
    if (elsewhere !== undefined) return elsewhere
    const limited = await rateLimited(request, env)
    if (limited) throw limited
    const url = new URL(request.url)
    const path = url.pathname.split("/").filter(Boolean)
    // Весь /admin/* — только оператору, даже адрес, которого нет; сами обработчики закрывает OperatorAuthorization.
    if (path[0] === "admin") await requireOperator(request, env)
    // `/runs/` и `//runs` — тот же адрес, что `/runs`.
    if (url.pathname !== `/${path.join("/")}`) {
      url.pathname = `/${path.join("/")}`
      request = new Request(url, request)
    }
    // Сообщения частей координатору идут напрямую в DO до HttpRouter и withCliHeaders.
    if (path[0] === "runs" && path.length === 3 && path[2] === "bucket") {
      const runId = path[1]!
      // Токен части сверяет сам координатор: ни кадр, ни опрос базу не читают.
      const answer = bearer(request) === null ? undefined : await coordinatorStub(env, runId).fetch(request)
      if (answer === undefined || answer.status === 401)
        throw new TokenRejected(401, "invalid_token", "A valid run token is required.")
      if (answer.status === 410)
        throw new HttpError(410, "not_coordinated", "This run is not coordinated by a Durable Object.")
      if (answer.status === 413)
        throw new HttpError(413, "frame_too_large", `A frame is at most ${FRAME_MAX_BYTES} bytes.`)
      return answer
    }
    const deps = { request, env, db: dbOf(env.DB), origins, launcher, credits, fetcher, now, prove, defer }
    response = withApiHeaders(await app.handler(request, Context.make(Deps, deps)))
  } catch (error) {
    response = errorResponse(await countRejected(request, env, asHttpError(error)))
  }
  return withAccessRequestCors(request, withCliHeaders(response, env))
}
