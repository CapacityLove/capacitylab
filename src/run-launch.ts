// Приём прогона: повтор по Idempotency-Key, правила, списание и запись одной транзакцией D1,
// запуск машин генератора (src/runs.ts — что дальше с прогоном).
import { DEMO_HOST, DEMO_ORIGIN } from "../shared/demo"
import { scenarioPlanOf } from "../shared/views/scenario"
import {
  AGENT_CREDITS_PER_MINUTE,
  agentRegionsOf,
  agentRegionsTaken,
  agentRegionTaken,
  generatorTagOf,
  requireAgentRegions,
} from "./agent"
import {
  and,
  count,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  not,
  sql,
  sum,
  type SQL,
} from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import {
  accessKeys,
  ACTIVE_RUN_STATUSES,
  chargedRun,
  dbOf,
  isActiveRun,
  keys,
  rowFields,
  runLoad,
  runParts,
  runs,
  runServerMetrics,
  runTargets,
  scheduledRuns,
  type Db,
  type RunRow,
} from "./db"
import { factDeletes, factInserts, runFactsOf, type RunFacts } from "./run-facts"
import { runSpecOf } from "./stored"
import type { Launcher } from "./fly"
import type { CreditsPort } from "./credits"
import { CreditsUnavailable, KeyId, RunId } from "../shared/credits"
import { HttpError, randomToken, sha256Hex } from "./http"
import { requireOwnAddresses, requireProof, requireTargetProof, type Prover } from "./proof"
import { requireWindows } from "./windows"
import { keyPeriodBudget, keyRunBudget } from "./key-limits"
import { planDigestOf } from "../shared/plan-digest"
import { stashSpec } from "./spec-store"
import { serverMetricsInsert } from "./server-metrics"
import type { ServerMetricsSource } from "../shared/analysis/server-metrics"
import { scenarioKeyOf } from "./summary-store"
import { scenarioOutline } from "../shared/analysis/scenario"
import { planCapabilities } from "../shared/capabilities"
import { withArmed } from "../shared/armed"
import { LIVE_CONTROL, liveControlOf } from "../shared/live-control"
import { MEDIA_MEMBERS_PER_MACHINE, MEDIA_VIDEO_STREAMS_PER_MACHINE, type AnalyzedSpec } from "../shared/admission"
import { mediaMembersOf } from "../shared/engine-load"
import { shareOf } from "../shared/generator-size"
import { CLOUD_ENGINE, type EngineId, ENGINES, engineCan, withRunTags } from "../shared/requirements"
import { agreedRateOf, highRateRefusal, isHighRate, loadedHostsOf, targetLimitsOf } from "./target-limits"
import { engineBuildOf, engineOf, imageOf } from "./engine-choice"
import {
  admit,
  machineSeconds,
  paidSeconds,
  creditsPerMinute,
  DEFAULT_MAX_CONCURRENT_RUNS,
  executionSegments,
  loadsDemo,
  OPEN_REQUEST_RATE,
  partGuest,
  partPrice,
  planRegions,
  provenNames,
  requireSplittable,
  requireNoEmptyPart,
  requireSearchSplits,
  selectGeneratorGuest,
  type KeyGrant,
  type Limits,
  type RegionShare,
} from "./rules"
import { secretTableSlots } from "../shared/program/secret-table"
import type { RunRequest } from "./schema"
import {
  hasParts,
  type PublicRunSpec,
  operationsOf,
  scheduleOf,
  type StoredJobPayload,
  CLAIM_CLOSE_MS,
  START_GRACE_MS,
  START_DELAY_MS,
  WINDOW_FINISH_MS,
  findRun,
  closeRun,
  releaseRun,
} from "./runs"

const publicSpecOf = (analyzed: AnalyzedSpec): PublicRunSpec => ({
  target_origin: analyzed.targetOrigin,
  ...(analyzed.targetOrigins.length > 1 ? { target_origins: analyzed.targetOrigins } : {}),
  digest: analyzed.digest,
  workflows: analyzed.workflows,
  rps: analyzed.rps,
  duration_s: analyzed.durationS,
  planned_iterations: analyzed.plannedIterations,
  smoke: analyzed.smoke,
  credits_per_minute: creditsPerMinute(analyzed),
  ...(analyzed.overheadS !== undefined ? { overhead_s: analyzed.overheadS } : {}),
  ...(analyzed.drainS !== undefined ? { drain_s: analyzed.drainS } : {}),
  ...(analyzed.startWaitS !== undefined ? { armed: { max_wait_s: analyzed.startWaitS } } : {}),
  ...(analyzed.closedUsers !== undefined
    ? {
        closed: {
          users: analyzed.closedUsers,
          ...(analyzed.closedMaxRate !== undefined ? { max_rate: analyzed.closedMaxRate } : {}),
        },
      }
    : {}),
})

/** Машина генератора живёт сверх длительности столько секунд (MAX_SECONDS): минута на сводку. */
const GENERATOR_FINISH_S = WINDOW_FINISH_MS / 1000

/**
 * Срок машины генератора MAX_SECONDS: длительность, setup и teardown, доработка итераций движка (удержание
 * сессий, сроки шагов) и минута на сводку. На этом сроке генератор обрывает прогон.
 */
export const generatorMaxSeconds = (analyzed: Pick<AnalyzedSpec, "durationS" | "overheadS" | "drainS">): number =>
  machineSeconds(analyzed) + GENERATOR_FINISH_S

type CreateRunInput = {
  env: Env
  launcher: Launcher
  /** Модель счёта: списывает цену и создаёт прогон (`Launching`) после записи заявки. */
  credits: CreditsPort
  prove: Prover
  /** `access` — ключ доступа запроса (null — сессия или запуск до scoped-keys): прогон помнит его id. */
  key: KeyGrant & { id: string; access?: { readonly id: string } | null }
  hard: Limits
  idempotencyKey: string
  request: RunRequest
  origin: string
  now: number
}

/** Прогон, который уже приняли и записали: всё, что нужно для запуска машин. */
type Accepted = {
  input: CreateRunInput
  db: Db
  engine: EngineId
  analyzed: Omit<ReturnType<typeof admit>, "unlistedOrigins">
  runId: string
  runToken: string
  region: string
  partPlans: PartPlan[]
  allowOverlap: boolean
  origins: string[]
}

type PartPlan = ReturnType<typeof partPlansOf>[number]

