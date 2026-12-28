// Жизнь прогона: принять и списать → запустить генератор → выдать задание →
// принять результат; плюс остановка и закрытие зависших.
//
//   starting ──(генератор забрал задание)──▶ running ──(результат)──▶ done
//      │                                        │
//      └── failed ◀─────────────────────────────┘        stopped (остановлен человеком)
//
// Переходы, сроки и деньги решает модель счёта (credits/src/Run, openspec run-in-model): edge шлёт ей команды и
// пишет своё — сводки, машины и обращения; статусы, сроки и возврат в D1 пишет её проекция `Runs`.
// Приём и запуск (createRun) — в src/run-launch.ts, сравнение с базой — в src/comparison.ts.
import type { ApdexTarget } from "../shared/analysis/apdex"
import { type ControlRequest, type LiveControl, orderOf } from "../shared/live-control"
import type { SoloControl } from "./coordinator/solo"
import { Effect, Predicate, Result, Schema } from "effect"
import type { ScenarioPlan } from "../shared/views/scenario"
import { finalizeParts, partsOf } from "./parts"
import { and, asc, eq, gte, isNotNull, isNull, lt, lte, notInArray, or, sql, type SQL } from "drizzle-orm"
import { ACTIVE_RUN_STATUSES, dbOf, feedback, isActiveRun, ledger, runs, type Db, type RunRow } from "./db"
import type { Launcher } from "./fly"
import type { CreditsPort } from "./credits"
import { noResultMessage, refundWithheldMessage } from "./feedback"
import { HttpError, randomToken, TokenRejected } from "./http"
import type { Origins } from "./origins"
import type { ProofMethod } from "./proof"
import { settleOutcomes } from "./run-outcomes"
import { unstashSpec, type SpecRef } from "./spec-store"
import type { LoadPlan } from "../shared/load-plan"
import type { WorkflowInfo } from "../shared/admission"
import { plannedPhases } from "../shared/engine-load"
import type { RegionShare } from "./rules"
import { requireWindows } from "./windows"
import type { StopConditions, Summary } from "./schema"
import type { ClientInfo } from "../shared/analysis/client-info"
import { runSpecOf } from "./stored"
import { CONTROLS_MAX, DEFAULT_REGION } from "../shared/run-limits"
import { type ClosePath, KeyId, RunId } from "../shared/credits"

export type { RunRow }

/** Уничтожение машин прогона после результата не удалось; `cause` — ошибка лаунчера. */
class RunDestroyFailed extends Schema.TaggedError<RunDestroyFailed>()("RunDestroyFailed", { cause: Schema.Defect() }) {}

/** Безопасная часть прогона без секретов и сырых тел: хранится в runs.spec для отчётов и API. */
export type PublicRunSpec = {
  target_origin: string
  target_origins?: string[]
  digest: string
  workflows: WorkflowInfo[]
  rps: number
  duration_s: number
  planned_iterations: number
  smoke: boolean
  /** Регион генератора. Нет у прогонов до выбора региона: они все шли из Франкфурта (`fra`). */
  region?: string
  /** Прогон из нескольких генераторов: регионы и веса частей, в порядке долей плана. */
  regions?: RegionShare[]
  /** Медиа разнесено на столько машин одного региона `region` с равными долями плана (media-machines). */
  machines?: number
  /** Назначенный момент общего старта нагрузки у прогона из нескольких генераторов, мс. */
  start_at?: number
  /** Единый абсолютный момент старта нагрузки (epoch ms), назначенный координатором при открытии барьера. */
  t0_ms?: number
  /** Условия остановки по SLO, если прогон их задал. */
  stop_conditions?: StopConditions
  /** Границы Apdex и порог индекса из запроса. */
  apdex?: ApdexTarget
  /** Потерянная машина прогон не останавливает (`onPartLost: continue`). */
  on_part_lost?: "continue"
  /** Хосты вне списка ключа и чем их владелец подтвердил ключ перед этим прогоном. */
  host_proofs?: Record<string, ProofMethod>
  /** Прогон, с которым клиент попросил сравнить этот. */
  baseline_run_id?: string
  /** Метки прогона без повторов, в порядке запроса. */
  tags?: string[]
  /** Паспорт со стороны клиента (с именами секретов): владельцу, не в публичной ссылке. */
  client?: ClientInfo
  /** Секунды на setup и teardown сверх длительности. */
  overhead_s?: number
  /** Движок Go: секунды доработки итераций после расписания (удержание сессий, сроки шагов); в цену не входят. */
  drain_s?: number
  /** closed-модель: столько пользователей и точный потолок частоты (`rps` — он же, округлённый вверх). */
  closed?: { users: number; max_rate?: number }
  /** Ставка машины этого прогона, кредитов за минуту: по ней считается списание при закрытии. Нет у прогонов до цены по минутам. */
  credits_per_minute?: number
  /** Прогон шёл параллельно с другим не-smoke прогоном этого ключа на тот же адрес (allowOverlap). */
  overlapped?: true
  /** Прогон запущен в изолированном Fly-приложении со статическим egress IP (capacitylab-gen-static). */
  static_egress?: true
  /** Движок и тег его образа, выбранные при приёме (src/engine-choice.ts). Нет у прогонов до cloud-engine-choice. */
  engine?: { name: "go" | "blood"; version: string }
  /** Прогон на машине клиента, присланный `capacitylab-load upload`; `machine` — ядра и память из его сводки. */
  source?: "own_machine"
  machine?: { readonly cpus?: number | undefined; readonly memory_mb?: number | undefined }
  /** Прогон ключа с private_reports: HTML-отчёт не отдаётся по GET /reports/:id. */
  private_reports?: true
  /** Нагрузка ждала команду старта, не дольше стольких секунд. */
  armed?: { max_wait_s: number }
  /** Чем и до какого предела можно управлять на ходу. */
  control?: LiveControl
  /** Возможности формата, которыми пользуется задание (shared/capabilities.ts). Нет у прогонов до учёта. */
  capabilities?: string[]
  /** Расписание плана для плановой кривой кабинета, без программ, заголовков и тел. Нет у прогонов до него. */
  schedule?: RunSchedule
  /** Заголовок сценария (`info.title`): имя прогона в кабинете. Нет у прогонов до cabinet-layout. */
  title?: string
  /** Операции плана: id, имя (`description` шага) и workflow первого шага с ней. Нет — кабинет показывает id. */
  operations?: RunOperation[]
  /** Скелет плана для графа сценария (`scenarioPlanOf`). Нет у прогонов до scenario-funnel. */
  graph?: ScenarioPlan
  /**
   * Поиск предела: план пунктиром — по решениям ступеней, без шаблона (live-series). Диапазон — для итога поиска, чья
   * ведущая машина пропала; у прогонов до #764 — просто `true`.
   */
  search?: true | SearchRange
}

