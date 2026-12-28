// Отложенный прогон: POST /runs с `start_at` или `start_when_window_opens` сохраняет запрос, а cron
// раз в минуту выполняет наступившие тем же createRun. Списание и все проверки (хост, окно, лимиты,
// параллельность) — в момент запуска, как у обычного прогона. Состояние расписания — захват, повторы, отмену,
// итог и шаги программы — решает модель (credits/src/Schedule, openspec schedule-in-model): edge шлёт ей команды,
// а колонки `scheduled_runs` пишет её проекция. Строка с запросом клиента, где бывают секреты, — у edge.
import { and, asc, eq, inArray, lte, ne, or } from "drizzle-orm"
import {
  accessKeys,
  chargedRun,
  dbOf,
  keyEngines,
  keyLimits,
  keys,
  runs,
  scheduledRuns,
  type Db,
  type KeyRow,
  type ScheduledRunRow,
} from "./db"
import type { Launcher } from "./fly"
import type { ModelPort } from "./credits"
import { KeyId, RunId } from "../shared/credits"
import { ScheduleId, type CancelResult } from "../shared/schedules"
import { CLAIM_STUCK_MS, SCHEDULE_WINDOW_MS } from "../credits/src/Schedule/ScheduleTimes"
import { HttpError } from "./http"
import type { Origins } from "./origins"
import { Result } from "effect"
import { authorize, storedScopesOf } from "./access"
import type { Prover } from "./proof"
import { admit, planRegions, type KeyGrant, type Limits } from "./rules"
import { balanceOf, findRun, presentRun, START_GRACE_MS, stopRun, WINDOW_FINISH_MS } from "./runs"
import {
  createRun,
  machinesOf,
  requestHash,
  requireExpectedPlan,
  requireHighRateAllowed,
  requireMaxPrice,
  runWindowMs,
} from "./run-launch"
import { engineOf, storedEngineOf } from "./engine-choice"
import { requireEverAffordable, storedLimitsOf, type KeyLimits } from "./key-limits"
import { instantOf, type RunRequest } from "./schema"
import type { LoadPlan } from "../shared/load-plan"
import { checkProgram, cutProgram, PROGRAM_STOPPED, type ProgramState } from "./program"
import { canonicalHost, windowStart } from "./windows"
import { stashSpec, unstashSpec } from "./spec-store"
import { summaryOfRun } from "./summary-store"
import { programOf, storedRequestOf, stringsOf } from "./stored"

/** Как далеко вперёд можно запланировать прогон. */
const MAX_AHEAD_MS = 7 * 24 * 3_600_000
/** Не раньше чем через столько от запроса можно назначить start_at. */
const MIN_AHEAD_MS = 60_000
/**
 * Расписаний за один cron: у Worker не больше 32 вызовов через service binding, запуск стоит модели до шести
 * (захват, запуск прогона, захват машин, закрытие, возврат, итог), остальной cron тоже её зовёт. Остаток — следующей минутой.
 */
const DUE_BATCH = 4
/** Отказы, после которых через минуту стоит попробовать снова: до deadline ли это, решает модель. */
const RETRYABLE = new Set([
  "host_busy",
  "too_many_active_runs",
  "rps_busy",
  "target_rate_busy",
  "region_busy",
  "outside_test_window",
  "spec_unavailable",
  "run_conflict",
])

/** Хосты ключа из `keys.allowed_hosts` (JSON-массив текстом). */
export const allowedHostsOf = (row: Pick<KeyRow, "allowedHosts">): string[] => [...stringsOf(row.allowedHosts)]

/** Ключ из строки базы: то, что createRun и admit знают о ключе. */
export function grantOf(row: KeyRow): KeyGrant & { id: string; label: string } {
  return {
    id: row.id,
    label: row.label,
    allowedHosts: allowedHostsOf(row),
    maxRps: row.maxRps,
    maxDurationS: row.maxDurationS,
    maxConcurrentRuns: row.maxConcurrentRuns,
    staticEgress: Boolean(row.staticEgress),
    privateReports: Boolean(row.privateReports),
    maxRequestBytes: row.maxRequestBytes,
    maxWorkflows: row.maxWorkflows,
    maxSecrets: row.maxSecrets,
    maxMachines: row.maxMachines,
  }
}

