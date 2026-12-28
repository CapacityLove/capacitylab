// Онлайн-диагностика и пост-аналитика прогона: чистые детекторы без I/O и LLM.
export type HoldWin = { readonly p95: number; readonly rps: number; readonly inFlightAvg: number }

function kendallTau(values: ReadonlyArray<number>): number {
  const n = values.length
  if (n < 2) return 0
  let concordant = 0
  let discordant = 0
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (values[j]! > values[i]!) concordant++
      else if (values[j]! < values[i]!) discordant++
    }
  }
  return (concordant - discordant) / ((n * (n - 1)) / 2)
}

/** Единое правило Go ↔ TS: монотонный рост p95 + согласование с in_flight при постоянном rps. */
export function detectQueueBuildup(windows: ReadonlyArray<HoldWin>, floor: number): boolean {
  const m = Math.min(windows.length, 4)
  if (m < 3) return false
  const w = windows.slice(-m)
  const tau = kendallTau(w.map((x) => x.p95))
  if (m === 3 && tau < 0.999) return false
  if (m === 4 && tau < 0.669) return false
  const delta = w[m - 1]!.p95 - w[0]!.p95
  if (!(delta > Math.max(floor, 0.05 * w[0]!.p95))) return false
  const rps = w.map((x) => x.rps)
  const mean = rps.reduce((a, b) => a + b, 0) / m
  const constant = mean > 0 && Math.max(...rps) - Math.min(...rps) <= 0.2 * mean
  if (w[0]!.inFlightAvg < 5) return true
  if (!constant) return false
  return kendallTau(w.map((x) => x.inFlightAvg)) > 0 && w[m - 1]!.inFlightAvg > w[0]!.inFlightAvg * 1.05
}

export type RegionAttributionInput = {
  readonly region: string
  readonly weight: number
  readonly baselineP95: number
  readonly windowP95: number
  readonly errRate: number
  readonly minErrRate: number
}

export type Attribution = {
  readonly scope: "origin" | "region"
  readonly region?: string
  readonly delta_p95_ms: number
}

export function attributeDegradation(regions: ReadonlyArray<RegionAttributionInput>): Attribution | undefined {
  if (regions.length < 2) return undefined
  const deltas = regions.map((r) => r.windowP95 - r.baselineP95)
  const degraded = regions.filter((r, i) => {
    const delta = deltas[i]!
    return delta > Math.max(30, 0.3 * r.baselineP95) || r.errRate - r.minErrRate > 0.02
  })
  if (degraded.length === 0) return undefined
  const othersStable = (bad: ReadonlySet<string>) =>
    regions.every((r) => bad.has(r.region) || Math.abs(r.windowP95 - r.baselineP95) <= 0.2 * r.baselineP95)
  if (degraded.length === 1 || degraded.length < regions.length / 2) {
    const worst = degraded.reduce((a, b) => (b.windowP95 - b.baselineP95 > a.windowP95 - a.baselineP95 ? b : a))
    const bad = new Set(degraded.map((r) => r.region))
    if (!othersStable(bad)) return undefined
    const delta = worst.windowP95 - worst.baselineP95
    const otherDeltas = regions
      .filter((r) => r.region !== worst.region)
      .map((r) => r.windowP95 - r.baselineP95)
      .sort((a, b) => a - b)
    const median = otherDeltas.length === 0 ? 0 : otherDeltas[Math.floor(otherDeltas.length / 2)]!
    if (degraded.length > 1 && !(delta > 3 * median || worst.errRate - worst.minErrRate > 0.02)) return undefined
    return { scope: "region", region: worst.region, delta_p95_ms: delta }
  }
  const totalWeight = regions.reduce((n, r) => n + r.weight, 0)
  const degradedWeight = degraded.reduce((n, r) => n + r.weight, 0)
  if (degradedWeight / totalWeight < 0.75) return undefined
  const ds = degraded.map((r) => r.windowP95 - r.baselineP95).sort((a, b) => a - b)
  const median = ds[Math.floor(ds.length / 2)] ?? 0
  const max = Math.max(...ds)
  if (median <= 0 || max / median >= 2.5) {
    const syncErrors = degraded.every((r) => r.errRate - r.minErrRate > 0.02)
    if (!syncErrors) return undefined
  }
  return { scope: "origin", delta_p95_ms: median }
}

/** Перегруженные части хода; коды — как у `causes` ступени. */
export function detectGeneratorDegraded(
  parts: ReadonlyArray<{
    readonly part: string
    readonly recent: ReadonlyArray<{
      readonly cpu_pct: number
      readonly thread_pct?: number | undefined
      readonly dispatch_delay_p99_ms: number
    }>
  }>,
): Array<{
  part: string
  reasons: Array<"cpu" | "thread" | "dispatch">
  cpu_pct: number
  dispatch_delay_p99_ms: number
}> {
  const out: Array<{
    part: string
    reasons: Array<"cpu" | "thread" | "dispatch">
    cpu_pct: number
    dispatch_delay_p99_ms: number
  }> = []
  for (const part of parts) {
    const recent = part.recent.slice(-5)
    const reasons: Array<"cpu" | "thread" | "dispatch"> = []
    if (recent.filter((r) => r.cpu_pct > 85).length >= 3) reasons.push("cpu")
    if (recent.filter((r) => (r.thread_pct ?? 0) > 85).length >= 3) reasons.push("thread")
    if (recent.filter((r) => r.dispatch_delay_p99_ms > 5).length >= 3) reasons.push("dispatch")
    if (reasons.length > 0) {
      out.push({
        part: part.part,
        reasons,
        cpu_pct: recent.at(-1)?.cpu_pct ?? 0,
        dispatch_delay_p99_ms: recent.at(-1)?.dispatch_delay_p99_ms ?? 0,
      })
    }
  }
  return out
}

// ---- Пост-аналитика прогона (run-distribution-and-drift-analytics, engine-timing-and-error-split, adaptive-search-pacing) ----

import { type StopCondition, boundOf, onAllRequests } from "../load-plan"
import type { SearchSummary, StageSummary, Summary, TimelinePoint } from "./summary"
import {
  addHistograms,
  downscale,
  histogramKsDistance,
  histogramQuantile,
  histogramTotal,
  subtractHistograms,
  type Histogram,
} from "./histogram"
import { stageNotDelivered } from "./self-check"
import { stageElapsed, stageHealthy, stageStartTimes } from "./stages"
import { bodyBytesOf } from "./snapshot"
import { stageVerdicts } from "./verdict"

export const median = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

// ---------- 1. Форма распределения ----------

export type BimodalityMode = { readonly center_ms: number; readonly share: number }
export type Bimodality = {
  readonly operation?: string
  readonly stage_id?: string
  readonly modes: readonly [BimodalityMode, BimodalityMode]
  readonly valley_ms: number
  readonly valley_ratio: number
}
export type BimodalityOptions = {
  readonly failedRate?: number
  readonly operation?: string
  readonly stage_id?: string
}

const bucketCenterMs = (index: number, offset: number, scale: number): number =>
  2 ** ((offset + index + 0.5) / 2 ** scale) / 1000