export type SearchRange = { from: number; to: number; precision: number }

/** `method` и `path` — для разреза «Ручки» во время прогона (`live-series`); у прогонов раньше их нет. */
export type RunOperation = { id: string; name: string; workflow: string; method?: string; path?: string }

/** Путь ручки обрезается как `path` сводки (`operations[]`), чтобы ручки хода и итога совпадали. */
const HANDLE_PATH_MAX = 300

/** Операции плана с именами в порядке плана; workflow — первый, чей шаг вызывает операцию. */
export function operationsOf(plan: {
  operations: ReadonlyArray<{ id: string; name?: string; method?: string; path?: string }>
  workflows: ReadonlyArray<{ id: string; program: { steps: ReadonlyArray<{ operationId: string }> } }>
}): RunOperation[] {
  const workflowOf = new Map<string, string>()
  for (const workflow of plan.workflows) {
    for (const step of workflow.program.steps) {
      if (!workflowOf.has(step.operationId)) workflowOf.set(step.operationId, workflow.id)
    }
  }
  return plan.operations.map((op) => ({
    id: op.id,
    name: op.name ?? op.id,
    workflow: workflowOf.get(op.id) ?? "",
    ...(op.method === undefined ? {} : { method: op.method }),
    ...(op.path === undefined ? {} : { path: op.path.slice(0, HANDLE_PATH_MAX) }),
  }))
}

/** Фазы каждого workflow плана: частота итераций в тысячных долях, линейно от start к rate. */
export type RunSchedule = ReadonlyArray<{
  id: string
  role: "load" | "background"
  phases: ReadonlyArray<{
    startsAfterSeconds: number
    durationSeconds: number
    startRateMilli: number
    rateMilli: number
  }>
}>

export const scheduleOf = (plan: Pick<LoadPlan, "workflows">): RunSchedule =>
  plannedPhases(plan.workflows).map((workflow) => ({
    id: workflow.id,
    role: workflow.role,
    phases: workflow.phases.map(({ startsAfterSeconds, durationSeconds, startRateMilli, rateMilli }) => ({
      startsAfterSeconds,
      durationSeconds,
      startRateMilli,
      rateMilli,
    })),
  }))

/**
 * Публичная часть прогона: `runs.spec` (JSON-текст, после вставки не меняется) и то, что прогон узнаёт позже, —
 * начало нагрузки и оверлап — из своих колонок.
 */
export const specOf = (run: Pick<RunRow, "spec" | "t0Ms" | "overlapped">): PublicRunSpec => ({
  ...runSpecOf(run.spec),
  ...(run.t0Ms === null ? {} : { t0_ms: run.t0Ms }),
  ...(run.overlapped ? { overlapped: true as const } : {}),
})

/** Задание, которое одноразовая машина забирает ровно один раз по токену прогона: план `capacitylab.load-plan/1`. */
export type JobPayload = {
  run_id: string
  plan: LoadPlan
  secrets?: Record<string, string>
  in_flight?: Record<string, number>
  coordinator?: boolean
  part?: number
}

/** Задание в `runs.job_payload`: большой план — ссылкой на R2 (src/spec-store.ts), секреты — всегда здесь. */
export type StoredJobPayload = {
  run_id: string
  plan: LoadPlan | SpecRef
  secrets?: Record<string, string>
  in_flight?: Record<string, number>
  coordinator?: boolean
  part?: number
}

/** Задание из `runs.job_payload` целиком: план — из R2, если лежит там. */
export async function unstashJob(bucket: R2Bucket, stored: StoredJobPayload): Promise<JobPayload> {
  return { ...stored, plan: await unstashSpec(bucket, stored.plan) }
}

/** Сроки прогона решает модель (`RunTimes`); edge по ним только выбирает, кого спросить. */
import {
  CLAIM_CLOSE_MS,
  FINISH_GRACE_MS,
  MINUTE_MS,
  START_GRACE_MS,
  STOP_GRACE_MS,
  STOP_RESULT_MS,
} from "../credits/src/Run/RunTimes"
export { CLAIM_CLOSE_MS, FINISH_GRACE_MS, START_GRACE_MS, STOP_GRACE_MS, STOP_RESULT_MS }

