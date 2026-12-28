// Модель вида прогона: плановая кривая, факт, ступени с недобором и состояние страницы. Чистые функции:
// на входе строка прогона, её spec, сводка и точки хода, на выходе данные для компонентов src/ui.
import type { StageSummary, Summary } from "../summary"
import {
  BOUNDARY_SLACK_ITERATIONS,
  MIN_HEALTHY_DELIVERED,
  stageElapsed,
  stageStartTimes,
  stagePlannedIterations,
  stageRan,
} from "../stages"

export type ViewPoint = { readonly t: number; readonly v: number }

/** То из `runs.spec`, что нужно виду (src/runs.ts PublicRunSpec). */
export type RunSpecView = {
  readonly rps: number
  readonly duration_s: number
  readonly workflows: ReadonlyArray<{ readonly id: string; readonly steps: number; readonly background?: true }>
  readonly schedule?: ReadonlyArray<{
    readonly id: string
    readonly role?: "load" | "background"
    readonly phases: ReadonlyArray<{
      readonly startsAfterSeconds: number
      readonly durationSeconds: number
      readonly startRateMilli: number
      readonly rateMilli: number
    }>
  }>
}

export type RunState = "plan" | "live" | "final"

/** план — `starting` или `running` без точек; идёт — `running` с точками; итог — закрытый прогон. */
export function runStateOf(status: string, hasPoints: boolean): RunState {
  if (status === "done" || status === "failed" || status === "stopped") return "final"
  return status === "running" && hasPoints ? "live" : "plan"
}

/** Кусочно-линейная функция отрезками [from, to] с частотой от a до b. */
type Segment = { readonly from: number; readonly to: number; readonly a: number; readonly b: number }

const valueAt = (segments: ReadonlyArray<Segment>, t: number, side: "left" | "right"): number =>
  segments.reduce((sum, s) => {
    const inside = side === "right" ? t >= s.from && t < s.to : t > s.from && t <= s.to
    return inside ? sum + s.a + ((s.b - s.a) * (t - s.from)) / (s.to - s.from) : sum
  }, 0)

/** Сумма отрезков в точках излома; на разрыве — две точки (слева и справа), чтобы ступень была ступенью. */
function curveOf(segments: ReadonlyArray<Segment>): ViewPoint[] {
  const breaks = [...new Set(segments.flatMap((s) => [s.from, s.to]))].sort((a, b) => a - b)
  const points: ViewPoint[] = []
  breaks.forEach((t, index) => {
    const left = valueAt(segments, t, "left")
    const right = valueAt(segments, t, "right")
    if (index > 0) points.push({ t, v: left })
    if (index === 0 || (right !== left && index < breaks.length - 1)) points.push({ t, v: right })
  })
  return points
}

/** Запросов на итерацию по плану: шаги workflow, иначе 1. */
const stepsOf = (spec: RunSpecView, id: string): number =>
  Math.max(1, spec.workflows.find((w) => w.id === id)?.steps ?? 1)

/**
 * Плановые запросы/с по времени: расписание × шаги workflow; без расписания — ступени сводки × запросов на
 * итерацию в ступени; без них — ровная частота прогона за всю длительность.
 */
export function planCurve(
  spec: RunSpecView,
  summary?: Pick<Summary, "stages"> | null,
  unit: "rps" | "tps" | "all" = "all",
): ViewPoint[] {
  if (spec.schedule !== undefined && spec.schedule.length > 0) {
    // Ряды (live-series): без фоновых workflow; в TPS — итерации, без умножения на шаги.
    const background = new Set(spec.workflows.filter((w) => w.background === true).map((w) => w.id))
    const schedule =
      unit === "all" ? spec.schedule : spec.schedule.filter((w) => w.role !== "background" && !background.has(w.id))
    const per = (id: string) => (unit === "tps" ? 1 : stepsOf(spec, id))
    return curveOf(
      schedule.flatMap((workflow) =>
        workflow.phases.map((phase) => ({
          from: phase.startsAfterSeconds,
          to: phase.startsAfterSeconds + phase.durationSeconds,
          a: (phase.startRateMilli / 1000) * per(workflow.id),
          b: (phase.rateMilli / 1000) * per(workflow.id),
        })),
      ),
    )
  }
  const loadSteps = Math.max(1, spec.workflows.find((w) => w.background !== true)?.steps ?? 1)
  const stages = summary?.stages ?? []
  if (stages.length > 0) {
    const starts = stageStartTimes(stages)
    return curveOf(
      stages.map((stage, index) => {
        const at = starts[index]!
        const perIteration = stage.business_operations > 0 ? stage.requests / stage.business_operations : loadSteps
        return {
          from: at,
          to: at + stage.duration_s,
          a: stage.start_rps * perIteration,
          b: stage.target_rps * perIteration,
        }
      }),
    )
  }
  return curveOf([{ from: 0, to: Math.max(1, spec.duration_s), a: spec.rps * loadSteps, b: spec.rps * loadSteps }])
}

/**
 * Факт итога: запросы/с из `timeline` сводки, сглаженные как ход (`LIVE_SMOOTH_S`). Без `timeline` (сводка прежнего генератора, #517) — ступенька на каждую
 * шедшую ступень (её запросы за её фактическое время), без ступеней — средняя частота прогона.
 */
