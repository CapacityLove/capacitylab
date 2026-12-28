// Ход идущего прогона из частей и диагностические сигналы: только чтение состояния.
import { attributeDegradation, detectGeneratorDegraded, detectQueueBuildup } from "../../shared/analysis/analytics"
import { addHistograms, histogramQuantile, type Histogram } from "../../shared/analysis/histogram"
import type {
  LiveFailures,
  LiveProgress,
  LiveStage,
  ProgressPoint,
  ProgressSnapshot,
} from "../../shared/analysis/progress"
import type { Summary } from "../../shared/analysis/summary"
import type { Stored } from "./state"

export type LiveState = {
  points: ReadonlyArray<ProgressPoint>
  /** Последний снимок: «в полёте» и таблица операций; у прогона из нескольких машин — только «в полёте». */
  snapshot: Omit<ProgressSnapshot, "points">
  /** Закрытые ступени. */
  stages: LiveStage[]
  failures?: LiveFailures
  signals?: Record<string, unknown>
  /** Ход для терминала CLI (`live` ответа `GET /runs/:id`). */
  progress?: LiveProgress
}

type Signals = Record<string, unknown> & { attribution?: Summary["attribution"] }

/** Ход идущего прогона для API и кабинета. */
export function liveStateOf(state: Stored): LiveState {
  const meta = state.meta
  const inFlight = Object.values(state.parts).reduce((n, p) => n + (p.history.at(-1)?.in_flight_avg ?? 0), 0)
  const failures =
    meta.failures === undefined && meta.mediaFailed === undefined
      ? undefined
      : {
          operations: meta.failures ?? [],
          ...(meta.mediaFailed === undefined ? {} : { media_failed: meta.mediaFailed }),
        }
  const signals = signalsOf(state)
  const lastPoint = state.timeline.at(-1)
  return {
    ...(lastPoint === undefined
      ? {}
      : {
          progress: {
            elapsed_s: meta.sealedK + 1,
            in_flight: Math.round(inFlight),
            sent: state.timeline.reduce((n, point) => n + point.sent, 0),
            failed: state.timeline.reduce((n, point) => n + point.failed, 0),
            p99_ms: lastPoint.p99_ms,
            // Гистограмм операций в секундах частей нет: p95 шага не показан.
            operations: (meta.operations ?? []).map((row) => {
              const reasons = meta.failures?.find((item) => item.operation === row.operation)?.reasons
              return { ...row, ...(reasons === undefined ? {} : { reasons }) }
            }),
          },
        }),
    points: state.timeline,
    snapshot: { in_flight: inFlight },
    stages: meta.stages,
    ...(failures === undefined ? {} : { failures }),
    ...(signals === undefined ? {} : { signals }),
  }
}

/** Перегруженный генератор, регион-виновник и растущая очередь. */
export function signalsOf(state: Stored): Signals | undefined {
  const signals: Signals = {}
  const degraded = detectGeneratorDegraded(
    Object.values(state.parts).map((p) => ({
      part: p.label,
      recent: p.healthHistory.slice(-5).map((h, i, arr) => ({
        cpu_pct: h.cpu_pct,
        thread_pct: h.thread_pct,
        dispatch_delay_p99_ms: p.history[Math.max(0, p.history.length - arr.length + i)]?.dispatch_delay_p99_ms ?? 0,
      })),
    })),
  )
  if (degraded.length > 0) signals.generator_degraded = degraded
  const regions = Object.values(state.parts)
    .filter((p) => p.baselineP95 !== undefined)
    .map((p) => {
      const recent = p.history.slice(-10)
      const hists = recent.map((b) => b.latency_hist).filter((h): h is Histogram => h !== undefined)
      const merged = hists.length > 0 ? addHistograms(hists) : undefined
      const windowP95 = merged === undefined ? 0 : (histogramQuantile(merged, 0.95) ?? 0)
      const sent = recent.reduce((n, b) => n + b.sent, 0)
      const failed = recent.reduce((n, b) => n + b.failed, 0)
      return {
        region: p.label,
        weight: p.weight,
        baselineP95: p.baselineP95!,
        windowP95,
        errRate: sent > 0 ? failed / sent : 0,
        minErrRate: 0,
      }
    })
  const minErr = regions.length === 0 ? 0 : Math.min(...regions.map((r) => r.errRate))
  const attribution = attributeDegradation(regions.map((r) => ({ ...r, minErrRate: minErr })))
  if (attribution !== undefined) {
    signals.attribution = attribution
  }
  const points = state.timeline
  if (points.length >= 5) {
    const windows: Array<{ p95: number; rps: number; inFlightAvg: number }> = []
    for (let end = points.length; end >= 5 && windows.length < 4; end -= 5) {
      const slice = points.slice(end - 5, end)
      const inFlightAvg = slice.reduce((n, p) => n + (p.in_flight_avg ?? 0), 0) / slice.length
      windows.unshift({
        p95: Math.max(...slice.map((p) => p.p99_ms)),
        rps:
          slice.reduce((n, p) => n + p.sent, 0) /
          Math.max(
            1,
            slice.reduce((n, p) => n + p.seconds, 0),
          ),
        inFlightAvg,
      })
    }
    if (windows.length >= 3 && detectQueueBuildup(windows, 1)) {
      const first = windows[0]!
      const last = windows[windows.length - 1]!
      signals.queue_buildup = {
        stage_id: state.meta.stage?.id ?? "stage",
        windows: windows.length,
        p95_rise_ms: last.p95 - first.p95,
        p95_rise_pct: first.p95 > 0 ? ((last.p95 - first.p95) / first.p95) * 100 : 0,
      }
    }
  }
  return Object.keys(signals).length === 0 ? undefined : signals
}