/** Прогон этого ключа с этим Idempotency-Key; тот же ключ с другим описанием — 409. */
async function findReplay(db: Db, keyId: string, idempotencyKey: string, specHash: string): Promise<RunRow | null> {
  const [existing] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.keyId, keyId), eq(runs.idempotencyKey, idempotencyKey)))
    .limit(1)
  if (existing !== undefined && existing.deletedAt !== null)
    throw new HttpError(409, "run_deleted", "The run of this Idempotency-Key was deleted: use a new key.", {
      run_id: existing.id,
    })
  if (existing !== undefined && existing.specHash !== specHash) {
    throw new HttpError(
      409,
      "idempotency_key_reused",
      "This Idempotency-Key was already used for a different load description.",
      {
        run_id: existing.id,
      },
    )
  }
  return existing ?? null
}

/** Ключом уже поставлено расписание: прогон с тем же ключом стал бы вторым списанием. */
async function requireUnscheduledKey(db: Db, keyId: string, idempotencyKey: string): Promise<void> {
  const [scheduled] = await db
    .select({ id: scheduledRuns.id })
    .from(scheduledRuns)
    .where(and(eq(scheduledRuns.keyId, keyId), eq(scheduledRuns.idempotencyKey, idempotencyKey)))
    .limit(1)
  if (scheduled !== undefined) {
    throw new HttpError(409, "idempotency_key_reused", "This Idempotency-Key was already used for a scheduled run.", {
      schedule_id: scheduled.id,
    })
  }
}

async function requireBaseline(db: Db, keyId: string, baselineRunId: string | undefined): Promise<void> {
  if (baselineRunId === undefined) return
  const [baseline] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, baselineRunId), eq(runs.keyId, keyId), eq(runs.status, "done"), isNull(runs.deletedAt)))
    .limit(1)
  if (baseline === undefined) {
    throw new HttpError(404, "baseline_not_found", "No such baseline among this key's finished runs.")
  }
}

/**
 * Части прогона: у каждой своя машина, ставка, цена и доля плана. У прогона на одной машине — одна часть
 * с весом 1 и машиной по всему плану.
 */
function partPlansOf(env: Env, analyzed: AnalyzedSpec, shares: RegionShare[], totalWeight: number) {
  const { segments } = executionSegments(shares)
  return shares.map((share, index) => {
    // Равные машины одного региона: размер — по нагрузке одной из них (у медиа — по её целым комнатам).
    const guest =
      shares.length === 1
        ? selectGeneratorGuest(analyzed)
        : analyzed.machines === undefined
          ? partGuest(analyzed, share.weight / totalWeight)
          : selectGeneratorGuest({
              engine: analyzed.machines.load,
              ...(analyzed.sizing === undefined ? {} : { sizing: analyzed.sizing }),
            })
    // Часть на машине агента платит её ставку, а не ставку машины Fly того же размера.
    const rate = agentRegionsOf(env).includes(share.region) ? AGENT_CREDITS_PER_MINUTE : guest.cpus
    return {
      ...share,
      part: index,
      segment: segments[index]!,
      guest,
      creditsPerMinute: rate,
      price: partPrice(analyzed, rate),
      token: randomToken(),
    }
  })
}

/**
 * На каких машинах пойдёт прогон и сколько он стоит: одно правило для запуска, расписания и программы. Smoke — одна
 * итерация каждого сценария: она достаётся одной машине, из региона с наибольшим весом. Больше одной машины в регионе
 * (many-machines, media-machines) — N машин с равными долями; комнаты медиа целиком на одной. Прогон, который на несколько
 * машин не делится, — отказ до списания.
 */
export function machinesOf(
  env: Env,
  analyzed: AnalyzedSpec,
  plan: RegionShare[],
  spec: RunRequest["spec"],
  engine: EngineId,
) {
  const heaviest = plan.reduce((best, part) => (part.weight > best.weight ? part : best))
  const machines = analyzed.smoke ? 1 : (analyzed.machines?.count ?? 1)
  const media = mediaMembersOf(spec) > 0
  if (machines > 1 && media) requireMediaMachinesFit(env, plan, machines)
  const shares =
    machines > 1
      ? Array.from({ length: machines }, () => ({ region: heaviest.region, weight: 1 }))
      : plan.length > 1 && !analyzed.smoke
        ? plan
        : [heaviest]
  const multi = shares.length > 1
  if (multi) requireSplittable(analyzed, engine)
  if (multi && (machines === 1 || !media)) requireNoEmptyPart(spec, shares)
  requireSearchSplits(spec, multi)
  const totalWeight = shares.reduce((sum, part) => sum + part.weight, 0)
  const partPlans = partPlansOf(env, analyzed, shares, totalWeight)
  return {
    shares,
    multi,
    machines,
    totalWeight,
    partPlans,
    price: partPlans.reduce((sum, part) => sum + part.price, 0),
  }
}

/** Выше обычного потолка и больше одной машины на Blood: чего не хватает прогону. Отказ — до сети и до списания. */
export async function requireHighRateAllowed(
  db: Db,
  request: RunRequest,
  key: { readonly id: string },
  engine: EngineId,
  run: { analyzed: AnalyzedSpec; machines: number; price: number; startAt: number },
) {
  const limits = await targetLimitsOf(db, key.id)
  const endsAt = run.startAt + runWindowMs(run.analyzed)
  const refused = highRateRefusal({
    ...run,
    plan: request.spec,
    engine,
    maxPrice: request.max_price_credits,
    limits,
    endsAt,
  })
  if (refused !== undefined) throw refused
  return {
    high: engine !== CLOUD_ENGINE && isHighRate(request.spec, run.analyzed),
    /** Предел каждого хоста на время прогона; учебный магазин общий, у него свои правила. */
    agreed: Object.fromEntries(
      loadedHostsOf(request.spec)
        .filter((host) => host !== DEMO_HOST)
        .map((host) => [host, agreedRateOf(limits, host, endsAt)]),
    ),
  }
}

/** Сколько окна занимает прогон: сам прогон, ожидание команды старта, запуск генератора (до START_GRACE_MS) и его минута на завершение. */
export const runWindowMs = (
  analyzed: Pick<AnalyzedSpec, "durationS" | "overheadS" | "drainS" | "startWaitS">,
): number => paidSeconds(analyzed) * 1000 + START_GRACE_MS + WINDOW_FINISH_MS

/**
 * Генератор получает ровно тот origin, который проверен: не исходную строку клиента. Метки прогона нужны экспорту
 * OTLP, в плане клиента их нет; движок Go поля не знает.
 */