/** Срок доработки сверх обычного: на столько дольше прогон ждут после остановки. */
export const stopExtraMs = (graceMs: number | null | undefined): number =>
  Math.max(0, (graceMs ?? STOP_GRACE_MS) - STOP_GRACE_MS)
/** Через сколько после приёма начинается нагрузка у прогона из нескольких генераторов: время машинам подняться. */
export const START_DELAY_MS = 60_000
/** Минута генератору на сводку после длительности; столько прогон может идти после неё. */
export const WINDOW_FINISH_MS = 60_000

/** Где в R2 лежат отчёты прогонов, принятых до рендера при чтении: запасной вариант для GET /reports/:id. */
export const reportKey = (runId: string) => `reports/${runId}.html`

/** Машины готовы и ждут команду старта. */
export const waitsForStart = (row: Pick<RunRow, "status" | "armedUntil" | "stopRequestedAt">): boolean =>
  row.status === "starting" && row.armedUntil !== null && row.stopRequestedAt === null

const shownStatus = (row: RunRow) => {
  if (waitsForStart(row)) return "armed" as const
  const stopping = row.stopRequestedAt !== null && (row.status === "running" || row.armedUntil !== null)
  return stopping && isActiveRun(row.status) ? ("stopping" as const) : row.status
}

/** Прогон в ответах API; `summary` — его сводка из R2 (`summaryOfRun`). */
/** Списано с клиента: за прогон на своей машине — ничего. */
export const priceOf = (row: Pick<RunRow, "price" | "source">): number => (row.source === null ? row.price : 0)

export function presentRun(row: RunRow, origins: Origins, summary: Summary | null, shared?: boolean) {
  const spec = specOf(row)
  return {
    id: row.id,
    // Прогон движка, который попросили остановить, ещё идёт: он досылает сводку.
    status: shownStatus(row),
    ...(waitsForStart(row) ? { armed_until: new Date(row.armedUntil!).toISOString() } : {}),
    price: priceOf(row),
    /** Сколько из price вернулось при закрытии: прогон платит минуты машины, а не всю заявленную длительность. */
    refunded: row.refunded,
    tags: spec.tags ?? [],
    target: {
      origin: spec.target_origin,
      ...(spec.source === undefined ? { region: regionOf(spec) } : {}),
      ...(spec.regions
        ? { regions: spec.regions, start_at: new Date(spec.start_at ?? row.createdAt).toISOString() }
        : {}),
      ...(spec.machines !== undefined
        ? { machines: spec.machines, start_at: new Date(spec.start_at ?? row.createdAt).toISOString() }
        : {}),
      ...(spec.target_origins ? { origins: spec.target_origins } : {}),
      digest: spec.digest,
      workflows: spec.workflows,
      rps: spec.rps,
      duration_s: spec.duration_s,
      planned_iterations: spec.planned_iterations,
      smoke: spec.smoke,
      ...(spec.closed ? { closed: spec.closed } : {}),
      ...(spec.armed ? { armed: spec.armed } : {}),
      ...(spec.stop_conditions ? { stop_conditions: spec.stop_conditions } : {}),
      ...(spec.apdex ? { apdex: spec.apdex } : {}),
      ...(spec.host_proofs ? { host_proofs: spec.host_proofs } : {}),
      ...(spec.overlapped ? { overlapped: true as const } : {}),
      ...(spec.static_egress ? { static_egress: true as const } : {}),
      ...(spec.private_reports ? { private_reports: true as const } : {}),
      ...(spec.engine ? { engine: spec.engine } : {}),
    },
    ...(spec.source === undefined ? {} : { source: spec.source, machine: spec.machine ?? {} }),
    summary,
    ...(row.name === null ? {} : { name: row.name }),
    ...(row.note === null ? {} : { note: row.note }),
    /** Исход закрытого прогона по его условиям; до первого подсчёта поля нет. */
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    error: row.error,
    created_at: new Date(row.createdAt).toISOString(),
    started_at: row.claimedAt === null ? null : new Date(row.claimedAt).toISOString(),
    /** Ноль оси нагрузки: от него считаются отметки. */
    ...(row.t0Ms === null ? {} : { load_started_at: new Date(row.t0Ms).toISOString() }),
    finished_at: row.finishedAt === null ? null : new Date(row.finishedAt).toISOString(),
    status_url: `${origins.api}/runs/${row.id}`,
    report_url: spec.private_reports ? null : `${origins.app}/reports/${row.id}`,
    ...(spec.client === undefined ? {} : { client: spec.client }),
    ...(shared === undefined ? {} : { shared }),
  }
}

/**
 * Прогон в списках: без заметки, а вместо сводки — p95 и доля ошибок из D1, чтобы список не читал R2. `summary` остаётся null: поле
 * обязательно в схеме установленных CLI.
 */
export const presentListedRun = (row: RunRow, origins: Origins, shared?: boolean) => ({
  ...presentRun({ ...row, note: null }, origins, null, shared),
  result:
    row.summaryKey === null || row.p95Ms === null || row.failedRate === null
      ? null
      : { p95_ms: row.p95Ms, failed_rate: row.failedRate },
})

