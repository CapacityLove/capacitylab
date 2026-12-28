// Размер машины генератора: по частоте новых соединений, запросам и сессиям. Одно правило для цены в Worker
// и оценки цены в CLI.

import { CAPACITY_SHARE, CAPACITY_TABLES, type CapacityTable } from "./capacity-table"

/** Память машины генератора по числу CPU, MB. */
export const MEMORY_MB = { 1: 2048, 2: 4096, 4: 8192 } as const

/** Что нагружает машину движка: частота новых соединений, запросы в секунду и сессии. */
export type EngineLoad = {
  /** Новых TLS-соединений в секунду: при `per-iteration` — по одному на итерацию, при `per-request` — на запрос. */
  readonly perIterationRate: number
  /** Запросов в секунду всего (пик). */
  readonly requestRate: number
  /** Одновременных сессий WebSocket и SSE (оценка: частота × удержание). */
  readonly sessions: number
  /** Таблицы вне плана в памяти: развёрнутый текст и номера строк. Каждая машина держит их целиком. */
  readonly dataBytes?: number
  /** Состояние пользователей с подготовкой (`userSetup`) и кеши браузера, по пределу на каждого. */
  readonly userBytes?: number
}

/** Доля нагрузки прогона на одну машину; таблицы не делятся. */
export const shareOf = (load: EngineLoad, share: number): EngineLoad => ({
  ...load,
  perIterationRate: Math.ceil(load.perIterationRate * share),
  requestRate: Math.ceil(load.requestRate * share),
  sessions: Math.ceil(load.sessions * share),
  ...(load.userBytes === undefined ? {} : { userBytes: Math.ceil(load.userBytes * share) }),
})

/**
 * Итераций в секунду `per-iteration` по размеру машины: 4x — замер 5a (300 it/s при 39% CPU),
 * 1x и 2x — оценка пропорционально vCPU (не измерено).
 */
export const PER_ITERATION_MAX = { 1: 50, 2: 150, 4: 300 } as const
/**
 * Запросов в секунду по общим соединениям: 4x — замер 5a (3 000 rps при 32% CPU), 1x и 2x — оценка
 * под подсказку CPU 80% (не измерено; 1x не держит 3 000).
 */
export const SHARED_RPS_MAX = { 1: 750, 2: 1500, 4: 3000 } as const
/** Память на TLS-сессию (~55 KB) и доля памяти машины под сессии. */
const SESSION_BYTES = 55 * 1024
const SESSION_MEMORY_SHARE = 0.5
/** Наибольшее состояние пользователя: значения и cookie (`data.user-state`); больше движок не хранит. */
export const USER_STATE_BYTES = 64 * 1024
/** Кеш браузера одного пользователя и самое большое тело в нём: те же пределы, что в движке (`browser_cache.blood`). */
export const BROWSER_CACHE_BYTES = 8 * 2 ** 20
export const BROWSER_CACHE_BODY_BYTES = 2 ** 20
/** Доля памяти под таблицы и состояние пользователей вместе с сессиями; сам движок отказывает от 0,8 (`data_memory`). */
const DATA_MEMORY_SHARE = 0.75
/** Сколько таблиц держит самая большая машина. */
export const DATA_BYTES_MAX = MEMORY_MB[4] * 1024 * 1024 * DATA_MEMORY_SHARE
const CPU_SIZES = [1, 2, 4] as const

export type GeneratorCpus = 1 | 2 | 4
type PerSize = Readonly<Record<GeneratorCpus, number>>
/** Рабочая ёмкость машины движка: запас уже вычтен. */
export type Capacity = Readonly<{
  /** Новых соединений в секунду: у замера — рукопожатий, у оценки — итераций из одного запроса. */
  perIteration: PerSize
  shared: PerSize
  /** Сессий и соединений; `undefined` — ограничивает только память. */
  connections?: PerSize
  /** Откуда числа; нет — оценка. */
  measured?: Pick<CapacityTable, "version" | "measured_at">
}>

/** Измеренная таблица за вычетом запаса. */
export function capacityFrom({ rows, version, measured_at }: CapacityTable): Capacity {
  const column = (name: "new_tls_per_s" | "requests_per_s" | "connections"): PerSize => {
    const of = (cpus: GeneratorCpus) =>
      Math.floor((rows.find((row) => row.cpus === cpus)?.[name] ?? 0) * CAPACITY_SHARE)
    return { 1: of(1), 2: of(2), 4: of(4) }
  }
  return {
    perIteration: column("new_tls_per_s"),
    shared: column("requests_per_s"),
    connections: column("connections"),
    measured: { version, measured_at },
  }
}

/**
 * Без таблицы это ОЦЕНКА, а не замер: 5 628 запросов/с на 4 vCPU — сколько нужно, чтобы 45 000/с разделились на 8
 * машин (5 625 на машину), а не сколько машина показала; остальное — замер прежнего движка, поэтому и цена малых прогонов та же. До
 * замера сервис выше 3 000 запросов/с не пускает (MAX_REQUEST_RATE).
 */