async function jobPayloadJsonOf(env: Env, runId: string, runRequest: RunRequest, engine: EngineId): Promise<string> {
  const plan = withRunTags(runRequest.spec, runRequest.tags, ENGINES[engine].capabilities)
  const payload: StoredJobPayload = {
    run_id: runId,
    plan: await stashSpec(env.REPORTS, {
      ...plan,
      targets: Object.fromEntries(Object.entries(plan.targets).map(([id, raw]) => [id, new URL(raw).origin])),
      ...(plan.targetPools === undefined
        ? {}
        : {
            targetPools: Object.fromEntries(
              Object.entries(plan.targetPools).map(([id, pool]) => [
                id,
                pool.map(({ url, weight }) => ({ url: new URL(url).origin, weight })),
              ]),
            ),
          }),
    }),
    ...(runRequest.secrets !== undefined || runRequest.secret_data !== undefined
      ? { secrets: { ...runRequest.secrets, ...secretTableSlots(plan.secretData ?? {}, runRequest.secret_data ?? {}) } }
      : {}),
  }
  return JSON.stringify(payload)
}

/** Очерк сценария для сравнения прогонов: без него прогон идёт как шёл, поэтому сбой хранилища — только строка лога. */
const keepScenario = async (env: Env, run: { readonly id: string; readonly keyId: string }, request: RunRequest) => {
  try {
    await env.REPORTS.put(scenarioKeyOf(run), JSON.stringify(scenarioOutline(request.spec, request.secrets)), {
      httpMetadata: { contentType: "application/json" },
    })
  } catch (error) {
    console.log(JSON.stringify({ event: "scenario_not_kept", run_id: run.id, cause: String(error) }))
  }
}

/** Идущий не-smoke прогон `table` ключа `keyId`, кроме `runId`, на один из хостов `origins`. */
const peer = alias(runs, "peer")
const overlapping = (
  db: Db,
  table: typeof runs | typeof peer,
  of: { runId: string; keyId: string; origins: string[] },
): SQL =>
  and(
    eq(table.keyId, of.keyId),
    ne(table.id, of.runId),
    inArray(table.status, ACTIVE_RUN_STATUSES),
    eq(table.smoke, false),
    exists(
      db
        .select({ origin: runTargets.origin })
        .from(runTargets)
        .where(and(eq(runTargets.runId, table.id), inArray(runTargets.origin, of.origins))),
    ),
  )!

const overlapExists = (db: Db, of: { runId: string; keyId: string; origins: string[] }): SQL =>
  exists(
    db
      .select({ id: peer.id })
      .from(peer)
      .where(overlapping(db, peer, of)),
  )

/** Хосты, где вместе с идущими прогонами всех ключей запросов стало бы больше согласованного. Одним JSON: у D1 предел параметров. */
const overAgreed = (db: Db, requestRate: number, agreed: Record<string, number>) => {
  const active = db
    .select({ rate: sql<number>`coalesce(${sum(runLoad.requestRate)}, 0)` })
    .from(runLoad)
    .innerJoin(peer, eq(peer.id, runLoad.runId))
    .where(and(sql`${runLoad.host} = agreed.key`, inArray(peer.status, ACTIVE_RUN_STATUSES)))
  return db
    .select({ host: sql<string>`agreed.key`.as("host"), limit: sql<number>`agreed.value`.as("limit") })
    .from(sql`json_each(${JSON.stringify(agreed)}) AS agreed`)
    .where(sql`${active} + ${requestRate} > agreed.value`)
}

/**
 * Части прогона: вставляются в той же транзакции и только вместе с прогоном. Запросы drizzle — thenable: их
 * строят после хешей, а не в async-функции, иначе await их бы выполнил.
 */
const partInserts = (db: Db, runId: string, partPlans: PartPlan[], tokenHashes: string[]) =>
  partPlans.map((part, index) =>
    db.insert(runParts).select(
      db
        .select(
          rowFields(runParts, {
            runId,
            part: part.part,
            region: part.region,
            weight: part.weight,
            segment: part.segment,
            tokenHash: tokenHashes[index]!,
            creditsPerMinute: part.creditsPerMinute,
            price: part.price,
            status: "starting",
          }),
        )
        .from(runs)
        .where(eq(runs.id, runId)),
    ),
  )

/**
 * Резерв прогона одной транзакцией D1: прогон появляется (с `charged_at = NULL`), только если ключ не отозван,
 * хватает слотов параллельности и свободного rps ключа, и нет случайного оверлапа на тот же хост. Баланс здесь не
 * проверяется: цену списывает модель счёта после записи (`launchInModel`).
 * Полный план и secrets кладутся только в job_payload и стираются при claimPartJob / fail / stop.
 * Возвращает, сколько прогонов вставлено (0 — отказ одного из условий или гонка).
 */
async function insertRun(
  db: Db,
  row: {
    keyId: string
    accessKeyId: string | null
    idempotencyKey: string
    runId: string
    runToken: string
    publicSpecJson: string
    name: string | null
    note: string | null
    facts: RunFacts
    specHash: string
    jobPayloadJson: string
    price: number
    now: number
    activeRps: number
    origins: string[]
    smoke: boolean
    allowOverlap: boolean
    agentRegions: string[]
    partPlans: PartPlan[]
    load: { hosts: string[]; requestRate: number }
    serverMetrics: ServerMetricsSource | undefined
    /** Предел запросов/с каждого хоста на все прогоны; undefined — сервис выше обычного потолка не пускает. */
    agreed: Record<string, number> | undefined
  },
): Promise<number> {
  const activeOfKey = and(eq(runs.keyId, row.keyId), inArray(runs.status, ACTIVE_RUN_STATUSES))
  const runTokenHash = await sha256Hex(row.runToken)
  const tokenHashes = await Promise.all(row.partPlans.map((part) => sha256Hex(part.token)))
  try {
    const run = db
      .insert(runs)
      .select(
        db
          .select(
            rowFields(runs, {
              id: row.runId,
              keyId: row.keyId,
              idempotencyKey: row.idempotencyKey,
              spec: row.publicSpecJson,
              specHash: row.specHash,
              name: row.name,
              note: row.note,
              jobPayload: row.jobPayloadJson,
              rps: row.activeRps,
              price: row.price,
              status: "starting",
              runTokenHash,
              createdAt: row.now,
              seq: sql`${db
                .select({ next: sql`coalesce(${max(runs.seq)}, 0) + 1` })
                .from(runs)
                .where(eq(runs.keyId, row.keyId))}`,
              accessKeyId: row.accessKeyId,
              ...row.facts.columns,
            }),
          )
          .from(keys)
          .where(
            and(
              eq(keys.id, row.keyId),
              isNull(keys.revokedAt),
              lt(db.select({ n: count() }).from(runs).where(activeOfKey), keys.maxConcurrentRuns),
              lte(
                sql`${db
                  .select({ rps: sql`coalesce(${sum(runs.rps)}, 0)` })
                  .from(runs)
                  .where(activeOfKey)} + ${row.activeRps}`,
                keys.maxRps,
              ),
              row.smoke || row.allowOverlap ? undefined : not(overlapExists(db, row)),
              not(agentRegionsTaken(db, row.agentRegions)),
              row.agreed === undefined ? undefined : not(exists(overAgreed(db, row.load.requestRate, row.agreed))),
            ),
          ),
      )
      .returning({ id: runs.id })
    // Новый прогон помечается overlapped сразу. Идущие прогоны на тот же хост помечает markOverlappedPeers после запуска.
    const mark =
      !row.smoke && row.allowOverlap
        ? [
            db
              .update(runs)
              .set({ overlapped: true })
              .where(and(eq(runs.id, row.runId), overlapExists(db, row))),
          ]
        : []
    const [inserted] = await db.batch([
      run,
      ...factInserts(db, row.runId, row.facts, row.load),
      ...mark,
      ...partInserts(db, row.runId, row.partPlans, tokenHashes),
      ...(row.serverMetrics === undefined ? [] : [serverMetricsInsert(db, row.runId, row.serverMetrics)]),
    ])
    return inserted.length
  } catch (error) {
    // Гонка двух одновременных запросов: уникальные индексы откатили транзакцию целиком.
    if (!String(error).includes("UNIQUE")) throw error
    return 0
  }
}