/** Детектор двух режимов распределения по экспоненциальной гистограмме (в лог-пространстве корзин). */
export function detectBimodality(hist: Histogram, opts: BimodalityOptions = {}): Bimodality | undefined {
  const total = histogramTotal(hist)
  if (total < 2000) return undefined
  if (opts.failedRate !== undefined && opts.failedRate >= 0.05) return undefined
  const scale = Math.min(hist.scale, 3)
  const h = scale === hist.scale ? hist : downscale(hist, scale)
  const n = h.counts.length
  if (n === 0) return undefined
  const d = h.counts
  const sm = Array.from({ length: n }, (_, j) => {
    const left = j > 0 ? (d[j - 1] ?? 0) : 0
    const mid = d[j] ?? 0
    const right = j + 1 < n ? (d[j + 1] ?? 0) : 0
    return 0.25 * left + 0.5 * mid + 0.25 * right
  })
  const peaks: number[] = []
  for (let start = 0; start < n; ) {
    const value = sm[start]!
    let end = start
    while (end + 1 < n && sm[end + 1] === value) end++
    if (value > 0) {
      const left = start === 0 ? 0 : sm[start - 1]!
      const right = end === n - 1 ? 0 : sm[end + 1]!
      if (value >= left && value >= right) peaks.push(Math.floor((start + end) / 2))
    }
    start = end + 1
  }
  if (peaks.length < 2) return undefined
  const prefix = [0]
  for (let j = 0; j < n; j++) prefix.push((prefix[j] ?? 0) + (d[j] ?? 0))
  const totalBins = prefix[n] ?? 0
  if (totalBins === 0) return undefined
  let best: { score: number; ratio: number; result: Bimodality } | undefined
  for (let a = 0; a < peaks.length; a++) {
    for (let b = a + 1; b < peaks.length; b++) {
      const i1 = peaks[a]!
      const i2 = peaks[b]!
      if (i2 <= i1) continue
      const p1 = sm[i1]!
      const p2 = sm[i2]!
      const minPeak = Math.min(p1, p2)
      if (!(minPeak > 0)) continue
      const c1 = bucketCenterMs(i1, h.offset, scale)
      const c2 = bucketCenterMs(i2, h.offset, scale)
      if (c2 / c1 < 2.0 || c2 - c1 < 15) continue
      let iv = i1
      for (let j = i1; j <= i2; j++) if (sm[j]! < sm[iv]!) iv = j
      const ratio = sm[iv]! / minPeak
      if (ratio > 0.4) continue
      const left = (prefix[iv] ?? 0) + (d[iv] ?? 0) / 2
      const right = totalBins - left
      if (left < 0.05 * total || left < 20 || right < 0.05 * total || right < 20) continue
      const result: Bimodality = {
        ...(opts.operation === undefined ? {} : { operation: opts.operation }),
        ...(opts.stage_id === undefined ? {} : { stage_id: opts.stage_id }),
        modes: [
          { center_ms: c1, share: left / total },
          { center_ms: c2, share: right / total },
        ],
        valley_ms: bucketCenterMs(iv, h.offset, scale),
        valley_ratio: ratio,
      }
      if (best === undefined || minPeak > best.score || (minPeak === best.score && ratio < best.ratio)) {
        best = { score: minPeak, ratio, result }
      }
    }
  }
  return best?.result
}

/** Выбор наиболее выраженной бимодальной операции по последней здоровой ступени или операциям прогона. */
export function analyzeBimodality(summary: Summary): Bimodality | undefined {
  const candidates: Bimodality[] = []
  const stages = summary.stages ?? []
  if (stages.length > 1) {
    const passIds =
      summary.search === undefined
        ? new Set(
            stageVerdicts(summary)
              .rows.filter((row) => row.outcome === "pass")
              .map((row) => row.stage.id),
          )
        : new Set((summary.search.decisions ?? []).filter((d) => d.outcome === "pass").map((d) => d.stage))
    const passStages = stages.filter((stage) => passIds.has(stage.id)).reverse()
    for (const stage of passStages) {
      const found: Bimodality[] = []
      for (const step of stage.steps ?? []) {
        if (step.latency_hist === undefined || histogramTotal(step.latency_hist) < 2000) continue
        const failedRate = step.requests > 0 ? step.failed / step.requests : 0
        const result = detectBimodality(step.latency_hist, {
          operation: step.operation,
          stage_id: stage.id,
          failedRate,
        })
        if (result !== undefined) found.push(result)
      }
      if (found.length > 0) {
        candidates.push(...found)
        break
      }
    }
  } else {
    const failures = new Map(
      (summary.failures ?? []).map((f) => [f.operation, f.requests > 0 ? f.failed / f.requests : 0]),
    )
    for (const op of summary.operations ?? []) {
      if (op.latency_hist === undefined || histogramTotal(op.latency_hist) < 2000) continue
      if (op.err_latency_hist !== undefined) {
        const ok = subtractHistograms(op.latency_hist, op.err_latency_hist)
        if (histogramTotal(ok) < 2000) continue
        const result = detectBimodality(ok, { operation: op.operation })
        if (result !== undefined) candidates.push(result)
      } else {
        const result = detectBimodality(op.latency_hist, {
          operation: op.operation,
          failedRate: failures.get(op.operation) ?? 0,
        })
        if (result !== undefined) candidates.push(result)
      }
    }
    if (
      candidates.length === 0 &&
      (summary.operations?.length ?? 0) <= 1 &&
      stages.length <= 1 &&
      summary.latency_hist !== undefined
    ) {
      if (histogramTotal(summary.latency_hist) >= 2000) {
        if (summary.err_latency_hist !== undefined) {
          const ok = subtractHistograms(summary.latency_hist, summary.err_latency_hist)
          if (histogramTotal(ok) >= 2000) {
            const result = detectBimodality(
              ok,
              summary.operations?.[0] === undefined ? {} : { operation: summary.operations[0].operation },
            )
            if (result !== undefined) candidates.push(result)
          }
        } else {
          const result = detectBimodality(summary.latency_hist, {
            failedRate: summary.failed_rate,
            ...(summary.operations?.[0] === undefined ? {} : { operation: summary.operations[0].operation }),
          })
          if (result !== undefined) candidates.push(result)
        }
      }
    }
  }
  if (candidates.length === 0) return undefined
  const minShare = (b: Bimodality) => Math.min(b.modes[0].share, b.modes[1].share)
  return [...candidates].sort((a, b) => minShare(b) - minShare(a) || 1 - a.valley_ratio - (1 - b.valley_ratio))[0]
}

export type TailShape = {
  readonly kind: "tail_only" | "uniform_shift"
  readonly p50_ratio: number
  readonly p95_ratio: number
  readonly p99_ratio: number
  readonly from_stage?: string
  readonly to_stage?: string
}