/** Страница прогонов — по паре «время создания, id»: новый прогон её не сдвигает. */
export type RunCursor = { readonly createdAt: number; readonly id: string }
export const cursorOf = (run: RunCursor): string => `${run.createdAt}:${run.id}`
export function parseCursor(raw: string): RunCursor | undefined {
  const [, at, id] = /^(\d{1,15}):(.{1,128})$/u.exec(raw) ?? []
  return at === undefined || id === undefined ? undefined : { createdAt: Number(at), id }
}
/** Прогоны после `cursor` в порядке «новые сверху». */
export const afterCursor = (cursor: RunCursor): SQL =>
  or(lt(runs.createdAt, cursor.createdAt), and(eq(runs.createdAt, cursor.createdAt), lt(runs.id, cursor.id)))!

/** Прогон ведёт координатор: несколько регионов, несколько машин одного (media-machines) или старт по команде. */
export const hasParts = (spec: Pick<PublicRunSpec, "regions" | "machines" | "armed">): boolean =>
  spec.regions !== undefined || (spec.machines ?? 1) > 1 || spec.armed !== undefined

/** Прогон по id; удалённого клиентом для сервиса больше нет. */
export async function findRun(db: Db, runId: string): Promise<RunRow | null> {
  const [row] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), isNull(runs.deletedAt)))
    .limit(1)
  return row ?? null
}

export async function balanceOf(db: Db, keyId: string): Promise<number> {
  const [row] = await db
    .select({ balance: sql<number>`COALESCE(SUM(${ledger.amount}), 0)` })
    .from(ledger)
    .where(eq(ledger.keyId, keyId))
  return Number(row?.balance ?? 0)
}

/** Прогон и момент его закрытия. */
type ClosedAt = { runId: string; keyId: string; now: number }

/** Предел тела снимка: сам снимок — до ~4 KB. */
export const PROGRESS_MAX_BYTES = 16_384

/**
 * Обращение генератора к оператору по прогону; с `guard` (условие на строку прогона) — только если оно выполнено,
 * в той же транзакции, что и закрытие.
 */
export const generatorFeedback = (db: Db, at: ClosedAt, message: string, guard?: SQL) =>
  db.insert(feedback).select((qb) =>
    qb
      .select({
        id: sql<string>`${`fb_${randomToken(8)}`}`.as("id"),
        keyId: sql<string>`${at.keyId}`.as("key_id"),
        runId: runs.id,
        source: sql<"generator">`'generator'`.as("source"),
        message: sql<string>`${message}`.as("message"),
        status: sql<"open">`'open'`.as("status"),
        reply: sql<null>`NULL`.as("reply"),
        createdAt: sql<number>`${at.now}`.as("created_at"),
        updatedAt: sql<number>`${at.now}`.as("updated_at"),
      })
      .from(runs)
      .where(and(eq(runs.id, at.runId), guard)),
  )

/**
 * Единственный путь закрытия: модель закрывает прогон (`CloseRun`: исход, код ошибки и списание выбирает она), edge
 * пишет обращения и сразу удаляет машины с возвратом остатка (`releaseRun`). Fly не ответил или Worker упал — то же
 * доводит cron (`releaseMachines`), поэтому спрашивать закрывающего, живы ли машины, незачем. Обращения пути без
 * сводки — только при ошибке `no_result`: остановленный клиентом прогон оператору не жалоба.
 * false — прогон закрыл кто-то другой или модель отказала (`refused`).
 */
export async function closeRun(
  env: Env,
  launcher: Launcher,
  credits: CreditsPort,
  run: Pick<RunRow, "id" | "keyId">,
  close: {
    path: ClosePath
    detail?: string
    now: number
    feedback?: ReadonlyArray<string>
    defer?: ((work: Promise<unknown>) => void) | undefined
  },
): Promise<boolean> {
  const { path, now, detail, feedback: messages = [], defer } = close
  const closed = await credits.closeRun({
    keyId: KeyId.make(run.keyId),
    runId: RunId.make(run.id),
    path,
    at: now,
    detail: detail === undefined ? null : detail.slice(0, 480),
  })
  if (!closed.closed) return false
  const db = dbOf(env.DB)
  const closedNow = and(
    notInArray(runs.status, [...ACTIVE_RUN_STATUSES]),
    eq(runs.finishedAt, now),
    path === "result" ? undefined : eq(runs.error, "no_result"),
  )!
  const [first, ...rest] = messages.map((message) =>
    generatorFeedback(db, { runId: run.id, keyId: run.keyId, now }, message, closedNow),
  )
  if (first !== undefined) await db.batch([first, ...rest])
  await settleOutcomes(env, db, run.id).catch((error) =>
    console.log(JSON.stringify({ event: "outcome_failed", run_id: run.id, cause: String(error) })),
  )
  const released = releaseRun(env, launcher, credits, run, now)
  defer?.(released)
  await released
  return true
}

/** Окно, в котором cron доводит закрытые без подтверждения Fly; старше — `op run:check` и оператор. */
export const RELEASE_WINDOW_MS = 7 * 24 * 60 * 60_000
/** Прогонов за проход: каждый стоит вызова Fly и модели, а у Worker не больше 32 вызовов через binding за вызов. */
export const RELEASE_BATCH = 5

/** Столько cron доводит возврат сам; не вышло — оператор получает обращение, а cron продолжает. */
const RELEASE_ALERT_MS = 60 * 60_000