type ActiveRun = { id: string; rps: number; spec: string }

/** Идущий прогон ключа на тот же хост без allowOverlap — 409 host_busy. */
function requireNoOverlap(activeRuns: ActiveRun[], analyzed: AnalyzedSpec, origin: string): void {
  const originSet = new Set(analyzed.targetOrigins)
  const overlapping = activeRuns.find((row) => {
    const other = runSpecOf(row.spec)
    if (other.smoke) return false
    const otherOrigins = other.target_origins ?? [other.target_origin]
    return otherOrigins.some((o) => originSet.has(o))
  })
  if (overlapping === undefined) return
  const other = runSpecOf(overlapping.spec)
  const shared = (other.target_origins ?? [other.target_origin]).find((o) => originSet.has(o)) ?? analyzed.targetOrigin
  if (shared === DEMO_ORIGIN)
    throw new HttpError(
      409,
      "demo_limit",
      `The training shop ${DEMO_HOST} takes one run of an account at a time, and ${overlapping.id} is on it. Wait for it (--wait-for-slot 5m).`,
      { run_id: overlapping.id, host: shared, status_url: `${origin}/runs/${overlapping.id}` },
    )
  throw new HttpError(
    409,
    "host_busy",
    `A run is already loading ${shared} (${overlapping.id}). Wait for it (--wait-for-slot 30m), or set x-capacitylab-load.allowOverlap: true in LOAD/scenario.arazzo.yaml (or --allow-overlap) if you mean to overlap the load.`,
    {
      run_id: overlapping.id,
      host: shared,
      status_url: `${origin}/runs/${overlapping.id}`,
    },
  )
}

function requireFreeSlot(activeRuns: ActiveRun[], key: KeyGrant, origin: string): void {
  const maxConcurrent = key.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS
  if (activeRuns.length < maxConcurrent) return
  const first = activeRuns[0]!
  throw new HttpError(
    409,
    "too_many_active_runs",
    `The key already has ${activeRuns.length} of ${maxConcurrent} concurrent runs. Wait for one to finish (--wait-for-slot 30m), stop one, or write to support@capacitylab.dev to raise max_concurrent_runs.`,
    {
      run_id: first.id,
      active_run_ids: activeRuns.map((row) => row.id),
      max_concurrent_runs: maxConcurrent,
      status_url: `${origin}/runs/${first.id}`,
    },
  )
}

function requireFreeRps(activeRuns: ActiveRun[], key: KeyGrant, activeRps: number, origin: string): void {
  const activeRpsSum = activeRuns.reduce((sum, row) => sum + row.rps, 0)
  if (activeRpsSum + activeRps <= key.maxRps) return
  const first = activeRuns[0]
  throw new HttpError(
    409,
    "rps_busy",
    `Not enough free rps on the key: ${activeRpsSum} of ${key.maxRps} rps in use, the new run asks for ${activeRps} rps. Wait for a run to finish (--wait-for-slot 30m) or write to support@capacitylab.dev to raise max_rps.`,
    {
      ...(first ? { run_id: first.id, status_url: `${origin}/runs/${first.id}` } : {}),
      active_rps: activeRpsSum,
      available_rps: Math.max(0, key.maxRps - activeRpsSum),
      max_rps: key.maxRps,
    },
  )
}

/** Вставка не прошла: назвать условие, которое её не пустило (порядок проверок — как в отказе клиенту). */
async function explainRefusal(
  input: CreateRunInput,
  db: Db,
  refusal: {
    analyzed: AnalyzedSpec
    allowOverlap: boolean
    activeRps: number
    agentRegions: string[]
    requestRate: number
    agreed: Record<string, number> | undefined
  },
): Promise<never> {
  const { key } = input
  if (
    (await db.select({ revokedAt: keys.revokedAt }).from(keys).where(eq(keys.id, key.id)).limit(1))[0]?.revokedAt !==
    null
  ) {
    throw new HttpError(401, "key_revoked", "This key is revoked.")
  }
  const takenRegion = await agentRegionTaken(db, refusal.agentRegions)
  if (takenRegion !== undefined) {
    throw new HttpError(
      409,
      "region_busy",
      `A run is already in progress in region ${takenRegion}, which has one machine. Wait (--wait-for-slot 30m) or pick another region.`,
      { region: takenRegion },
    )
  }
  // Резервы (ещё не списаны) держат слот, но в отказе не называются: их нет ни в списках, ни по id.
  const activeRuns = await db
    .select({ id: runs.id, rps: runs.rps, spec: runs.spec })
    .from(runs)
    .where(and(eq(runs.keyId, key.id), inArray(runs.status, ACTIVE_RUN_STATUSES), chargedRun))
  if (!refusal.analyzed.smoke && !refusal.allowOverlap) requireNoOverlap(activeRuns, refusal.analyzed, input.origin)
  requireFreeSlot(activeRuns, key, input.origin)
  requireFreeRps(activeRuns, key, refusal.activeRps, input.origin)
  const [busy] = refusal.agreed === undefined ? [] : await overAgreed(db, refusal.requestRate, refusal.agreed).limit(1)
  if (busy !== undefined)
    throw new HttpError(
      409,
      "target_rate_busy",
      `Together with the runs already in progress ${busy.host} would get more than the ${busy.limit} requests/s agreed on for it; this run adds ${refusal.requestRate}. Wait for them to finish (--wait-for-slot 30m) or lower the rate.`,
      { host: busy.host, request_rate: refusal.requestRate, max_request_rate: busy.limit },
    )
  // Условие уже не держит: идущий прогон закончился между вставкой и этим чтением.
  throw new HttpError(409, "run_conflict", "Another run of this key changed at the same moment. Retry the request.")
}