export const isScheduledRequest = (request: RunRequest) =>
  request.start_at !== undefined || request.start_when_window_opens === true || request.program !== undefined

/** Запрос, который выполнит cron: без полей расписания и программы. */
const withoutSchedule = <R extends RunRequest>(
  request: R,
): Omit<R, "start_at" | "start_when_window_opens" | "program"> => {
  const { start_at: _at, start_when_window_opens: _window, program: _program, ...rest } = request
  return rest
}

/** Ступеней в плане (фаз самого ступенчатого нагрузочного workflow): программа начинается с поиска предела. */
const stageCount = (request: RunRequest) =>
  Math.max(
    0,
    ...request.spec.workflows.filter((workflow) => workflow.role === "load").map((workflow) => workflow.phases.length),
  )

export function presentSchedule(row: ScheduledRunRow, origins: Origins) {
  return {
    id: row.id,
    status: row.status,
    start_at: new Date(row.startAt).toISOString(),
    deadline: new Date(row.deadline).toISOString(),
    run_id: row.runId,
    ...(row.step === null ? {} : { step: row.step }),
    // Следующий шаг программы, который поставится, когда этот закончится (null — шаг последний).
    ...(row.step === null
      ? {}
      : { next_step: row.program === null ? null : (programOf(row.program).steps[0]?.kind ?? null) }),
    ...(row.nextId === null
      ? {}
      : { next_schedule_id: row.nextId, next_url: `${origins.api}/schedules/${row.nextId}` }),
    ...(row.errorCode === null ? {} : { error: { code: row.errorCode, message: row.errorMessage } }),
    status_url: `${origins.api}/schedules/${row.id}`,
    ...(row.runId === null ? {} : { run_url: `${origins.api}/runs/${row.runId}` }),
  }
}

type ScheduleInput = {
  env: Env
  credits: ModelPort
  key: KeyGrant & { id: string; access?: { readonly id: string } | null }
  hard: Limits
  idempotencyKey: string
  request: RunRequest
  origin: string
  now: number
}

type Scheduled = { kind: "scheduled"; row: ScheduledRunRow; replayed: boolean }

export const findSchedule = async (
  db: Db,
  keyId: string,
  idempotencyKey: string,
): Promise<ScheduledRunRow | undefined> =>
  (
    await db
      .select()
      .from(scheduledRuns)
      .where(and(eq(scheduledRuns.keyId, keyId), eq(scheduledRuns.idempotencyKey, idempotencyKey)))
      .limit(1)
  )[0]

/** Повтор запроса: то же расписание, а тот же ключ с другим описанием — 409. */
function replayedSchedule(existing: ScheduledRunRow, specHash: string): Scheduled {
  if (existing.specHash !== specHash) {
    throw new HttpError(
      409,
      "idempotency_key_reused",
      "This Idempotency-Key was already used for a different load description.",
      { schedule_id: existing.id },
    )
  }
  return { kind: "scheduled", row: existing, replayed: true }
}

const outsideWindow = (message: string, found: Awaited<ReturnType<typeof windowStart>>) =>
  new HttpError(403, "outside_test_window", message, {
    ...(found.kind === "at" ? { next_window_start: new Date(found.start).toISOString() } : {}),
  })

/**
 * Момент старта по полям расписания и окнам хоста; "now" — окно уже открыто, прогон пойдёт сразу.
 * Окно должно вместить `windowMs` от старта.
 */
