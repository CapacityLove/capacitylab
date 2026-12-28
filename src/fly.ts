// Запуск генератора на Fly Machines через @distilled.cloud/fly-io. Единственное место, которое знает про Fly.
import * as Credentials from "@distilled.cloud/fly-io/Credentials"
import * as Machines from "@distilled.cloud/fly-io/machines"
import * as Retry from "@distilled.cloud/fly-io/Retry"
import { Clock, Context, Effect, Layer, ManagedRuntime, Predicate, Result, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"

import type { GeneratorGuest } from "./rules"
import { guestOfSize, poolSizeOf, type PoolEntry, type PoolFly, type WarmClaim, type WarmPoolStore } from "./warm-pool"
import type { RunMachine, SweepFly } from "./machine-sweep"
import type { FlyEgressIp } from "./static-egress"

export type GeneratorJob = {
  runId: string
  jobUrl: string
  resultUrl: string
  runToken: string
  /** Регион Fly, где поднимается машина: его назвал клиент, и он проверен по FLY_REGIONS. */
  region: string
  /** Номер части прогона: у каждой своя машина (у прогона на одной машине — 0). */
  part?: number
  /** Сколько секунд машине разрешено жить; дальше движок обрывает прогон. */
  maxSeconds: number
  /** Размер выделенной Fly-машины (по умолчанию performance-1x). */
  guest?: GeneratorGuest
  /** Переопределение приложения и образа Fly (например, для пула со статическим egress IP). */
  appName?: string
  image?: string
}

/**
 * Исход запроса на создание машины.
 * `unknown` — таймаут, обрыв или 5xx: машина могла и создаться, и не создаться.
 * Лаунчер уже искал её по имени; что делать дальше, решает runs.ts.
 */
export type StartOutcome =
  | { readonly kind: "started"; readonly machineId: string; readonly launch?: "warm" | "cold" }
  | { readonly kind: "refused"; readonly reason: string; readonly status?: string }
  /** `machineId` — у тёплой машины id известен до вызова Fly: reconcile уничтожит её по нему. */
  | { readonly kind: "unknown"; readonly reason: string; readonly machineId?: string }

export type DestroyOptions = {
  readonly machineIds?: ReadonlyArray<string>
  readonly appName?: string
  /** Отмена: уничтожение прерывается, а не продолжает работать без присмотра (таймаут приёма результата). */
  readonly signal?: AbortSignal
}

/** Fly принял удаление, но машина жива после всех проверок getMachine. */
export class FlyDestroyUnconfirmed extends Schema.TaggedError<FlyDestroyUnconfirmed>()("FlyDestroyUnconfirmed", {
  machineId: Schema.String,
  state: Schema.String,
  message: Schema.String,
}) {}

/** У приложения нет своего токена (FLY_STATIC_API_TOKEN): его машинами сервис управлять не может. */
export class FlyTokenMissing extends Schema.TaggedError<FlyTokenMissing>()("FlyTokenMissing", {
  appName: Schema.String,
  message: Schema.String,
}) {}

/** Вызов Fly тёплого пула (удаление, список машин) не удался; `message` — разбор ответа Fly. */
export class FlyPoolError extends Schema.TaggedError<FlyPoolError>()("FlyPoolError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Сбой D1 тёплого пула (занять или пометить машину); лаунчер его пишет в лог и идёт холодным путём. */
export class WarmStoreError extends Schema.TaggedError<WarmStoreError>()("WarmStoreError", {
  cause: Schema.Defect(),
}) {}

export type FlyDestroyError =
  | FlyDestroyUnconfirmed
  | FlyTokenMissing
  | Machines.ListMachinesError
  | Machines.DeleteMachineError
  | Machines.GetMachineError

export interface Launcher {
  start(job: GeneratorJob): Promise<StartOutcome>
  /** Уничтожить все машины прогона и подтвердить их исчезновение. Бросает, если Fly не подтвердил. */
  destroy(runId: string, options?: DestroyOptions): Promise<void>
}

/**
 * Токены Fly привязаны к приложению: FLY_API_TOKEN — деплой-токен FLY_APP, FLY_STATIC_API_TOKEN —
 * FLY_STATIC_APP (статический egress). Без второго машины в FLY_STATIC_APP не создаются и не удаляются.
 */
type FlyEnv = Record<"FLY_API_BASE" | "FLY_APP" | "FLY_IMAGE" | "FLY_API_TOKEN", string> & {
  readonly FLY_WARM_POOL?: string
  readonly FLY_STATIC_APP?: string
  /** Для сотрудников, `1`: движок Blood пишет в лог машины, на что ушло время его потоков. */
  readonly ENGINE_PROFILE_SELF?: string
  readonly FLY_STATIC_API_TOKEN?: string
}

const START_TIMEOUT_MS = 10_000
const FIND_TIMEOUT_MS = 3_000
/** Сколько ждать `started` после update тёплой машины: Fly ~2 с отдаёт её в replacing. */
const WARM_WAIT_S = 5
const WARM_READ_TIMEOUT_MS = 3_000
const WARM_POLL_MS = 300
const WARM_SETTLE_POLLS = 25
/** Состояния, в которых Fly ещё применяет update и показывает прежний конфиг. */
const UPDATING_STATES = ["replacing", "replaced", "updating"]
const DESTROY_429_MAX_RETRIES = 2
const DESTROY_429_FIRST_DELAY_MS = 500
const DESTROY_VERIFY_ATTEMPTS = 3
const DESTROY_VERIFY_DELAY_MS = 400
const DESTROY_CONCURRENCY = 8

/** Определённый отказ Fly (4xx, кроме 408): машина не создана. 408 (GatewayTimeout), 5xx и обрыв — исход неизвестен. */
const DEFINITIVE_REFUSALS = [
  "BadRequest",
  "Unauthorized",
  "Forbidden",
  "NotFound",
  "Conflict",
  "UnprocessableEntity",
  "Locked",
  "TooManyRequests",
] as const

const isDefinitiveRefusal = (error: unknown): boolean =>
  DEFINITIVE_REFUSALS.some((tag) => Predicate.isTagged(error, tag))

/** Тег ошибки distilled (Unauthorized, UnprocessableEntity, …) — HTTP-статус отказа Fly без тела. */
const statusOf = (error: unknown): string | undefined =>
  Predicate.isObject(error) && "_tag" in error && Predicate.isString(error._tag) ? error._tag : undefined

const describeError = (error: unknown): string => {
  if (Predicate.isObject(error) && "message" in error && Predicate.isString(error.message)) {
    return error.message.slice(0, 300)
  }
  return String(error).slice(0, 300)
}

function makeFlySdkLayer(token: string, apiBaseUrl: string, fetcher: typeof fetch) {
  const baseHttp = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetcher)))
  // `fly tokens create` печатает токен уже со схемой ("FlyV1 fm2_…");
  // distilled по умолчанию ставит "Bearer <apiKey>", поэтому для FlyV1 сохраняем исходный заголовок.
  const httpLayer = token.startsWith("FlyV1 ")
    ? Layer.effect(
        HttpClient.HttpClient,
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient
          return client.pipe(HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", token)))
        }),
      ).pipe(Layer.provide(baseHttp))
    : baseHttp

  return Layer.merge(
    Credentials.credentials({
      apiKey: token,
      apiBaseUrl,
    }),
    httpLayer,
  )
}

