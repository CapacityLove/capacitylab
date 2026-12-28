// Набор прогонов (cli.suite): POST /suites проверяет все прогоны до первого списания, а дальше его ведёт cron —
// закрытый ноутбук набору не мешает. Каждый прогон — обычное расписание (src/schedules.ts): права, окна, пределы и
// цену проверяет его запуск, кредиты списываются на старте.
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm"
import type { Suite, SuiteRun } from "../shared/api"
import type { SuiteRequest } from "../shared/requests"
import { ScheduleId } from "../shared/schedules"
import { SCHEDULE_WINDOW_MS } from "../credits/src/Schedule/ScheduleTimes"
import { EXIT_CODES } from "../shared/analysis/ending"
import { runVerdict } from "../shared/analysis/verdict-file"
import {
  dbOf,
  isActiveRun,
  rowFields,
  runs,
  scheduledRuns,
  suiteRuns,
  suites,
  type Db,
  type RunRow,
  type ScheduledRunRow,
} from "./db"
import type { ModelPort } from "./credits"
import { engineOf } from "./engine-choice"
import type { Launcher } from "./fly"
import { HttpError, sha256Hex } from "./http"
import { requireEverAffordable } from "./key-limits"
import type { Origins } from "./origins"
import { requireProof, type Prover } from "./proof"
import { admit, planRegions, type KeyGrant, type Limits } from "./rules"
import {
  machinesOf,
  requestHash,
  requireExpectedPlan,
  requireHighRateAllowed,
  requireMaxPrice,
  runWindowMs,
} from "./run-launch"
import { balanceOf, specOf, START_GRACE_MS, stopRun, WINDOW_FINISH_MS } from "./runs"
import { cancelInModel, isScheduledRequest, makeInModel } from "./schedules"
import type { RunRequest } from "./schema"
import { stashSpec } from "./spec-store"
import { stringsOf } from "./stored"
import { summaryOfRun } from "./summary-store"
import { canonicalHost, windowStart } from "./windows"

type SuiteRow = typeof suites.$inferSelect
type MemberRow = typeof suiteRuns.$inferSelect

/** Наборов за один cron: вызовы модели делит с остальными шагами. */
const SUITE_BATCH = 4
/** Сколько следующий прогон ждёт открытия окна. */
const WINDOW_WAIT_MS = 24 * 3_600_000

/** Какой код набора важнее: отказ и беда генератора старше, чем «цель не выдержала» (cli.exit-codes). */
const SEVERITY = [
  EXIT_CODES.stopped,
  EXIT_CODES.refused,
  EXIT_CODES.generator_failed,
  EXIT_CODES.setup_failed,
  EXIT_CODES.target_down,
  EXIT_CODES.window_closed,
  EXIT_CODES.no_result,
  EXIT_CODES.not_measured,
  EXIT_CODES.gate_failed,
] as readonly number[]
export const worstCode = (codes: readonly number[]): number => SEVERITY.find((code) => codes.includes(code)) ?? 0

/** Код прогона для набора: без `gate` невыдержанные условия набор не портят, остальные беды — да. */
const countedCode = (row: Pick<MemberRow, "gate" | "exitCode">): number =>
  row.exitCode === null || (!row.gate && row.exitCode === EXIT_CODES.gate_failed) ? 0 : row.exitCode

type CreateInput = {
  env: Env
  credits: ModelPort
  prove: Prover
  key: KeyGrant & { id: string; access?: { readonly id: string } | null }
  hard: Limits
  idempotencyKey: string
  request: SuiteRequest
  origin: string
  now: number
}

/** Все проверки одного прогона, какие можно сделать до его старта; ничего не пишет. */
async function checkRun(
  { env, prove, key, hard, now }: CreateInput,
  db: Db,
  request: RunRequest,
): Promise<Pick<MemberRow, "price" | "windowMs" | "runMs"> & { origins: readonly string[] }> {
  if (isScheduledRequest(request))
    throw new HttpError(400, "suite_unsupported", "A run of a suite takes no start time and no program.")
  await requireExpectedPlan(request)
  const shares = planRegions(request, env, key)
  const engine = engineOf(env, key, shares)
  const { unlistedOrigins, ...analyzed } = admit(request, key, hard, engine)
  const { machines, price } = machinesOf(env, analyzed, shares, request.spec, engine)
  requireMaxPrice(request, price)
  await requireHighRateAllowed(db, request, key, engine, { analyzed, machines, price, startAt: now })
  requireEverAffordable(key.keyLimits, price, now)
  const windowMs = runWindowMs(analyzed)
  if ((await windowStart(db, key.id, analyzed.targetOrigins, windowMs, now)).kind === "never")
    throw new HttpError(403, "outside_test_window", "The run fits no test window of its host in the next 8 days.")
  if (unlistedOrigins.length > 0) await requireProof(prove, key, unlistedOrigins)
  return { price, windowMs, runMs: windowMs - START_GRACE_MS - WINDOW_FINISH_MS, origins: analyzed.targetOrigins }
}

