// Машина региона агента в Yandex Cloud спит, пока в регионе нет прогонов: агент сам выключает её после
// простоя (IDLE_POWEROFF_S в agent/agent.py), а Worker будит её через Compute API, когда в регион
// приходит задание. Единственное место, которое знает про Yandex Cloud: сменить провайдера — заменить его.
import { Cause, Clock, Context, Effect, Layer, ManagedRuntime, Result, Schema } from "effect"
import { Base64, Base64Url } from "effect/encoding"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"

/** Будит машину региона агента. Регион без машины в AGENT_VMS или без ключа — ничего не делает. */
export type VmWaker = (region: string) => Promise<WakeOutcome>

/**
 * `started` — машина была остановлена, запуск отправлен; `awake` — уже идёт или поднимается;
 * `stopping` — выключается дольше, чем мы ждали: разбудит cron через минуту; `unmanaged` — машины в AGENT_VMS нет.
 */
export type WakeOutcome = "started" | "awake" | "stopping" | "unmanaged"

export const noWaker: VmWaker = async () => "unmanaged"

type YandexEnv = Pick<Env, "AGENT_VMS"> & { YC_SA_KEY?: string }

/** Авторизованный ключ сервисного аккаунта (`yc iam key create`), как его отдаёт облако. */
const ServiceAccountKey = Schema.Struct({
  id: Schema.String,
  service_account_id: Schema.String,
  private_key: Schema.String,
})
type ServiceAccountKey = typeof ServiceAccountKey.Type
const ServiceAccountKeyJson = Schema.fromJsonString(ServiceAccountKey)
const IamTokenResponse = Schema.Struct({ iamToken: Schema.String })
const InstanceStatus = Schema.Struct({ status: Schema.String })

const IAM_URL = "https://iam.api.cloud.yandex.net/iam/v1/tokens"
const COMPUTE_URL = "https://compute.api.cloud.yandex.net/compute/v1/instances"
const CALL_TIMEOUT_MS = 5_000
/**
 * Предел всего пробуждения: оно идёт на пути `POST /runs`. Не успели — `stopping`, машину разбудит cron.
 * Хватает на обычный путь: токен, статус, ожидание STOPPED (≈ 5 с) и запуск.
 */
const WAKE_TIMEOUT_MS = 20_000
/** Сколько ждём, пока выключающаяся машина остановится: выключение изнутри ОС занимает ≈ 5 с. */
const STOPPING_POLLS = 6
const STOPPING_POLL_MS = 2_000
/** Статусы живой или поднимающейся ВМ; остальные (ERROR, CRASHED…) — в лог: прогоны там не стартуют. */
const HEALTHY = new Set(["PROVISIONING", "STARTING", "RUNNING", "UPDATING", "RESTARTING"])
/** IAM-токен живёт 12 ч; берём новый раньше, чем он истечёт посреди запроса. */
const TOKEN_REUSE_MS = 60 * 60_000

/** Машины регионов агентов: `mow=<id ВМ>` через запятую. */
export const agentVmsOf = (env: Pick<Env, "AGENT_VMS">): Record<string, string> =>
  Object.fromEntries(
    (env.AGENT_VMS ?? "")
      .split(",")
      .map((pair) => pair.split("=").map((part) => part.trim()))
      .filter((pair): pair is [string, string] => pair.length === 2 && pair[0] !== "" && pair[1] !== ""),
  )

const utf8 = (text: string) => new TextEncoder().encode(text)

/** JWT PS256 для обмена на IAM-токен: так облако принимает авторизованный ключ сервисного аккаунта. */
export async function serviceAccountJwt(key: ServiceAccountKey, nowMs: number): Promise<string> {
  // В private_key облако кладёт строку «PLEASE DO NOT REMOVE THIS LINE!…» перед PEM.
  const der = new Uint8Array(
    Result.getOrThrow(
      Base64.decode(
        key.private_key
          .split("\n")
          .filter((line) => line.trim() !== "" && !line.startsWith("-----") && !line.startsWith("PLEASE"))
          .join(""),
      ),
    ),
  )
  const signer = await crypto.subtle.importKey("pkcs8", der, { name: "RSA-PSS", hash: "SHA-256" }, false, ["sign"])
  const iat = Math.floor(nowMs / 1000)
  const head = Base64Url.encode(JSON.stringify({ typ: "JWT", alg: "PS256", kid: key.id }))
  const body = Base64Url.encode(JSON.stringify({ aud: IAM_URL, iss: key.service_account_id, iat, exp: iat + 600 }))
  const signature = await crypto.subtle.sign({ name: "RSA-PSS", saltLength: 32 }, signer, utf8(`${head}.${body}`))
  return `${head}.${body}.${Base64Url.encode(new Uint8Array(signature))}`
}

// Токен на изолят: прогон в регион агента редок, лишний обмен в новом изоляте дешевле общего хранилища.
let cachedToken: { keyId: string; token: string; until: number } | undefined

class YandexError extends Schema.TaggedError<YandexError>()("YandexError", { message: Schema.String }) {}

/** Вызов API облака: не-2xx — ошибка с кодом и началом тела; тело ответа — по схеме; всё за CALL_TIMEOUT_MS. */
const call = Effect.fnUntraced(function* <A>(
  label: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Codec<A, any>,
) {
  const response = yield* HttpClient.execute(request)
  if (response.status < 200 || response.status >= 300) {
    const text = yield* response.text
    return yield* new YandexError({ message: `yandex ${label} ${response.status}: ${text.slice(0, 200)}` })
  }
  return yield* HttpClientResponse.schemaBodyJson(schema)(response)
}, Effect.timeout(CALL_TIMEOUT_MS))

