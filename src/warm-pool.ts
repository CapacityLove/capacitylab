// Тёплый пул Fly: заранее созданные остановленные машины генератора,
// чтобы прогон из CI стартовал за секунды, а не ждал создания машины и образа.
// Здесь — разбор FLY_WARM_POOL, занятие машины в D1 и шаг cron. Вызовы Fly — в src/fly.ts (PoolFly).
import { and, asc, eq, isNotNull, isNull, lt } from "drizzle-orm"
import { dbOf, warmMachines } from "./db"
import type { GeneratorGuest } from "./rules"

/** Сколько машин держать тёплыми: регион и размер (`1x`, `2x`, `4x` — performance, память как у create). */
type PoolSize = { readonly region: string; readonly size: string; readonly count: number }
/** Пара пула и образ её машин: у каждого движка свой пул, машину чужого образа прогон не берёт. */
export type PoolEntry = PoolSize & { readonly image: string }

const SIZES = ["1x", "2x", "4x"] as const

/** Размер машины в терминах пула: только стандартная пара cpus/память, иначе пул её не держит. */
export function poolSizeOf(guest: GeneratorGuest | undefined): string | undefined {
  const g = guest ?? { cpu_kind: "performance", cpus: 1, memory_mb: 2048 }
  const memory = { 1: 2048, 2: 4096, 4: 8192 }[g.cpus]
  return g.cpu_kind === "performance" && g.memory_mb === memory ? `${g.cpus}x` : undefined
}

/** Guest для создания машины пула. */
export function guestOfSize(size: string): GeneratorGuest {
  const cpus = Number(size.slice(0, -1)) as 1 | 2 | 4
  return { cpu_kind: "performance", cpus, memory_mb: ({ 1: 2048, 2: 4096, 4: 8192 } as const)[cpus] }
}

/**
 * `FLY_WARM_POOL`: `регион:размер=число` через запятую (`fra:1x=2,iad:1x=1`). Пусто — пула нет.
 * Регион — из FLY_REGIONS и не регион агента; ошибка конфигурации бросается, а не молча глотается.
 */
export function parseWarmPool(
  value: string | undefined,
  flyRegions: ReadonlyArray<string>,
  agentRegions: ReadonlyArray<string>,
): PoolSize[] {
  const entries: PoolSize[] = []
  for (const raw of (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const match = /^([a-z]{3}):(\dx)=(\d{1,2})$/.exec(raw)
    if (!match) throw new Error(`FLY_WARM_POOL: "${raw}" is not region:size=count`)
    const [, region, size, count] = match as unknown as [string, string, string, string]
    if (!(SIZES as ReadonlyArray<string>).includes(size))
      throw new Error(`FLY_WARM_POOL: size ${size} is not one of ${SIZES.join(", ")}`)
    if (!flyRegions.includes(region)) throw new Error(`FLY_WARM_POOL: region ${region} is not in FLY_REGIONS`)
    if (agentRegions.includes(region)) throw new Error(`FLY_WARM_POOL: region ${region} is an agent region`)
    if (entries.some((entry) => entry.region === region && entry.size === size))
      throw new Error(`FLY_WARM_POOL: ${region}:${size} is listed twice`)
    if (Number(count) > 0) entries.push({ region, size, count: Number(count) })
  }
  return entries
}

export const listOf = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)

/** Пулы из переменных Worker: движка по умолчанию и, если у сервиса есть образ Blood, его собственный. */
export const poolEntriesOf = (env: {
  FLY_IMAGE: string
  FLY_WARM_POOL?: string
  BLOOD_IMAGE?: string
  BLOOD_WARM_POOL?: string
  FLY_REGIONS: string
  AGENT_REGIONS?: string
}): PoolEntry[] =>
  [
    { image: env.FLY_IMAGE, pool: env.FLY_WARM_POOL },
    { image: env.BLOOD_IMAGE ?? "", pool: env.BLOOD_WARM_POOL },
  ].flatMap(({ image, pool }) =>
    image === ""
      ? []
      : parseWarmPool(pool, listOf(env.FLY_REGIONS), listOf(env.AGENT_REGIONS)).map((entry) => ({ ...entry, image })),
  )

