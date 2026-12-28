// Итог без разогрева (`metrics.exclude-warmup`): ступени с `measure: false` в него не входят. Заголовок отчёта, ворота,
// сравнение, база и колонки прогона читают сводку через `measuredView`; остальные поля сводки считают весь прогон.
import { foldShapes } from "./shapes"
import type { StageSummary, Summary } from "./summary"

/** Ступени, по которым судят о цели: без исключённых. */
export const measuredStages = <S extends Pick<StageSummary, "measure">>(stages: ReadonlyArray<S> | undefined) =>
  (stages ?? []).filter((stage) => stage.measure !== false)

type Headline = Partial<
  Pick<Summary, "measured" | "requests" | "failed_rate" | "rps_actual" | "latency_ms" | "latency_hist"> &
    Pick<Summary, "operations" | "workflows" | "stages" | "slo_stop" | "failures">
>

/**
 * Провалы шагов по измеренным ступеням: в сводке `failures` — за весь прогон, с разогревом. Причины не разложены по
 * ступеням, поэтому каждая не больше оставшегося счёта. Шаг, о котором ступени молчат (сводка ужата), остаётся как был.
 */
function measuredFailures({ failures, stages, measured }: Headline): Headline["failures"] {
  const steps = measuredStages(stages).flatMap((stage) => stage.steps ?? [])
  return failures?.flatMap((row) => {
    const own = steps.filter(({ operation }) => operation === row.operation)
    const silent = measured?.operations?.some((op) => op.operation === row.operation && op.requests > 0) ?? true
    if (own.length === 0) return silent ? [row] : []
    const failed = own.reduce((sum, step) => sum + step.failed, 0)
    const requests = own.reduce((sum, step) => sum + step.requests, 0)
    const reasons = Object.fromEntries(
      Object.entries(row.reasons).map(([reason, count]) => [reason, Math.min(count, failed)]),
    )
    return failed === 0 ? [] : [{ ...row, requests, failed, reasons }]
  })
}

/** Сводка, у которой главные числа, шаги и workflow — по измеренной части; без исключённых ступеней — она сама. */
export function measuredView<S extends Headline>(summary: S): S {
  if (summary.measured === undefined) return foldShapes(summary)
  const { measured, latency_hist: _hist, operations: _operations, workflows: _workflows, ...rest } = summary
  const { seconds: _seconds, excluded: _excluded, ...numbers } = measured
  // Поля нет и у измеренной части — нет и в виде: значение всего прогона под этим именем было бы другим числом.
  const failures = measuredFailures(summary)
  return foldShapes({
    ...rest,
    measured,
    ...numbers,
    ...(failures === undefined ? {} : { failures }),
  }) as unknown as S
}