/** Уничтожить машины прогона; false — Fly не подтвердил за DESTROY_TIMEOUT_MS (причина в логе). */
async function machinesDestroyed(env: Env, launcher: Launcher, runId: string): Promise<boolean> {
  // По таймауту уничтожение прерывается (signal доходит до вызовов Fly), а не продолжает работать без присмотра.
  const outcome = await Effect.runPromise(
    Effect.tryPromise({
      try: (signal) => destroyRunMachines(env, launcher, runId, signal),
      catch: (cause) => new RunDestroyFailed({ cause }),
    }).pipe(Effect.timeout(DESTROY_TIMEOUT_MS), Effect.result),
  )
  if (Result.isSuccess(outcome)) return true
  const cause = Predicate.isTagged(outcome.failure, "RunDestroyFailed") ? outcome.failure.cause : outcome.failure
  console.log(JSON.stringify({ event: "destroy_failed", run_id: runId, cause: String(cause) }))
  return false
}

/**
 * Единственный путь возврата: уничтожить машины закрытого прогона и, только когда Fly это подтвердил,
 * сказать модели (`ConfirmMachinesGone{fly}`) — она возвращает остаток один раз. Живая машина продолжала бы стрелять
 * за возвращённые кредиты. Не вышло — следующую попытку делает cron. true — модель отметила машины уничтоженными.
 */
export async function releaseRun(
  env: Env,
  launcher: Launcher,
  credits: CreditsPort,
  run: Pick<RunRow, "id" | "keyId">,
  now: number,
): Promise<boolean> {
  try {
    const [launched] = await dbOf(env.DB)
      .update(runs)
      .set({ releaseTriedAt: now })
      .where(eq(runs.id, run.id))
      .returning({ accessKeyId: runs.accessKeyId, createdAt: runs.createdAt })
    if (launched === undefined) return false
    if (!(await machinesDestroyed(env, launcher, run.id))) return false
    const answer = await credits.confirmMachinesGone({
      keyId: KeyId.make(run.keyId),
      runId: RunId.make(run.id),
      by: "fly",
      accessKeyId: launched.accessKeyId,
      launchedAt: launched.createdAt,
    })
    console.log(
      JSON.stringify({
        event: "machines_released",
        run_id: run.id,
        answer: answer._tag,
        refunded: answer._tag === "Released" ? answer.refunded : 0,
      }),
    )
    return answer._tag === "Released"
  } catch (error) {
    console.log(JSON.stringify({ event: "machines_release_failed", run_id: run.id, cause: String(error) }))
    return false
  }
}

/**
 * Прогоны, закрытые без подтверждения Fly (не ответил при закрытии, Worker упал до `releaseRun`): cron повторяет
 * уничтожение, начиная с прогона, который дольше всех ждёт попытки, — упорный не заслоняет остальных. Прогоны до
 * модели (`launch_claimed_at` пуст) не трогаются: их доводит оператор.
 */
export async function releaseMachines(
  env: Env,
  launcher: Launcher,
  credits: CreditsPort,
  now: number,
): Promise<number> {
  const db = dbOf(env.DB)
  const waitingSince = sql<number>`coalesce(${runs.releaseTriedAt}, ${runs.finishedAt})`
  const held = await db
    .select({
      id: runs.id,
      keyId: runs.keyId,
      price: runs.price,
      finishedAt: runs.finishedAt,
      alertedAt: runs.releaseAlertedAt,
    })
    .from(runs)
    .where(
      and(
        notInArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        isNotNull(runs.launchClaimedAt),
        isNull(runs.machinesGoneAt),
        gte(runs.finishedAt, now - RELEASE_WINDOW_MS),
      ),
    )
    .orderBy(asc(waitingSince))
    .limit(RELEASE_BATCH)
  let released = 0
  for (const run of held) {
    if (await releaseRun(env, launcher, credits, run, now)) {
      released += 1
      continue
    }
    if (run.alertedAt !== null || now < run.finishedAt! + RELEASE_ALERT_MS) continue
    // Модель не ответила — называем всю цену: сколько вернётся, решит она.
    const owed = await credits.runState({ runId: RunId.make(run.id) }).then(
      (state) => run.price - state.charge,
      () => run.price,
    )
    if (owed <= 0) continue
    // Обращение и отметка — одной транзакцией: перекрывшийся cron не пришлёт второго, упавший — пришлёт в следующий раз.
    const at = { runId: run.id, keyId: run.keyId, now }
    await db
      .batch([
        generatorFeedback(db, at, refundWithheldMessage(owed), isNull(runs.releaseAlertedAt)),
        db.update(runs).set({ releaseAlertedAt: now }).where(eq(runs.id, run.id)),
      ])
      .catch((error) =>
        console.log(JSON.stringify({ event: "refund_alert_failed", run_id: run.id, cause: String(error) })),
      )
  }
  return released
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))

/**
 * Регион прогона; прогоны до выбора региона шли из Франкфурта. У прогона из нескольких регионов —
 * их доли в одном виде: по алфавиту и с сокращёнными весами, так что `{fra: 60, iad: 40}` и
 * `{iad: 2, fra: 3}` — один и тот же расклад.
 */
/** Старые runs.spec без region/regions читаются как fra — постоянная совместимость с историческими строками. */
export const regionOf = (spec: Pick<PublicRunSpec, "region" | "regions">): string => {
  if (spec.regions === undefined) return spec.region ?? DEFAULT_REGION
  const divisor = spec.regions.reduce((common, part) => gcd(common, part.weight), 0) || 1
  return [...spec.regions]
    .sort((a, b) => a.region.localeCompare(b.region))
    .map((part) => `${part.region}:${part.weight / divisor}`)
    .join(",")
}