export type WarmClaim = { readonly machineId: string; readonly version: string | null }

/** Занятие машины и отметка неудачного тёплого старта — то, что нужно Fly-лаунчеру от D1. */
export interface WarmPoolStore {
  claim(region: string, size: string, image: string, runId: string, now: number): Promise<WarmClaim | null>
  markFailed(machineId: string, now: number): Promise<void>
}

/** Одним оператором SQL: две части никогда не получат одну машину, неготовую не берём. */
export function d1WarmPoolStore(db: D1Database): WarmPoolStore {
  return {
    async claim(region, size, image, runId, now) {
      const pool = dbOf(db)
      const oldestReady = pool
        .select({ machineId: warmMachines.machineId })
        .from(warmMachines)
        .where(
          and(
            isNull(warmMachines.runId),
            isNotNull(warmMachines.readyAt),
            eq(warmMachines.region, region),
            eq(warmMachines.size, size),
            eq(warmMachines.image, image),
          ),
        )
        .orderBy(asc(warmMachines.createdAt))
        .limit(1)
      const [row] = await pool
        .update(warmMachines)
        .set({ runId, takenAt: now })
        .where(and(eq(warmMachines.machineId, oldestReady), isNull(warmMachines.runId)))
        .returning({ machineId: warmMachines.machineId, version: warmMachines.version })
      return row ?? null
    },
    async markFailed(machineId, now) {
      await dbOf(db).update(warmMachines).set({ failedAt: now }).where(eq(warmMachines.machineId, machineId))
    },
  }
}

/** Вызовы Fly для шага cron (реализация — flyPoolOps в src/fly.ts; в тестах — фейк). */
export interface PoolFly {
  create(
    region: string,
    size: string,
    image: string,
    name: string,
  ): Promise<
    { kind: "created"; id: string; version: string | null } | { kind: "throttled" } | { kind: "failed"; reason: string }
  >
  /** Состояние машины (`created`, `stopped`, `started`, …) или `absent`. */
  state(machineId: string): Promise<string>
  destroy(machineId: string): Promise<void>
  /** Машины пула, ещё не отданные прогону (`metadata.warm_pool=1`), с временем создания. */
  listWarm(): Promise<Array<{ id: string; createdAt: number }>>
}

export const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Машина пула в Fly без строки в D1 младше этого возраста может принадлежать идущему тику. */
export const ORPHAN_MIN_AGE_MS = 5 * 60_000
export const TAKEN_KEEP_MS = 24 * 60 * 60_000
export const MAX_CREATES_PER_TICK = 4
export const CREATE_SPACING_MS = 1_000
export const UNHEALTHY_STREAK = 3
/** Неудачные тёплые старты старше часа не держат пул пустым: иначе без новых занятий он не оживёт. */
export const UNHEALTHY_WINDOW_MS = 60 * 60_000

/** Строка пула в именах колонок: их читают чистые решения ниже и ответ оператору. */
const rowColumns = {
  machine_id: warmMachines.machineId,
  region: warmMachines.region,
  size: warmMachines.size,
  image: warmMachines.image,
  created_at: warmMachines.createdAt,
  ready_at: warmMachines.readyAt,
  run_id: warmMachines.runId,
  taken_at: warmMachines.takenAt,
  failed_at: warmMachines.failedAt,
}

type Row = {
  machine_id: string
  region: string
  size: string
  image: string
  created_at: number
  ready_at: number | null
  run_id: string | null
  taken_at: number | null
  failed_at: number | null
}

const pairOf = ({ region, size, image }: Pick<PoolEntry, "region" | "size" | "image">) => `${region}:${size}:${image}`