/**
 * Конфиг машины прогона — один для create и для update тёплой машины (update заменяет конфиг целиком,
 * так что после него у машины только `run_id`, без `warm_pool`).
 */
export function machineConfig(job: GeneratorJob, defaultImage: string, profileSelf = false) {
  return {
    image: job.image ?? defaultImage,
    // Генератор без ключей: только адрес своего задания и одноразовый токен прогона.
    env: {
      JOB_URL: job.jobUrl,
      RESULT_URL: job.resultUrl,
      RUN_TOKEN: job.runToken,
      MAX_SECONDS: String(job.maxSeconds),
      ...(profileSelf ? { PROFILE_SELF: "/dev/stderr" } : {}),
    },
    // Выделенные ядра (performance-1x/2x/4x): shared-машину Fly душит до базовой квоты через ~90 с,
    // а размер подбирается под нагрузку движка: частоту запросов, новых соединений и сессии.
    guest: job.guest ?? { cpu_kind: "performance" as const, cpus: 1 as const, memory_mb: 2048 as const },
    restart: { policy: "no" as const },
    auto_destroy: true,
    metadata: { run_id: job.runId },
  }
}

const machineName = (job: Pick<GeneratorJob, "runId" | "part">): string =>
  job.part === undefined ? `run-${job.runId}` : `run-${job.runId}-${job.part}`

