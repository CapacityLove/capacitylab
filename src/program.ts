// Программа испытаний одной командой (ЧЕРНОВИК, дизайн будем чистить): поиск предела → подтверждение
// на доле предела (70 %) → проверка надёжности (soak) на той же частоте. Каждый шаг — расписание
// (src/schedules.ts); когда прогон шага закончился, cron ставит следующий шаг на «сейчас».
// Шаблоны подтверждения и soak CLI компилирует на постоянной частоте и передаёт веса смеси; сервер
// пересчитывает их на нужную частоту теми же формулами, что компилятор (shared/open-plan.ts), поэтому
// шаг равен компиляции на этой частоте, на какой бы частоте ни был шаблон.
import { and, asc, eq, exists, isNotNull, isNull, notInArray } from "drizzle-orm"
import {
  ACTIVE_RUN_STATUSES,
  dbOf,
  isActiveRun,
  rowFields,
  runs,
  scheduledRuns,
  type Db,
  type ScheduledRunRow,
} from "./db"
import { sha256Hex } from "./http"
import { rescaleConstantPlan } from "../shared/open-plan"
import type { LoadPlan, StopConditions } from "../shared/load-plan"
import { runHeld } from "../shared/analysis/run-flaw"
import { analyzeStaircase, lastHeldStage } from "../shared/analysis/staircase"
import { agentCapacityText, agentFits, agentRegionsOf } from "./agent"
import type { ModelPort } from "./credits"
import { ScheduleId } from "../shared/schedules"
import { SCHEDULE_WINDOW_MS } from "../credits/src/Schedule/ScheduleTimes"
import { HttpError } from "./http"
import type { AnalyzedSpec } from "../shared/admission"
import { engineOf } from "./engine-choice"
import { admit, planRegions, type KeyGrant, type Limits } from "./rules"
import { findRun, specOf, WINDOW_FINISH_MS } from "./runs"
import { machinesOf, runWindowMs } from "./run-launch"
import { stashSpec, unstashSpec, type SpecRef } from "./spec-store"
import type { RunRequest, Summary } from "./schema"
import { programOf } from "./stored"
import { summaryOfRun } from "./summary-store"

/** Шагов за один cron: как и расписаний (src/schedules.ts), их держит предел вызовов модели. */
const ADVANCE_BATCH = 4
/** Между концом шага и стартом следующего: cron ставит шаг и запускает его в ближайшие минуты. */
const STEP_GAP_MS = 2 * 60_000

const hasStop = (spec: RunRequest["spec"]) => (spec.stopConditions?.conditions.length ?? 0) > 0

/**
 * Проверка всей программы при постановке, чтобы она не падала посреди ночи: условия остановки у каждого
 * шага, шаги в лимитах ключа и региона на худшей частоте (доля от верхней ступени поиска), кредиты на
 * худший случай. Возвращает, сколько программа занимает окна целиком (шаги идут подряд) и сколько стоит.
 */
export function checkProgram(input: {
  env: Env
  key: KeyGrant
  hard: Limits
  search: RunRequest
  steps: ReadonlyArray<ProgramStep>
}): { windowMs: number; price: number } {
  const { env, key, hard, search, steps } = input
  // Программа масштабирует расписание поиска и шагов сама: поиск движка и ступень нужной длины его подменили бы.
  if (
    [search.spec, ...steps.map((step) => step.spec)].some(
      (plan) => plan.search !== undefined || plan.adaptiveHold !== undefined,
    )
  ) {
    throw new HttpError(
      400,
      "program_unsupported",
      "A program runs its own staircase search and scales its steps from it: --search and --adaptive-hold do not go with --program. Drop them, or run the capacity search alone and confirm its result yourself.",
    )
  }
  if (!hasStop(search.spec) || steps.some((step) => !hasStop(step.spec))) {
    throw new HttpError(
      400,
      "program_needs_stop_conditions",
      "A program runs unattended: the search and steps need SLO stop conditions (x-capacitylab-load.stop or --stop-when), or the limit may land where latency is already unacceptable.",
    )
  }
  const plan = planRegions(search, env, key)
  const inAgentRegion = plan.some((part) => agentRegionsOf(env).includes(part.region))
  const engine = engineOf(env, key, plan)
  const { unlistedOrigins: _unlisted, ...analyzed } = admit(search, key, hard, engine)
  // Окно: каждый шаг, как отдельный прогон, но минута на завершение одна, а между шагами — пауза.
  const stepMs = (step: AnalyzedSpec) => runWindowMs(step) - WINDOW_FINISH_MS + STEP_GAP_MS
  let windowMs = stepMs(analyzed) + WINDOW_FINISH_MS
  let price = machinesOf(env, analyzed, plan, search.spec, engine).price
  let rate = analyzed.rps
  for (const step of steps) {
    // Худший случай: поиск выдержал верхнюю ступень, и шаг идёт на её долю.
    rate = Math.max(0.001, Math.round(rate * step.ratio * 1000) / 1000)
    const { unlistedOrigins: _u, ...worst } = admit({ ...search, spec: scaleSpec(step, rate) }, key, hard, engine)
    if (inAgentRegion && !agentFits(worst)) {
      throw new HttpError(
        422,
        "region_capacity",
        `Step ${step.kind} (up to ${rate} iterations/s) does not fit the region's machine, which takes runs within ${agentCapacityText(worst)}. Lower the load or pick a Fly region.`,
        { step: step.kind },
      )
    }
    windowMs += stepMs(worst)
    price += machinesOf(env, worst, plan, step.spec, engine).price
  }
  return { windowMs, price }
}