/** Как завершился генератор: код выхода и последняя ошибка (без значений запросов). */
export type GeneratorExit = { exitCode: number; reason?: string }

/** Код выхода генератора, когда прогон остановил себя сам: по SLO (slo_stop), из-за цели (target_stop) или сценарием. */
export const SELF_STOP_EXIT_CODE = 99

/** Сводка говорит, что прогон остановил себя сам; пометка сценария (`mark`) его не останавливает. */
export const stoppedItself = ({
  slo_stop,
  target_stop,
  generator_stop,
  scenario_stop,
}: Pick<Summary, "slo_stop" | "target_stop" | "generator_stop" | "scenario_stop">): boolean =>
  slo_stop !== undefined ||
  target_stop !== undefined ||
  generator_stop !== undefined ||
  (scenario_stop !== undefined && scenario_stop.mode !== "mark")

/** Сколько закрытие и cron ждут Fly при уничтожении машин (включая multi-region и проверку getMachine). */
const DESTROY_TIMEOUT_MS = 20_000

/** Собрать известные id машин прогона (runs.machine_id + run_parts.machine_id) и уничтожить их. */
async function destroyRunMachines(env: Env, launcher: Launcher, runId: string, signal?: AbortSignal): Promise<void> {
  const db = dbOf(env.DB)
  const [run, parts] = await Promise.all([findRun(db, runId), partsOf(env.DB, runId)])
  const ids = new Set<string>()
  if (run?.machineId) ids.add(run.machineId)
  for (const part of parts) if (part.machineId) ids.add(part.machineId)
  const spec = run ? specOf(run) : undefined
  const appName = spec?.static_egress === true ? env.FLY_STATIC_APP : undefined
  const options = {
    ...(ids.size > 0 ? { machineIds: [...ids] } : {}),
    ...(appName !== undefined ? { appName } : {}),
    ...(signal !== undefined ? { signal } : {}),
  }
  await launcher.destroy(runId, Object.keys(options).length > 0 ? options : undefined)
}

/**
 * Остановить прогон. У идущего прогона (`graceful`) — с результатом: прогон получает
 * stop_requested_at и сразу отвечает как `stopping`, ближайший ответ на `PUT /progress` каждой части
 * несёт команду `stop`, движок присылает сводку, и прогон закрывается как stopped с ней. Без сводки за
 * STOP_RESULT_MS машины уничтожает `defer` (waitUntil), а если и он сорвался — `reconcile`.
 * Прогон до старта останавливается сразу (stopNow).
 */
export async function stopRun(
  env: Env,
  launcher: Launcher,
  credits: CreditsPort,
  run: RunRow,
  now: number,
  options: {
    graceful?: boolean
    graceMs?: number | undefined
    defer?: ((work: Promise<unknown>) => void) | undefined
  } = {},
): Promise<RunRow> {
  if (!isActiveRun(run.status)) return run
  // Ждущий команду старта тоже: у его setup есть teardown.
  const withResult = options.graceful === true && (run.status === "running" || run.armedUntil !== null)
  // Повторный stop, когда сводки так и нет, останавливает сразу.
  if (!withResult || stopOverdue(run, now)) return stopNow(env, launcher, credits, run, now)
  // Просьбу остановить запоминает модель (её проекция пишет `stop_requested_at`): после неё старт уже не дают.
  // Повтор она запишет, только если он кончает нагрузку раньше.
  const asked = run.stopRequestedAt !== null
  const graceMs = options.graceMs === undefined ? undefined : Math.min(options.graceMs, paidLeftMs(run, now))
  const sooner = !asked || now + (graceMs ?? STOP_GRACE_MS) < run.stopRequestedAt! + (run.stopGraceMs ?? STOP_GRACE_MS)
  if (sooner)
    await credits.requestStop({
      runId: RunId.make(run.id),
      at: now,
      ...(graceMs === undefined ? {} : { graceMs }),
    })
  if (hasParts(specOf(run))) {
    // Координированный прогон: DO сам ведёт drain → submit_result; второй таймер Worker не нужен. Каждый stop доходит
    // до него: прошлый мог сорваться после записи просьбы, а повтор у координатора ничего не меняет.
    const { coordinatorStub } = await import("./coordinator")
    await coordinatorStub(env, run.id).stop(run.id, graceMs)
  } else if (sooner && stopExtraMs(graceMs) === 0) {
    // Дольше waitUntil не живёт: остановку с большим сроком без ответа закрывает `reconcile`.
    options.defer?.(
      scheduler
        .wait(STOP_RESULT_MS)
        .then(() => stopUnanswered(env, launcher, credits, run.id, Date.now()))
        .catch((error) =>
          console.log(JSON.stringify({ event: "stop_fallback_failed", run_id: run.id, cause: String(error) })),
        ),
    )
  }
  return (await findRun(dbOf(env.DB), run.id)) ?? run
}

/** Сводки после остановки ждали весь срок. */
const stopOverdue = (run: Pick<RunRow, "stopRequestedAt" | "stopGraceMs">, now: number): boolean =>
  run.stopRequestedAt !== null && now - run.stopRequestedAt >= STOP_RESULT_MS + stopExtraMs(run.stopGraceMs)

