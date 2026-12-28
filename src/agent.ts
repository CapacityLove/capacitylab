// Регион без Fly (AGENT_REGIONS, например «mow» на своей машине в Москве): часть прогона не создаёт
// машину, а ждёт в agent_jobs, пока агент этого региона заберёт её через POST /agent/poll и запустит
// тот же entrypoint.sh генератора (capacitylab-engine из архива).
// Цена, возвраты, старт и результат — как у машины Fly.
import { Hex } from "effect/encoding"
import type { DestroyOptions, GeneratorJob, Launcher, StartOutcome } from "./fly"
import { and, asc, count, eq, exists, inArray, isNotNull, lt, notInArray, or, type SQL } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { ACTIVE_RUN_STATUSES, agentJobs, dbOf, runRegions, runs, type Db } from "./db"
import { HttpError } from "./http"
import { engineFits, type EngineLoad } from "./rules"
import type { AgentPoll } from "./schema"
import { noWaker, type VmWaker, type WakeOutcome } from "./yandex"

/** id машины части в run_parts/runs: по префиксу запускатель отличает задание агента от машины Fly. */
export const AGENT_MACHINE_PREFIX = "agent:"

/**
 * Что тянет машина агента (2 vCPU / 4 ГБ): частота и сессии, как у машины Fly performance-2x того же размера
 * (`engineFits`). Длительность не ограничена сверх общего потолка сервиса и ключа: машина постоянная.
 */
export const AGENT_CPUS = 2
/** Цена минуты прогона на машине агента — одна и та же, сколько бы он ни шёл. */
export const AGENT_CREDITS_PER_MINUTE = 1

export type AgentLoad = { readonly engine: EngineLoad }

export const agentFits = (load: AgentLoad): boolean => engineFits(load.engine, AGENT_CPUS)

/** Что машина агента берёт — для текста отказа `region_capacity`. */
export const agentCapacityText = (load: AgentLoad): string =>
  `the rate and sessions of a ${AGENT_CPUS}-vCPU machine (this run: ${load.engine.requestRate} requests/s, ${load.engine.perIterationRate} it/s with per-iteration connections, ${load.engine.sessions} sessions)`

/** Коды регионов агентов из AGENT_REGIONS через запятую; пусто — регионов агентов нет. */
export const agentRegionsOf = (env: Pick<Env, "AGENT_REGIONS">): string[] =>
  (env.AGENT_REGIONS ?? "")
    .split(",")
    .map((code) => code.trim())
    .filter((code) => code !== "")

/** Сколько Worker ждёт, пока агент подтвердит остановку генератора (опрос раз в 2 с). */
const AGENT_STOP_CONFIRM_MS = 15_000

/** Задание, выданное агенту, о котором агент не сообщает как об идущем дольше этого, считается закончившимся. */
const AGENT_LOST_AFTER_MS = 15_000

/** Как часто Worker проверяет, подтвердил ли агент остановку. */
const AGENT_STOP_POLL_MS = 1_000

/** Попыток выдать задания на столько больше свободных слотов: задание, перехваченное другим агентом, слот не занимает. */
const EXTRA_CLAIM_ATTEMPTS = 3