/** Форма деградации по ступеням: сдвиг всей кривой или только хвоста. */
export function analyzeTailShape(stages: ReadonlyArray<StageSummary>): TailShape | undefined {
  const healthy = stages.filter(
    (stage) =>
      stage.failed_rate < 0.01 &&
      stage.duration_s > 0 &&
      stage.adaptive_hold?.end !== "not_delivered" &&
      stageNotDelivered(stage, stage.duration_s, 0) === undefined,
  )
  if (healthy.length < 2) return undefined
  const first = healthy[0]!
  const last = healthy[healthy.length - 1]!
  const firstP50 = first.latency_ms.med
  const firstP95 = first.latency_ms.p95
  const firstP99 = first.latency_ms.p99
  const lastP50 = last.latency_ms.med
  const lastP95 = last.latency_ms.p95
  const lastP99 = last.latency_ms.p99
  if (!(firstP50 > 0 && firstP95 > 0 && firstP99 > 0)) return undefined
  const p95Ratio = lastP95 / firstP95
  if (p95Ratio < 1.5 || lastP95 - firstP95 < 30) return undefined
  const p50Ratio = lastP50 / firstP50
  const p99Ratio = lastP99 / firstP99
  const base = {
    p50_ratio: p50Ratio,
    p95_ratio: p95Ratio,
    p99_ratio: p99Ratio,
    from_stage: first.id,
    to_stage: last.id,
  }
  if (p99Ratio >= 2.0 * p50Ratio && p50Ratio < 1.35) return { kind: "tail_only", ...base }
  if (p50Ratio >= 1.5 && p99Ratio / p50Ratio < 1.6) return { kind: "uniform_shift", ...base }
  return undefined
}

// ---------- 2. Динамика таймлайна ----------

/** Порог общего HTTP latency-SLO (p95, иначе любого) из stop_conditions для прогноза eta_to_slo_min. */
export function sloP95MsOf(conditions: ReadonlyArray<StopCondition> | undefined): number | undefined {
  const general = (conditions ?? []).filter(onAllRequests).flatMap((c) => boundOf(c, "latency") ?? [])
  return (general.find((bound) => bound.percentile === 95) ?? general[0])?.maxMs
}

export type TimelineSegment = {
  readonly stage_start_s: number
  readonly stage_end_s: number
  readonly stage_id?: string
}
export type TimelineDynamicsOptions = {
  readonly stages?: Summary["stages"]
  readonly search?: Summary["search"]
  readonly duration_s?: number
  readonly sloP95Ms?: number
}

type StageWindow = {
  readonly stage: StageSummary
  readonly start_s: number
  readonly end_s: number
  readonly elapsed_s: number
}

/** Окна ступеней: для поиска начало из решений, для остальных — сумма реальных длительностей. */
export function stageWindows(summary: {
  readonly stages?: ReadonlyArray<StageSummary>
  readonly search?: Pick<SearchSummary, "decisions">
  readonly duration_s?: number
}): StageWindow[] {
  const stages = summary.stages ?? []
  if (stages.length === 0) return []
  const elapsed = stageElapsed(stages, summary.duration_s)
  const searchStarts = new Map((summary.search?.decisions ?? []).map((d) => [d.stage, d.start_s]))
  const starts = stageStartTimes(stages)
  return stages.map((stage, i) => {
    const start = searchStarts.get(stage.id) ?? starts[i]!
    const seconds = elapsed[i] ?? stage.duration_s
    return { stage, start_s: start, end_s: start + seconds, elapsed_s: seconds }
  })
}

const medianPointSecondsOf = (points: ReadonlyArray<TimelinePoint>): number => median(points.map((p) => p.seconds))

export type TimelineChangepoint = {
  readonly kind: "changepoint"
  readonly at_s: number
  readonly before_p95_ms: number
  readonly after_p95_ms: number
  readonly delta_p95_ms: number
  readonly ks: number
}
export type TimelineDrift = {
  readonly kind: "drift"
  readonly tau: number
  readonly slope_ms_per_min: number
  readonly start_p95_ms: number
  readonly end_p95_ms: number
  readonly eta_to_slo_min?: number
}
export type PeriodicSpikes = {
  readonly kind: "periodic_spikes"
  readonly period_s: number
  readonly count: number
  readonly peak_p99_ms: number
  readonly baseline_p99_ms: number
}

function compactWindows(raw: ReadonlyArray<{ t_s: number; seconds: number; hist: Histogram }>) {
  let current = raw.slice()
  // Соседние точки укрупняются парами, пока окон не станет не больше 80 (только при > 120 точках).
  if (raw.length > 120) {
    while (current.length > 80) {
      const next: Array<{ t_s: number; seconds: number; hist: Histogram }> = []
      for (let i = 0; i < current.length; i += 2) {
        const a = current[i]!
        const b = current[i + 1]
        if (b === undefined) {
          next.push(a)
          continue
        }
        const hist = addHistograms([a.hist, b.hist])
        if (hist === undefined) continue
        next.push({ t_s: a.t_s, seconds: a.seconds + b.seconds, hist })
      }
      current = next
    }
  }
  return current.map((p) => ({
    t_mid: p.t_s + p.seconds / 2,
    p95: histogramQuantile(p.hist, 0.95) ?? 0,
    hist: p.hist,
    seconds: p.seconds,
  }))
}

function ksBetweenPrefixes(
  leftPrefix: ReadonlyArray<number>,
  rightCountsTotal: ReadonlyArray<number>,
  bins: number,
  leftZero: number,
  rightZero: number,
  leftTotal: number,
  rightTotal: number,
): number | undefined {
  if (leftTotal <= 0 || rightTotal <= 0) return undefined
  let cumL = leftZero / leftTotal
  let cumR = rightZero / rightTotal
  let max = Math.abs(cumL - cumR)
  for (let j = 0; j < bins; j++) {
    const leftCount = leftPrefix[j] ?? 0
    const rightCount = (rightCountsTotal[j] ?? 0) - leftCount
    cumL += leftCount / leftTotal
    cumR += rightCount / rightTotal
    const diff = Math.abs(cumL - cumR)
    if (diff > max) max = diff
  }
  return max
}

/**
 * Дрейф / ступень / периодические спайки по самой длинной постоянной ступени таймлайна.
 * Принимает и сам timeline с opts, и Summary целиком (тогда stages/search/duration_s берутся из него).
 */
