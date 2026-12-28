// Готовая форма расписания (`shape: {bell: …}`) — до 20 линейных ступеней плана; отчёт, вывод CLI и вердикт видят её
// одной ступенью. Сводка хранит отрезки как есть.
import { addHistograms, histogramQuantile, type Histogram } from "./histogram"
import type { StageSummary, Summary } from "./summary"

type Folded = Partial<Pick<Summary, "stages" | "slo_stop">>

const sum = <T>(rows: ReadonlyArray<T>, of: (row: T) => number | undefined) =>
  rows.reduce((total, row) => total + (of(row) ?? 0), 0)

/** Суммируются только счётчики и время ответа: у потоков, сеансов и звука ступени остаются отрезками. */
const foldable = (stage: StageSummary) =>
  stage.stream === undefined && stage.websocket === undefined && stage.media === undefined && stage.voice === undefined

type Timed = Readonly<{
  requests: number
  latency_hist?: Histogram
  latency_ms: Readonly<{ med: number; p95: number; p99?: number }>
}>
/** Гистограммы — точно; без них хуже худшего отрезка время не было. */
function latencyOf(rows: ReadonlyArray<Timed>) {
  const answered = rows.filter((row) => row.requests > 0)
  const known = answered.flatMap(({ latency_hist }) => (latency_hist === undefined ? [] : [latency_hist]))
  const hist = known.length > 0 && known.length === answered.length ? addHistograms(known) : undefined
  const at = (q: number, key: "med" | "p95" | "p99") =>
    (hist && histogramQuantile(hist, q)) ?? Math.max(0, ...answered.map((row) => row.latency_ms[key] ?? 0))
  return {
    latency_ms: { med: at(0.5, "med"), p95: at(0.95, "p95"), p99: at(0.99, "p99") },
    ...(hist === undefined ? {} : { latency_hist: hist }),
  }
}

function foldSteps(rows: ReadonlyArray<StageSummary>): Pick<StageSummary, "steps"> {
  const steps = rows.flatMap((row) => row.steps ?? [])
  if (steps.length === 0) return {}
  const names = [...new Set(steps.map(({ operation }) => operation))]
  return {
    steps: names.map((operation) => {
      const own = steps.filter((step) => step.operation === operation)
      return { operation, requests: sum(own, (s) => s.requests), failed: sum(own, (s) => s.failed), ...latencyOf(own) }
    }),
  }
}

function foldOne(shape: string, rows: ReadonlyArray<StageSummary>): StageSummary {
  const duration = sum(rows, (row) => row.duration_s)
  const requests = sum(rows, (row) => row.requests)
  // Средняя частота: площадь под кривой та же, поэтому доставка плана судится верно.
  const average = sum(rows, (row) => ((row.start_rps + row.target_rps) / 2) * row.duration_s) / duration
  const total = (key: "planned" | "unsent_slot" | "unsent_dispatch" | "bytes_in" | "new_conns") =>
    rows.some((row) => row[key] !== undefined) ? { [key]: sum(rows, (row) => row[key]) } : {}
  return {
    id: shape,
    shape,
    duration_s: duration,
    start_rps: average,
    target_rps: average,
    peak_rps: Math.max(...rows.flatMap((row) => [row.start_rps, row.target_rps])),
    requests,
    business_operations: sum(rows, (row) => row.business_operations),
    failed_rate: requests === 0 ? 0 : sum(rows, (row) => row.failed_rate * row.requests) / requests,
    ...latencyOf(rows),
    ...total("planned"),
    ...total("unsent_slot"),
    ...total("unsent_dispatch"),
    ...total("bytes_in"),
    ...total("new_conns"),
    ...(rows[0]!.share === undefined ? {} : { share: rows[0]!.share }),
    ...foldSteps(rows),
  } as StageSummary
}

/** Соседние отрезки одной формы — одной ступенью; без форм сводка та же самая. */
export function foldShapes<S extends Folded>(summary: S): S {
  const stages = summary.stages ?? []
  if (!stages.some(({ shape }) => shape !== undefined) || !stages.every(foldable)) return summary
  const groups: StageSummary[][] = []
  for (const stage of stages) {
    const last = groups.at(-1)
    if (stage.shape !== undefined && last?.[0]?.shape === stage.shape) last.push(stage)
    else groups.push([stage])
  }
  const stop = summary.slo_stop
  const inside = groups.find((rows) => rows[0]!.shape !== undefined && rows.some(({ id }) => id === stop?.stage_id))
  return {
    ...summary,
    stages: groups.map((rows) => (rows[0]!.shape === undefined ? rows[0]! : foldOne(rows[0]!.shape, rows))),
    ...(stop === undefined || inside === undefined ? {} : { slo_stop: { ...stop, stage_id: inside[0]!.shape } }),
  }
}