const iamToken = Effect.fnUntraced(function* (key: ServiceAccountKey) {
  const nowMs = yield* Clock.currentTimeMillis
  if (cachedToken !== undefined && cachedToken.keyId === key.id && nowMs < cachedToken.until) return cachedToken.token
  // Битый ключ (не base64, не PKCS#8) — ошибка облака, как и отказ IAM, а не defect.
  const jwt = yield* Effect.tryPromise({
    try: () => serviceAccountJwt(key, nowMs),
    catch: (cause) => new YandexError({ message: `yandex jwt: ${String(cause).slice(0, 200)}` }),
  })
  const { iamToken: token } = yield* call(
    "iam",
    HttpClientRequest.post(IAM_URL).pipe(HttpClientRequest.bodyJsonUnsafe({ jwt })),
    IamTokenResponse,
  )
  cachedToken = { keyId: key.id, token, until: nowMs + TOKEN_REUSE_MS }
  return token
})

/**
 * Будильник машин Yandex Cloud: узнать статус ВМ и, если она остановлена, запустить. Запуск
 * идемпотентен по смыслу: поднимающуюся или идущую машину не трогаем. Падает при сбое API —
 * вызывающий пишет в лог и полагается на cron, который повторит через минуту.
 * Регион без машины в AGENT_VMS или без ключа — `unmanaged`, без вызовов облака.
 */
export class YandexAgent extends Context.Service<
  YandexAgent,
  { readonly wake: (region: string) => Effect.Effect<WakeOutcome, YandexWakeError> }
>()("capacitylab-edge/src/yandex/YandexAgent") {
  static readonly layer = (env: YandexEnv, fetcher: typeof fetch = fetch) =>
    Layer.effect(YandexAgent, makeYandexAgent(env, fetcher))
}

export type YandexWakeError = YandexError | Schema.SchemaError | HttpClientError.HttpClientError | Cause.TimeoutError

const makeYandexAgent = Effect.fnUntraced(function* (env: YandexEnv, fetcher: typeof fetch) {
  const vms = agentVmsOf(env)
  const secret = env.YC_SA_KEY
  const http = yield* Layer.build(
    Layer.provideMerge(FetchHttpClient.layer, Layer.succeed(FetchHttpClient.Fetch, fetcher)),
  )

  const wakeVm = Effect.fnUntraced(function* (instance: string, secret: string) {
    // Разбор здесь, а не при сборке: битый секрет не должен ронять API, падает только пробуждение.
    const key = yield* Schema.decodeEffect(ServiceAccountKeyJson)(secret)
    const auth = { authorization: `Bearer ${yield* iamToken(key)}` }
    const statusOf = call(
      "compute get",
      HttpClientRequest.get(`${COMPUTE_URL}/${instance}`, { headers: auth }),
      InstanceStatus,
    ).pipe(Effect.map((instance) => instance.status))
    let status = yield* statusOf
    // Агент как раз выключает простаивающую машину (≈ 5 с): дождаться STOPPED и запустить сразу, а не через минуту в cron.
    if (status === "STOPPING") {
      status = yield* statusOf.pipe(
        Effect.delay(STOPPING_POLL_MS),
        Effect.repeat({ while: (next) => next === "STOPPING", times: STOPPING_POLLS - 1 }),
      )
    }
    if (status === "STOPPING") return "stopping"
    if (status !== "STOPPED") {
      if (!HEALTHY.has(status)) yield* Effect.logWarning("agent_vm_unhealthy").pipe(Effect.annotateLogs({ status }))
      return "awake"
    }
    yield* call(
      "compute start",
      HttpClientRequest.post(`${COMPUTE_URL}/${instance}:start`, { headers: auth }),
      Schema.Unknown,
    )
    yield* Effect.logInfo("agent_vm_started")
    return "started"
  })

  const wake = (region: string): Effect.Effect<WakeOutcome, YandexWakeError> => {
    const instance = vms[region]
    if (instance === undefined || secret === undefined || secret === "") return Effect.succeed("unmanaged")
    return wakeVm(instance, secret).pipe(
      Effect.timeoutOrElse({
        duration: WAKE_TIMEOUT_MS,
        orElse: () => Effect.logWarning("agent_vm_wake_timeout").pipe(Effect.as<WakeOutcome>("stopping")),
      }),
      Effect.annotateLogs({ region, instance }),
      Effect.provideContext(http),
      // Облаку не нужны заголовки трассировки Effect (b3, traceparent): шлём то же, что и раньше.
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.withSpan("YandexAgent.wake", { attributes: { region } }),
    )
  }

  return YandexAgent.of({ wake })
})

/** Будильник поверх runtime: Promise-интерфейс для agentLauncher и cron. */
export const yandexWakerOf =
  (runtime: ManagedRuntime.ManagedRuntime<YandexAgent, never>): VmWaker =>
  (region) =>
    runtime.runPromise(YandexAgent.use((agent) => agent.wake(region)))

/** Будильник с собственным runtime — для тестов; Worker берёт runtime из src/worker-runtime.ts. */
export const yandexWaker = (env: YandexEnv, fetcher: typeof fetch = fetch): VmWaker =>
  yandexWakerOf(ManagedRuntime.make(YandexAgent.layer(env, fetcher)))

/** Сброс кэша токена между тестами. */
export const resetIamTokenCache = () => {
  cachedToken = undefined
}