export function analyzeTimelineDynamics(
  input: ReadonlyArray<TimelinePoint> | Summary,
  opts: TimelineDynamicsOptions = {},
): TimelineChangepoint | TimelineDrift | PeriodicSpikes | undefined {
  const summary = Array.isArray(input) ? undefined : (input as Summary)
  const timeline = summary === undefined ? (input as ReadonlyArray<TimelinePoint>) : (summary.timeline ?? [])
  const stages = opts.stages ?? summary?.stages
  const search = opts.search ?? summary?.search
  const durationS = opts.duration_s ?? summary?.duration_s
  if (timeline.length === 0) return undefined
  let segment: TimelineSegment
  if (stages !== undefined && stages.length > 0) {
    const windows = stageWindows({
      stages,
      ...(search === undefined ? {} : { search }),
      ...(durationS === undefined ? {} : { duration_s: durationS }),
    })
    const constant = windows.filter((w) => w.stage.start_rps === w.stage.target_rps && w.stage.duration_s >= 60)
    if (constant.length === 0) return undefined
    const chosen = [...constant].sort((a, b) => b.stage.duration_s - a.stage.duration_s)[0]!
    segment = { stage_start_s: chosen.start_s, stage_end_s: chosen.end_s, stage_id: chosen.stage.id }
  } else {
    const span = Math.max(...timeline.map((p) => p.t_s + p.seconds), 0)
    const totalDuration = durationS ?? span
    if (!(totalDuration >= 60)) return undefined
    segment = { stage_start_s: 0, stage_end_s: totalDuration }
  }
  const raw = timeline
    .filter((p) => p.t_s >= segment.stage_start_s + 5 && p.t_s < segment.stage_end_s)
    .sort((a, b) => a.t_s - b.t_s)
  if (raw.length === 0) return undefined
  const histPoints = raw
    .filter(
      (p): p is TimelinePoint & { latency_hist: Histogram } =>
        p.latency_hist !== undefined && histogramTotal(p.latency_hist) >= 10,
    )
    .map((p) => ({ t_s: p.t_s, seconds: p.seconds, hist: p.latency_hist }))

  // Периодические спайки — по исходным точкам участка.
  let periodic: PeriodicSpikes | undefined
  const segmentDuration = segment.stage_end_s - segment.stage_start_s
  const pointSeconds = medianPointSecondsOf(raw)
  if (segmentDuration >= 90 && pointSeconds > 0 && pointSeconds <= 10) {
    const p99s = raw.map((p) => p.p99_ms)
    const base = median(p99s)
    const mad = median(p99s.map((v) => Math.abs(v - base)))
    const threshold = Math.max(base * 2.0, base + Math.max(50, 6 * mad))
    const events: Array<{ t: number; peak: number }> = []
    let current: { t: number; peak: number } | undefined
    for (let i = 0; i < raw.length; i++) {
      const p = raw[i]!
      if (p.p99_ms > threshold) {
        const t = p.t_s + p.seconds / 2
        if (current === undefined) current = { t, peak: p.p99_ms }
        else if (p.p99_ms > current.peak) current = { t, peak: p.p99_ms }
      } else if (current !== undefined) {
        events.push(current)
        current = undefined
      }
    }
    if (current !== undefined) events.push(current)
    if (events.length >= 3) {
      const intervals: number[] = []
      for (let i = 1; i < events.length; i++) intervals.push(events[i]!.t - events[i - 1]!.t)
      const period = median(intervals)
      const minPeriod = Math.max(10, 3 * pointSeconds)
      if (period >= minPeriod) {
        const inRange = intervals.filter((d) => d >= 0.8 * period && d <= 1.2 * period).length
        if (inRange / intervals.length >= 0.75) {
          periodic = {
            kind: "periodic_spikes",
            period_s: period,
            count: events.length,
            peak_p99_ms: Math.max(...events.map((e) => e.peak)),
            baseline_p99_ms: base,
          }
        }
      }
    }
  }

  if (histPoints.length < 12) return periodic
  const windows = compactWindows(histPoints)
  if (windows.length < 12) return periodic
  const p95s = windows.map((w) => w.p95)
  const mids = windows.map((w) => w.t_mid)

  // Theil–Sen и линейный остаток.
  const slopes: number[] = []
  for (let i = 0; i < windows.length; i++) {
    for (let j = i + 1; j < windows.length; j++) {
      const dt = mids[j]! - mids[i]!
      if (dt > 0) slopes.push((p95s[j]! - p95s[i]!) / (dt / 60))
    }
  }
  const slopeMsPerMin = median(slopes)
  const slopePerS = slopeMsPerMin / 60
  const intercept = median(p95s.map((v, i) => v - slopePerS * mids[i]!))
  const lineMad = median(p95s.map((v, i) => Math.abs(v - (intercept + slopePerS * mids[i]!))))

  // Ступенчатая модель: префиксные суммы по общей шкале.
  const minScale = Math.min(...windows.map((w) => w.hist.scale))
  const scaled = windows.map((w) => downscale(w.hist, minScale))
  const nonEmpty = scaled.filter((h) => h.counts.length > 0)
  const rangeStart = nonEmpty.length === 0 ? 0 : Math.min(...nonEmpty.map((h) => h.offset))
  const rangeEnd = nonEmpty.length === 0 ? -1 : Math.max(...nonEmpty.map((h) => h.offset + h.counts.length - 1))
  const bins = rangeEnd >= rangeStart ? rangeEnd - rangeStart + 1 : 0
  const prefixRows: number[][] = [[...new Array<number>(bins).fill(0)]]
  let totalBins = new Array<number>(bins).fill(0)
  const prefixZero: number[] = [0]
  const prefixTotal: number[] = [0]
  for (let i = 0; i < scaled.length; i++) {
    const h = scaled[i]!
    const row = [...prefixRows[i]!]
    if (bins > 0) {
      for (let j = 0; j < h.counts.length; j++) {
        const count = h.counts[j] ?? 0
        if (count === 0) continue
        const pos = h.offset + j - rangeStart
        if (pos >= 0 && pos < bins) {
          row[pos] = (row[pos] ?? 0) + count
          totalBins[pos] = (totalBins[pos] ?? 0) + count
        }
      }
    }
    prefixRows.push(row)
    const z = (prefixZero[i] ?? 0) + (h.zero ?? 0)
    prefixZero.push(z)
    prefixTotal.push((prefixTotal[i] ?? 0) + histogramTotal(h))
  }
  let splitAt = -1
  let bestKs = 0
  const stageStart = segment.stage_start_s
  const stageEnd = segment.stage_end_s
  for (let k = 4; k <= windows.length - 4; k++) {
    const splitTime = (mids[k - 1]! + mids[k]!) / 2
    const leftSpan = splitTime - stageStart
    const rightSpan = stageEnd - splitTime
    if (leftSpan < 15 || rightSpan < 15) continue
    const leftTotal = prefixTotal[k] ?? 0
    const rightTotal = (prefixTotal[windows.length] ?? 0) - leftTotal
    const leftZero = prefixZero[k] ?? 0
    const rightZero = (prefixZero[windows.length] ?? 0) - leftZero
    const ks = ksBetweenPrefixes(prefixRows[k]!, totalBins, bins, leftZero, rightZero, leftTotal, rightTotal)
    if (ks !== undefined && ks > bestKs) {
      bestKs = ks
      splitAt = k
    }
  }
  if (splitAt !== -1) {
    const leftHist = addHistograms(windows.slice(0, splitAt).map((w) => w.hist))
    const rightHist = addHistograms(windows.slice(splitAt).map((w) => w.hist))
    if (leftHist !== undefined && rightHist !== undefined) {
      const beforeP95 = histogramQuantile(leftHist, 0.95) ?? 0
      const afterP95 = histogramQuantile(rightHist, 0.95) ?? 0
      const delta = afterP95 - beforeP95
      const tauLeft = kendallTau(p95s.slice(0, splitAt))
      const tauRight = kendallTau(p95s.slice(splitAt))
      const medLeft = median(p95s.slice(0, splitAt))
      const medRight = median(p95s.slice(splitAt))
      const stepMad = median(p95s.map((v, i) => Math.abs(v - (i < splitAt ? medLeft : medRight))))
      // A clean step can have rank noise inside a shelf (sub-1% of the step); it must not turn the step into drift.
      const tinyStepNoise = stepMad <= Math.max(0.5, 0.01 * Math.abs(delta))
      const validStep =
        bestKs >= 0.3 &&
        Math.abs(delta) >= Math.max(30, 0.25 * beforeP95) &&
        (Math.abs(tauLeft) < 0.35 || tinyStepNoise) &&
        (Math.abs(tauRight) < 0.35 || tinyStepNoise) &&
        stepMad < 0.7 * Math.max(1, lineMad)
      if (validStep) {
        const at = (mids[splitAt - 1]! + mids[splitAt]!) / 2
        return {
          kind: "changepoint",
          at_s: at,
          before_p95_ms: beforeP95,
          after_p95_ms: afterP95,
          delta_p95_ms: delta,
          ks: bestKs,
        }
      }
    }
  }

  const tau = kendallTau(p95s)
  const n20 = Math.max(1, Math.floor(p95s.length * 0.2))
  const startP95 = median(p95s.slice(0, n20))
  const endP95 = median(p95s.slice(-n20))
  const spanS = mids[mids.length - 1]! - mids[0]!
  if (
    tau >= 0.45 &&
    slopeMsPerMin > 0 &&
    slopeMsPerMin * (spanS / 60) >= Math.max(20, 0.2 * startP95) &&
    endP95 >= 1.2 * startP95
  ) {
    let eta: number | undefined
    if (opts.sloP95Ms !== undefined && opts.sloP95Ms > endP95) {
      const rawEta = (opts.sloP95Ms - endP95) / slopeMsPerMin
      if (rawEta > 0 && rawEta <= 240) eta = rawEta
    }
    return {
      kind: "drift",
      tau,
      slope_ms_per_min: slopeMsPerMin,
      start_p95_ms: startP95,
      end_p95_ms: endP95,
      ...(eta === undefined ? {} : { eta_to_slo_min: eta }),
    }
  }
  return periodic
}