const ESTIMATE: Capacity = { perIteration: PER_ITERATION_MAX, shared: { ...SHARED_RPS_MAX, 4: 5628 } }
const [table] = CAPACITY_TABLES
const CAPACITY = table === undefined ? ESTIMATE : capacityFrom(table)
/** Ёмкость ещё не замерена: `check` говорит об этом рядом с числом машин. */
export const CAPACITY_ESTIMATED: boolean = CAPACITY.measured === undefined
export const requestCapacityOf = (cpus: GeneratorCpus = 4): number => CAPACITY.shared[cpus]

/** Чем занята машина: доли её рабочей ёмкости по запросам, новым соединениям и сессиям. */
export function capacityUse(load: EngineLoad, cpus: GeneratorCpus, capacity: Capacity) {
  const requests = Math.max(0, load.requestRate - load.perIterationRate)
  return {
    requests: requests / capacity.shared[cpus],
    connections: load.perIterationRate / capacity.perIteration[cpus],
    sessions: Math.max(
      (load.sessions * SESSION_BYTES) / (MEMORY_MB[cpus] * 1024 * 1024 * SESSION_MEMORY_SHARE),
      capacity.connections === undefined ? 0 : load.sessions / capacity.connections[cpus],
    ),
  }
}

/** Что задаёт размер машины: чего она отдаёт больше всего и предел этого. */
export function capacityLimit(load: EngineLoad, cpus: GeneratorCpus) {
  const use = capacityUse(load, cpus, CAPACITY)
  const by = (["requests", "connections", "sessions"] as const).reduce((most, one) =>
    use[one] > use[most] ? one : most,
  )
  const amount = { requests: load.requestRate, connections: load.perIterationRate, sessions: load.sessions }[by]
  return {
    limited_by: by,
    per_machine: amount,
    /** Рабочий предел: у замера — 70 % показанного. */
    limit: Math.floor(use[by] === 0 ? 0 : amount / use[by]),
    measured_at: CAPACITY.measured?.measured_at ?? null,
  }
}

/**
 * Держит ли машина с `cpus` vCPU нагрузку движка: частоту (доли порогов складываются) и память под сессии. Первый
 * запрос итерации `per-iteration` уже входит в порог `PER_ITERATION_MAX` (замер 5a — итерация из одного запроса с
 * рукопожатием), поэтому к общим соединениям идут только остальные запросы.
 */
export const fitsCapacity = (load: EngineLoad, cpus: GeneratorCpus, capacity: Capacity): boolean => {
  const { requests, connections, sessions } = capacityUse(load, cpus, capacity)
  return (
    connections + requests <= 1 &&
    sessions <= 1 &&
    ((load.dataBytes === undefined && load.userBytes === undefined) ||
      (load.dataBytes ?? 0) + (load.userBytes ?? 0) + load.sessions * SESSION_BYTES <=
        MEMORY_MB[cpus] * 1024 * 1024 * DATA_MEMORY_SHARE)
  )
}
export const engineFits = (load: EngineLoad, cpus: GeneratorCpus): boolean => fitsCapacity(load, cpus, CAPACITY)

/** Самая малая машина, которая держит нагрузку; `undefined` — не держит и 4x. */
export const engineCpusOrNone = (load: EngineLoad): 1 | 2 | 4 | undefined =>
  CPU_SIZES.find((cpus) => engineFits(load, cpus))

/** CPU машины движка по частоте и сессиям; сверх 4x допуск уже отказал, поэтому — 4. */
export const engineCpus = (load: EngineLoad): GeneratorCpus => engineCpusOrNone(load) ?? 4

/** Размер машины, который назвал пользователь. */
export type Sizing = Readonly<{ cpus?: GeneratorCpus | undefined }>
/** Размер машины; названный слишком малым — отказ `machine_too_small`, а не замена. */
export const sizeFor = (load: EngineLoad, { cpus }: Sizing = {}): GeneratorCpus => cpus ?? engineCpusOrNone(load) ?? 4
/** Почему названный размер мал. */
export function machineSizeRefusal(load: EngineLoad, { cpus }: Sizing) {
  if (cpus === undefined || engineFits(load, cpus)) return undefined
  const needed = engineCpusOrNone(load)
  if (needed === undefined) return undefined
  const { limited_by, per_machine, limit } = capacityLimit(load, cpus)
  const unit = { requests: "requests/s", connections: "new connections/s", sessions: "sessions" }[limited_by]
  return {
    message: `The run needs a generator machine of ${needed} CPUs: it sends ${per_machine} ${unit} from one machine, one of ${cpus} CPU${cpus === 1 ? "" : "s"} carries ${limit}, and machineSize says ${cpus}. Set machineSize to ${needed}, leave it out, or lower the rate.`,
    details: { machine_size: cpus, machine_size_needed: needed },
  }
}
