// Одна точка запуска Effect-зоны Worker: Fly Machines, машины агентов в Yandex Cloud и JSON-логи
// (Logger.consoleJson) в одном ManagedRuntime на запрос, cron или вызов координатора. Promise-код
// (runs.ts, run-launch.ts, админка) зовёт их через адаптеры flyLauncherOf, flyPoolOf и yandexWakerOf.
import { Layer, Logger, ManagedRuntime } from "effect"
import { agentLauncher, agentRegionsOf, routedLauncher } from "./agent"
import { FlyLauncher, flyLauncherOf, type Launcher, type WarmPool } from "./fly"
import { d1WarmPoolStore, poolEntriesOf, type PoolEntry } from "./warm-pool"
import { YandexAgent, yandexWakerOf } from "./yandex"

export const workerRuntime = (env: Env, pool?: WarmPool) =>
  ManagedRuntime.make(
    Layer.mergeAll(FlyLauncher.layer(env, fetch, pool), YandexAgent.layer(env), Logger.layer([Logger.consoleJson])),
  )

export type WorkerRuntime = ReturnType<typeof workerRuntime>

/** Пары тёплого пула; ошибка в FLY_WARM_POOL выключает пул с записью в лог, а не роняет каждый запрос. */
export const warmEntriesOf = (env: Env): PoolEntry[] => {
  try {
    return poolEntriesOf(env)
  } catch (error) {
    console.log(JSON.stringify({ event: "warm_pool_config_invalid", cause: String(error) }))
    return []
  }
}

/** Пул отдаётся Fly-ветке после маршрута: части регионов агента его не видят. */
export const warmPoolOf = (env: Env): WarmPool | undefined => {
  const entries = warmEntriesOf(env)
  return entries.length === 0 ? undefined : { entries, store: d1WarmPoolStore(env.DB) }
}

/** Части в регионах агентов (AGENT_REGIONS) идут к агенту через agent_jobs, остальные — к Fly. Спящую машину региона (AGENT_VMS) запуск будит через API облака. */
export const launcherOf = (env: Env, runtime: WorkerRuntime): Launcher =>
  routedLauncher(flyLauncherOf(runtime), agentLauncher(env.DB, { wake: yandexWakerOf(runtime) }), agentRegionsOf(env))