// ---------- 3. Coordinated omission, сравнение, регионы ----------

export type CoordinatedOmission = {
  readonly operation: string
  readonly stage_id?: string
  readonly actual_p95_ms: number
  readonly intended_p95_ms: number
  readonly queue_delay_p95_ms: number
}

export function detectCoordinatedOmission(summary: Summary): CoordinatedOmission | undefined {
  const stages = summary.stages ?? []
  const generatorLag = summary.generator?.lag_p99_ms ?? 0
  const singleStageLag =
    (stages.length <= 1 || summary.search !== undefined) && summary.unsent_slot === 0 && generatorLag > 5
  if (stages.length <= 1 && singleStageLag) return undefined
  const verdicts = stageVerdicts(summary)
  const notDelivered = new Set(
    verdicts.rows.filter((row) => row.outcome === "not_delivered").map((row) => row.stage.id),
  )
  for (const stage of stages) if (stage.adaptive_hold?.end === "not_delivered") notDelivered.add(stage.id)
  let best: CoordinatedOmission | undefined
  const consider = (
    operation: string,
    stageId: string | undefined,
    actualHist: Histogram | undefined,
    intendedHist: Histogram | undefined,
  ) => {
    if (actualHist === undefined || intendedHist === undefined) return
    if (histogramTotal(actualHist) < 50 || histogramTotal(intendedHist) < 50) return
    const actual = histogramQuantile(actualHist, 0.95)
    const intended = histogramQuantile(intendedHist, 0.95)
    if (actual === undefined || intended === undefined) return
    const diff = intended - actual
    if (diff < Math.max(30, 0.25 * actual)) return
    if (best === undefined || diff > best.queue_delay_p95_ms) {
      best = {
        operation,
        ...(stageId === undefined ? {} : { stage_id: stageId }),
        actual_p95_ms: actual,
        intended_p95_ms: intended,
        queue_delay_p95_ms: diff,
      }
    }
  }
  for (const stage of stages) {
    if (notDelivered.has(stage.id)) continue
    for (const step of stage.steps ?? []) {
      consider(step.operation, stage.id, step.latency_hist, step.intended_hist)
    }
  }
  if (!singleStageLag && notDelivered.size === 0) {
    for (const op of summary.operations ?? []) {
      consider(op.operation, undefined, op.latency_hist, op.intended_hist)
    }
  }
  return best
}

export type DistributionComparison = {
  readonly ks: number
  readonly delta_p50_ms: number
  readonly delta_p95_ms: number
  readonly delta_p99_ms: number
  readonly shape: "uniform_shift" | "tail_only" | "mixed" | "similar"
}

export function compareDistributions(prevHist: Histogram, currHist: Histogram): DistributionComparison | undefined {
  const prevP50 = histogramQuantile(prevHist, 0.5)
  const prevP95 = histogramQuantile(prevHist, 0.95)
  const prevP99 = histogramQuantile(prevHist, 0.99)
  const currP50 = histogramQuantile(currHist, 0.5)
  const currP95 = histogramQuantile(currHist, 0.95)
  const currP99 = histogramQuantile(currHist, 0.99)
  const ks = histogramKsDistance(prevHist, currHist)
  if (
    ks === undefined ||
    prevP50 === undefined ||
    prevP95 === undefined ||
    prevP99 === undefined ||
    currP50 === undefined ||
    currP95 === undefined ||
    currP99 === undefined
  ) {
    return undefined
  }
  const delta50 = currP50 - prevP50
  const delta95 = currP95 - prevP95
  const delta99 = currP99 - prevP99
  const base = { ks, delta_p50_ms: delta50, delta_p95_ms: delta95, delta_p99_ms: delta99 }
  if (Math.abs(delta95) < Math.max(10, 0.1 * prevP95) && ks < 0.15) return { ...base, shape: "similar" }
  if (
    Math.abs(delta50) < Math.max(5, 0.08 * prevP50) &&
    (Math.abs(delta95) >= Math.max(20, 0.2 * prevP95) || Math.abs(delta99) >= Math.max(20, 0.2 * prevP99))
  ) {
    return { ...base, shape: "tail_only" }
  }
  if (
    delta50 !== 0 &&
    delta95 !== 0 &&
    Math.sign(delta50) === Math.sign(delta95) &&
    Math.abs(delta50) >= Math.max(5, 0.1 * prevP50) &&
    prevP50 > 0 &&
    prevP95 > 0 &&
    currP50 > 0 &&
    currP95 > 0
  ) {
    const ratio = currP95 / prevP95 / (currP50 / prevP50)
    if (ratio >= 0.6 && ratio <= 1.6) return { ...base, shape: "uniform_shift" }
  }
  return { ...base, shape: "mixed" }
}

export type RegionalTailSpread = {
  readonly region: string
  readonly spread_ms: number
  readonly other_median_spread_ms: number
  readonly ratio: number
}