const insufficientCredit = (price: number, balance: number) =>
  new HttpError(
    402,
    "insufficient_credit",
    `The run costs ${price} credits and the balance is lower. Write to support@capacitylab.dev to add credits.`,
    {
      price,
      balance,
    },
  )

/** Заявка и её части удаляются: прогона в модели нет. Созданный моделью прогон (`charged_at`) не удаляется. */
export async function dropRequest(db: Db, runId: string): Promise<void> {
  const request = and(eq(runs.id, runId), isNull(runs.chargedAt))
  const ofRequest = (
    column: typeof runParts.runId | typeof runServerMetrics.runId | Parameters<Parameters<typeof factDeletes>[1]>[0],
  ) => and(eq(column, runId), exists(db.select({ id: runs.id }).from(runs).where(request)))
  await db.batch([
    db.delete(runParts).where(ofRequest(runParts.runId)),
    db.delete(runServerMetrics).where(ofRequest(runServerMetrics.runId)),
    ...factDeletes(db, ofRequest),
    db.delete(runs).where(request),
  ])
}

/** Заявка прогона, как её видит запуск: строка и ставки её частей. */
type Request = {
  id: string
  keyId: string
  accessKeyId: string | null
  price: number
  spec: PublicRunSpec
  createdAt: number
  rates: ReadonlyArray<number>
}

/**
 * План прогона для модели (`LaunchRun`): минуты плана и сумма ставок частей (`price = minutes × rate`), барьер и
 * сроки. Задание забирают до закрытия приёма перед общим стартом, а без координатора — в окне START_GRACE_MS от
 * заявки.
 */
export function launchPlanOf(request: Pick<Request, "spec" | "createdAt" | "rates">) {
  const runSeconds = runFactsOf(request.spec).columns.runSeconds
  const coordinated = hasParts(request.spec)
  const waitS = request.spec.armed?.max_wait_s
  return {
    parts: request.rates.length,
    minutes: Math.ceil((runSeconds + (waitS ?? 0)) / 60),
    rate: request.rates.reduce((sum, rate) => sum + rate, 0),
    coordinated,
    claimUntil: coordinated ? request.spec.start_at! - CLAIM_CLOSE_MS : request.createdAt + START_GRACE_MS - 1,
    runMs: runSeconds * 1000,
    ...(waitS === undefined ? {} : { waitMs: waitS * 1000 }),
  }
}

/**
 * `Launching`: модель списывает цену и создаёт прогон, всё или ничего; машины создаёт тот же запрос. Ответ потерян —
 * вызов повторяется один раз: для модели это та же команда. Не ответила и на повтор — 503, а задание заявки стирается:
 * её уже никто не запустит, и повтор клиента это видит (`earlierRun`). Не хватило кредитов — заявка удаляется, 402. Сверка
 * уже бросила заявку — она удаляется, 409.
 */
async function launchInModel(input: CreateRunInput, db: Db, request: Request): Promise<void> {
  const launch = () =>
    input.credits.launch({
      keyId: KeyId.make(request.keyId),
      runId: RunId.make(request.id),
      accessKeyId: request.accessKeyId,
      price: request.price,
      ...launchPlanOf(request),
      at: input.now,
    })
  const launched = await launch()
    .catch((error) => {
      if (error instanceof CreditsUnavailable) return launch()
      throw error
    })
    .catch(async (error) => {
      if (error instanceof CreditsUnavailable)
        await db.update(runs).set({ jobPayload: null }).where(eq(runs.id, request.id))
      // Модель ответила отказом (BadPlan): прогона нет, заявка не держит слот ключа.
      else await dropRequest(db, request.id)
      throw error
    })
  if (launched._tag === "Launched") return
  await dropRequest(db, request.id)
  if (launched._tag === "InsufficientCredits") throw insufficientCredit(launched.price, launched.balance)
  if (launched._tag === "KeyRunBudget") throw keyRunBudget(launched.price, launched.limit)
  if (launched._tag === "KeyPeriodBudget") throw keyPeriodBudget(launched, input.now)
  throw new HttpError(
    409,
    "run_abandoned",
    "The request was given up before its launch and nothing was charged. Send it again.",
  )
}

/** План не тот, что согласовали (`expected_plan_digest`): отказ до всякого списания. */
export async function requireExpectedPlan(request: RunRequest): Promise<void> {
  if (request.expected_plan_digest === undefined) return
  const digest = await planDigestOf(request.spec)
  if (digest === request.expected_plan_digest) return
  throw new HttpError(
    409,
    "plan_changed",
    `The plan is not the one agreed on: expected ${request.expected_plan_digest}, got ${digest}. Nothing was charged. Look at the plan again (capacitylab-load describe) and agree on it anew.`,
    { expected_plan_digest: request.expected_plan_digest, plan_digest: digest },
  )
}

/** Прогон дороже согласованного (`max_price_credits`): отказ до списания; у программы — сумма шагов. */
export function requireMaxPrice(request: RunRequest, price: number): void {
  const max = request.max_price_credits
  if (max === undefined || price <= max) return
  throw new HttpError(
    422,
    "price_over_max",
    `The run costs ${price} credits, more than the ${max} agreed on. Nothing was charged. Lower the rate or the duration, or agree on the new price.`,
    { price, max_price_credits: max },
  )
}

/** Сколько повтор ждёт, пока прежняя попытка узнаёт ответ модели, и как часто смотрит. */
const LAUNCH_WAIT_MS = 5_000
const LAUNCH_POLL_MS = 250