export type ProgramStep = {
  kind: "confirm" | "soak"
  /** Частота шага = частота, переданная от предыдущего шага, × ratio (подтверждение — 0.7 предела). */
  ratio: number
  /** Шаблон: spec постоянной частоты и секреты; регион и метки берутся из запроса поиска. */
  spec: RunRequest["spec"]
  /** Веса workflow смеси (x-capacitylab-load.mix): по ним шаблон пересчитывается точно. */
  mix: Record<string, number>
  /** --max-vus, если было задано при компиляции. */
  maxVUs?: number
  secrets?: Record<string, string>
}

/**
 * Шаг в scheduled_runs.program: шаблон — план; большой — ссылкой на R2 (src/spec-store.ts).
 */
export type StoredProgramStep = Omit<ProgramStep, "spec"> & { spec: ProgramStep["spec"] | SpecRef }

/** Что хранится в scheduled_runs.program: оставшиеся шаги, частота от предыдущего шага, общие поля запроса. */
export type ProgramState = {
  steps: readonly StoredProgramStep[]
  rate?: number
  base: Pick<
    RunRequest,
    "region" | "regions" | "machines" | "machine_size" | "max_price_credits" | "tags" | "allow_overlap" | "client"
  >
}

/** План шаблона на `rate` итераций/с: те же формулы, что у компилятора (shared/open-plan.ts), без растягивания. */
export const scaleSpec = (step: Pick<ProgramStep, "spec" | "mix" | "maxVUs">, rate: number): RunRequest["spec"] =>
  rescaleConstantPlan(step.spec, rate, step.mix, step.maxVUs)

/** Частота, которую закончившийся шаг передаёт следующему; undefined — программа останавливается (причина). */
function handOff(
  row: ScheduledRunRow,
  state: ProgramState,
  status: string,
  summary: Summary | undefined,
  /** SLO прогона этого шага. */
  conditions: StopConditions["conditions"] | undefined,
): { rate: number } | { stop: string } {
  if (status !== "done" || summary === undefined) return { stop: `step ${row.step} ended with status ${status}` }
  if (row.step === "search") {
    const held = lastHeldStage(summary, conditions)
    if (held === undefined) return { stop: "the search held no stage: there is no limit to base the confirm run on" }
    // Ни одна ступень не сорвалась — предел выше лестницы, а не на ней.
    if (summary.slo_stop === undefined && analyzeStaircase(summary, conditions).breaker === undefined) {
      return {
        stop: `no limit found: every stage held up to ${held.target_rps} iterations/s, so there is nothing to take 70% of. If ${held.target_rps} iterations/s is the load you need, confirm it with a separate run at that rate; to find the limit, raise the top stage and run the program again`,
      }
    }
    return { rate: held.target_rps }
  }
  // Подтверждение и soak передают свою частоту дальше, только если выдержали её.
  if (!runHeld(summary)) {
    return { stop: `step ${row.step} did not hold ${state.rate} iterations/s: nothing to continue from` }
  }
  return { rate: state.rate ?? 0 }
}

/** Cron: для закончившихся шагов программ поставить следующий шаг (или остановить программу с причиной). */
export async function advancePrograms(env: Env, credits: ModelPort, now: number): Promise<number> {
  const db = dbOf(env.DB)
  // Только шаги, чей прогон уже закончился: идущие не занимают места в выборке.
  const rows = await db
    .select()
    .from(scheduledRuns)
    .where(
      and(
        eq(scheduledRuns.status, "started"),
        isNotNull(scheduledRuns.program),
        isNull(scheduledRuns.nextId),
        // exists, а не IN: иначе SQLite собирает id всех закрытых прогонов.
        exists(
          db
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.id, scheduledRuns.runId), notInArray(runs.status, [...ACTIVE_RUN_STATUSES]))),
        ),
      ),
    )
    .orderBy(asc(scheduledRuns.updatedAt))
    .limit(ADVANCE_BATCH)
  let advanced = 0
  for (const row of rows) {
    try {
      if (await advanceOne(env, credits, row, now)) advanced += 1
    } catch (error) {
      console.log(JSON.stringify({ event: "program_advance_failed", schedule_id: row.id, cause: String(error) }))
    }
  }
  return advanced
}

/** Id расписания следующего шага: из id текущего, поэтому повтор после сбоя ставит то же расписание. */
const nextIdOf = async (id: string) => ScheduleId.make(`sch_${(await sha256Hex(`program:${id}`)).slice(0, 20)}`)