export function analyzeRegionalTailSpread(regions: Summary["regions"]): RegionalTailSpread | undefined {
  const usable = (regions ?? [])
    .filter(
      (
        r,
      ): r is NonNullable<Summary["regions"]>[number] & {
        requests: number
        latency_ms: { med: number; p95: number; p99: number }
      } => r.lost !== true && (r.requests ?? 0) >= 50 && r.latency_ms !== undefined,
    )
    .map((r) => ({ region: r.region, spread: r.latency_ms.p99 - r.latency_ms.med }))
  if (usable.length < 2) return undefined
  const worst = [...usable].sort((a, b) => b.spread - a.spread)[0]!
  const others = usable.filter((r) => r.region !== worst.region).map((r) => r.spread)
  const otherMedian = median(others)
  if (worst.spread < Math.max(100, 2.5 * Math.max(1, otherMedian)) || worst.spread - otherMedian < 80) return undefined
  return {
    region: worst.region,
    spread_ms: worst.spread,
    other_median_spread_ms: otherMedian,
    ratio: worst.spread / Math.max(1, otherMedian),
  }
}

// ---------- 4. Фазы, keep-alive, разделение ошибок ----------

export type LowConnectionReuse = {
  readonly reuse_rate: number
  readonly new_conns: number
  readonly requests: number
  readonly stage_drop?: {
    readonly from_stage: string
    readonly to_stage: string
    readonly from_rate: number
    readonly to_rate: number
    readonly drop: number
  }
}

const timelineInWindow = (
  timeline: ReadonlyArray<TimelinePoint> | undefined,
  start: number,
  end: number,
): TimelinePoint[] => (timeline ?? []).filter((p) => p.t_s + p.seconds > start && p.t_s < end)

function peakInFlightOf(points: ReadonlyArray<TimelinePoint>): number {
  return Math.max(0, ...points.map((p) => p.in_flight))
}

function weightedInFlightAvg(points: ReadonlyArray<TimelinePoint>, start: number, end: number): number | undefined {
  let totalWeight = 0
  let total = 0
  for (const p of points) {
    if (p.in_flight_avg === undefined) continue
    const overlap = Math.max(0, Math.min(p.t_s + p.seconds, end) - Math.max(p.t_s, start))
    if (overlap <= 0) continue
    total += p.in_flight_avg * overlap
    totalWeight += overlap
  }
  return totalWeight > 0 ? total / totalWeight : undefined
}

function stageEffectiveReuse(stage: StageSummary, peakInFlight: number, targets: number): number | undefined {
  if (stage.new_conns === undefined || stage.requests < 100) return undefined
  const allowance = peakInFlight * targets
  const excess = Math.max(0, stage.new_conns - allowance)
  return clamp01(1 - excess / stage.requests)
}

export function detectLowConnectionReuse(
  summary: Summary,
  opts: { readonly targetOriginsCount?: number } = {},
): LowConnectionReuse | undefined {
  if (summary.capabilities_used?.some((name) => /^connections\.per-/u.test(name)) === true) return undefined
  if (summary.requests < 100 || summary.new_conns === undefined) return undefined
  const targets = Math.max(1, opts.targetOriginsCount ?? 1)
  const peakInFlight = peakInFlightOf(summary.timeline ?? [])
  const warmupAllowance = peakInFlight * targets
  // Закрытое по `idleTimeout` и `maxAge` открыто заново по просьбе плана.
  const planned = (summary.connections?.closed_idle ?? 0) + (summary.connections?.closed_age ?? 0)
  const excessNew = Math.max(0, summary.new_conns - warmupAllowance - planned)
  const reuseRate = clamp01(1 - excessNew / summary.requests)
  const overall = summary.new_conns > 2 * warmupAllowance && reuseRate < 0.8
  const stages = summary.stages ?? []
  const windows = stageWindows(summary)
  const healthy = stages
    .map((stage, i) => ({ stage, window: windows[i] }))
    .filter(
      ({ stage, window }) =>
        stage.requests >= 100 &&
        stage.new_conns !== undefined &&
        stageHealthy(stage, window?.elapsed_s ?? stage.duration_s),
    )
  let stageDrop: LowConnectionReuse["stage_drop"]
  if (healthy.length >= 2) {
    const first = healthy[0]!
    const firstRate = stageEffectiveReuse(
      first.stage,
      peakInFlightOf(timelineInWindow(summary.timeline, first.window!.start_s, first.window!.end_s)),
      targets,
    )
    if (firstRate !== undefined) {
      for (const later of healthy.slice(1)) {
        const rate = stageEffectiveReuse(
          later.stage,
          peakInFlightOf(timelineInWindow(summary.timeline, later.window!.start_s, later.window!.end_s)),
          targets,
        )
        if (rate === undefined) continue
        const drop = firstRate - rate
        if (drop >= 0.2 && (stageDrop === undefined || drop > stageDrop.drop)) {
          stageDrop = {
            from_stage: first.stage.id,
            to_stage: later.stage.id,
            from_rate: firstRate,
            to_rate: rate,
            drop,
          }
        }
      }
    }
  }
  if (!overall && stageDrop === undefined) return undefined
  return {
    reuse_rate: reuseRate,
    new_conns: summary.new_conns,
    requests: summary.requests,
    ...(stageDrop === undefined ? {} : { stage_drop: stageDrop }),
  }
}

export type TimingPhaseGrowth = {
  readonly phase: "wait" | "receive" | "dial"
  readonly delta_ms: number
  readonly share: number
  readonly from_stage: string
  readonly to_stage: string
}

export function analyzeTimingPhaseGrowth(stages: ReadonlyArray<StageSummary>): TimingPhaseGrowth | undefined {
  const usable = stages.filter((stage) => stage.timing_ms !== undefined && stage.adaptive_hold?.end !== "not_delivered")
  if (usable.length < 2) return undefined
  const first = usable[0]!
  const last = usable[usable.length - 1]!
  const firstP95 = first.latency_ms.p95
  const lastP95 = last.latency_ms.p95
  if (!(firstP95 > 0) || lastP95 / firstP95 < 1.5 || lastP95 - firstP95 < 30) return undefined
  const total = lastP95 - firstP95
  const firstTiming = first.timing_ms!
  const lastTiming = last.timing_ms!
  const candidates: Array<{ phase: "wait" | "receive" | "dial"; delta: number }> = [
    { phase: "wait", delta: lastTiming.wait.p95 - firstTiming.wait.p95 },
    { phase: "receive", delta: lastTiming.receive.p95 - firstTiming.receive.p95 },
    { phase: "dial", delta: (lastTiming.dial?.p95 ?? 0) - (firstTiming.dial?.p95 ?? 0) },
  ]
  const eligible = candidates
    .filter((c) => {
      if (c.delta < 20 || c.delta < 0.5 * total) return false
      if (c.phase === "dial") {
        const newConns = last.new_conns ?? 0
        return newConns >= 10 && last.requests > 0 && newConns / last.requests >= 0.05
      }
      return true
    })
    .sort((a, b) => b.delta - a.delta)
  const top = eligible[0]
  if (top === undefined) return undefined
  return {
    phase: top.phase,
    delta_ms: top.delta,
    share: total > 0 ? top.delta / total : 0,
    from_stage: first.id,
    to_stage: last.id,
  }
}