/** Сколько оплаченных минут машины осталось: доработка за них не выходит. */
const paidLeftMs = (run: Pick<RunRow, "t0Ms" | "claimedAt" | "runSeconds">, now: number): number =>
  run.runSeconds === null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, (run.t0Ms ?? run.claimedAt ?? now) + Math.ceil(run.runSeconds / 60) * MINUTE_MS - now)

/** Сменить нагрузку идущего прогона (`POST /runs/:id/control`); ответ — с какого момента. */
export async function controlRun(
  env: Env,
  run: RunRow,
  request: ControlRequest,
  now: number,
): Promise<{ applies_at: string }> {
  const spec = specOf(run)
  const control = spec.control ?? { refused: "it started before live control" }
  if ("refused" in control)
    throw new HttpError(409, "control_unavailable", `This run cannot be controlled: ${control.refused}.`)
  if (run.status !== "running" || run.t0Ms === null || run.t0Ms > now || run.stopRequestedAt !== null)
    throw new HttpError(409, "run_not_loading", "The load of this run is not in progress.")
  const { rate } = request
  if (rate !== undefined && rate > control.peak)
    throw new HttpError(
      400,
      "rate_above_peak",
      `${rate} is above the peak of this run's plan, ${control.peak} ${control.closed ? "users" : "iterations/s"}.`,
    )
  if (rate !== undefined && control.closed && !Number.isInteger(rate))
    throw new HttpError(400, "invalid_request", "rate: a closed model takes a whole number of users.")
  const { coordinatorStub } = await import("./coordinator")
  const at = await coordinatorStub(env, run.id).control(run.id, orderOf(request), run.t0Ms, now)
  if (at === null)
    throw new HttpError(409, "control_refused", `The load is ending, or it already took ${CONTROLS_MAX} commands.`)
  return { applies_at: new Date(at).toISOString() }
}

/** `POST /runs/:id/start`: начать нагрузку прогона, который ждёт команды. Повтор отвечает тем же моментом. */
export async function startArmedRun(env: Env, run: RunRow, now: number): Promise<{ starts_at: string }> {
  const spec = specOf(run)
  const refuse = (code: string, message: string) => new HttpError(409, code, message)
  if (spec.armed === undefined)
    throw refuse("not_armed", "This run does not wait for a start: it was launched without --armed.")
  if (!isActiveRun(run.status)) {
    if (run.error === "armed_expired") throw armedExpired()
    throw run.t0Ms === null
      ? refuse("not_armed", `This run is over (${run.status}) and its load never started.`)
      : refuse("already_started", "This run has already started and finished.")
  }
  if (run.t0Ms !== null) return { starts_at: new Date(run.t0Ms).toISOString() }
  if (run.armedUntil === null)
    throw refuse("not_armed", "The machines are still getting ready: start the run once its status is armed.")
  if (!spec.smoke) {
    const durationMs = (run.runSeconds ?? 0) * 1000 + WINDOW_FINISH_MS
    await requireWindows(dbOf(env.DB), run.keyId, spec.target_origins ?? [spec.target_origin], durationMs, now)
  }
  const { coordinatorStub } = await import("./coordinator")
  const at = await coordinatorStub(env, run.id).start(run.id)
  if (at === null)
    throw run.stopRequestedAt === null ? armedExpired() : refuse("not_armed", "This run is being stopped.")
  return { starts_at: new Date(at).toISOString() }
}

const armedExpired = () =>
  new HttpError(409, "armed_expired", "Nobody started this run in time: no load ran. Launch it again.")

/** Прогон, который попросили остановить, так и не прислал сводку: остановить сразу, без неё. */
export async function stopUnanswered(
  env: Env,
  launcher: Launcher,
  credits: CreditsPort,
  runId: string,
  now: number,
): Promise<void> {
  const run = await findRun(dbOf(env.DB), runId)
  if (run === null || run.status !== "running" || !stopOverdue(run, now)) return
  await stopNow(env, launcher, credits, run, now)
}

/**
 * Остановить прогон сразу. Сначала просьба остановить — после неё модель старт не даст, — затем уничтожаем машины;
 * закрываем только после того, как Fly подтвердил, — иначе «остановлен» значило бы «возможно, ещё стреляет».
 * Остановленный прогон платит минуты частей до остановки, остаток возвращается. Сводка, которую машина уже прислала,
 * остаётся у прогона: без неё он закрывается, только если нет ни одной.
 */
async function stopNow(env: Env, launcher: Launcher, credits: CreditsPort, run: RunRow, now: number): Promise<RunRow> {
  // Просьба, записанная раньше (мягкий стоп), уже в модели.
  if (run.stopRequestedAt === null) await credits.requestStop({ runId: RunId.make(run.id), at: now })
  try {
    await destroyRunMachines(env, launcher, run.id)
  } catch (error) {
    throw new HttpError(
      502,
      "stop_unconfirmed",
      "The generator did not confirm the stop. The run counts as running; stop it again.",
      {
        cause: String(error),
      },
    )
  }
  if (!(await finalizeParts(env, launcher, credits, run.id, now)))
    await closeRun(env, launcher, credits, run, { path: "stop", now })
  return (await findRun(dbOf(env.DB), run.id)) ?? run
}

/**
 * Начало нагрузки прогона на одной машине (`runs.t0_ms`): момент первого снимка минус его `elapsed_s` (секунды
 * нагрузки), не раньше выдачи задания. Старт даёт модель (`StartRun`) один раз, и тогда его пишет её проекция: setup
 * до него не оплачивается.
 */