/** Строка, у программы которой ещё есть шаги, а следующий не поставлен. */
const programOpen = (id: string) =>
  and(eq(scheduledRuns.id, id), isNotNull(scheduledRuns.program), isNull(scheduledRuns.nextId))

/**
 * Снять в строке шаги программы, которых больше не будет: модель их уже сняла или поставила следующий, а строка о
 * нём не узнала. Следующий шаг после этого не вставится; уже вставленный не тронут — тогда false.
 */
export async function cutProgram(db: Db, id: string, message: string, now: number): Promise<boolean> {
  const cut = await db
    .update(scheduledRuns)
    .set({ program: null, errorCode: "program_stopped", errorMessage: message, updatedAt: now })
    .where(programOpen(id))
  return cut.meta.changes === 1
}

/** Сообщение снятой программы, если шаг снимает сам edge, а не модель. */
export const PROGRAM_STOPPED = "The program was stopped: its next steps will not run."

/**
 * Следующий шаг одной программы по строке текущего шага, прочитанной до этого; true — шаг поставлен.
 * Отмена могла прийти после чтения: ставить ли шаг, решает модель, и только потом edge пишет его строку.
 */
export async function advanceOne(env: Env, credits: ModelPort, row: ScheduledRunRow, now: number): Promise<boolean> {
  const db = dbOf(env.DB)
  const run = row.runId === null ? null : await findRun(db, row.runId)
  if (run === null || isActiveRun(run.status)) return false
  const scheduleId = ScheduleId.make(row.id)
  const state = programOf(row.program!)
  const passed = handOff(
    row,
    state,
    run.status,
    (await summaryOfRun(env.REPORTS, run)) ?? undefined,
    specOf(run).stop_conditions?.conditions,
  )
  if ("stop" in passed) {
    await credits.schedules.stopProgram({ scheduleId, message: passed.stop, at: now })
    // Программу, начатую до перехода на модель, она не знает: строку закрывает edge.
    await cutProgram(db, row.id, passed.stop, now)
    return false
  }
  const nextRow = await nextRowOf(env, row, state, passed.rate, now)
  const planned = await credits.schedules.planStep({ scheduleId, nextId: ScheduleId.make(nextRow.id), at: now })
  if (planned._tag === "ProgramOver") {
    await cutProgram(db, row.id, PROGRAM_STOPPED, now)
    return false
  }
  // Строка и ссылка — вместе и только пока программа не снята: отмена и удаление аккаунта могли пройти между
  // ответом модели и записью (`cutProgram`). Упали до записи — следующий cron получит тот же id и допишет.
  const [inserted] = await db.batch([
    db
      .insert(scheduledRuns)
      .select(db.select(rowFields(scheduledRuns, nextRow)).from(scheduledRuns).where(programOpen(row.id))),
    db.update(scheduledRuns).set({ nextId: nextRow.id, program: null, updatedAt: now }).where(programOpen(row.id)),
  ])
  return inserted.meta.changes === 1
}

/** Строка следующего шага: его шаблон, пересчитанный на частоту `passedRate` × доля шага. */
async function nextRowOf(
  env: Env,
  row: ScheduledRunRow,
  state: ProgramState,
  passedRate: number,
  now: number,
): Promise<ScheduledRunRow> {
  const [next, ...rest] = state.steps
  // Программа без шагов в строку не пишется: `program` тогда null.
  if (next === undefined) throw new Error(`schedule ${row.id} keeps a program without steps`)
  const rate = Math.round(passedRate * next.ratio * 1000) / 1000
  const template = await unstashSpec<LoadPlan>(env.REPORTS, next.spec)
  const request = {
    ...state.base,
    spec: rescaleConstantPlan(template, rate, next.mix, next.maxVUs),
    ...(next.secrets ? { secrets: next.secrets } : {}),
  }
  return {
    id: await nextIdOf(row.id),
    keyId: row.keyId,
    // Ключ — из строки текущего шага, а не из прогона: у прогонов до scoped-keys его нет.
    accessKeyId: row.accessKeyId,
    idempotencyKey: `program:${row.id}`,
    specHash: await sha256Hex(JSON.stringify(request)),
    request: JSON.stringify({ ...request, spec: await stashSpec(env.REPORTS, request.spec) }),
    origin: row.origin,
    startAt: now,
    deadline: now + SCHEDULE_WINDOW_MS,
    status: "scheduled",
    runId: null,
    errorCode: null,
    errorMessage: null,
    step: next.kind,
    program: rest.length === 0 ? null : JSON.stringify({ steps: rest, rate, base: state.base } satisfies ProgramState),
    nextId: null,
    // Неделя расписания: остаток окна программы и те же хосты.
    windowMs: row.windowMs === null ? null : Math.max(0, row.startAt + row.windowMs - now),
    runMs: row.windowMs === null ? null : Math.max(0, row.startAt + row.windowMs - now - WINDOW_FINISH_MS),
    hosts: row.hosts,
    createdAt: now,
    updatedAt: now,
  }
}