export type ErrorLatencySplit = {
  /** Ошибки приходят быстрее успешных ответов и занижают задержку. */
  readonly fast_fail_distortion?: {
    readonly err_p50_ms: number
    readonly ok_p50_ms: number
    readonly failed_rate: number
  }
  /** Таймауты раздувают хвост. */
  readonly timeout_distortion?: {
    readonly err_p95_ms: number
    readonly ok_p95_ms: number
    readonly total_p99_ms: number
    readonly ok_p99_ms: number
  }
}

export function analyzeErrorLatencySplit(summary: Summary): ErrorLatencySplit | undefined {
  if (summary.latency_hist === undefined || summary.err_latency_hist === undefined) return undefined
  if (summary.requests < 50 || summary.failed_rate < 0.01) return undefined
  const okHist = subtractHistograms(summary.latency_hist, summary.err_latency_hist)
  if (histogramTotal(okHist) < 20 || histogramTotal(summary.err_latency_hist) < 10) return undefined
  const okP50 = histogramQuantile(okHist, 0.5)
  const okP95 = histogramQuantile(okHist, 0.95)
  const okP99 = histogramQuantile(okHist, 0.99)
  const errP50 = histogramQuantile(summary.err_latency_hist, 0.5)
  const errP95 = histogramQuantile(summary.err_latency_hist, 0.95)
  const totalP99 = histogramQuantile(summary.latency_hist, 0.99)
  if (
    okP50 === undefined ||
    okP95 === undefined ||
    okP99 === undefined ||
    errP50 === undefined ||
    errP95 === undefined ||
    totalP99 === undefined
  ) {
    return undefined
  }
  const fastFail = summary.failed_rate >= 0.05 && errP50 < 0.5 * okP50 && okP50 - errP50 >= 20
  const timeout = errP95 >= 3.0 * okP95 && totalP99 - okP99 >= Math.max(100, 0.5 * okP99)
  if (!fastFail && !timeout) return undefined
  return {
    ...(fastFail
      ? { fast_fail_distortion: { err_p50_ms: errP50, ok_p50_ms: okP50, failed_rate: summary.failed_rate } }
      : {}),
    ...(timeout
      ? { timeout_distortion: { err_p95_ms: errP95, ok_p95_ms: okP95, total_p99_ms: totalP99, ok_p99_ms: okP99 } }
      : {}),
  }
}

// ---------- 5. Восстановление ступеней, goodput, начало ошибок, payload ----------

export type StageCarryover = {
  readonly stage: string
  readonly reason: "pause_end" | "stage_start"
  readonly pause_end_in_flight?: number
  readonly start_in_flight?: number
  readonly steady_in_flight?: number
  readonly start_p95_ms?: number
  readonly steady_p95_ms?: number
}

export function detectStageCarryover(summary: Summary): StageCarryover | undefined {
  const stages = summary.stages ?? []
  if (stages.length < 2) return undefined
  const timeline = summary.timeline ?? []
  if (timeline.length === 0) return undefined
  const seconds = medianPointSecondsOf(timeline)
  if (seconds > 5) return undefined
  if (!timeline.some((p) => p.in_flight_avg !== undefined)) return undefined
  const windows = stageWindows(summary)
  const decisions = summary.search?.decisions ?? []
  for (let i = 1; i < stages.length; i++) {
    const prev = stages[i - 1]!
    const current = stages[i]!
    const decisionPrev = summary.search !== undefined ? decisions[i - 1] : undefined
    const paused = (decisionPrev?.pause_s ?? 0) > 0
    const descending = current.target_rps < prev.target_rps
    if (!paused && !descending) continue
    const window = windows[i]!
    const startS = window.start_s
    const endS = window.end_s
    if (paused) {
      // Точка, пересёкшая startS (первая секунда новой ступени при дробном start_s), не относится к паузе.
      const pausePoints = timeline.filter(
        (p) => p.t_s < startS && p.t_s + p.seconds <= startS + 1e-9 && p.t_s + p.seconds >= startS - 5,
      )
      const lastPause = [...pausePoints].sort((a, b) => b.t_s - a.t_s)[0]
      const pauseEnd = lastPause?.in_flight_avg ?? 0
      if (pauseEnd >= 10) {
        return { stage: current.id, reason: "pause_end", pause_end_in_flight: pauseEnd }
      }
    }
    const stagePoints = timeline.filter((p) => p.t_s + p.seconds > startS && p.t_s < endS).sort((a, b) => a.t_s - b.t_s)
    if (stagePoints.length === 0) continue
    const firstPoint = stagePoints[0]!
    const startInFlight = firstPoint.in_flight_avg ?? 0
    const startP95 =
      firstPoint.latency_hist === undefined ? undefined : histogramQuantile(firstPoint.latency_hist, 0.95)
    const mid = startS + (endS - startS) / 2
    const steadyPoints = stagePoints.filter((p) => p.t_s + p.seconds > mid)
    const steadyInFlight = weightedInFlightAvg(steadyPoints, mid, endS) ?? 0
    const steadyHist =
      steadyPoints.length > 0
        ? addHistograms(steadyPoints.flatMap((p) => (p.latency_hist === undefined ? [] : [p.latency_hist])))
        : undefined
    const steadyP95 = steadyHist === undefined ? undefined : histogramQuantile(steadyHist, 0.95)
    const inFlightAlarm = startInFlight >= Math.max(10, 2.0 * steadyInFlight)
    const p95Alarm =
      startP95 !== undefined && steadyP95 !== undefined ? startP95 >= Math.max(steadyP95 + 30, 2.0 * steadyP95) : true
    if (inFlightAlarm && p95Alarm) {
      return {
        stage: current.id,
        reason: "stage_start",
        start_in_flight: startInFlight,
        steady_in_flight: steadyInFlight,
        ...(startP95 === undefined ? {} : { start_p95_ms: startP95 }),
        ...(steadyP95 === undefined ? {} : { steady_p95_ms: steadyP95 }),
      }
    }
  }
  return undefined
}

export type RetrogradeThroughput = {
  readonly from_stage: string
  readonly to_stage: string
  readonly from_goodput_rps: number
  readonly to_goodput_rps: number
  readonly drop: number
  readonly from_in_flight_avg: number
  readonly to_in_flight_avg: number
}

