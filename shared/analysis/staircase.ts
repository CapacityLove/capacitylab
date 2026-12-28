// Сколько выдержано: один расчёт для вердикта, выводов, сравнения с базой, следующего шага и программы.

import type { StopCondition } from "../load-plan"
import { type Knee, kneeOf } from "./knee"
import { decisionLevel } from "./search-answer"
import { measuredStages } from "./measured"
import type { TimelineLike } from "./self-check"
import { MAX_HEALTHY_FAILED_RATE, stageElapsed, stageHealthy, stageRan } from "./stages"
import type { SearchSummary, StageSummary as SharedStageSummary } from "./summary"
import { type StageVerdict, stageVerdicts } from "./verdict"

type Conditions = ReadonlyArray<StopCondition> | undefined

/** Поля сводки, по которым видно, сколько выдержано. */
export type HeldInput<S extends SharedStageSummary = SharedStageSummary> = {
  readonly stages?: ReadonlyArray<S>
  readonly duration_s: number
  readonly slo_stop?: { readonly stage_id?: string; readonly breached: ReadonlyArray<string> }
  readonly search?: Pick<SearchSummary, "last_pass" | "decisions">
  readonly precision?: "exact" | "coarse"
  readonly timeline?: TimelineLike
  readonly generator?: unknown
}

/** Почему ступень — предел: ошибки или недобор, проваленный SLO или остановка прогона по SLO. */
export type Breaker<S extends SharedStageSummary = SharedStageSummary> = {
  readonly by: "unhealthy" | "slo" | "slo_stop"
  readonly stage: S
  /** Сколько секунд ступень шла. */
  readonly elapsed: number
  /** Вердикт ступени по SLO, если она его провалила. */
  readonly verdict?: StageVerdict<S>
}

export type StaircaseAnalysis<S extends SharedStageSummary = SharedStageSummary> = {
  /** Выдержанные ступени до предела, по порядку. */
  readonly heldStages: ReadonlyArray<S>
  /** Последняя из них. */
  readonly held?: S
  /** Первая подтверждённо не выдержанная ступень; нет — предел не достигнут. */
  readonly breaker?: Breaker<S>
  readonly transientDips: ReadonlyArray<S>
  /** Колено p95 среди выдержанных: ≥ 2× и ≥ 50 мс. */
  readonly knee?: Knee<S>
}

/**
 * Разбор лестницы (у поиска ступени идут не по возрастанию: для него — `heldStagesOf`, `lastHeldStage`):
 * - ступень держит, если ошибок меньше 1 %, план доставлен и SLO прогона (`conditions`) не провален;
 * - просадка разовая, если следующая ступень держит; первая ступень — только без ошибок (разгон генератора и цели).
 *   Удержание, провалившее SLO, разовым не бывает: медленные ответы разгона опровергает ступень после него, а
 *   удержание — это и есть замер частоты;
 * - предел — первая ступень, которая не держит, или та, на которой прогон остановлен по SLO.
 */
export function analyzeStaircase<S extends SharedStageSummary>(
  summary: HeldInput<S>,
  conditions: Conditions,
): StaircaseAnalysis<S> {
  const stages = summary.stages ?? []
  // Ступени разных сценариев идут рядом и одной лестницей не бывают: предел даёт та лестница, что сорвалась.
  const owners = [...new Set(stages.map(({ workflow }) => workflow))]
  if (owners.length > 1) {
    const each = owners.map((owner) =>
      analyzeStaircase({ ...summary, stages: stages.filter(({ workflow }) => workflow === owner) }, conditions),
    )
    return each.find(({ breaker }) => breaker !== undefined) ?? each.at(-1)!
  }
  const elapsed = stageElapsed(stages, summary.duration_s)
  const stopId = summary.slo_stop?.stage_id
  const stopIndex = stopId === undefined ? -1 : stages.findIndex((stage) => stage.id === stopId)
  const sloFailed = new Map(
    stageVerdicts(summary, conditions)
      .rows.filter((row) => row.outcome === "fail" && row.conditions.length > 0)
      .map((row) => [row.stage, row] as const),
  )
  const ran = stages.flatMap((stage, index) =>
    stageRan(elapsed[index]!) && stage.measure !== false && (stopIndex === -1 || index < stopIndex)
      ? [{ stage, elapsed: elapsed[index]!, healthy: stageHealthy(stage, elapsed[index]), slo: sloFailed.get(stage) }]
      : [],
  )
  const holds = (row: (typeof ran)[number] | undefined) => row !== undefined && row.healthy && row.slo === undefined
  const transientDips: S[] = []
  const heldStages: S[] = []
  let breaker: Breaker<S> | undefined =
    stopIndex === -1 ? undefined : { by: "slo_stop", stage: stages[stopIndex]!, elapsed: elapsed[stopIndex]! }

  for (const [index, row] of ran.entries()) {
    if (holds(row)) {
      heldStages.push(row.stage)
      continue
    }
    // Первая ступень может недобрать итераций, пока генератор разгоняется: без этого лестница с выдержанными
    // 10 it/s после неё говорила «ни одна ступень не выдержала».
    if (
      (row.slo === undefined || row.stage.start_rps !== row.stage.target_rps) &&
      (heldStages.length > 0 || (index === 0 && row.stage.failed_rate < MAX_HEALTHY_FAILED_RATE)) &&
      holds(ran[index + 1])
    ) {
      transientDips.push(row.stage)
      continue
    }
    breaker = {
      by: row.healthy ? "slo" : "unhealthy",
      stage: row.stage,
      elapsed: row.elapsed,
      ...(row.slo === undefined ? {} : { verdict: row.slo }),
    }
    break
  }

  // Ступень, на которой цель сорвалась, опровергает частоту выдержанных перед ней: удержание на 20
  // после здорового разгона 10→20 значит, что 20 цель не держит. Предел — последняя выдержанная
  // ступень с частотой ниже той, на которой сорвалось: у удержания это его частота, у разгона —
  // всё выше его начала.
  if (breaker !== undefined) {
    const at = breaker.stage
    const refuted = (stage: S) =>
      at.start_rps === at.target_rps ? stage.target_rps >= at.target_rps : stage.target_rps > at.start_rps
    while (heldStages.length > 0 && refuted(heldStages.at(-1)!)) heldStages.pop()
  }

  const held = heldStages.at(-1)
  const knee = kneeOf(heldStages, (stage) => stage.latency_ms.p95, 50)
  return {
    heldStages,
    ...(held === undefined ? {} : { held }),
    ...(breaker === undefined ? {} : { breaker }),
    transientDips,
    ...(knee === undefined ? {} : { knee }),
  }
}