/** Тёплый пул для лаунчера: пары из FLY_WARM_POOL и D1. */
export type WarmPool = { readonly entries: ReadonlyArray<PoolEntry>; readonly store: WarmPoolStore }

/** Вызовы Fly для тёплого пула (cron, админка); `PoolFly` — их обёртка в Promise. */
type PoolFlyEffects = {
  readonly [K in keyof PoolFly]: (
    ...args: Parameters<PoolFly[K]>
  ) => Effect.Effect<Awaited<ReturnType<PoolFly[K]>>, FlyPoolError>
}

type FlySdk = Credentials.Credentials | HttpClient.HttpClient

/** Fly Machines для прогонов и тёплого пула. Единственное место, которое знает про Fly. */
export class FlyLauncher extends Context.Service<
  FlyLauncher,
  {
    readonly start: (job: GeneratorJob) => Effect.Effect<StartOutcome>
    readonly destroy: (runId: string, options?: DestroyOptions) => Effect.Effect<void, FlyDestroyError>
    readonly pool: PoolFlyEffects
    /** Машины прогонов обоих приложений. Приложение без своего токена пропускается: создать там машину сервис не мог. */
    readonly runMachines: Effect.Effect<ReadonlyArray<RunMachine>, FlyPoolError>
    /** Адреса выхода FLY_STATIC_APP; без его токена — ошибка. */
    readonly egressIps: Effect.Effect<ReadonlyArray<FlyEgressIp>, FlyPoolError>
    readonly destroyMachine: (appName: string, machineId: string) => Effect.Effect<void, FlyPoolError>
  }
>()("capacitylab-edge/src/fly/FlyLauncher") {
  /** Клиенты Fly (основной токен и токен FLY_STATIC_APP) собираются один раз на слой, а не на каждый вызов. */
  static readonly layer = (env: FlyEnv, fetcher: typeof fetch = fetch, pool?: WarmPool) =>
    Layer.effect(FlyLauncher, makeFlyLauncher(env, fetcher, pool))
}