const loadStartAt = (claimedAt: number, snapshot: Record<string, unknown>, now: number): number => {
  const elapsed = typeof snapshot.elapsed_s === "number" && Number.isFinite(snapshot.elapsed_s) ? snapshot.elapsed_s : 0
  return Math.max(claimedAt, Math.round(now - elapsed * 1000))
}

/**
 * Снимок движка (`PUT /runs/:id/progress`) прогона на одной машине: хранит его RunCoordinator (`coordinator/solo.ts`).
 * Части прогона из нескольких машин шлют кадры на `/bucket`. Ответ несёт команду `stop`, если прогон попросили
 * остановить. Прогон уже не идёт — 409, и движок тоже останавливается: его сводку больше не примут.
 */
export async function acceptProgress(
  env: Pick<Env, "DB" | "RUN_COORDINATOR">,
  credits: CreditsPort,
  target: { runId: string; tokenHash: string },
  snapshot: Record<string, unknown>,
  now: number,
): Promise<{ command?: "stop" | SoloControl; grace_ms?: number }> {
  const run = await dbOf(env.DB)
    .select({
      t0Ms: runs.t0Ms,
      status: runs.status,
      claimedAt: runs.claimedAt,
      stop: runs.stopRequestedAt,
      grace: runs.stopGraceMs,
    })
    .from(runs)
    .where(and(eq(runs.id, target.runId), eq(runs.runTokenHash, target.tokenHash)))
    .get()
  // Строки с таким токеном нет — токен негодный; есть — прогон уже не идёт.
  if (run?.status !== "running")
    throw new (run === undefined ? TokenRejected : HttpError)(
      409,
      "progress_not_expected",
      "Progress rejected: the run is not in progress.",
    )
  // Первый снимок — начало нагрузки: модель даёт старт (не после просьбы остановить), и её проекция пишет t0.
  if (run.t0Ms === null)
    await credits.startRun({ runId: RunId.make(target.runId), t0: loadStartAt(run.claimedAt ?? now, snapshot, now) })
  // Ход нужен только показу: без координатора прогон идёт дальше, и команда `stop` доходит.
  let control: SoloControl | undefined
  try {
    const { coordinatorStub } = await import("./coordinator")
    control = await coordinatorStub(env, target.runId).keepSnapshot(target.runId, snapshot)
  } catch (error) {
    console.log(JSON.stringify({ event: "coordinator_snapshot_failed", run_id: target.runId, cause: String(error) }))
  }
  // Срок — сколько осталось от просьбы: повторные снимки его не продлевают.
  if (run.stop !== null)
    return {
      command: "stop",
      ...(run.grace === null ? {} : { grace_ms: Math.max(0, run.stop + run.grace - now) }),
    }
  return control === undefined ? {} : { command: control }
}

/**
 * Раз в минуту: закрыть прогоны, чей генератор не забрал задание или не вернул результат.
 * Не забрал — нагрузки не было, возвращается всё. Не вернул результат — машина отработала свой
 * срок, прогон оплачен по времени (к этому моменту это цена целиком), а оператор получает обращение:
 * компенсацию он решает сам (`POST /admin/keys/:id/credit`).
 */
export async function reconcile(env: Env, launcher: Launcher, credits: CreditsPort, now: number): Promise<number> {
  const db = dbOf(env.DB)
  const stale = await db
    .select()
    .from(runs)
    .where(
      or(
        and(eq(runs.status, "starting"), lte(runs.createdAt, now - START_GRACE_MS)),
        and(eq(runs.status, "running"), sql`${runs.claimedAt} + ${runs.runSeconds} * 1000 <= ${now - FINISH_GRACE_MS}`),
        // Запасной путь остановки с результатом: сводки нет, а waitUntil машины не уничтожил.
        and(
          eq(runs.status, "running"),
          sql`${runs.stopRequestedAt} + max(0, coalesce(${runs.stopGraceMs}, ${STOP_GRACE_MS}) - ${STOP_GRACE_MS}) <= ${now - STOP_RESULT_MS}`,
        ),
      ),
    )
  for (const run of stale) {
    if (run.status === "running" && stopOverdue(run, now)) {
      try {
        await stopNow(env, launcher, credits, run, now)
      } catch (error) {
        console.log(JSON.stringify({ event: "stop_fallback_failed", run_id: run.id, cause: String(error) }))
      }
      continue
    }
    // Прогон закрывается тем, что прислали его части; ни одной сводки — без результата.
    // Сбой на одном прогоне (R2, испорченная сводка) не должен останавливать сверку остальных.
    try {
      if (run.status === "running" && (await finalizeParts(env, launcher, credits, run.id, now))) continue
    } catch (error) {
      console.log(JSON.stringify({ event: "finalize_failed", run_id: run.id, cause: String(error) }))
      continue
    }
    try {
      // После закрытия модель старт не даст. Нагрузки не было — списание 0, была — от её начала до закрытия. Срок ещё
      // не вышел по часам модели — `NotOverdue`, следующий проход.
      await closeRun(env, launcher, credits, run, { path: "reconcile", now, feedback: [noResultMessage()] })
    } catch (error) {
      // Сбой D1 на одном прогоне: следующий тик повторит, остальные прогоны сверяются сейчас.
      console.log(JSON.stringify({ event: "reconcile_failed", run_id: run.id, cause: String(error) }))
    }
  }
  return stale.length
}