/** Выдержанные ступени по росту нагрузки: у поиска — с решением `pass`, у лестницы — до предела. */
export function heldStagesOf<S extends SharedStageSummary>(
  summary: HeldInput<S>,
  conditions: Conditions,
): ReadonlyArray<S> {
  if (summary.search === undefined) return analyzeStaircase(summary, conditions).heldStages
  return summary.search.decisions
    .filter((d) => d.outcome === "pass")
    .sort((a, b) => decisionLevel(a) - decisionLevel(b))
    .flatMap((d) => (summary.stages ?? []).filter((stage) => stage.id === d.stage))
}

/** Последняя выдержанная ступень лестницы или поиска; у прогона одной ступени — undefined. */
export function lastHeldStage<S extends SharedStageSummary>(
  summary: HeldInput<S>,
  conditions: Conditions,
): S | undefined {
  // Поиск: ступени идут не по возрастанию, выдержана ступень с решением pass на частоте last_pass.
  if (summary.search !== undefined) return searchHeldStage(summary.stages ?? [], summary.search)
  return measuredStages(summary.stages).length < 2 ? undefined : analyzeStaircase(summary, conditions).held
}

/** Ступень поиска на частоте `last_pass` (её решение — pass); нет pass — undefined. */
export function searchHeldStage<S extends SharedStageSummary>(
  stages: ReadonlyArray<S>,
  search: Pick<SearchSummary, "last_pass" | "decisions">,
): S | undefined {
  if (search.last_pass === undefined) return undefined
  const decision = search.decisions.find((d) => d.outcome === "pass" && d.rps === search.last_pass)
  return decision === undefined ? undefined : stages.find((stage) => stage.id === decision.stage)
}

/** Частота последней выдержанной ступени ступенчатого прогона, у поиска — `last_pass`; без ступеней — undefined. */
export const heldTargetRps = (summary: HeldInput, conditions: Conditions): number | undefined =>
  summary.search !== undefined ? summary.search.last_pass : lastHeldStage(summary, conditions)?.target_rps

/**
 * Предел поиска — лишь нижняя граница: ни одна ступень не провалилась (например, `holds_to`), настоящий предел выше.
 * Такой предел не сравнивают в процентах с другим прогоном.
 */
export const heldIsLowerBound = (summary: {
  readonly search?: Pick<SearchSummary, "last_pass" | "first_fail">
}): boolean =>
  summary.search !== undefined && summary.search.last_pass !== undefined && summary.search.first_fail === undefined

/**
 * Верхняя выдержанная ступень не измерена против SLO: ответов мало, граница рядом или замера нет. «Не сорвалась» —
 * ещё не «выдержала» (#780). Без SLO судить нечего: false.
 */
export function topStageUnjudged<S extends SharedStageSummary>(summary: HeldInput<S>, conditions: Conditions): boolean {
  const { rows } = stageVerdicts(summary, conditions)
  const top = analyzeStaircase(summary, conditions).held ?? rows.at(-1)?.stage
  const row = rows.find((candidate) => candidate.stage === top)
  return (
    row !== undefined && row.conditions.length > 0 && ["too_few", "inconclusive", "unmeasured"].includes(row.outcome)
  )
}