export function factCurve(
  summary: Pick<Summary, "timeline" | "stages" | "duration_s" | "rps_actual"> | null | undefined,
): ViewPoint[] {
  if (summary === null || summary === undefined) return []
  if (summary.timeline !== undefined && summary.timeline.length > 0) {
    return smoothed(summary.timeline.map((point) => ({ end: point.t_s, sent: point.sent, seconds: point.seconds })))
  }
  const stages = summary.stages ?? []
  if (stages.length === 0)
    return summary.duration_s > 0
      ? [
          { t: 0, v: summary.rps_actual },
          { t: summary.duration_s, v: summary.rps_actual },
        ]
      : []
  const elapsed = stageElapsed(stages, summary.duration_s)
  let at = 0
  return stages.flatMap((stage, index) => {
    const seconds = elapsed[index] ?? 0
    const from = at
    at += seconds
    if (!stageRan(seconds)) return []
    const rate = stage.requests / seconds
    return [
      { t: from, v: rate },
      { t: from + seconds, v: rate },
    ]
  })
}

/** Задержка итога из `timeline`: медиана и p99, мс. */
export const latencyCurves = (
  summary: Pick<Summary, "timeline"> | null | undefined,
): { med: ViewPoint[]; p99: ViewPoint[] } => ({
  med: (summary?.timeline ?? []).map((point) => ({ t: point.t_s, v: point.med_ms })),
  p99: (summary?.timeline ?? []).map((point) => ({ t: point.t_s, v: point.p99_ms })),
})

export type StageMark = {
  readonly id: string
  readonly from: number
  readonly to: number
  readonly planned: number
  readonly started: number
  readonly shortfall: boolean
}

/**
 * Ступени итога: начато меньше 95 % плановых итераций (с тем же запасом в две итерации на границе, что у
 * вердикта) — недобор. Плановые — `planned` движка, иначе по частоте ступени за время, что она шла.
 */
export function stageMarks(summary: Pick<Summary, "stages" | "duration_s"> | null | undefined): StageMark[] {
  const stages: ReadonlyArray<StageSummary> = summary?.stages ?? []
  const elapsed = stageElapsed(stages, summary?.duration_s)
  const starts = stageStartTimes(stages)
  return stages.map((stage, index) => {
    const at = starts[index]!
    const planned = stage.planned ?? stagePlannedIterations(stage, elapsed[index] ?? stage.duration_s)
    return {
      id: stage.id,
      from: at,
      to: at + stage.duration_s,
      planned,
      started: stage.business_operations,
      shortfall: planned > 0 && stage.business_operations + BOUNDARY_SLACK_ITERATIONS < MIN_HEALTHY_DELIVERED * planned,
    }
  })
}

/** Пик плановой кривой, запросов/с. */
export const peakOf = (points: ReadonlyArray<ViewPoint>): number => points.reduce((max, p) => Math.max(max, p.v), 0)

/** Точка хода из `progress.points` (shared/analysis/progress.ts). */
export type LivePoint = {
  readonly t_s: number
  readonly seconds: number
  readonly sent: number
  readonly failed: number
  readonly p99_ms: number
}

/** Окно сглаживания живого факта, s: при 6 запросах/s посекундные счёты скачут 5↔8. */
export const LIVE_SMOOTH_S = 5

/** Запросы/s в конце каждого окна — по окнам, кончившимся за последние `LIVE_SMOOTH_S` секунд. */
function smoothed(windows: ReadonlyArray<{ end: number; sent: number; seconds: number }>): ViewPoint[] {
  return windows.map((w) => {
    const recent = windows.filter((o) => o.end <= w.end && o.end > w.end - LIVE_SMOOTH_S)
    const seconds = recent.reduce((sum, o) => sum + o.seconds, 0)
    return { t: w.end, v: seconds > 0 ? recent.reduce((sum, o) => sum + o.sent, 0) / seconds : 0 }
  })
}

/** Факт хода: линия — запросы/s в конце каждого окна, сглаженные за `LIVE_SMOOTH_S`. */
export const liveCurve = (points: ReadonlyArray<LivePoint>) => ({
  fact: smoothed(points.map((p) => ({ end: p.t_s + p.seconds, sent: p.sent, seconds: p.seconds }))),
  p99: points.map((p): ViewPoint => ({ t: p.t_s + p.seconds, v: p.p99_ms })),
  failed: points.reduce((sum, p) => sum + p.failed, 0),
})

export type StepCell = { readonly requests: number; readonly failedRate: number; readonly p95: number }

/** Ступени × шаги: по строке на шаг в порядке первого появления, пустая ячейка — шаг не шёл на ступени. */
export function stageStepMatrix(summary: Pick<Summary, "stages"> | null | undefined): {
  stages: string[]
  rows: Array<{ operation: string; cells: Array<StepCell | null> }>
} {
  const stages = summary?.stages ?? []
  const operations: string[] = []
  for (const stage of stages)
    for (const step of stage.steps ?? []) if (!operations.includes(step.operation)) operations.push(step.operation)
  return {
    stages: stages.map((stage) => stage.id),
    rows: operations.map((operation) => ({
      operation,
      cells: stages.map((stage) => {
        const step = stage.steps?.find((s) => s.operation === operation)
        return step === undefined
          ? null
          : {
              requests: step.requests,
              failedRate: step.requests > 0 ? step.failed / step.requests : 0,
              p95: step.latency_ms.p95,
            }
      }),
    })),
  }
}

/** Плановая кривая одного сценария (workflow) из расписания; без расписания — пусто. */
export function workflowPlans(spec: RunSpecView): Array<{ id: string; plan: ViewPoint[] }> {
  return (spec.schedule ?? []).map((workflow) => ({
    id: workflow.id,
    plan: planCurve({ ...spec, schedule: [workflow] }),
  }))
}