const makeFlyLauncher = Effect.fnUntraced(function* (env: FlyEnv, fetcher: typeof fetch, pool: WarmPool | undefined) {
  const mainSdk = yield* Layer.build(makeFlySdkLayer(env.FLY_API_TOKEN, env.FLY_API_BASE, fetcher))
  const staticToken = env.FLY_STATIC_API_TOKEN?.trim()
  const staticSdk = staticToken
    ? yield* Layer.build(makeFlySdkLayer(staticToken, env.FLY_API_BASE, fetcher))
    : undefined
  /** Каждый вызов Machines API к приложению идёт с его токеном; основной токен чужому приложению не подставляется. */
  const sdkFor = (appName: string): Context.Context<FlySdk> | undefined =>
    appName !== env.FLY_APP && appName === env.FLY_STATIC_APP ? staticSdk : mainSdk
  const missingTokenReason = (appName: string) =>
    `FLY_STATIC_API_TOKEN is not set: the service cannot manage machines in ${appName}`

  const create = Effect.fn("FlyLauncher.create")(
    function* (
      job: GeneratorJob,
      appName: string,
    ): Effect.fn.Return<StartOutcome, Machines.CreateMachineError, FlySdk> {
      const machine = yield* Machines.createMachine({
        app_name: appName,
        // Имя и metadata привязывают машину к прогону: по ним её находят destroy и повтор создания.
        name: machineName(job),
        region: job.region,
        config: machineConfig(job, env.FLY_IMAGE, env.ENGINE_PROFILE_SELF === "1"),
      }).pipe(Retry.none)

      if (Predicate.isString(machine.id) && machine.id.length > 0) {
        return { kind: "started", machineId: machine.id }
      }
      return { kind: "unknown", reason: "Fly answered 2xx without a machine id" }
    },
    Effect.timeout(START_TIMEOUT_MS),
    // 408 (GatewayTimeout в distilled), 5xx, таймаут и обрыв связи: запрос мог дойти.
    // Остальные 4xx — определённый отказ.
    Effect.catch((error) => {
      if (!isDefinitiveRefusal(error))
        return Effect.succeed<StartOutcome>({ kind: "unknown", reason: describeError(error) })
      const status = statusOf(error)
      return Effect.succeed<StartOutcome>({
        kind: "refused",
        reason: describeError(error),
        ...(status === undefined ? {} : { status }),
      })
    }),
  )

  /** Машины прогона по metadata.run_id: этого query-параметра нет в сгенерированной схеме ListMachinesRequest. */
  const listOfRun = Effect.fnUntraced(function* (runId: string, appName: string) {
    const client = yield* HttpClient.HttpClient
    const filtered = client.pipe(HttpClient.mapRequest(HttpClientRequest.setUrlParam("metadata.run_id", runId)))
    return yield* Machines.listMachines({ app_name: appName }).pipe(
      Retry.none,
      Effect.provideService(HttpClient.HttpClient, filtered),
    )
  })

  /**
   * Исход неизвестен: машина ищется по имени, и только если её нет, создаётся ещё раз. Поднимутся обе — нагрузку даст
   * одна: задание выдаётся по токену части один раз. Список не прочитался — исход остаётся неизвестным.
   */
  const createOnce = Effect.fnUntraced(function* (job: GeneratorJob, appName: string) {
    const find = listOfRun(job.runId, appName).pipe(
      Effect.timeout(FIND_TIMEOUT_MS),
      Effect.map((listed) => listed.find((machine) => machine.name === machineName(job))?.id),
      Effect.result,
    )
    const first = yield* create(job, appName)
    if (first.kind !== "unknown") return first
    const seen = yield* find
    if (Result.isFailure(seen)) return first
    yield* Effect.logInfo("machine_create_repeated").pipe(
      Effect.annotateLogs({ run_id: job.runId, found: seen.success !== undefined, reason: first.reason }),
    )
    if (seen.success !== undefined) return { kind: "started", machineId: seen.success } satisfies StartOutcome
    const second = yield* create(job, appName)
    if (second.kind !== "refused" || second.status !== "Conflict") return second
    // Имя занято: первая машина всё-таки создалась, список её ещё не показывал.
    const late = yield* find
    const machineId = Result.isSuccess(late) ? late.success : undefined
    return (machineId === undefined ? first : { kind: "started", machineId }) satisfies StartOutcome
  })

  const cold = (job: GeneratorJob, appName: string) =>
    createOnce(job, appName).pipe(
      Effect.map((outcome): StartOutcome => (outcome.kind === "started" ? { ...outcome, launch: "cold" } : outcome)),
    )

  /**
   * Запуск занятой тёплой машины: update с конфигом прогона (без skip_launch Fly её и запустит),
   * затем ожидание `started`. Определённый отказ или машина осталась stopped — она уничтожается,
   * а часть идёт холодным путём; исход неизвестен — `unknown` с id машины, вторую не создаём.
   */
  const warm = Effect.fnUntraced(
    function* (job: GeneratorJob, appName: string, claim: WarmClaim) {
      const machineId = claim.machineId
      // Тайминги шагов тёплого старта (мс от входа): где теряется время до started.
      const t0 = yield* Clock.currentTimeMillis
      const marks: Record<string, number> = {}
      const mark = (step: string) => Effect.map(Clock.currentTimeMillis, (now) => void (marks[step] = now - t0))
      // Сбой D1 не мешает старту, но без строки в логе машина молча осталась бы в пуле занятой.
      const markFailed = Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          Effect.tryPromise({
            try: () => pool!.store.markFailed(machineId, now),
            catch: (cause) => new WarmStoreError({ cause }),
          }),
        ),
        Effect.catch((error) => Effect.logWarning("warm_mark_failed", error)),
      )
      const fallback = Effect.fnUntraced(function* (reason: string) {
        yield* Effect.logInfo("warm_start_fallback").pipe(Effect.annotateLogs({ reason }))
        yield* markFailed
        yield* Effect.ignore(destroyOne(appName, machineId))
        return yield* cold(job, appName)
      })
      const unknown = Effect.fnUntraced(function* (reason: string) {
        yield* Effect.logInfo("warm_start_unknown").pipe(Effect.annotateLogs({ reason }))
        yield* markFailed
        return { kind: "unknown", reason, machineId } satisfies StartOutcome as StartOutcome
      })
      const updated = yield* Machines.updateMachine({
        app_name: appName,
        machine_id: machineId,
        // Без current_version: version машины мог смениться при подготовке (created → stopped), а от второго
        // занятия её и так защищает атомарный UPDATE в D1.
        // auto_destroy остаётся false: Fly отказывает в update машине с auto_destroy (живая проверка 2026-12-18),
        // а машину прогона и так уничтожает приём результата или reconcile.
        config: { ...machineConfig(job, env.FLY_IMAGE, env.ENGINE_PROFILE_SELF === "1"), auto_destroy: false },
      }).pipe(Retry.none, Effect.timeout(START_TIMEOUT_MS), Effect.result)
      if (Result.isFailure(updated)) {
        if (!isDefinitiveRefusal(updated.failure)) return yield* unknown(describeError(updated.failure))
        return yield* fallback(`update refused: ${describeError(updated.failure)}`)
      }
      const read = Machines.getMachine({ app_name: appName, machine_id: machineId }).pipe(
        Retry.none,
        Effect.timeout(WARM_READ_TIMEOUT_MS),
        Effect.map((machine) => ({
          state: machine.state ?? "unknown",
          ours: machine.config?.metadata?.run_id === job.runId,
        })),
        Effect.catchTag("NotFound", () => Effect.succeed({ state: "absent", ours: false })),
        Effect.orElseSucceed(() => ({ state: "unknown", ours: false })),
      )
      // Fly отвечает на update сразу, но ~2 с показывает прежний конфиг в replacing/replaced: ждём свой.
      yield* mark("update")
      const settled = yield* read.pipe(
        Effect.repeat({
          schedule: Schedule.spaced(WARM_POLL_MS),
          times: WARM_SETTLE_POLLS,
          until: (seen) => seen.state === "absent" || (seen.ours && !UPDATING_STATES.includes(seen.state)),
        }),
      )
      if (settled.state === "absent") return yield* fallback("machine is gone after update")
      if (!settled.ours || UPDATING_STATES.includes(settled.state))
        return yield* unknown(`update not settled: ${settled.state}`)
      // Update не всегда запускает машину, что ни разу не стартовала: тогда — явный start (так же в capacitylab-app).
      yield* mark("settled")
      marks.start_needed = settled.state === "stopped" ? 1 : 0
      if (settled.state === "stopped") {
        const started = yield* Machines.startMachine({ app_name: appName, machine_id: machineId }).pipe(
          Retry.none,
          Effect.timeout(START_TIMEOUT_MS),
          Effect.result,
        )
        if (Result.isFailure(started)) {
          if (!isDefinitiveRefusal(started.failure)) return yield* unknown(describeError(started.failure))
          return yield* fallback(`start refused: ${describeError(started.failure)}`)
        }
      }
      // Start асинхронный: сразу после него машина ещё stopped. Опрашиваем get (как capacitylab-app), а не /wait.
      yield* mark("start")
      const { state } = yield* read.pipe(
        Effect.repeat({
          schedule: Schedule.spaced(WARM_POLL_MS),
          times: Math.ceil((WARM_WAIT_S * 1000) / WARM_POLL_MS),
          until: (seen) => seen.state === "started" || seen.state === "absent" || seen.state === "destroyed",
        }),
      )
      yield* mark("started")
      yield* Effect.logInfo("warm_start_timing").pipe(Effect.annotateLogs({ state, ...marks }))
      if (state === "started")
        return { kind: "started", machineId, launch: "warm" } satisfies StartOutcome as StartOutcome
      if (state === "stopped" || state === "absent") return yield* fallback(`machine is ${state} after start`)
      return yield* unknown(`warm machine is ${state} after start`)
    },
    (effect, job, _appName, claim) => Effect.annotateLogs(effect, { run_id: job.runId, machine_id: claim.machineId }),
  )

  /** Пул берётся только для FLY_APP и стандартной машины из пары пула с образом этого задания. */
  const claimFor = (job: GeneratorJob, appName: string): Effect.Effect<WarmClaim | null> => {
    const size = poolSizeOf(job.guest)
    const image = job.image ?? env.FLY_IMAGE
    if (pool === undefined || size === undefined || appName !== env.FLY_APP) return Effect.succeed(null)
    if (!pool.entries.some((entry) => entry.region === job.region && entry.size === size && entry.image === image))
      return Effect.succeed(null)
    // Сбой D1 при занятии — не повод отказать прогону: холодный путь.
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Effect.tryPromise({
          try: () => pool.store.claim(job.region, size, image, job.runId, now),
          catch: (cause) => new WarmStoreError({ cause }),
        }),
      ),
      Effect.orElseSucceed(() => null),
    )
  }

  const start = (job: GeneratorJob): Effect.Effect<StartOutcome> => {
    const appName = job.appName ?? env.FLY_APP
    const sdk = sdkFor(appName)
    if (sdk === undefined)
      return Effect.succeed({ kind: "refused", reason: missingTokenReason(appName), status: "token_missing" })
    return claimFor(job, appName).pipe(
      Effect.flatMap((claim) => (claim === null ? cold(job, appName) : warm(job, appName, claim))),
      Effect.provideContext(sdk),
      Effect.withSpan("FlyLauncher.start", { attributes: { run_id: job.runId } }),
    )
  }

  // 429 на удаление повторяется дважды, через 500 и 1000 мс; остальные ошибки — сразу наверх.
  const deleteWith429Retry = (appName: string, machineId: string) =>
    Machines.deleteMachine({
      app_name: appName,
      machine_id: machineId,
      force: true,
    }).pipe(
      Retry.none,
      Effect.as<"deleted">("deleted"),
      Effect.catchTag("NotFound", () => Effect.succeed<"absent">("absent")),
      Effect.retry({
        schedule: Schedule.exponential(DESTROY_429_FIRST_DELAY_MS),
        times: DESTROY_429_MAX_RETRIES,
        while: (error) => Predicate.isTagged(error, "TooManyRequests"),
      }),
    )

  // До DESTROY_VERIFY_ATTEMPTS чтений через DESTROY_VERIFY_DELAY_MS, пока машина не исчезнет.
  const verifyAbsent = (appName: string, machineId: string) =>
    Machines.getMachine({
      app_name: appName,
      machine_id: machineId,
    }).pipe(
      Retry.none,
      Effect.map((machine) => (Predicate.isString(machine.state) ? machine.state : "unknown")),
      Effect.catchTag("NotFound", () => Effect.succeed("destroyed")),
      Effect.repeat({
        schedule: Schedule.spaced(DESTROY_VERIFY_DELAY_MS),
        times: DESTROY_VERIFY_ATTEMPTS - 1,
        until: (state: string) => state === "destroyed",
      }),
      Effect.flatMap((state) =>
        state === "destroyed"
          ? Effect.void
          : Effect.fail(
              new FlyDestroyUnconfirmed({
                machineId,
                state,
                message: `Fly machine ${machineId} still ${state} after delete`,
              }),
            ),
      ),
    )

  const destroyOne = Effect.fnUntraced(function* (appName: string, machineId: string) {
    const deleted = yield* deleteWith429Retry(appName, machineId)
    if (deleted === "absent") return
    yield* verifyAbsent(appName, machineId)
  })

  const destroyIn = Effect.fn("FlyLauncher.destroy")(function* (
    runId: string,
    appName: string,
    options?: DestroyOptions,
  ) {
    const listed = yield* listOfRun(runId, appName)
    const ids = new Set<string>()
    for (const machine of listed) {
      if (machine.id) ids.add(machine.id)
    }
    for (const id of options?.machineIds ?? []) {
      if (id) ids.add(id)
    }
    if (ids.size === 0) return
    // Every machine gets its delete before an error is raised: in the default mode one failed
    // delete interrupts the others, and the machines left keep loading the target.
    const outcomes = yield* Effect.all(
      [...ids].map((machineId) => destroyOne(appName, machineId)),
      { concurrency: DESTROY_CONCURRENCY, mode: "result" },
    )
    const failed = outcomes.find(Result.isFailure)
    if (failed !== undefined) return yield* failed.failure
  })

  const destroy = (runId: string, options?: DestroyOptions): Effect.Effect<void, FlyDestroyError> => {
    const appName = options?.appName ?? env.FLY_APP
    const sdk = sdkFor(appName)
    if (sdk === undefined) return Effect.fail(new FlyTokenMissing({ appName, message: missingTokenReason(appName) }))
    return destroyIn(runId, appName, options).pipe(Effect.provideContext(sdk))
  }

  const poolError = (cause: unknown) => new FlyPoolError({ message: describeError(cause), cause })
  const pooled: PoolFlyEffects = {
    create: (region, size, image, name) =>
      Machines.createMachine({
        app_name: env.FLY_APP,
        name,
        region,
        skip_launch: true,
        // Пустой env: секретов прогона у машины пула нет, их приносит update.
        config: {
          image,
          guest: guestOfSize(size),
          restart: { policy: "no" },
          auto_destroy: false,
          metadata: { warm_pool: "1" },
        },
      }).pipe(
        Retry.none,
        Effect.timeout(START_TIMEOUT_MS),
        Effect.map((machine) =>
          Predicate.isString(machine.id) && machine.id.length > 0
            ? ({ kind: "created", id: machine.id, version: machine.version ?? machine.instance_id ?? null } as const)
            : ({ kind: "failed", reason: "Fly answered 2xx without a machine id" } as const),
        ),
        Effect.catch((error) =>
          Effect.succeed(
            Predicate.isTagged(error, "TooManyRequests") || Predicate.isTagged(error, "UnprocessableEntity")
              ? ({ kind: "throttled" } as const)
              : ({ kind: "failed", reason: describeError(error) } as const),
          ),
        ),
        Effect.provideContext(mainSdk),
      ),
    state: (machineId) =>
      Machines.getMachine({ app_name: env.FLY_APP, machine_id: machineId }).pipe(
        Retry.none,
        Effect.timeout(WARM_READ_TIMEOUT_MS),
        Effect.map((machine) => machine.state ?? "unknown"),
        Effect.catchTag("NotFound", () => Effect.succeed("absent")),
        Effect.orElseSucceed(() => "unknown"),
        Effect.provideContext(mainSdk),
      ),
    destroy: (machineId) =>
      destroyOne(env.FLY_APP, machineId).pipe(Effect.mapError(poolError), Effect.provideContext(mainSdk)),
    listWarm: () =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient
        const listed = yield* Machines.listMachines({ app_name: env.FLY_APP }).pipe(
          Retry.none,
          Effect.provideService(
            HttpClient.HttpClient,
            client.pipe(HttpClient.mapRequest(HttpClientRequest.setUrlParam("metadata.warm_pool", "1"))),
          ),
        )
        return listed.flatMap((machine) =>
          machine.id && machine.config?.metadata?.warm_pool === "1"
            ? [{ id: machine.id, createdAt: Date.parse(machine.created_at ?? "") || 0 }]
            : [],
        )
      }).pipe(Effect.mapError(poolError), Effect.provideContext(mainSdk)),
  }

  const runMachines = Effect.forEach(
    [...new Set([env.FLY_APP, env.FLY_STATIC_APP ?? env.FLY_APP])],
    (appName) => {
      const sdk = sdkFor(appName)
      if (sdk === undefined) return Effect.succeed([])
      return Machines.listMachines({ app_name: appName }).pipe(
        Retry.none,
        Effect.timeout(START_TIMEOUT_MS),
        Effect.map((listed) =>
          listed.flatMap((machine): RunMachine[] => {
            const runId = machine.config?.metadata?.run_id
            return machine.id && runId
              ? [{ appName, id: machine.id, runId, createdAt: Date.parse(machine.created_at ?? "") }]
              : []
          }),
        ),
        Effect.provideContext(sdk),
      )
    },
    { concurrency: 2 },
  ).pipe(
    Effect.map((apps) => apps.flat()),
    Effect.mapError(poolError),
  )
  const destroyMachine = (appName: string, machineId: string): Effect.Effect<void, FlyPoolError> => {
    const sdk = sdkFor(appName)
    if (sdk === undefined) return Effect.fail(poolError(new Error(missingTokenReason(appName))))
    return destroyOne(appName, machineId).pipe(Effect.mapError(poolError), Effect.provideContext(sdk))
  }

  const egressIps = Effect.suspend(() => {
    const appName = env.FLY_STATIC_APP ?? env.FLY_APP
    const sdk = sdkFor(appName)
    if (sdk === undefined) return Effect.fail(poolError(new Error(missingTokenReason(appName))))
    return Machines.listAppIPAssignments({ app_name: appName }).pipe(
      Retry.none,
      Effect.timeout(START_TIMEOUT_MS),
      Effect.map(({ ips = [] }) =>
        ips.flatMap(({ ip, region, egress }) => (egress === true && ip && region ? [{ ip, region }] : [])),
      ),
      Effect.mapError(poolError),
      Effect.provideContext(sdk),
    )
  })

  return FlyLauncher.of({ start, destroy, pool: pooled, runMachines, destroyMachine, egressIps })
})