/** Свободные машины, которые пулам больше не нужны: пары с таким образом нет, сверх размера (младшие первыми). */
export function surplusOf(
  free: ReadonlyArray<Pick<Row, "machine_id" | "region" | "size" | "image" | "created_at">>,
  entries: ReadonlyArray<PoolEntry>,
): string[] {
  const out: string[] = []
  const keep = new Map(entries.map((entry) => [pairOf(entry), entry.count]))
  for (const row of [...free].sort((a, b) => a.created_at - b.created_at)) {
    const key = pairOf(row)
    const left = keep.get(key) ?? 0
    if (left <= 0) out.push(row.machine_id)
    else keep.set(key, left - 1)
  }
  return out
}

/** Сколько создать по парам пула: размер минус свободные (готовые и готовящиеся) машины её образа. */
export function deficitOf(
  free: ReadonlyArray<Pick<Row, "region" | "size" | "image">>,
  entries: ReadonlyArray<PoolEntry>,
): PoolEntry[] {
  return entries
    .map((entry) => ({
      ...entry,
      count: entry.count - free.filter((row) => pairOf(row) === pairOf(entry)).length,
    }))
    .filter((entry) => entry.count > 0)
}

/** Три последних тёплых старта подряд не удались — образ или Fly сломаны, пул не множим. */
export const poolUnhealthy = (taken: ReadonlyArray<Pick<Row, "failed_at" | "taken_at">>): boolean => {
  const last = [...taken].sort((a, b) => (b.taken_at ?? 0) - (a.taken_at ?? 0)).slice(0, UNHEALTHY_STREAK)
  return last.length === UNHEALTHY_STREAK && last.every((row) => row.failed_at !== null)
}

export type TickReport = { ready: number; removed: number; created: number; unhealthy: boolean }

/** Изъять свободную машину: только если строка ещё свободна. Вернула true — удалять машину можно. */
async function take(db: D1Database, machineId: string): Promise<boolean> {
  const taken = await dbOf(db)
    .delete(warmMachines)
    .where(and(eq(warmMachines.machineId, machineId), isNull(warmMachines.runId)))
    .returning({ machineId: warmMachines.machineId })
  return taken.length > 0
}

/**
 * Шаг cron: подготовка (`created` → `stopped` → готова), чистка, сверка с Fly, пополнение.
 * Сверка идёт и при пустом пуле: машину с потерянным ответом create иначе не удалит никто.
 */