async function startOf(
  db: Db,
  input: ScheduleInput,
  origins: readonly string[],
  windowMs: number,
): Promise<number | "now"> {
  const { key, request, now } = input
  if (request.program !== undefined && request.start_at === undefined && request.start_when_window_opens !== true) {
    // Программа без времени старта — сразу: cron запустит поиск в ближайшую минуту. Окно — целиком отсюда.
    const found = await windowStart(db, key.id, origins, windowMs, now)
    if (found.kind === "never" || (found.kind === "at" && found.start > now)) {
      throw outsideWindow(
        "The whole program (its steps back to back) does not fit in the host's test window now: schedule it for a window (--when-window-opens) or shorten the steps.",
        found,
      )
    }
    return now
  }
  if (request.start_when_window_opens === true) {
    const found = await windowStart(db, key.id, origins, windowMs, now)
    if (found.kind === "none") {
      throw new HttpError(400, "no_test_windows", "The target's hosts have no test windows: run now or give start_at.")
    }
    if (found.kind === "never") {
      throw new HttpError(
        403,
        "outside_test_window",
        "The run, with its start-up margin, fits no test window in the next 8 days: shorten the run or widen the window.",
      )
    }
    if (found.start <= now && request.program === undefined) return "now"
    return Math.max(now, found.start)
  }
  // Schema already refused start_at without a zone; DateTimeUtcFromString gives its instant.
  const start = instantOf(request.start_at) ?? Number.NaN
  if (!(start >= now + MIN_AHEAD_MS) || start > now + MAX_AHEAD_MS) {
    throw new HttpError(
      400,
      "invalid_start_at",
      "start_at is a start time from one minute to 7 days ahead (ISO 8601 with a time zone).",
    )
  }
  const found = await windowStart(db, key.id, origins, windowMs, start)
  if (found.kind === "never" || (found.kind === "at" && found.start > start)) {
    throw outsideWindow("At that time the run, with its start-up margin, does not fit the host's test windows.", found)
  }
  return start
}

/** Программа в строке расписания: шаги (spec — всегда в R2) и общие поля запуска. */
async function programJsonOf(
  env: Env,
  plain: RunRequest,
  program: NonNullable<RunRequest["program"]>,
): Promise<string> {
  return JSON.stringify({
    steps: await Promise.all(
      program.steps.map(async (step) => ({ ...step, spec: await stashSpec(env.REPORTS, step.spec, true) })),
    ),
    base: {
      ...(plain.region === undefined ? {} : { region: plain.region }),
      ...(plain.regions === undefined ? {} : { regions: plain.regions }),
      ...(plain.tags === undefined ? {} : { tags: plain.tags }),
      ...(plain.machines === undefined ? {} : { machines: plain.machines }),
      ...(plain.machine_size === undefined ? {} : { machine_size: plain.machine_size }),
      ...(plain.max_price_credits === undefined ? {} : { max_price_credits: plain.max_price_credits }),
      ...(plain.allow_overlap === undefined ? {} : { allow_overlap: plain.allow_overlap }),
      ...(plain.client === undefined ? {} : { client: plain.client }),
    },
  } satisfies ProgramState)
}

