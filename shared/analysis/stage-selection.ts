// Отчёт за выбранный отрезок готового прогона (`status <run> --stages 50-100`): ступени, чья целевая частота в границах,
// складываются по гистограммам. Разбивки времени и workflow по ступеням в сводке нет, поэтому нет их и здесь.
import { addHistograms, histogramQuantile, type Histogram } from "./histogram"
import { stageElapsed, stageStartTimes } from "./stages"
import type { StageSummary, Summary } from "./summary"

/** `50-100` или `50`: границы целевой частоты, обе включены. */
export function parseStageRange(text: string): readonly [from: number, to: number] | undefined {
  const match = /^(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?$/u.exec(text.trim())
  if (match === null) return undefined
  const from = Number(match[1])
  const to = match[2] === undefined ? from : Number(match[2])
  return from <= to ? [from, to] : undefined
}

/** p50, p95 и p99 суммы гистограмм; у части ступеней её нет (сводка ужата, старый движок) — сказать нечего. */
const percentiles = (histograms: ReadonlyArray<Histogram | undefined>): string => {
  const known = histograms.filter((histogram) => histogram !== undefined)
  const sum = known.length === histograms.length ? addHistograms(known) : undefined
  const [p50, p95, p99] = [0.5, 0.95, 0.99].map((q) => (sum === undefined ? undefined : histogramQuantile(sum, q)))
  return p50 === undefined || p95 === undefined || p99 === undefined
    ? "p50/p95/p99 unknown (the summary has no histograms of these stages)"
    : `p50=${Math.round(p50)}ms p95=${Math.round(p95)}ms p99=${Math.round(p99)}ms`
}
const percent = (failed: number, requests: number) => `${((requests === 0 ? 0 : failed / requests) * 100).toFixed(2)}%`

/** Строки отчёта за отрезок; без подходящих ступеней — какие есть. */
export function stageSelectionLines(
  summary: Pick<Summary, "stages" | "duration_s">,
  [from, to]: readonly [from: number, to: number],
): string[] {
  const stages: ReadonlyArray<StageSummary> = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  const starts = stageStartTimes(stages)
  // Ступень, до которой прогон не дошёл, выбрать нельзя: чисел у неё нет.
  const ran = stages.flatMap((stage, index) =>
    elapsed[index]! > 0 ? [{ stage, seconds: elapsed[index]!, start: starts[index]! }] : [],
  )
  const chosen = ran.filter(({ stage }) => stage.target_rps >= from && stage.target_rps <= to)
  if (chosen.length === 0)
    return [
      `No stage of this run aims at ${from}-${to} it/s; its stages: ${ran.map(({ stage }) => stage.target_rps).join(", ") || "none"}`,
    ]
  const picked = chosen.map(({ stage }) => stage)
  // Ступени сценариев со своим расписанием идут рядом: общее время считается один раз.
  let covered = 0
  const seconds = [...chosen]
    .sort((a, b) => a.start - b.start)
    .reduce((sum, { start, seconds: long }) => {
      const added = Math.max(0, start + long - Math.max(start, covered))
      covered = Math.max(covered, start + long)
      return sum + added
    }, 0)
  const requests = picked.reduce((sum, stage) => sum + stage.requests, 0)
  // Доля неудач в сводке округлена, счёт неудач по шагам — точный.
  const failed = picked.reduce(
    (sum, stage) =>
      sum +
      (stage.steps === undefined
        ? stage.failed_rate * stage.requests
        : stage.steps.reduce((count, step) => count + step.failed, 0)),
    0,
  )
  const names = [...new Set(picked.flatMap((stage) => (stage.steps ?? []).map(({ operation }) => operation)))]
  return [
    `Stages ${picked.map(({ id, target_rps }) => `${id} (${target_rps} it/s)`).join(", ")}: ${Math.round(seconds)} s`,
    `  ${requests} reqs, ${(requests / seconds).toFixed(1)} rps, errors=${percent(failed, requests)}, ${percentiles(picked.map((stage) => stage.latency_hist))}`,
    ...names.map((name) => {
      const rows = picked.flatMap((stage) => (stage.steps ?? []).filter(({ operation }) => operation === name))
      const count = rows.reduce((sum, row) => sum + row.requests, 0)
      const bad = rows.reduce((sum, row) => sum + row.failed, 0)
      return `  ${name}: ${count} reqs, errors=${percent(bad, count)}, ${percentiles(rows.filter((row) => row.requests > 0).map((row) => row.latency_hist))}`
    }),
    "  without the timing breakdown and workflows: the summary does not keep them by stage",
  ]
}