/**
 * Прогон прежней попытки этого запроса; null — её нет, запрос идёт как новый. Заявка — ещё не прогон: модель может
 * отказать, поэтому повтор ждёт её исхода, а не отвечает ею. Прежняя попытка уже сдалась (503, задание стёрто), а модель
 * её не запускала — заявка брошена и удалена. Запустила — прогон закроет сверка с полным возвратом, повтор отвечает им.
 */
async function earlierRun(input: CreateRunInput, db: Db, specHash: string): Promise<RunRow | null> {
  for (let waited = 0; ; waited += LAUNCH_POLL_MS) {
    const row = await findReplay(db, input.key.id, input.idempotencyKey, specHash)
    if (row === null || row.status !== "starting" || row.chargedAt !== null) return row
    if (row.jobPayload === null) {
      const answer = await input.credits.abandonLaunch({ runId: RunId.make(row.id), at: input.now })
      if (answer._tag === "Abandoned") {
        await dropRequest(db, row.id)
        return null
      }
    }
    if (waited >= LAUNCH_WAIT_MS)
      throw new HttpError(
        409,
        "run_conflict",
        "The same request is still being launched. Repeat it in a minute with the same Idempotency-Key.",
      )
    await scheduler.wait(LAUNCH_POLL_MS)
  }
}

/** Ключ прогона или его ключ доступа отозван. */
async function keyRevoked(db: Db, request: Pick<Request, "keyId" | "accessKeyId">): Promise<boolean> {
  const key = await db
    .select({ id: keys.id })
    .from(keys)
    .where(and(eq(keys.id, request.keyId), isNotNull(keys.revokedAt)))
    .get()
  if (key !== undefined) return true
  if (request.accessKeyId === null) return false
  return (
    (await db
      .select({ id: accessKeys.id })
      .from(accessKeys)
      .where(and(eq(accessKeys.id, request.accessKeyId), isNotNull(accessKeys.revokedAt)))
      .get()) !== undefined
  )
}

/**
 * Идущие прогоны ключа на тот же хост помечаются overlapped, только когда запуск этого прогона
 * не получил отказа: при отказе пересечения не было, а они потеряли бы сравнение с базой.
 * Пометка справочная: её сбой пишется в лог и не превращает уже запущенный прогон в 500.
 */
async function markOverlappedPeers(run: Accepted): Promise<void> {
  if (run.analyzed.smoke || !run.allowOverlap) return
  await run.db
    .update(runs)
    .set({ overlapped: true })
    .where(overlapping(run.db, runs, { runId: run.runId, keyId: run.input.key.id, origins: run.origins }))
    .run()
    .catch((error) =>
      console.log(JSON.stringify({ event: "overlap_mark_failed", run_id: run.runId, cause: String(error) })),
    )
}

/** Часть прогона в событии `launch_shape`: что пулу пришлось бы держать тёплым. */
export type LaunchShapePart = {
  region: string
  size: string
  route: "fly" | "static" | "agent"
  outcome: string
  launch?: "warm" | "cold"
}

/** Путь старта прогона по исходам частей: все тёплые — warm, все холодные — cold, иначе mixed; без машин — нет. */
export function launchOf(
  outcomes: ReadonlyArray<{ kind: string; launch?: "warm" | "cold" }>,
): "warm" | "cold" | "mixed" | null {
  const kinds = new Set(outcomes.flatMap((outcome) => (outcome.kind === "started" ? [outcome.launch ?? "cold"] : [])))
  if (kinds.size === 0) return null
  return kinds.size === 1 ? [...kinds][0]! : "mixed"
}

/** Событие запуска: регион, размер машины, маршрут и исход каждой части — замер для тёплого пула. */
export function launchShape(
  runId: string,
  parts: ReadonlyArray<{ region: string; guest: { cpus: number } }>,
  outcomes: ReadonlyArray<{ kind: string; launch?: "warm" | "cold" }>,
  agentRegions: ReadonlyArray<string>,
  staticEgress: boolean,
): { event: "launch_shape"; run_id: string; parts: number; items: LaunchShapePart[] } {
  return {
    event: "launch_shape",
    run_id: runId,
    parts: parts.length,
    items: parts.map((part, index) => ({
      region: part.region,
      size: `${part.guest.cpus}x`,
      route: agentRegions.includes(part.region) ? "agent" : staticEgress ? "static" : "fly",
      outcome: outcomes[index]?.kind ?? "unknown",
      ...(outcomes[index]?.launch === undefined ? {} : { launch: outcomes[index]!.launch }),
    })),
  }
}

/** Приложение и образ машины. Образ изолированного приложения деплой собирает под тем же тегом, что FLY_IMAGE (wrangler.jsonc). */
const imageOverridesOf = (env: Env, key: KeyGrant, engine: EngineId) =>
  key.staticEgress === true
    ? { appName: env.FLY_STATIC_APP, image: `registry.fly.io/${env.FLY_STATIC_APP}:${generatorTagOf(env)}` }
    : engine === CLOUD_ENGINE
      ? {}
      : { image: imageOf(env, engine) }

/** Отказ запуска виден в логах Worker: прогон, приложение (или машина агента), регион и статус. Без токенов. */
function logLaunchRefused(
  env: Env,
  key: KeyGrant,
  runId: string,
  region: string,
  outcome: { reason: string; status?: string },
): void {
  const app = agentRegionsOf(env).includes(region)
    ? `agent:${region}`
    : key.staticEgress === true
      ? env.FLY_STATIC_APP
      : env.FLY_APP
  console.log(
    JSON.stringify({
      event: "launch_refused",
      run_id: runId,
      app,
      region,
      status: outcome.status ?? "refused",
      reason: outcome.reason,
    }),
  )
}

async function reloadRun(db: Db, runId: string): Promise<RunRow> {
  const run = await findRun(db, runId)
  if (run === null) throw new Error(`run ${runId} disappeared`)
  return run
}

/**
 * Кредит списан, прогон и его части записаны (starting). Машины создаются все; одной определённо
 * отказали — прогон без неё не тот, что заявлен: закрываем его целиком с полным возвратом.
 */