async function scheduleRowOf(
  input: ScheduleInput,
  plain: RunRequest,
  specHash: string,
  start: number,
  week: { windowMs: number; runMs: number; hosts: string[] },
): Promise<ScheduledRunRow> {
  const { env, key, request, now } = input
  return {
    id: `sch_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
    keyId: key.id,
    accessKeyId: key.access?.id ?? null,
    idempotencyKey: input.idempotencyKey,
    specHash,
    // Большой spec — в R2 (src/spec-store.ts): строка D1 не больше 2 МБ. У программы в строке три spec
    // (поиск и шаги), каждый может быть меньше предела, а вместе — больше: они уходят в R2 всегда.
    request: JSON.stringify({
      ...plain,
      spec: await stashSpec(env.REPORTS, plain.spec, request.program !== undefined),
    }),
    origin: input.origin,
    startAt: start,
    deadline: start + SCHEDULE_WINDOW_MS,
    status: "scheduled",
    runId: null,
    errorCode: null,
    errorMessage: null,
    step: request.program === undefined ? null : "search",
    program: request.program === undefined ? null : await programJsonOf(env, plain, request.program),
    nextId: null,
    windowMs: week.windowMs,
    runMs: week.runMs,
    hosts: JSON.stringify(week.hosts),
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Поставить прогон в расписание. Чистые проверки (регион, лимиты, окно на время старта, баланс на
 * цену) — сразу: отказ ничего не сохраняет. `start` — момент старта; `now`, если прогон надо
 * запустить сразу (окно уже открыто): тогда вызывающий выполняет обычный createRun.
 */
export async function scheduleRun(input: ScheduleInput): Promise<{ kind: "now" } | Scheduled> {
  const { env, key, request } = input
  const db = dbOf(env.DB)
  const specHash = await requestHash(request)
  const existing = await findSchedule(db, key.id, input.idempotencyKey)
  if (existing !== undefined) return replayedSchedule(existing, specHash)
  // Тот же ключ уже создал прогон (окно было открыто при первом запросе): повтор не ставит второй,
  // а отдаёт прогон или 409 из createRun.
  const [ran] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.keyId, key.id), eq(runs.idempotencyKey, input.idempotencyKey)))
    .limit(1)
  if (ran !== undefined) return { kind: "now" }

  const plain = withoutSchedule(request)
  await requireExpectedPlan(plain)
  const shares = planRegions(plain, env, key)
  const engine = engineOf(env, key, shares)
  const { unlistedOrigins: _unlisted, ...analyzed } = admit(plain, key, input.hard, engine)
  // Прогон, который не делится на несколько машин, — отказ сейчас, а не ночью при запуске.
  const machines = machinesOf(env, analyzed, shares, plain.spec, engine)
  // Окно должно вместить весь прогон с запуском генератора и минутой на завершение — как при старте.
  // Программа целиком: условия остановки, лимиты региона и ключа на худшей частоте, кредиты, окно.
  const programPlan =
    request.program === undefined
      ? undefined
      : checkProgram({ env, key, hard: input.hard, search: plain, steps: request.program.steps })
  // Программа должна целиком поместиться в одно окно (шаги подряд), иначе не ставится.
  const windowMs = programPlan?.windowMs ?? runWindowMs(analyzed)

  if (request.program !== undefined && stageCount(plain) < 2) {
    throw new HttpError(
      400,
      "program_needs_search",
      "A program starts with a capacity search: it needs a staircase run (--stages or a profile with stages).",
    )
  }
  const start = await startOf(db, input, analyzed.targetOrigins, windowMs)
  if (start === "now") return { kind: "now" }
  // У программы — цена всех шагов на худшей частоте: иначе она остановится посреди ночи без кредита.
  const price = programPlan?.price ?? machines.price
  requireMaxPrice(request, price)
  await requireHighRateAllowed(db, request, key, engine, {
    analyzed,
    machines: machines.machines,
    price,
    startAt: start,
  })
  requireEverAffordable(key.keyLimits, price, start)
  const balance = await balanceOf(db, key.id)
  if (balance < price) {
    throw new HttpError(
      402,
      "insufficient_credit",
      `${programPlan ? "The program (every step at its highest rate)" : "The run"} costs up to ${price} credits and the balance is lower. Write to support@capacitylab.dev to add credits.`,
      { price, balance },
    )
  }

  const row = await scheduleRowOf(input, plain, specHash, start, {
    windowMs,
    runMs: programPlan === undefined ? analyzed.durationS * 1000 : windowMs - START_GRACE_MS - WINDOW_FINISH_MS,
    hosts: [...new Set(analyzed.targetOrigins.map((origin) => canonicalHost(new URL(origin).hostname)))],
  })
  // Сначала модель, потом строка: не ответила модель — 503, и расписания, которое потом стартует само, нет.
  await makeInModel(input.credits, row, input.now)
  const inserted = await db.insert(scheduledRuns).values(row).onConflictDoNothing()
  if (inserted.meta.changes === 0) {
    // Тот же запрос пришёл дважды одновременно: второй получает расписание первого.
    const raced = await findSchedule(db, key.id, input.idempotencyKey)
    if (raced === undefined) throw new Error(`schedule ${row.id} was not written`)
    return replayedSchedule(raced, specHash)
  }
  return { kind: "scheduled", row, replayed: false }
}

/** Расписание строки в модели; повтор ничего не меняет. */
export const makeInModel = (credits: ModelPort, row: ScheduledRunRow, now: number) =>
  credits.schedules.make({
    scheduleId: ScheduleId.make(row.id),
    keyId: KeyId.make(row.keyId),
    startAt: row.startAt,
    steps: row.program === null ? 0 : programOf(row.program).steps.length,
    at: now,
  })

/**
 * Отмена в модели: клиентом или вместе с ключом. `Started` — уже запускается или запущено: у программы сняты
 * следующие шаги. Расписание, поставленное до перехода на модель, она не знает: оно ставится в неё по строке.
 */
export async function cancelInModel(
  db: Db,
  credits: ModelPort,
  row: ScheduledRunRow,
  by: "client" | "key",
  now: number,
): Promise<CancelResult> {
  const cancel = () =>
    credits.schedules.cancel({ scheduleId: ScheduleId.make(row.id), keyId: KeyId.make(row.keyId), by, at: now })
  let result = await cancel()
  if (result._tag === "Unknown" && row.status === "scheduled") {
    await makeInModel(credits, row, now)
    result = await cancel()
  }
  // Модель могла уже поставить следующий шаг: строки его ещё нет — не появится, есть — отменяется и он.
  if (result._tag !== "Cancelled" && row.program !== null && !(await cutProgram(db, row.id, PROGRAM_STOPPED, now))) {
    const [next] = await db
      .select()
      .from(scheduledRuns)
      .where(
        inArray(
          scheduledRuns.id,
          db.select({ id: scheduledRuns.nextId }).from(scheduledRuns).where(eq(scheduledRuns.id, row.id)),
        ),
      )
    if (next !== undefined) await cancelInModel(db, credits, next, by, now)
  }
  // Запуск уже идёт: просьбу помнит строка, а cron после запуска остановит прогон или отменит отложенное.
  // Промах на миг, когда итог уже пишется, допустим: отмену можно повторить, прогон — остановить.
  if (result._tag === "Started") {
    await db
      .update(scheduledRuns)
      .set({
        errorCode: CANCEL_REQUESTED,
        errorMessage: "The cancel is accepted: the launch has already begun, and its run will be stopped.",
      })
      .where(and(eq(scheduledRuns.id, row.id), eq(scheduledRuns.status, "launching")))
  }
  return result
}

/** Код в строке расписания, чью отмену попросили посреди запуска. */
const CANCEL_REQUESTED = "cancel_requested"

/** Отменить расписание до запуска: прогона нет, списания нет. Идёт запуск — отмена запомнена, прогон остановит cron. Запущенный — останавливают как прогон; у шага программы отмена снимает следующие шаги. */
export async function cancelSchedule(
  db: Db,
  credits: ModelPort,
  keyId: string,
  id: string,
  now: number,
): Promise<ScheduledRunRow> {
  const row = await scheduleOf(db, keyId, id)
  if (row.status === "cancelled" || row.status === "failed") return row
  const result = await cancelInModel(db, credits, row, "client", now)
  const after = await scheduleOf(db, keyId, id)
  if (result._tag !== "Cancelled" && !(after.status === "launching" && after.errorCode === CANCEL_REQUESTED)) {
    throw new HttpError(409, "schedule_started", "The run has already started: stop it as a run.", {
      run_id: after.runId,
    })
  }
  return after
}

export async function scheduleOf(db: Db, keyId: string, id: string): Promise<ScheduledRunRow> {
  const [row] = await db
    .select()
    .from(scheduledRuns)
    .where(and(eq(scheduledRuns.id, id), eq(scheduledRuns.keyId, keyId)))
    .limit(1)
  if (row === undefined) throw new HttpError(404, "schedule_not_found", "This key has no such schedule.")
  return row
}

/** Чем кончилась попытка запуска: прогон создан или отказ. `retry` — отказ может пройти за минуту. */
type LaunchEnd =
  | { readonly runId: string }
  | {
      readonly code: string
      readonly message: string
      readonly retry: boolean
      /** Прогон, чьи машины не запустились. */
      readonly failedRunId?: string
    }

/**
 * Cron: запустить наступившие расписания. Сбой одного не мешает остальным. `outside` — машины Fly и модель счёта,
 * как у `handle`. Выборка из D1 — только кандидаты: кому запускать и пора ли, решает захват в модели.
 */
export async function launchDueSchedules(
  env: Env,
  outside: { launcher: Launcher; credits: ModelPort },
  prove: Prover,
  hard: Limits,
  now: number,
): Promise<number> {
  const db = dbOf(env.DB)
  const { schedules } = outside.credits
  const due = await db
    .select()
    .from(scheduledRuns)
    .where(
      or(
        and(eq(scheduledRuns.status, "scheduled"), lte(scheduledRuns.startAt, now)),
        and(eq(scheduledRuns.status, "launching"), lte(scheduledRuns.updatedAt, now - CLAIM_STUCK_MS)),
      ),
    )
    // Дольше всех не тронутые — первыми: повторяемые отказы не держат одни и те же строки.
    .orderBy(asc(scheduledRuns.updatedAt))
    .limit(DUE_BATCH)
  let launched = 0
  // Каждый запуск идёт со своим временем: запуски с машинами Fly длятся минуты, а резерв со старым created_at
  // сверка кредитов сочла бы брошенным посреди запуска (src/credits-reconcile.ts).
  const started = Date.now()
  const clock = () => now + (Date.now() - started)
  // Этот проход cron: итог запуска модель принимает только от того, кто его захватил.
  const by = crypto.randomUUID()
  const failed = (row: ScheduledRunRow, error: unknown) =>
    console.log(JSON.stringify({ event: "schedule_launch_failed", schedule_id: row.id, cause: String(error) }))
  for (const row of due) {
    const scheduleId = ScheduleId.make(row.id)
    try {
      if (!(await claimInModel(outside.credits, row, by, now))) continue
      const end = await launchOne(env, outside, prove, hard, row, clock()).then(
        (end) => {
          launched += 1
          return end
        },
        (error: unknown): LaunchEnd => {
          // Сбой самого Worker (D1, сеть, модель): повтор через минуту.
          failed(row, error)
          return { code: "internal_error", message: String(error).slice(0, 500), retry: true }
        },
      )
      const cancelled = await cancelRequested(db, row.id)
      if ("runId" in end) {
        // Остановка — до итога: не вышла — расписание осталось `launching`, и следующий захват остановит прогон снова.
        const run = cancelled ? await findRun(db, end.runId) : null
        if (run !== null) await stopRun(env, outside.launcher, outside.credits, run, clock())
        await schedules.start({ scheduleId, by, runId: RunId.make(end.runId), at: clock() })
      } else {
        const { code, message, retry, failedRunId } = end
        const runId = failedRunId === undefined ? null : RunId.make(failedRunId)
        await schedules.refuse({ scheduleId, by, runId, code, message, retry, at: clock() })
        // Отложенное на минуту снова `scheduled`: теперь отмена его снимает; закончившееся она не меняет.
        if (cancelled) await cancelInModel(db, outside.credits, row, "client", clock())
      }
    } catch (error) {
      // Модель не ответила: не захвачено — следующий cron повторит; без итога — через CLAIM_STUCK_MS, тем же прогоном.
      failed(row, error)
    }
  }
  return launched
}

/** Попросили ли отменить расписание, пока шёл его запуск. */
async function cancelRequested(db: Db, id: string): Promise<boolean> {
  const [row] = await db
    .select({ code: scheduledRuns.errorCode })
    .from(scheduledRuns)
    .where(eq(scheduledRuns.id, id))
    .limit(1)
  return row?.code === CANCEL_REQUESTED
}

/** Захватить расписание; поставленное до перехода на модель она не знает — ставится в неё по строке. */
async function claimInModel(credits: ModelPort, row: ScheduledRunRow, by: string, now: number): Promise<boolean> {
  const claim = () => credits.schedules.claim({ scheduleId: ScheduleId.make(row.id), by, at: now })
  let result = await claim()
  if (result._tag === "Unknown") {
    await makeInModel(credits, row, now)
    result = await claim()
  }
  return result._tag === "Claimed"
}

async function launchOne(
  env: Env,
  { launcher, credits }: { launcher: Launcher; credits: ModelPort },
  prove: Prover,
  hard: Limits,
  row: ScheduledRunRow,
  now: number,
): Promise<LaunchEnd> {
  const db = dbOf(env.DB)
  const [keyRow] = await db.select().from(keys).where(eq(keys.id, row.keyId)).limit(1)
  const idempotencyKey = `schedule:${row.id}`
  // Итог прошлой попытки мог не записаться, а ключ с тех пор — истечь: её прогон остаётся итогом расписания.
  const refused = async (code: string, message: string): Promise<LaunchEnd> => {
    const [ran] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(eq(runs.keyId, row.keyId), eq(runs.idempotencyKey, idempotencyKey), chargedRun, ne(runs.status, "failed")),
      )
      .limit(1)
    return ran === undefined ? { code, message, retry: false } : { runId: ran.id }
  }
  if (keyRow === undefined || keyRow.revokedAt !== null || row.request === null) {
    return refused("key_revoked", "The key was revoked before the start.")
  }
  let limits: KeyLimits | null = null
  let engine: KeyGrant["engine"]
  // Ключ, которым поставлен запуск (и шаг программы), должен быть годен к start_at: истёкший или
  // отозванный — отказ сразу, без повторов и списаний. Запуски до scoped-keys ключа не помнят.
  if (row.accessKeyId !== null) {
    const [found] = await db
      .select({ access: accessKeys, limits: keyLimits, engine: keyEngines })
      .from(accessKeys)
      .leftJoin(keyLimits, eq(keyLimits.accessKeyId, accessKeys.id))
      .leftJoin(keyEngines, eq(keyEngines.accessKeyId, accessKeys.id))
      .where(eq(accessKeys.id, row.accessKeyId))
      .limit(1)
    const access = found?.access
    limits = storedLimitsOf(found?.limits)
    engine = storedEngineOf(found?.engine)
    const decided = authorize(
      access === undefined
        ? undefined
        : {
            scopes: storedScopesOf(access.scopes),
            expiresAt: access.expiresAt,
            revokedAt: access.revokedAt,
            accountRevokedAt: keyRow.revokedAt,
          },
      now,
      "runs:write",
    )
    if (Result.isFailure(decided)) {
      const { code, message } = decided.failure
      return refused(code === "invalid_key" ? "key_revoked" : code, message)
    }
  }
  try {
    // Строка расписания хранит запрос без program (withoutSchedule).
    const { program: _program, ...stored } = storedRequestOf(row.request)
    const spec = await unstashSpec<LoadPlan>(env.REPORTS, stored.spec)
    const { run } = await createRun({
      env,
      launcher,
      credits,
      prove,
      // Прогон расписания помнит ключ, которым поставлен запуск.
      key: {
        ...grantOf(keyRow),
        keyLimits: limits,
        engine,
        access: row.accessKeyId === null ? null : { id: row.accessKeyId },
      },
      hard,
      idempotencyKey,
      request: { ...stored, spec },
      origin: row.origin,
      now,
    })
    if (run.status !== "failed") return { runId: run.id }
    return {
      code: "launch_failed",
      message: "The generator did not start; the credits were refunded.",
      retry: false,
      failedRunId: run.id,
    }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    return { code: error.code, message: error.message.slice(0, 500), retry: RETRYABLE.has(error.code) }
  }
}

/** Прогон расписания, если он уже создан: для GET /schedules/:id. */
export async function runOfSchedule(db: Db, bucket: R2Bucket, row: ScheduledRunRow, origins: Origins) {
  if (row.runId === null) return undefined
  const run = await findRun(db, row.runId)
  return run === null ? undefined : presentRun(run, origins, await summaryOfRun(bucket, run))
}