const hostsOf = (origins: readonly string[]) => [
  ...new Set(origins.map((origin) => canonicalHost(new URL(origin).hostname))),
]

/** Принять набор: ошибка в одном прогоне — не стартует ни один. */
export async function createSuite(input: CreateInput): Promise<{ row: SuiteRow; replayed: boolean }> {
  const { env, key, request, now } = input
  const db = dbOf(env.DB)
  const specHash = await sha256Hex(
    JSON.stringify({
      ...request,
      runs: await Promise.all(request.runs.map(async (run) => [run.name, run.gate, await requestHash(run.request)])),
    }),
  )
  const existing = async () => {
    const row = await db
      .select()
      .from(suites)
      .where(and(eq(suites.keyId, key.id), eq(suites.idempotencyKey, input.idempotencyKey)))
      .get()
    if (row !== undefined && row.specHash !== specHash)
      throw new HttpError(409, "idempotency_key_reused", "This Idempotency-Key was already used for another suite.", {
        suite_id: row.id,
      })
    return row
  }
  const earlier = await existing()
  if (earlier !== undefined) return { row: earlier, replayed: true }

  const checked: Awaited<ReturnType<typeof checkRun>>[] = []
  for (const { name, request: run } of request.runs) {
    try {
      checked.push(await checkRun(input, db, run))
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      throw new HttpError(error.status, error.code, `Run "${name}": ${error.message} No run of the suite starts.`, {
        ...error.details,
        run: name,
      })
    }
  }
  if (request.order === "parallel" && request.allow_overlap !== true) {
    const hosts = checked.flatMap((run) => hostsOf(run.origins))
    const shared = hosts.find((host, i) => hosts.indexOf(host) !== i)
    if (shared !== undefined)
      throw new HttpError(
        400,
        "suite_overlap",
        `Two runs of a parallel suite load ${shared} at once and spoil each other's numbers: use order: sequential, or allowOverlap: true.`,
      )
  }
  const price = checked.reduce((sum, run) => sum + run.price, 0)
  const max = request.max_price_credits
  if (max !== undefined && price > max)
    throw new HttpError(
      422,
      "price_over_max",
      `The suite costs up to ${price} credits, more than the ${max} agreed on. No run of it starts.`,
      { price, max_price_credits: max },
    )
  const balance = await balanceOf(db, key.id)
  if (balance < price)
    throw new HttpError(
      402,
      "insufficient_credit",
      `The suite costs up to ${price} credits and the balance is ${balance}. No run of it starts.`,
      { price, balance },
    )
  const row: SuiteRow = {
    id: `ste_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
    keyId: key.id,
    accessKeyId: key.access?.id ?? null,
    idempotencyKey: input.idempotencyKey,
    specHash,
    name: request.suite,
    order: request.order,
    onFail: request.on_fail,
    origin: input.origin,
    price,
    createdAt: now,
    stoppedAt: null,
    finishedAt: null,
    exitCode: null,
    checkedAt: now,
  }
  const members = await Promise.all(
    request.runs.map(async (run, position): Promise<MemberRow> => {
      const { origins, ...sizes } = checked[position]!
      return {
        ...sizes,
        suiteId: row.id,
        position,
        name: run.name,
        gate: run.gate ?? true,
        request: JSON.stringify({
          ...run.request,
          name: run.request.name ?? `${request.suite}: ${run.name}`.slice(0, 80),
          ...(request.allow_overlap === true ? { allow_overlap: true } : {}),
          spec: await stashSpec(env.REPORTS, run.request.spec, true),
        }),
        origins: JSON.stringify(origins),
        scheduleId: null,
        outcome: null,
        exitCode: null,
        errorCode: null,
        errorMessage: null,
        endedAt: null,
      }
    }),
  )
  // Строки прогонов — только у вставленного набора: из двух одновременных повторов остаётся один.
  const stored = db.select({ id: suites.id }).from(suites).where(eq(suites.id, row.id))
  const [inserted] = await db.batch([
    db.insert(suites).values(row).onConflictDoNothing(),
    ...members.map((member) =>
      db
        .insert(suiteRuns)
        .select(db.select(rowFields(suiteRuns, member)).from(suites).where(inArray(suites.id, stored))),
    ),
  ])
  if (inserted.meta.changes === 0) {
    const raced = await existing()
    if (raced === undefined) throw new Error(`suite ${row.id} was not written`)
    return { row: raced, replayed: true }
  }
  await advanceOne(env, input.credits, row, now)
  return { row, replayed: false }
}

/** Прогон набора вместе с его расписанием и прогоном. */
type Member = MemberRow & { schedule: ScheduledRunRow | null; run: RunRow | null }

const membersOf = async (db: Db, suiteId: string): Promise<Member[]> =>
  (
    await db
      .select({ member: suiteRuns, schedule: scheduledRuns, run: runs })
      .from(suiteRuns)
      .leftJoin(scheduledRuns, eq(scheduledRuns.id, suiteRuns.scheduleId))
      .leftJoin(runs, eq(runs.id, scheduledRuns.runId))
      .where(eq(suiteRuns.suiteId, suiteId))
      .orderBy(asc(suiteRuns.position))
  ).map(({ member, schedule, run }) => ({ ...member, schedule, run }))

type End = Pick<MemberRow, "outcome" | "exitCode" | "errorCode" | "errorMessage">

/** Чем кончился прогон набора; undefined — ещё идёт или ждёт. */
async function endOf(env: Pick<Env, "REPORTS">, { schedule, run, ...member }: Member): Promise<End | undefined> {
  if (schedule === null) return undefined
  const error = { errorCode: schedule.errorCode, errorMessage: schedule.errorMessage }
  // Снятый самим набором кода не имеет, снятый человеком — «остановлен».
  const own = member.errorCode !== null
  if (schedule.status === "cancelled")
    return own
      ? { outcome: "cancelled", exitCode: null, errorCode: member.errorCode, errorMessage: member.errorMessage }
      : { ...error, outcome: "cancelled", exitCode: EXIT_CODES.stopped }
  if (schedule.status === "failed")
    return {
      ...error,
      outcome: "not_run",
      exitCode:
        schedule.errorCode === "outside_test_window"
          ? EXIT_CODES.window_closed
          : schedule.errorCode === "launch_failed" || schedule.errorCode === "internal_error"
            ? EXIT_CODES.generator_failed
            : EXIT_CODES.refused,
    }
  if (schedule.status !== "started") return undefined
  // Прогон удалили раньше, чем набор узнал его исход.
  if (run === null)
    return { outcome: "not_run", exitCode: EXIT_CODES.no_result, errorCode: "run_deleted", errorMessage: null }
  if (isActiveRun(run.status) || run.finishedAt === null) return undefined
  const verdict = runVerdict(
    { id: run.id, status: run.status, summary: await summaryOfRun(env.REPORTS, run), error: run.error },
    specOf(run).stop_conditions?.conditions,
    specOf(run).apdex,
  )
  // Отмена пришла посреди запуска: прогон начался и сразу остановлен, вина та же, что у снятых.
  return own
    ? { outcome: "cancelled", exitCode: null, errorCode: member.errorCode, errorMessage: member.errorMessage }
    : { outcome: verdict.outcome, exitCode: verdict.exit_code, errorCode: null, errorMessage: null }
}

const openMember = (row: Pick<MemberRow, "suiteId" | "position">) =>
  and(eq(suiteRuns.suiteId, row.suiteId), eq(suiteRuns.position, row.position), isNull(suiteRuns.endedAt))

const close = (db: Db, row: Pick<MemberRow, "suiteId" | "position">, end: End, now: number) =>
  db
    .update(suiteRuns)
    .set({ ...end, request: null, endedAt: now })
    .where(openMember(row))

/** Отменить прогоны, которые ещё не начались; ждущие расписания закрываются, когда модель их снимет. */
async function cancelRest(
  db: Db,
  credits: ModelPort,
  members: readonly Member[],
  reason: { code: string; message: string },
  now: number,
): Promise<void> {
  for (const member of members) {
    if (member.endedAt !== null) continue
    if (member.schedule === null) {
      const end = { outcome: "cancelled", exitCode: null, errorCode: reason.code, errorMessage: reason.message }
      await close(db, member, end, now)
    } else if (["scheduled", "launching"].includes(member.schedule.status)) {
      await db.update(suiteRuns).set({ errorCode: reason.code, errorMessage: reason.message }).where(openMember(member))
      await cancelInModel(db, credits, member.schedule, "client", now)
    }
  }
}

/** Поставить прогон в расписание: на сейчас или на открытие окна в ближайшие сутки. */
async function scheduleMember(env: Env, credits: ModelPort, suite: SuiteRow, row: Member, now: number): Promise<void> {
  const db = dbOf(env.DB)
  const origins = stringsOf(row.origins)
  const found = await windowStart(db, suite.keyId, origins, row.windowMs, now)
  const startAt = found.kind === "at" ? Math.max(now, found.start) : now
  if (found.kind === "never" || startAt > now + WINDOW_WAIT_MS) {
    await close(
      db,
      row,
      {
        outcome: "not_run",
        exitCode: EXIT_CODES.window_closed,
        errorCode: "outside_test_window",
        errorMessage: "The test window of the host does not open within a day.",
      },
      now,
    )
    return
  }
  // Id выводится из набора: повтор после сбоя ставит то же расписание, а не второе.
  const key = `suite:${suite.id}:${row.position}`
  const schedule: ScheduledRunRow = {
    id: `sch_${(await sha256Hex(key)).slice(0, 20)}`,
    keyId: suite.keyId,
    accessKeyId: suite.accessKeyId,
    idempotencyKey: key,
    specHash: await sha256Hex(row.request!),
    request: row.request,
    origin: suite.origin,
    startAt,
    deadline: startAt + SCHEDULE_WINDOW_MS,
    status: "scheduled",
    runId: null,
    errorCode: null,
    errorMessage: null,
    step: null,
    program: null,
    nextId: null,
    windowMs: row.windowMs,
    runMs: row.runMs,
    hosts: JSON.stringify(hostsOf(origins)),
    createdAt: now,
    updatedAt: now,
  }
  await makeInModel(credits, schedule, now)
  // Набор могли остановить между чтением и записью: тогда расписания нет ни здесь, ни в модели.
  const running = db
    .select({ id: suites.id })
    .from(suites)
    .where(and(eq(suites.id, suite.id), isNull(suites.stoppedAt), isNull(suites.finishedAt)))
  const waiting = and(openMember(row), isNull(suiteRuns.scheduleId), inArray(suiteRuns.suiteId, running))
  const [inserted] = await db.batch([
    db
      .insert(scheduledRuns)
      .select(db.select(rowFields(scheduledRuns, schedule)).from(suiteRuns).where(waiting))
      .onConflictDoNothing(),
    db.update(suiteRuns).set({ scheduleId: schedule.id, request: null }).where(waiting),
  ])
  if (inserted.meta.changes === 0)
    await credits.schedules.cancel({
      scheduleId: ScheduleId.make(schedule.id),
      keyId: suite.keyId as never,
      by: "client",
      at: now,
    })
}

/** Cron: исходы закончившихся прогонов, правило `onFail`, следующий прогон, код набора. */
export async function advanceSuites(env: Env, credits: ModelPort, now: number): Promise<number> {
  const db = dbOf(env.DB)
  const open = await db
    .select()
    .from(suites)
    .where(isNull(suites.finishedAt))
    .orderBy(asc(suites.checkedAt))
    .limit(SUITE_BATCH)
  let finished = 0
  for (const row of open) {
    try {
      if (await advanceOne(env, credits, row, now)) finished += 1
    } catch (error) {
      console.log(JSON.stringify({ event: "suite_advance_failed", suite_id: row.id, cause: String(error) }))
    }
  }
  return finished
}

/** true — набор закончился. */
async function advanceOne(env: Env, credits: ModelPort, suite: SuiteRow, now: number): Promise<boolean> {
  const db = dbOf(env.DB)
  await db.update(suites).set({ checkedAt: now }).where(eq(suites.id, suite.id))
  const settle = async () => {
    const members = await membersOf(db, suite.id)
    const ends = await Promise.all(
      members.map((member) => (member.endedAt === null ? endOf(env, member) : Promise.resolve(undefined))),
    )
    for (const [i, end] of ends.entries()) if (end !== undefined) await close(db, members[i]!, end, now)
    return ends.some((end) => end !== undefined) ? membersOf(db, suite.id) : members
  }
  let members = await settle()
  const failed = members.find((member) => countedCode(member) !== 0)
  if (suite.stoppedAt !== null) {
    await cancelRest(db, credits, members, STOPPED, now)
    members = await settle()
  } else if (failed !== undefined && suite.onFail === "stop") {
    const reason = { code: "suite_stopped", message: `Run "${failed.name}" failed, and the suite says onFail: stop.` }
    await cancelRest(db, credits, members, reason, now)
    members = await settle()
  } else {
    const waiting = members.filter((member) => member.endedAt === null && member.scheduleId === null)
    const busy = members.some((member) => member.endedAt === null && member.scheduleId !== null)
    for (const member of suite.order === "parallel" ? waiting : busy ? [] : waiting.slice(0, 1))
      await scheduleMember(env, credits, suite, member, now)
    // Не поставленный из-за окна прогон закрыт сразу: последний из них кончает набор этим же тиком.
    if (waiting.length > 0) members = await membersOf(db, suite.id)
  }
  if (members.some((member) => member.endedAt === null)) return false
  // Отменённые правилом набора кода не имеют: его дал прогон, из-за которого их отменили.
  const codes = [...members.map(countedCode), ...(suite.stoppedAt === null ? [] : [EXIT_CODES.stopped])]
  const done = await db
    .update(suites)
    .set({ finishedAt: now, exitCode: worstCode(codes) })
    .where(and(eq(suites.id, suite.id), isNull(suites.finishedAt)))
  return done.meta.changes === 1
}

const STOPPED = { code: "stopped", message: "The suite was stopped before this run started." }

export async function suiteOf(db: Db, keyId: string, id: string): Promise<SuiteRow> {
  const row = await db
    .select()
    .from(suites)
    .where(and(eq(suites.id, id), eq(suites.keyId, keyId)))
    .get()
  if (row === undefined) throw new HttpError(404, "suite_not_found", "This key has no such suite.")
  return row
}

/** Остановить набор: идущие прогоны — как `stop`, остальные не начнутся. Повтор ничего не меняет. */
export async function stopSuite(
  env: Env,
  outside: { launcher: Launcher; credits: ModelPort },
  keyId: string,
  id: string,
  now: number,
  defer?: (work: Promise<unknown>) => void,
): Promise<SuiteRow> {
  const db = dbOf(env.DB)
  const suite = await suiteOf(db, keyId, id)
  if (suite.finishedAt !== null) return suite
  // Отметка первой: cron, который сейчас ставит следующий прогон, увидит её при записи.
  await db
    .update(suites)
    .set({ stoppedAt: sql`COALESCE(${suites.stoppedAt}, ${now})` })
    .where(eq(suites.id, id))
  const members = await membersOf(db, id)
  await cancelRest(db, outside.credits, members, STOPPED, now)
  for (const { run } of members)
    if (run !== null) await stopRun(env, outside.launcher, outside.credits, run, now, { graceful: true, defer })
  await advanceOne(env, outside.credits, { ...suite, stoppedAt: now }, now)
  return suiteOf(db, keyId, id)
}

/** Набор прогона по его ключу повтора: `schedule:<id>` ставит только сервис. */
export async function suiteIdOf(db: Db, idempotencyKey: string): Promise<string | undefined> {
  if (!idempotencyKey.startsWith("schedule:")) return undefined
  const row = await db
    .select({ id: suiteRuns.suiteId })
    .from(suiteRuns)
    .where(eq(suiteRuns.scheduleId, idempotencyKey.slice("schedule:".length)))
    .get()
  return row?.id
}

const statusOf = (member: Member): SuiteRun["status"] => {
  if (member.endedAt !== null)
    return member.outcome === "cancelled" || (member.outcome === "not_run" && member.run === null)
      ? member.outcome
      : "finished"
  if (member.schedule === null) return "waiting"
  return member.run === null ? "scheduled" : "running"
}

export async function presentSuite(db: Db, row: SuiteRow, origins: Origins): Promise<Suite> {
  const members = await membersOf(db, row.id)
  return {
    id: row.id,
    suite: row.name,
    order: row.order,
    on_fail: row.onFail,
    status:
      row.finishedAt === null
        ? row.stoppedAt === null
          ? "running"
          : "stopping"
        : row.stoppedAt === null
          ? "finished"
          : "stopped",
    price: row.price,
    exit_code: row.exitCode,
    created_at: new Date(row.createdAt).toISOString(),
    finished_at: row.finishedAt === null ? null : new Date(row.finishedAt).toISOString(),
    runs: members.map((member) => ({
      name: member.name,
      gate: member.gate,
      price: member.price,
      status: statusOf(member),
      ...(member.scheduleId === null ? {} : { schedule_id: member.scheduleId }),
      ...(member.run === null ? {} : { run_id: member.run.id }),
      ...(member.outcome === null ? {} : { outcome: member.outcome }),
      ...(member.exitCode === null ? {} : { exit_code: member.exitCode }),
      ...(member.run?.p95Ms == null ? {} : { p95_ms: member.run.p95Ms }),
      ...(member.run?.failedRate == null ? {} : { failed_rate: member.run.failedRate }),
      ...(member.errorCode === null
        ? {}
        : { error: { code: member.errorCode, message: member.errorMessage ?? member.errorCode } }),
    })),
    status_url: `${origins.api}/suites/${row.id}`,
  }
}
