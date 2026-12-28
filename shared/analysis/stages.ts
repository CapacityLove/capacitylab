// Здоровье ступени: сколько она шла, сколько итераций довезла, дрейф задержки на soak и главный ограничивающий шаг.

import type {
  SoakQuarter as SharedSoakQuarter,
  StageSummary as SharedStageSummary,
  StepFailures as SharedStepFailures,
  Summary as SharedSummary,
} from "./summary"

/** Ступень держит нагрузку: ошибок меньше 1 % и запущено не меньше 95 % заданных итераций. */
export const MAX_HEALTHY_FAILED_RATE = 0.01
export const MIN_HEALTHY_DELIVERED = 0.95
// Итерация на границе ступеней может попасть в соседнюю (живой прогон 1→3→5 итер/с по 20 с
// дал 19/40/81 вместо 20/40/80): на короткой медленной ступени это 5 %, поэтому запас в две итерации.
export const BOUNDARY_SLACK_ITERATIONS = 2

/** Начало каждой ступени, с: ступени идут подряд, а у сценариев со своим расписанием — со своего `start_s`. */
export function stageStartTimes(stages: ReadonlyArray<Pick<SharedStageSummary, "duration_s" | "start_s">>): number[] {
  let next = 0
  return stages.map((stage) => {
    const start = stage.start_s ?? next
    next = start + stage.duration_s
    return start
  })
}

/**
 * Сколько секунд каждая ступень реально шла: прогон мог закончиться раньше плана (остановка по SLO,
 * обрыв генератора). Без длительности прогона считается, что каждая ступень прошла целиком. Ступень с частотой
 * и `planned: 0` (свой генератор: прогон остановлен раньше неё) не шла.
 */
export function stageElapsed(stages: ReadonlyArray<SharedStageSummary>, runDurationS?: number): number[] {
  const starts = stageStartTimes(stages)
  return stages.map((stage, index) => {
    // Не началась — ни тика и ни ответа там, где план обещал хотя бы один: редкая ступень без тика ещё шла.
    const notStarted =
      stage.planned === 0 && stage.requests === 0 && ((stage.start_rps + stage.target_rps) / 2) * stage.duration_s >= 1
    return notStarted
      ? 0
      : runDurationS === undefined
        ? stage.duration_s
        : Math.max(0, Math.min(stage.duration_s, runDurationS - starts[index]!))
  })
}

/** Почему сценарий, который ждал другого, не начался. */
export const notStartedText = (
  workflow: string,
  why: NonNullable<NonNullable<SharedSummary["workflows"]>[number]["not_started"]>,
): string =>
  `${workflow} did not start: ${{ after_timeout: "the workflow it waits for did not end within maxWait", after_dropped: "the workflow it waits for did not run", stopped: "the run stopped first" }[why]}`

/** Прогон на число итераций словами. */
export const budgetText = (budget: NonNullable<SharedSummary["iteration_budget"]>): string =>
  `${budget.finished} of ${budget.planned} iterations finished${budget.cut > 0 ? `, ${budget.cut} cut` : ""}${budget.not_started > 0 ? `, ${budget.not_started} not started before the run's time was over` : ""}`

/** Кто остановил прогон и что стало с начатыми итерациями. */
export const stoppedText = (stop: NonNullable<SharedSummary["stop"]>): string =>
  `Stopped by ${stop.by === "signal" ? "a signal" : "a command"}. Of the iterations already started ${stop.finished} finished, ${stop.cut} cut${stop.cut > 0 ? " (not errors of the target)" : ""}.`

const levelNumber = (value: number) => (value >= 10 ? Math.round(value) : Number(value.toFixed(2)))
/** Уровень ступени словами: `50 it/s` или `20 users`; рампа — `10→50 it/s`. */
export function stageLevel(stage: SharedStageSummary, ramp = true): string {
  const [from, to, unit] =
    stage.users_end === undefined
      ? [stage.start_rps, stage.target_rps, "it/s"]
      : [stage.users_start ?? stage.users_end, stage.users_end, stage.users_end === 1 ? "user" : "users"]
  const owner = stage.workflow === undefined ? "" : `${stage.workflow} `
  return `${owner}${from === to || !ramp ? "" : `${levelNumber(from)}→`}${levelNumber(to)} ${unit}`
}

/** Ступень, которая шла меньше секунды, считается не запускавшейся. */
export const stageRan = (elapsed: number): boolean => elapsed >= 1