export function agentLauncher(
  db: D1Database,
  {
    now = Date.now,
    wait = (ms) => scheduler.wait(ms),
    wake = noWaker,
  }: {
    now?: () => number
    wait?: (ms: number) => Promise<void>
    /** Будит спящую машину региона (src/yandex.ts); сбой не мешает заданию — повторит cron. */
    wake?: VmWaker
  } = {},
): Launcher {
  return {
    async start(job: GeneratorJob): Promise<StartOutcome> {
      const id = crypto.randomUUID()
      try {
        await dbOf(db)
          .insert(agentJobs)
          .values({
            id,
            runId: job.runId,
            region: job.region,
            jobUrl: job.jobUrl,
            resultUrl: job.resultUrl,
            runToken: job.runToken,
            maxSeconds: job.maxSeconds,
            status: "queued",
            createdAt: now(),
          })
          .run()
      } catch (error) {
        // Записи нет — задания нет: агент его не получит, прогон закроется с возвратом.
        return { kind: "refused", reason: String(error).slice(0, 300) }
      }
      // Задание уже в очереди: машина, проснувшись, заберёт его в окно старта (холодный старт ≈ 40 с).
      await wakeLogged(wake, job.region)
      return { kind: "started", machineId: `${AGENT_MACHINE_PREFIX}${id}` }
    },
    // Как у Fly: уничтожение подтверждено, только когда генератор не идёт. Невыданное задание гасится
    // сразу; выданное агент останавливает при следующем опросе (раз в 2 с) и сообщает в finished.
    // Не подтвердил за 15 с — бросаем: возврат подождёт, stop ответит stop_unconfirmed, reconcile повторит.
    async destroy(runId: string): Promise<void> {
      const jobs = dbOf(db)
      await jobs.batch([
        jobs
          .update(agentJobs)
          .set({ status: "expired", runToken: null })
          .where(and(eq(agentJobs.runId, runId), eq(agentJobs.status, "queued"))),
        jobs
          .update(agentJobs)
          .set({ stopRequested: true })
          .where(and(eq(agentJobs.runId, runId), eq(agentJobs.status, "running"))),
      ])
      const deadline = now() + AGENT_STOP_CONFIRM_MS
      while (true) {
        const [alive] = await jobs
          .select({ n: count() })
          .from(agentJobs)
          .where(and(eq(agentJobs.runId, runId), inArray(agentJobs.status, ["queued", "running"])))
        if ((alive?.n ?? 0) === 0) return
        if (now() >= deadline) throw new Error(`agent did not confirm the stop of run ${runId}`)
        await wait(AGENT_STOP_POLL_MS)
      }
    },
  }
}

async function wakeLogged(wake: VmWaker, region: string): Promise<WakeOutcome | undefined> {
  try {
    return await wake(region)
  } catch (error) {
    console.log(JSON.stringify({ event: "agent_vm_wake_failed", region, cause: String(error).slice(0, 300) }))
    return undefined
  }
}

/**
 * Шаг cron: разбудить машины регионов, где ждут задания живых прогонов. Подстраховка запуска из
 * agentLauncher.start: API облака сбоил или машина как раз выключалась. Возвращает, скольких разбудил.
 */
export async function wakeAgentVms(db: D1Database, wake: VmWaker): Promise<number> {
  const jobs = dbOf(db)
  const rows = await jobs
    .selectDistinct({ region: agentJobs.region })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.status, "queued"),
        isNotNull(agentJobs.runToken),
        inArray(agentJobs.runId, jobs.select({ id: runs.id }).from(runs).where(eq(runs.status, "starting"))),
      ),
    )
  let started = 0
  for (const { region } of rows) if ((await wakeLogged(wake, region)) === "started") started++
  return started
}

/** Часть в регионе агента идёт к агенту, остальные — к Fly; уничтожение — у обоих, кому есть что уничтожать. */
export function routedLauncher(fly: Launcher, agent: Launcher, agentRegions: ReadonlyArray<string>): Launcher {
  if (agentRegions.length === 0) return fly
  return {
    start: (job) => (agentRegions.includes(job.region) ? agent.start(job) : fly.start(job)),
    async destroy(runId: string, options?: DestroyOptions): Promise<void> {
      const known = options?.machineIds ?? []
      const flyIds = known.filter((id) => !id.startsWith(AGENT_MACHINE_PREFIX))
      // Все известные части — у агента: к Fly не ходим, иначе его сбой задержал бы возврат за чужой прогон.
      const agentOnly = known.length > 0 && flyIds.length === 0
      const results = await Promise.allSettled([
        agent.destroy(runId),
        agentOnly
          ? Promise.resolve()
          : fly.destroy(runId, { ...options, ...(known.length > 0 ? { machineIds: flyIds } : {}) }),
      ])
      const failed = results.find((result) => result.status === "rejected")
      if (failed !== undefined) throw (failed as PromiseRejectedResult).reason
    },
  }
}