/** Effect-зона Worker, из которой Promise-код (runs.ts, cron, админка) зовёт Fly. */
export type FlyRuntime = ManagedRuntime.ManagedRuntime<FlyLauncher, never>

/** Лаунчер прогонов поверх runtime: Promise-интерфейс для runs.ts и координатора. */
export const flyLauncherOf = (runtime: FlyRuntime): Launcher => ({
  start: (job) => runtime.runPromise(FlyLauncher.use((fly) => fly.start(job))),
  destroy: (runId, options) =>
    runtime.runPromise(
      FlyLauncher.use((fly) => fly.destroy(runId, options)),
      { signal: options?.signal },
    ),
})

/** Вызовы Fly тёплого пула поверх runtime (cron, админка). */
export const flyPoolOf = (runtime: FlyRuntime): PoolFly => ({
  create: (...args) => runtime.runPromise(FlyLauncher.use((fly) => fly.pool.create(...args))),
  state: (machineId) => runtime.runPromise(FlyLauncher.use((fly) => fly.pool.state(machineId))),
  destroy: (machineId) => runtime.runPromise(FlyLauncher.use((fly) => fly.pool.destroy(machineId))),
  listWarm: () => runtime.runPromise(FlyLauncher.use((fly) => fly.pool.listWarm())),
})

/** Вызовы Fly сборщика машин поверх runtime (cron). */
export const flySweepOf = (runtime: FlyRuntime): SweepFly => ({
  list: () => runtime.runPromise(FlyLauncher.use((fly) => fly.runMachines)),
  destroy: (appName, machineId) => runtime.runPromise(FlyLauncher.use((fly) => fly.destroyMachine(appName, machineId))),
})

/** Адреса выхода от Fly для суточной сверки (cron). */
export const flyEgressOf = (runtime: FlyRuntime) => () => runtime.runPromise(FlyLauncher.use((fly) => fly.egressIps))

/** Лаунчер с собственным runtime — для тестов и скриптов; Worker берёт runtime из src/worker-runtime.ts. */
export const flyLauncher = (env: FlyEnv, fetcher: typeof fetch = fetch, pool?: WarmPool): Launcher =>
  flyLauncherOf(ManagedRuntime.make(FlyLauncher.layer(env, fetcher, pool)))