export function detectRetrogradeThroughput(summary: Summary): RetrogradeThroughput | undefined {
  const stages = summary.stages ?? []
  if (stages.length < 2) return undefined
  const verdicts = stageVerdicts(summary)
  const notDelivered = new Set(
    verdicts.rows.filter((row) => row.outcome === "not_delivered").map((row) => row.stage.id),
  )
  const windows = stageWindows(summary)
  const rows: Array<{
    stage: StageSummary
    rate: number
    goodput: number
    inFlight: number
  }> = []
  stages.forEach((stage, i) => {
    if (notDelivered.has(stage.id) || stage.adaptive_hold?.end === "not_delivered") return
    const window = windows[i]!
    const elapsed = window.elapsed_s > 0 ? window.elapsed_s : stage.duration_s
    if (elapsed < 10) return
    const inFlight = weightedInFlightAvg(summary.timeline ?? [], window.start_s, window.end_s)
    if (inFlight === undefined) return
    rows.push({
      stage,
      rate: stage.target_rps,
      goodput: (stage.requests * (1 - stage.failed_rate)) / elapsed,
      inFlight,
    })
  })
  rows.sort((a, b) => a.rate - b.rate)
  let worst: RetrogradeThroughput | undefined
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const light = rows[i]!
      const heavy = rows[j]!
      if (!(heavy.rate > light.rate)) continue
      if (light.goodput <= 0 || heavy.inFlight < 1.3 * light.inFlight) continue
      const dropShare = 1 - heavy.goodput / light.goodput
      if (dropShare >= 0.2 - 1e-9) {
        if (worst === undefined || dropShare > worst.drop) {
          worst = {
            from_stage: light.stage.id,
            to_stage: heavy.stage.id,
            from_goodput_rps: light.goodput,
            to_goodput_rps: heavy.goodput,
            drop: dropShare,
            from_in_flight_avg: light.inFlight,
            to_in_flight_avg: heavy.inFlight,
          }
        }
      }
    }
  }
  return worst
}

export type FailureOnset = {
  readonly stage: string
  readonly kind: "queue_before_errors" | "immediate_errors"
  readonly at_s: number
  readonly base_p95_ms: number
  readonly lead_s?: number
}

export function classifyFailureOnset(summary: Summary): FailureOnset | undefined {
  const timeline = summary.timeline ?? []
  if (timeline.length === 0) return undefined
  const medianSeconds = medianPointSecondsOf(timeline)
  if (medianSeconds > 5) return undefined
  const windows = stageWindows(summary)
  for (const window of windows) {
    if (window.stage.start_rps !== window.stage.target_rps) continue
    const points = timeline
      .filter((p) => p.t_s + p.seconds > window.start_s && p.t_s < window.end_s && p.latency_hist !== undefined)
      .sort((a, b) => a.t_s - b.t_s)
    for (const errorPoint of points) {
      const sent = errorPoint.sent
      if (errorPoint.failed < 3 || errorPoint.failed / Math.max(1, sent) < 0.05) continue
      const tErr = errorPoint.t_s
      const healthy = points.filter((p) => p.t_s < tErr && p.failed / Math.max(1, p.sent) < 0.01)
      if (healthy.length < 3 || healthy.reduce((sum, p) => sum + p.seconds, 0) < 10) continue
      const baseP95 = median(healthy.map((p) => histogramQuantile(p.latency_hist!, 0.95) ?? 0))
      const priorStart = tErr - 15
      const priorEnd = tErr - medianSeconds
      const prior = points.filter((p) => {
        if (p.t_s < priorStart - 1e-9 || p.t_s > priorEnd + 1e-9) return false
        return p.t_s + p.seconds <= tErr + 1e-9
      })
      if (prior.length === 0) continue
      const highThreshold = Math.max(baseP95 + 30, 1.5 * baseP95)
      const high = prior.filter((p) => (histogramQuantile(p.latency_hist!, 0.95) ?? 0) >= highThreshold)
      const required = medianSeconds >= 3 ? 1 : 2
      if (high.length >= required) {
        return {
          stage: window.stage.id,
          kind: "queue_before_errors",
          at_s: tErr,
          base_p95_ms: baseP95,
          lead_s: tErr - high[0]!.t_s,
        }
      }
      const recentStart = tErr - Math.max(5, 2 * medianSeconds)
      const recent = prior.filter((p) => p.t_s >= recentStart && p.t_s < tErr)
      const lowThreshold = Math.max(baseP95 + 20, 1.25 * baseP95)
      if (recent.length > 0 && recent.every((p) => (histogramQuantile(p.latency_hist!, 0.95) ?? 0) < lowThreshold)) {
        return {
          stage: window.stage.id,
          kind: "immediate_errors",
          at_s: tErr,
          base_p95_ms: baseP95,
        }
      }
    }
  }
  return undefined
}

export type PayloadAnomaly = {
  readonly operation: string
  readonly from_bytes: number
  readonly to_bytes: number
  readonly ratio: number
  readonly kind: "growth" | "drop"
  readonly from_stage?: string
  readonly to_stage?: string
}

const payloadAnomalyOf = (
  operation: string,
  from: number,
  to: number,
  extra: { from_stage?: string; to_stage?: string } = {},
): PayloadAnomaly | undefined => {
  if (from <= 0 || to < 0) return undefined
  const ratio = to / from
  if (ratio >= 2.0 && to - from >= 512) {
    return { operation, from_bytes: from, to_bytes: to, ratio, kind: "growth", ...extra }
  }
  if (ratio <= 0.2 && from >= 512) {
    return { operation, from_bytes: from, to_bytes: to, ratio, kind: "drop", ...extra }
  }
  return undefined
}

export function detectPayloadAnomaly(summary: Summary): PayloadAnomaly | undefined {
  // Внутри лестницы: первая и последующая здоровая ступень по операциям.
  const stages = (summary.stages ?? []).filter((stage) => stage.failed_rate < 0.01)
  if (stages.length >= 2) {
    const first = stages[0]!
    const firstSteps = new Map(
      (first.steps ?? [])
        .filter((s) => s.bytes_in !== undefined && s.requests >= 50 && s.failed / s.requests < 0.01)
        .map((s) => [s.operation, (s.bytes_in ?? 0) / s.requests]),
    )
    for (const later of stages.slice(1)) {
      for (const step of later.steps ?? []) {
        if (step.bytes_in === undefined || step.requests < 50 || step.failed / step.requests >= 0.01) continue
        const from = firstSteps.get(step.operation)
        if (from === undefined) continue
        const anomaly = payloadAnomalyOf(step.operation, from, (step.bytes_in ?? 0) / step.requests, {
          from_stage: first.id,
          to_stage: later.id,
        })
        if (anomaly !== undefined) return anomaly
      }
    }
  }
  // Между прогонами: операции против среднего размера базового прогона.
  const previous = summary.previous
  if (previous?.same_scenario === true && previous.operations_avg_bytes !== undefined) {
    const failures = new Map(
      (summary.failures ?? []).map((f) => [f.operation, f.requests > 0 ? f.failed / f.requests : 0]),
    )
    for (const op of summary.operations ?? []) {
      const bytes = bodyBytesOf(op)
      if (bytes === undefined || op.requests < 50 || (failures.get(op.operation) ?? 0) >= 0.01) continue
      const from = previous.operations_avg_bytes[op.operation]
      if (from === undefined) continue
      const anomaly = payloadAnomalyOf(op.operation, from, bytes / op.requests)
      if (anomaly !== undefined) return anomaly
    }
  }
  return undefined
}