/** Где в R2 лежит архив generator/ под тегом образа: его кладёт деплой, агент скачивает через Worker. */
export const agentBundleKey = (tag: string) => `agent-bundles/${tag}.tgz`

/** Тег генератора — тег образа Fly (FLY_IMAGE): машины Fly и агенты исполняют один и тот же generator/. */
export const generatorTagOf = (env: Pick<Env, "FLY_IMAGE">) => env.FLY_IMAGE.slice(env.FLY_IMAGE.lastIndexOf(":") + 1)

export type AgentStart = {
  id: string
  /** Тег архива generator/, которым агент запускает это задание (GET /agent/bundle/:tag). */
  bundle: string
  /** sha256 этого архива от деплоя (AGENT_BUNDLE_SHA256): агент сверяет архив из R2 до распаковки. */
  bundle_sha256: string
  env: { JOB_URL: string; RESULT_URL: string; RUN_TOKEN: string; MAX_SECONDS: string }
}

const busy = alias(runs, "busy")

/** Живой прогон `busy` идёт в одном из `regions` (регион прогона или его части). */
const busyIn = (db: Db, regions: string[]): SQL =>
  and(
    inArray(busy.status, ACTIVE_RUN_STATUSES),
    exists(
      db
        .select({ region: runRegions.region })
        .from(runRegions)
        .where(and(eq(runRegions.runId, busy.id), inArray(runRegions.region, regions))),
    ),
  )!

/**
 * Какой-то из `regions` занят живым прогоном. Машина агента держит один прогон (агент запущен с SLOTS=1); условие
 * стоит и в самой вставке прогона (createRun).
 */
export const agentRegionsTaken = (db: Db, regions: string[]): SQL =>
  exists(db.select({ id: busy.id }).from(busy).where(busyIn(db, regions)))

/** Первый занятый регион из `regions`; undefined — все свободны. */
export async function agentRegionTaken(db: Db, regions: string[]): Promise<string | undefined> {
  for (const region of regions) {
    const [taken] = await db
      .select({ id: busy.id })
      .from(busy)
      .where(busyIn(db, [region]))
      .limit(1)
    if (taken !== undefined) return region
  }
  return undefined
}

/**
 * Токен агента региона: HMAC-SHA256(AGENT_TOKEN, регион) в hex. Агент одного региона не может назваться
 * другим и забрать его задания; общий AGENT_TOKEN остаётся только у Worker и оператора.
 */
export async function agentTokenFor(master: string, region: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(master),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(region))
  return Hex.encode(new Uint8Array(mac))
}

/**
 * Части прогона в регионах агентов: ключ без static_egress (у агента нет статического IP), регион
 * свободен (одна машина) и нагрузка части помещается в машину. Части в регионах Fly пропускаются.
 */
export async function requireAgentRegions(
  env: Pick<Env, "AGENT_REGIONS" | "DB">,
  staticEgress: boolean,
  parts: ReadonlyArray<{ region: string; load: AgentLoad }>,
): Promise<void> {
  const agentRegions = agentRegionsOf(env)
  const agentParts = parts.filter((part) => agentRegions.includes(part.region))
  if (agentParts.length === 0) return
  const first = agentParts[0]!.region
  if (staticEgress) {
    throw new HttpError(
      422,
      "region_unsupported",
      `Region ${first} has no static egress IP: a key with static_egress runs only from regions with a static egress IP (STATIC_EGRESS_REGIONS).`,
      { region: first },
    )
  }
  const region = await agentRegionTaken(
    dbOf(env.DB),
    agentParts.map((part) => part.region),
  )
  if (region !== undefined) {
    throw new HttpError(
      409,
      "region_busy",
      `A run is already in progress in region ${region}, which has one machine. Wait (--wait-for-slot 30m) or pick another region.`,
      { region },
    )
  }
  const oversized = agentParts.find((part) => !agentFits(part.load))
  if (oversized !== undefined) {
    throw new HttpError(
      422,
      "region_capacity",
      `Region ${oversized.region} takes runs within ${agentCapacityText(oversized.load)}. Lower the load or add a Fly region to regions.`,
      { region: oversized.region },
    )
  }
}