/**
 * Заданные итерации за первые `elapsed` секунд ступени: частота растёт линейно от start_rps к target_rps.
 * Считаются для той доли плана, которую покрывают числа ступени (`share`).
 */
export const stagePlannedIterations = (stage: SharedStageSummary, elapsed: number): number =>
  // Ступень закрытой модели держит людей, а не частоту: `target_rps` у неё — только потолок.
  stage.users_end !== undefined
    ? 0
    : stage.duration_s > 0
      ? (stage.share ?? 1) *
        (stage.start_rps * elapsed +
          ((stage.target_rps - stage.start_rps) * elapsed * elapsed) / (2 * stage.duration_s))
      : 0

export const stageDeliveredRate = (stage: SharedStageSummary, elapsed: number): number =>
  elapsed > 0 ? stage.business_operations / elapsed : 0

export const stageDeliveredEnough = (stage: SharedStageSummary, elapsed: number): boolean =>
  stage.business_operations + BOUNDARY_SLACK_ITERATIONS >=
  MIN_HEALTHY_DELIVERED * stagePlannedIterations(stage, elapsed)

export function stageHealthy(stage: SharedStageSummary, elapsed = stage.duration_s): boolean {
  return stage.failed_rate < MAX_HEALTHY_FAILED_RATE && stageDeliveredEnough(stage, elapsed)
}

export type SoakDrift = {
  readonly start_p95_ms: number
  readonly end_p95_ms: number
  readonly growth_ratio: number
  readonly delta_ms: number
}

const SOAK_MIN_QUARTER_REQUESTS = 20

/**
 * Дрейф задержки на soak-прогоне: оценивается, только если заполнены все 4 четверти (прогон дошёл
 * до конца) и в каждой достаточно запросов. Предупреждает при росте p95 от q1 к q4 >= +25 % и >= +20 мс.
 */
export function detectSoakDrift(summary: {
  readonly soak_quarters?: ReadonlyArray<SharedSoakQuarter>
}): SoakDrift | undefined {
  const quarters = summary.soak_quarters
  if (quarters === undefined || quarters.length !== 4) return undefined
  const byName = new Map(quarters.map((q) => [q.quarter, q]))
  const q1 = byName.get("q1")
  const q2 = byName.get("q2")
  const q3 = byName.get("q3")
  const q4 = byName.get("q4")
  if (!q1 || !q2 || !q3 || !q4) return undefined
  if ([q1, q2, q3, q4].some((q) => q.requests < SOAK_MIN_QUARTER_REQUESTS)) return undefined
  const base = q1.latency_ms.p95
  const end = q4.latency_ms.p95
  if (!(base > 0)) return undefined
  const growthRatio = end / base
  const deltaMs = end - base
  const sustained = end >= q2.latency_ms.p95 && (q3.latency_ms.p95 >= base || growthRatio >= 1.5)
  if (growthRatio >= 1.25 && deltaMs >= 20 && sustained) {
    return { start_p95_ms: base, end_p95_ms: end, growth_ratio: growthRatio, delta_ms: deltaMs }
  }
  return undefined
}

export type LimitingStep = {
  readonly operation: string
  readonly method: string
  readonly path: string
  readonly kind: "failures" | "latency"
  readonly detail: string
}

/** Главный ограничивающий шаг прогона: самый падающий (по ошибкам) или самый медленный (по p95). */
export function findLimitingStep(summary: {
  readonly failures?: ReadonlyArray<SharedStepFailures>
  readonly operations?: ReadonlyArray<{
    readonly operation: string
    readonly method: string
    readonly path: string
    readonly requests: number
    readonly latency_ms: { readonly p95: number }
  }>
}): LimitingStep | undefined {
  const failures = summary.failures ?? []
  if (failures.length > 0) {
    const worst = [...failures].sort((a, b) => b.failed - a.failed)[0]!
    const share = worst.requests > 0 ? `${((worst.failed / worst.requests) * 100).toFixed(1)}%` : String(worst.failed)
    return {
      operation: worst.operation,
      method: worst.method,
      path: worst.path,
      kind: "failures",
      detail: `${worst.failed}/${worst.requests} (${share})`,
    }
  }
  const ops = summary.operations ?? []
  if (ops.length >= 2) {
    const slowest = [...ops].sort((a, b) => b.latency_ms.p95 - a.latency_ms.p95)[0]!
    return {
      operation: slowest.operation,
      method: slowest.method,
      path: slowest.path,
      kind: "latency",
      detail: `p95 ${Math.round(slowest.latency_ms.p95)} ms`,
    }
  }
  return undefined
}