async function launchParts(run: Accepted): Promise<RunRow> {
  const { input, db, runId, partPlans } = run
  const { env, launcher, origin, now } = input
  const imageOverrides = imageOverridesOf(env, input.key, run.engine)
  const launchAt = Date.now()
  const outcomes = await Promise.all(
    partPlans.map((part) =>
      launcher.start({
        runId,
        part: part.part,
        jobUrl: `${origin}/runs/${runId}/job`,
        resultUrl: `${origin}/runs/${runId}/result`,
        runToken: part.token,
        region: part.region,
        maxSeconds: generatorMaxSeconds(run.analyzed),
        guest: part.guest,
        ...imageOverrides,
      }),
    ),
  )
  console.log(
    JSON.stringify({
      ...launchShape(runId, partPlans, outcomes, agentRegionsOf(env), input.key.staticEgress === true),
      since_request_ms: Date.now() - now,
      launch_ms: Date.now() - launchAt,
    }),
  )
  const machineUpdates = outcomes.flatMap((outcome, index) => {
    // Тёплая машина с неизвестным исходом тоже записывается: по ней reconcile её уничтожит.
    if (outcome.kind === "refused" || (outcome.kind === "unknown" && outcome.machineId === undefined)) return []
    return [
      db
        .update(runParts)
        .set({ machineId: outcome.machineId! })
        .where(and(eq(runParts.runId, runId), eq(runParts.part, partPlans[index]!.part))),
    ]
  })
  const launch = launchOf(outcomes)
  const [first, ...rest] = [
    ...machineUpdates,
    ...(launch === null ? [] : [db.update(runs).set({ launch }).where(eq(runs.id, runId))]),
  ]
  if (first !== undefined) await db.batch([first, ...rest])
  const refusedPart = outcomes.findIndex((outcome) => outcome.kind === "refused")
  if (refusedPart !== -1) {
    const refused = await findRun(db, runId)
    const refusal = outcomes[refusedPart] as { reason: string; status?: string }
    const reason = refusal.reason
    logLaunchRefused(env, input.key, runId, partPlans[refusedPart]!.region, refusal)
    const detail = `${partPlans.length > 1 ? `${partPlans[refusedPart]!.region}: ` : ""}${reason}`
    if (refused !== null && (await closeRun(env, launcher, input.credits, refused, { path: "launch", detail, now })))
      return reloadRun(db, runId)
  } else {
    await markOverlappedPeers(run)
    if (outcomes.some((outcome) => outcome.kind === "unknown")) {
      // Как у одной машины: поднялась — заберёт задание; нет — старт не разрешат, прогон закроется с возвратом.
      console.log(JSON.stringify({ event: "launch_unknown", run_id: runId }))
    }
  }
  const launched = await reloadRun(db, runId)
  // Прогон закрыли, пока создавались машины: закрывший их ещё не видел, удалить их может только этот запрос.
  if (!isActiveRun(launched.status)) await releaseRun(env, launcher, input.credits, launched, now)
  return launched
}

/**
 * Деление медиа по машинам — в одном регионе Fly: с несколькими регионами весь прогон должен поместиться на одну
 * машину, а у региона агента одна своя машина.
 */
function requireMediaMachinesFit(env: Env, plan: RegionShare[], machines: number): void {
  const detail = {
    machines_needed: machines,
    max_media_members: MEDIA_MEMBERS_PER_MACHINE,
    max_video_streams: MEDIA_VIDEO_STREAMS_PER_MACHINE,
  }
  if (plan.length > 1) {
    throw new HttpError(
      422,
      "media_over_limit",
      `The media of this run needs ${machines} generator machines; the service splits media within one region only. Use region instead of regions, or lower the rate, the hold, the room count or the cameras.`,
      detail,
    )
  }
  if (agentRegionsOf(env).includes(plan[0]!.region)) {
    throw new HttpError(
      422,
      "media_over_limit",
      `The media of this run needs ${machines} generator machines, and region ${plan[0]!.region} has one. Pick another region, or lower the rate, the hold, the room count or the cameras.`,
      detail,
    )
  }
}

/** Чем повтор с тем же Idempotency-Key сличают с первым: паспорт клиента, имя и заметка у повтора могут быть другими. */
export const requestHash = ({ client: _client, name: _name, note: _note, ...request }: RunRequest): Promise<string> =>
  sha256Hex(JSON.stringify(request))

/** Запрос, в чей план вписано ожидание команды старта (`armed`). */
export const armedRequest = <R extends Pick<RunRequest, "spec" | "armed">>(request: R): R =>
  request.armed === undefined ? request : { ...request, spec: withArmed(request.spec, request.armed.max_wait_s) }

/** Публичное описание прогона в runs.spec. */
function publicSpecJsonOf(
  input: CreateRunInput,
  analyzed: AnalyzedSpec,
  where: { engine: EngineId; multi: boolean; machines: number; region: string; shares: RegionShare[]; startAt: number },
  unlistedOrigins: string[],
  hostProofs: unknown,
): string {
  const { env, key, request: runRequest } = input
  return JSON.stringify({
    ...publicSpecOf(analyzed),
    ...(!where.multi && agentRegionsOf(env).includes(where.region)
      ? { credits_per_minute: AGENT_CREDITS_PER_MINUTE }
      : {}),
    ...(where.machines > 1
      ? { region: where.region, machines: where.machines, start_at: where.startAt }
      : where.multi
        ? { regions: where.shares, start_at: where.startAt }
        : { region: where.region, ...(analyzed.startWaitS === undefined ? {} : { start_at: where.startAt }) }),
    ...(runRequest.spec.stopConditions ? { stop_conditions: runRequest.spec.stopConditions } : {}),
    ...(runRequest.apdex === undefined ? {} : { apdex: runRequest.apdex }),
    // Полку нужной длины судят по всей заданной частоте: без части её не продолжить.
    ...(runRequest.spec.onPartLost === "continue" && runRequest.spec.adaptiveHold === undefined
      ? { on_part_lost: "continue" as const }
      : {}),
    ...(unlistedOrigins.length === 0 ? {} : { host_proofs: hostProofs }),
    ...(runRequest.baseline_run_id !== undefined ? { baseline_run_id: runRequest.baseline_run_id } : {}),
    ...(runRequest.tags !== undefined && runRequest.tags.length > 0 ? { tags: [...new Set(runRequest.tags)] } : {}),
    ...(runRequest.client === undefined ? {} : { client: runRequest.client }),
    ...(key.staticEgress === true ? { static_egress: true as const } : {}),
    ...(key.privateReports === true ? { private_reports: true as const } : {}),
    engine: engineBuildOf(env, where.engine),
    capabilities: planCapabilities(runRequest.spec),
    control: liveControlOf(runRequest.spec, engineCan(LIVE_CONTROL)),
    schedule: scheduleOf(runRequest.spec),
    operations: operationsOf(runRequest.spec),
    graph: scenarioPlanOf(runRequest.spec),
    ...(runRequest.spec.search === undefined
      ? {}
      : {
          search: {
            from: runRequest.spec.search.fromMilli / 1000,
            to: runRequest.spec.search.toMilli / 1000,
            precision: runRequest.spec.search.precision,
          },
        }),
    ...(runRequest.spec.title === undefined ? {} : { title: runRequest.spec.title }),
  })
}