export async function warmPoolTick(
  db: D1Database,
  fly: PoolFly,
  entries: ReadonlyArray<PoolEntry>,
  now: number,
  sleep: (ms: number) => Promise<void> = (ms) => scheduler.wait(ms),
): Promise<TickReport> {
  const report: TickReport = { ready: 0, removed: 0, created: 0, unhealthy: false }
  const pool = dbOf(db)
  await pool
    .delete(warmMachines)
    .where(and(isNotNull(warmMachines.runId), lt(warmMachines.takenAt, now - TAKEN_KEEP_MS)))
  const rows: Row[] = await pool.select(rowColumns).from(warmMachines)
  const removeFree = async (machineId: string) => {
    if (!(await take(db, machineId))) return
    await fly
      .destroy(machineId)
      .catch((error) =>
        console.log(JSON.stringify({ event: "warm_pool_destroy_failed", machine_id: machineId, cause: String(error) })),
      )
    report.removed++
  }

  // 1. Подготовка: готовой машина становится, когда Fly показал её остановленной.
  const free = rows.filter((row) => row.run_id === null)
  for (const row of free.filter((r) => r.ready_at === null)) {
    const state = await fly.state(row.machine_id)
    if (state === "stopped") {
      await pool
        .update(warmMachines)
        .set({ readyAt: now })
        .where(and(eq(warmMachines.machineId, row.machine_id), isNull(warmMachines.readyAt)))
      row.ready_at = now
      report.ready++
    } else if (state === "absent" || state === "destroyed" || state === "destroying") {
      if (await take(db, row.machine_id)) report.removed++
      row.run_id = "gone"
    } else if (state === "unknown" && now - row.created_at <= PREPARE_TIMEOUT_MS) {
      // Fly не ответил: не повод удалять машину, решит следующий тик.
      continue
    } else if (state !== "created" || now - row.created_at > PREPARE_TIMEOUT_MS) {
      // Неожиданно запущенная платит; зависшая в created не станет готовой.
      await removeFree(row.machine_id)
      row.run_id = "gone"
    }
  }

  // 2. Чистка: прежний образ, пары нет в пуле, сверх размера.
  const stillFree = free.filter((row) => row.run_id === null)
  const surplus = new Set(surplusOf(stillFree, entries))
  for (const machineId of surplus) await removeFree(machineId)
  const kept = stillFree.filter((row) => !surplus.has(row.machine_id))

  // 3. Сверка: машина пула в Fly без строки в D1 (ответ create потерян) — удалить, если она не свежая.
  const known = new Set(rows.map((row) => row.machine_id))
  for (const machine of await fly.listWarm()) {
    if (known.has(machine.id) || now - machine.createdAt < ORPHAN_MIN_AGE_MS) continue
    await fly.destroy(machine.id).catch(() => undefined)
    report.removed++
  }

  // 4. Пополнение: последовательно, не больше MAX_CREATES_PER_TICK, остановка на 429.
  // Сломанный образ одного движка не оставляет без пула другой.
  const unhealthy = new Set(
    entries
      .map(({ image }) => image)
      .filter((image) =>
        poolUnhealthy(
          rows.filter(
            (row) => row.image === image && row.taken_at !== null && now - row.taken_at < UNHEALTHY_WINDOW_MS,
          ),
        ),
      ),
  )
  report.unhealthy = unhealthy.size > 0
  for (const image of unhealthy)
    console.log(JSON.stringify({ event: "warm_pool_unhealthy", streak: UNHEALTHY_STREAK, image }))
  const plan = deficitOf(kept, entries)
    .filter(({ image }) => !unhealthy.has(image))
    .flatMap((entry) => Array.from({ length: entry.count }, () => entry))
    .slice(0, MAX_CREATES_PER_TICK)
  for (const [index, entry] of plan.entries()) {
    if (index > 0) await sleep(CREATE_SPACING_MS)
    const name = `warm-${entry.region}-${entry.size}-${now.toString(36)}-${index}`
    const created = await fly.create(entry.region, entry.size, entry.image, name)
    if (created.kind === "throttled") break
    if (created.kind === "failed") {
      console.log(
        JSON.stringify({
          event: "warm_pool_create_failed",
          region: entry.region,
          size: entry.size,
          reason: created.reason,
        }),
      )
      continue
    }
    await pool.insert(warmMachines).values({
      machineId: created.id,
      region: entry.region,
      size: entry.size,
      image: entry.image,
      version: created.version,
      createdAt: now,
    })
    report.created++
  }
  return report
}

/** Оператор: удалить свободные машины (все или региона). Занятые не трогаются. */
export async function drainWarmPool(db: D1Database, fly: PoolFly, region?: string): Promise<string[]> {
  const rows = await dbOf(db)
    .select({ machine_id: warmMachines.machineId })
    .from(warmMachines)
    .where(and(isNull(warmMachines.runId), region === undefined ? undefined : eq(warmMachines.region, region)))
  const removed: string[] = []
  for (const { machine_id } of rows) {
    if (!(await take(db, machine_id))) continue
    await fly
      .destroy(machine_id)
      .catch((error) =>
        console.log(JSON.stringify({ event: "warm_pool_destroy_failed", machine_id, cause: String(error) })),
      )
    removed.push(machine_id)
  }
  return removed
}

/** Оператор: машины пула с их состоянием в Fly и возрастом. */
export async function warmPoolView(db: D1Database, fly: PoolFly, now: number) {
  const rows = await dbOf(db).select(rowColumns).from(warmMachines).orderBy(asc(warmMachines.createdAt))
  return Promise.all(
    rows.map(async (row) => ({
      machine_id: row.machine_id,
      region: row.region,
      size: row.size,
      image: row.image,
      age_s: Math.round((now - row.created_at) / 1000),
      ready: row.ready_at !== null,
      run_id: row.run_id,
      failed: row.failed_at !== null,
      state: row.run_id === null ? await fly.state(row.machine_id).catch(() => "unknown") : "taken",
    })),
  )
}