/**
 * Один опрос агента: отметить закончившиеся задания, выдать до `free` новых (токен прогона уходит
 * агенту и стирается из базы) и назвать идущие задания, которые надо остановить.
 */
export async function agentPoll(
  db: D1Database,
  input: typeof AgentPoll.Type,
  now: number,
  bundle: { tag: string; sha256: string },
): Promise<{ start: AgentStart[]; stop: string[] }> {
  const jobs = dbOf(db)
  const finished = [...(input.finished ?? [])]
  const running = [...(input.running ?? [])]
  const active = jobs.select({ id: runs.id }).from(runs).where(inArray(runs.status, ACTIVE_RUN_STATUSES))
  const agentsOwn = and(eq(agentJobs.agentId, input.agent_id), eq(agentJobs.region, input.region))
  await jobs.batch([
    jobs
      .update(agentJobs)
      .set({ status: "finished", runToken: null })
      .where(and(agentsOwn, inArray(agentJobs.id, finished))),
    // Прогон закрылся, а задание никто не забрал: токен больше не нужен никому.
    jobs
      .update(agentJobs)
      .set({ status: "expired", runToken: null })
      .where(and(eq(agentJobs.status, "queued"), notInArray(agentJobs.runId, active))),
    // Выданное задание, которого агент не называет идущим (ответ с ним потерялся, юнит упал, агент
    // перезапускали), закончилось: иначе остановка прогона ждала бы его вечно.
    jobs
      .update(agentJobs)
      .set({ status: "finished" })
      .where(
        and(
          agentsOwn,
          eq(agentJobs.status, "running"),
          lt(agentJobs.claimedAt, now - AGENT_LOST_AFTER_MS),
          notInArray(agentJobs.id, running),
        ),
      ),
  ])
  const stopRows = await jobs
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        agentsOwn,
        inArray(agentJobs.id, running),
        or(eq(agentJobs.stopRequested, true), notInArray(agentJobs.runId, active)),
      ),
    )

  const start: AgentStart[] = []
  // Попыток чуть больше слотов: задание, которое в ту же секунду забрал другой агент, не занимает слот.
  for (let attempt = 0; start.length < input.free && attempt < input.free + EXTRA_CLAIM_ATTEMPTS; attempt++) {
    const next = await jobs
      .select({
        id: agentJobs.id,
        jobUrl: agentJobs.jobUrl,
        resultUrl: agentJobs.resultUrl,
        runToken: agentJobs.runToken,
        maxSeconds: agentJobs.maxSeconds,
      })
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.region, input.region),
          eq(agentJobs.status, "queued"),
          eq(agentJobs.stopRequested, false),
          isNotNull(agentJobs.runToken),
        ),
      )
      .orderBy(asc(agentJobs.createdAt))
      .get()
    if (next === undefined || next.runToken === null) break
    // Забирает тот, чей UPDATE изменил строку: второй агент в ту же секунду получит следующее задание.
    const claimed = await jobs
      .update(agentJobs)
      .set({ status: "running", agentId: input.agent_id, claimedAt: now, runToken: null })
      .where(and(eq(agentJobs.id, next.id), eq(agentJobs.status, "queued")))
      .run()
    if (claimed.meta.changes !== 1) continue
    start.push({
      id: next.id,
      bundle: bundle.tag,
      bundle_sha256: bundle.sha256,
      env: {
        JOB_URL: next.jobUrl,
        RESULT_URL: next.resultUrl,
        RUN_TOKEN: next.runToken,
        MAX_SECONDS: String(next.maxSeconds),
      },
    })
  }
  return { start, stop: stopRows.map((row) => row.id) }
}