/**
 * Принять запрос на прогон.
 * Порядок: повтор? → правила → списание и запись прогона одной транзакцией → запуск машины.
 * Любой отказ до транзакции ничего не списывает.
 */
export async function createRun(received: CreateRunInput): Promise<{ run: RunRow; replayed: boolean }> {
  const { env, key, now } = received
  const db = dbOf(env.DB)
  const specHash = await requestHash(received.request)
  const runRequest = armedRequest(received.request)
  const input = { ...received, request: runRequest }

  const earlier = await earlierRun(input, db, specHash)
  if (earlier !== null) return { run: earlier, replayed: true }
  await requireUnscheduledKey(db, key.id, input.idempotencyKey)
  await requireExpectedPlan(received.request)

  const plan = planRegions(runRequest, env, key)
  const engine = engineOf(env, key, plan)
  const { unlistedOrigins, ...analyzed } = admit(runRequest, key, input.hard, engine)
  await requireBaseline(db, key.id, runRequest.baseline_run_id)
  // Окна тестирования хоста: smoke (одна итерация) не нагрузка и идёт всегда. В окно помещается
  // весь прогон плюс запуск генератора (до START_GRACE_MS) и его минута на завершение. Окно прогона, который
  // ждёт команды, проверит сама команда.
  if (!analyzed.smoke && analyzed.startWaitS === undefined) {
    await requireWindows(db, key.id, analyzed.targetOrigins, runWindowMs(analyzed), now)
  }
  // Сеть — только после всех чистых проверок и до списания: отказ ничего не стоит.
  const { shares, multi, machines, totalWeight, partPlans, price } = machinesOf(
    env,
    analyzed,
    plan,
    runRequest.spec,
    engine,
  )
  requireMaxPrice(runRequest, price)
  const { high, agreed } = await requireHighRateAllowed(db, runRequest, key, engine, {
    analyzed,
    machines,
    price,
    startAt: now,
  })
  const region = shares[0]!.region
  const startAt = now + START_DELAY_MS
  // Регион агента — одна своя машина (agentFits): частота и сессии машины 2 vCPU; любая длительность.
  const loadOf = (weight: number) => ({ engine: shareOf(analyzed.engine, weight) })
  await requireAgentRegions(
    env,
    key.staticEgress === true,
    multi
      ? shares.map((share) => ({ region: share.region, load: loadOf(share.weight / totalWeight) }))
      : [{ region, load: loadOf(1) }],
  )
  // Выше обычного потолка владение доказывает каждый хост, и из списка ключа тоже: список вносил оператор.
  if (high) await requireTargetProof(input.prove, key, runRequest.spec)
  const hostProofs = unlistedOrigins.length === 0 ? {} : await requireProof(input.prove, key, unlistedOrigins)
  if (runRequest.spec.hosts !== undefined)
    await requireOwnAddresses(
      input.prove.addresses ?? (() => Promise.resolve([])),
      runRequest.spec.hosts,
      provenNames(runRequest.spec),
    )
  const publicSpecJson = publicSpecJsonOf(
    input,
    analyzed,
    { engine, multi, machines, region, shares, startAt },
    unlistedOrigins,
    hostProofs,
  )

  const runId = crypto.randomUUID()
  // У прогона на одной машине токен прогона и есть токен его части: им машина забирает задание и шлёт ход.
  const runToken = multi ? randomToken() : partPlans[0]!.token
  const jobPayloadJson = await jobPayloadJsonOf(env, runId, runRequest, engine)

  const activeRps = analyzed.smoke ? 0 : analyzed.rps
  // На общем учебном магазине у счёта один прогон, что бы ни просил сценарий.
  const allowOverlap = runRequest.allow_overlap === true && !loadsDemo(runRequest.spec)
  const origins = analyzed.targetOrigins
  // Регионы агентов этого прогона: проверка занятости — в той же вставке, чтобы два одновременных
  // запроса не заняли одну машину.
  const agentRegions = shares.map((share) => share.region).filter((code) => agentRegionsOf(env).includes(code))
  const requestRate = analyzed.smoke ? 0 : analyzed.engine.requestRate
  const load = { hosts: loadedHostsOf(runRequest.spec), requestRate }
  const agreedNow = (input.hard.maxRequestRate ?? 0) > OPEN_REQUEST_RATE ? agreed : undefined
  const inserted = await insertRun(db, {
    keyId: key.id,
    accessKeyId: key.access?.id ?? null,
    idempotencyKey: input.idempotencyKey,
    runId,
    runToken,
    publicSpecJson,
    name: runRequest.name ?? null,
    note: runRequest.note || null,
    facts: runFactsOf(runSpecOf(publicSpecJson)),
    specHash,
    jobPayloadJson,
    price,
    now,
    activeRps,
    origins,
    smoke: analyzed.smoke,
    allowOverlap,
    agentRegions,
    partPlans,
    load,
    serverMetrics: runRequest.server_metrics,
    agreed: agreedNow,
  })

  if (inserted === 0) {
    // Тот же запрос мог прийти дважды одновременно: второй получает прогон первого.
    const raced = await earlierRun(input, db, specHash)
    if (raced !== null) return { run: raced, replayed: true }
    return explainRefusal(input, db, {
      analyzed,
      allowOverlap,
      activeRps,
      agentRegions,
      requestRate,
      agreed: agreedNow,
    })
  }
  const request: Request = {
    id: runId,
    keyId: key.id,
    accessKeyId: key.access?.id ?? null,
    price,
    spec: runSpecOf(publicSpecJson),
    createdAt: now,
    rates: partPlans.map((part) => part.creditsPerMinute),
  }
  await Promise.all([launchInModel(input, db, request), keepScenario(env, request, runRequest)])
  if (await keyRevoked(db, request)) {
    await closeRun(env, input.launcher, input.credits, request, { path: "key_revoked", now })
    throw new HttpError(
      401,
      "key_revoked",
      "This key was revoked while the run was being launched: it does not start, and the charge is returned.",
    )
  }

  const accepted: Accepted = { input, db, engine, analyzed, runId, runToken, region, partPlans, allowOverlap, origins }
  return { run: await launchParts(accepted), replayed: false }
}
