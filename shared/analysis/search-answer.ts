// Поиск максимума (`--search`): хватает ли ступени ответов и что поиск говорит человеку.

import { boundOf } from "../load-plan"
import {
  ADAPTIVE_HOLD_SHORTEST_SECONDS,
  ADAPTIVE_HOLD_TRANSITION_SECONDS,
  type StopCondition as SharedStopCondition,
} from "../load-plan"
import { histogramQuantile } from "./histogram"
import type { LiveStage } from "./progress"
import type { RoomStage, SearchSummary, StageSummary as SharedStageSummary } from "./summary"
import { overloadText } from "./self-check"
import { type StageOutcome, stageMinAnswers } from "./verdict"

/** Уровень решения поиска: частота (it/s) или, у поиска комнат, комнат в игре. */
export const decisionLevel = (decision: { readonly rps?: number; readonly level?: number }): number =>
  decision.rps ?? decision.level ?? 0

/** Ступень поиска стабильной не станет меньше чем за три окна по 50 ответов (`holdWindows × holdWindowN` движка). */
export const SEARCH_STABLE_ANSWERS = 150

/** Чего не хватает ступени поиска: нужно ответов, какое правило их требует, сколько получится и что исправит. */
export type SearchStageShortfall = {
  readonly need: number
  readonly by: string
  readonly got: number
  readonly judgedSeconds: number
  readonly fromNeeded: number
  readonly holdNeeded: number
  readonly streamTimeoutSeconds?: number
}

/**
 * Ступень поиска при `rps` и hold.max слишком коротка для вердикта: после перехода в 5 s она наберёт меньше ответов,
 * чем нужно SLO (`stageMinAnswers`: и перцентиль, и доля ошибок) и трём окнам стабильности по 50. Считается по
 * итерациям (у итерации хотя бы один запрос) — консервативно. undefined — хватает. Общий счёт `check`, `POST /runs`
 * и объяснения `too_few` поиска.
 */
export function searchStageShortfall(
  stage: { readonly rps: number; readonly holdMinSeconds: number; readonly holdMaxSeconds: number },
  conditions: ReadonlyArray<SharedStopCondition> | undefined,
  streamTimeoutSeconds?: number,
): SearchStageShortfall | undefined {
  const slo = stageMinAnswers(conditions)
  const { need, by } =
    slo.answers >= SEARCH_STABLE_ANSWERS
      ? { need: slo.answers, by: slo.by }
      : { need: SEARCH_STABLE_ANSWERS, by: "three stability windows of 50" }
  const tpotCondition = (conditions ?? []).some((condition) => boundOf(condition, "tpot") !== undefined)
  const streamT = tpotCondition ? Math.max(0, streamTimeoutSeconds ?? 300) : 0
  const judgedSeconds = stage.holdMaxSeconds - ADAPTIVE_HOLD_TRANSITION_SECONDS - streamT
  const got = stage.rps * Math.max(0, judgedSeconds)
  if (got >= need) return undefined
  const exact = need / Math.max(1, judgedSeconds)
  // Круглое число для человека: от 10 it/s — целое, ниже — тысячные (вверх).
  const fromNeeded = exact >= 10 ? Math.ceil(exact) : Math.ceil(exact * 1000 - 1e-9) / 1000
  const holdNeeded = Math.max(
    Math.ceil(need / stage.rps) + ADAPTIVE_HOLD_TRANSITION_SECONDS + streamT,
    stage.holdMinSeconds,
    ADAPTIVE_HOLD_SHORTEST_SECONDS,
  )
  return {
    need,
    by,
    got,
    judgedSeconds,
    fromNeeded,
    holdNeeded,
    ...(streamT > 0 ? { streamTimeoutSeconds: streamT } : {}),
  }
}

/** Отказ первой ступени поиска, которая не успеет набрать ответов на вердикт: называет нужный `from` и hold.max. */
export function searchFromRefusalText(
  search: { readonly fromRps: number; readonly holdMinSeconds: number; readonly holdMaxSeconds: number },
  conditions: ReadonlyArray<SharedStopCondition> | undefined,
  streamTimeoutSeconds?: number,
): string | undefined {
  const short = searchStageShortfall(
    { rps: search.fromRps, holdMinSeconds: search.holdMinSeconds, holdMaxSeconds: search.holdMaxSeconds },
    conditions,
    streamTimeoutSeconds,
  )
  if (short === undefined) return undefined
  const streamNote = short.streamTimeoutSeconds === undefined ? "" : ` − ${short.streamTimeoutSeconds} s stream timeout`
  if (short.judgedSeconds <= 0) {
    return `${short.by} needs at least ${short.need} answers per stage, but hold.max ${search.holdMaxSeconds} s leaves no time after the 5 s transition${streamNote} (stream timeout T): raise hold.max above ${5 + (short.streamTimeoutSeconds ?? 0)} s`
  }
  return `${short.by} needs at least ${short.need} answers per stage, but the first stage at ${search.fromRps} it/s gets about ${Math.floor(short.got)} in its ${short.judgedSeconds} s after the transition (hold.max ${search.holdMaxSeconds} s − 5 s${streamNote}): raise from to at least ${short.fromNeeded} it/s or hold.max to at least ${short.holdNeeded}s`
}

const SEARCH_OUTCOME_EN: Readonly<Record<SearchSummary["decisions"][number]["outcome"], string>> = {
  pass: "pass",
  fail: "fail",
  inconclusive: "inconclusive (counted as a fail)",
  too_few: "too few answers",
  not_delivered: "generator did not deliver",
  target_stop: "target stopped answering (counted as a fail)",
  stopped: "stopped",
}

const rps = (value: number | undefined): string => (value === undefined ? "" : `${+value.toFixed(3)} it/s`)

/** Единица поиска: частота или комнаты в игре, названные как в сценарии (`unit_names`, иначе room/rooms). */
export type SearchUnit = {
  readonly unit?: "rooms"
  readonly unit_names?: { readonly one: string; readonly many: string }
}

/** Диапазон поиска: «10..2000 it/s» или «2..16 games in play at once». */
export const searchRangeText = (search: Pick<SearchSummary, "from" | "to"> & SearchUnit): string =>
  search.unit === "rooms"
    ? `${search.from}..${search.to} ${search.unit_names?.many ?? "rooms"} in play at once`
    : `${search.from}..${search.to} it/s`

/** Комнат `n` словами сценария: «1 game», «6 games». */
export const roomsText = (n: number, names: SearchUnit["unit_names"]): string =>
  `${n} ${n === 1 ? (names?.one ?? "room") : (names?.many ?? "rooms")}`

/** Уровень ступени поиска: «40 it/s» или «6 games». */
export const searchLevelText = (search: SearchUnit, value: number | undefined): string =>
  value === undefined ? "" : search.unit === "rooms" ? roomsText(value, search.unit_names) : rps(value)

/**
 * Ответ поиска комнат одной строкой (room-search): «holds 6 games at once, fails at 7»; уровни — комнаты в игре, у
 * ступени нет частоты, поэтому и причины `too_few` и `not_delivered` свои.
 */
function roomSearchAnswer(search: SearchSummary): string {
  const at = (n: number) => roomsText(n, search.unit_names)
  const many = search.unit_names?.many ?? "rooms"
  const zone =
    search.last_pass !== undefined && search.first_fail !== undefined
      ? `holds ${at(search.last_pass)} at once, fails at ${search.first_fail}`
      : ""
  const held = zone || (search.last_pass !== undefined ? `holds ${at(search.last_pass)} at once` : "no stage passed")
  switch (search.end) {
    case "precision":
      return `${zone}.`
    case "inconclusive_zone":
      return `${zone}: two inconclusive stages next to each other, so the limit is about there; a longer hold.max decides more precisely.`
    case "holds_to":
      return `holds at least ${at(search.to)} at once: no stage failed up to the top of the range; raise it for the limit (--search ${search.to}..${search.to * 2}).`
    case "below_from":
      return search.decisions[0]?.outcome === "inconclusive"
        ? `not shown to hold even ${at(search.from)} at once: the first stage was inconclusive by hold.max (counted as a fail); a longer hold.max decides it, or lower from.`
        : `does not hold even ${at(search.from)} at once: the first stage failed (its replies, errors or ${many} that fell apart, or the ${many} were not seated within 3 minutes); check the errors by step, or lower from.`
    case "not_delivered":
      return `${held}; above that the generator could not keep the ${many} going, so the search stopped (not the target's limit).`
    case "too_few":
      return `${held}; a stage got too few replies to moves by hold.max to judge the SLO (the ${many} barely made moves after seating, or the target barely answered), so the search stopped.`
    case "target_stop":
      return `${held}; the target stopped answering ${search.decisions.length > 1 ? "on two stages in a row" : "on the first stage"}, so the run stopped.`
    case "stopped":
      return `${held}; the run was stopped before the search ended.`
  }
}

/**
 * Ступень, на которой поиск кончился `too_few`, и была ли она короче выборки SLO при своей частоте: `short` — частота ×
 * (hold.max − 5 s) меньше нужного SLO (и доле ошибок) и трём окнам, то есть ответов не хватило бы и от цели, ответившей
 * на всё. `short` нет при известных ступени и SLO — частота давала достаточно, значит цель почти не отвечала; `known`
 * false — сводка без ступени или без SLO, причину не назвать.
 */
export function searchTooFewCause(
  search: Pick<SearchSummary, "decisions">,
  stages: ReadonlyArray<Pick<SharedStageSummary, "id" | "adaptive_hold">> | undefined,
  conditions: ReadonlyArray<SharedStopCondition> | undefined,
):
  | {
      readonly stage: string
      readonly rps: number
      readonly known: boolean
      readonly short?: SearchStageShortfall
      readonly holdMinSeconds?: number
      readonly holdMaxSeconds?: number
    }
  | undefined {
  const decision = search.decisions.findLast((d) => d.outcome === "too_few")
  if (decision === undefined) return undefined
  const hold = stages?.find((stage) => stage.id === decision.stage)?.adaptive_hold
  const rate = decisionLevel(decision)
  if (hold === undefined || conditions === undefined) return { stage: decision.stage, rps: rate, known: false }
  const short = searchStageShortfall({ rps: rate, holdMinSeconds: hold.min_s, holdMaxSeconds: hold.max_s }, conditions)
  return {
    stage: decision.stage,
    rps: rate,
    known: true,
    holdMinSeconds: hold.min_s,
    holdMaxSeconds: hold.max_s,
    ...(short === undefined ? {} : { short }),
  }
}

/**
 * `below_from`, где первая ступень не провалилась, а осталась «не определено» к hold.max: `unstable` — SLO она прошла,
 * но p95 окон не лёг в полосу стабильности (шумная цель), иначе интервал SLO задел порог. undefined — первая ступень
 * провалилась (или поиск кончился не так).
 */
export function searchFirstInconclusive(
  search: SearchSummary,
  stages: ReadonlyArray<Pick<SharedStageSummary, "id" | "adaptive_hold">> | undefined,
):
  | { readonly stage: string; readonly rps: number; readonly unstable: boolean; readonly holdMaxSeconds?: number }
  | undefined {
  const first = search.decisions[0]
  if (search.end !== "below_from" || first?.outcome !== "inconclusive") return undefined
  const hold = stages?.find((stage) => stage.id === first.stage)?.adaptive_hold
  return {
    stage: first.stage,
    rps: decisionLevel(first),
    unstable: hold?.end === "unstable",
    ...(hold === undefined ? {} : { holdMaxSeconds: hold.max_s }),
  }
}

/**
 * Ответ поиска ёмкости одной строкой: граница и почему поиск кончился (CLI и отчёт). Ступени и SLO сводки нужны, чтобы
 * назвать причину `too_few`: ступень короче выборки SLO или цель почти не отвечала.
 */
export function searchAnswer(
  search: SearchSummary,
  context: {
    readonly stages?: ReadonlyArray<Pick<SharedStageSummary, "id" | "adaptive_hold" | "causes">>
    readonly conditions?: ReadonlyArray<SharedStopCondition>
  } = {},
): string {
  if (search.unit === "rooms") return roomSearchAnswer(search)
  const zone =
    search.last_pass !== undefined && search.first_fail !== undefined
      ? `holds ${rps(search.last_pass)}, fails at ${rps(search.first_fail)}`
      : ""
  const pct = `${+(search.precision * 100).toFixed(2)}%`
  const held = zone || (search.last_pass !== undefined ? `holds ${rps(search.last_pass)}` : "no stage passed")
  switch (search.end) {
    case "precision":
      return `${zone}: the limit is between them, within ${pct}.`
    case "inconclusive_zone":
      return `${zone}: two inconclusive stages fell within ${pct} of each other, so the limit is about there; a longer hold.max decides more precisely.`
    case "holds_to":
      return `holds at least ${rps(search.to)}: no stage failed up to the top of the range; raise the top of the range for the limit (--search ${+search.to.toFixed(3)}..${+(search.to * 2).toFixed(3)}).`
    case "below_from": {
      const first = searchFirstInconclusive(search, context.stages)
      if (first?.unstable === true)
        return `not shown to hold even ${rps(search.from)}: the first stage passed its SLO, but its p95 kept moving beyond the stability band by hold.max (a noisy target): it stayed inconclusive (counted as a fail for the search), not a failed SLO; a longer hold.max gives it more windows to settle.`
      if (first !== undefined)
        return `not shown to hold even ${rps(search.from)}: the first stage was inconclusive by hold.max (its SLO was too close to call), so it counts as a fail; a longer hold.max decides it, or lower from.`
      return `does not hold even ${rps(search.from)}: the first stage failed; check the errors by step, or lower from.`
    }
    case "not_delivered": {
      const last = search.decisions.at(-1)
      const why = overloadText(context.stages?.find((stage) => stage.id === last?.stage) ?? {})
      const lack = why === "" ? "" : ` (${why})`
      return `${held}; above that the generator could not deliver the rate${lack}, so the search stopped (not the target's limit).`
    }
    case "too_few": {
      const cause = searchTooFewCause(search, context.stages, context.conditions)
      if (cause?.short !== undefined) {
        const { short } = cause
        return `${held}; stage ${cause.stage} at ${rps(cause.rps)} was too short for the SLO's sample: ${short.by} needs at least ${short.need} answers per stage, and ${short.judgedSeconds} s after the transition give about ${Math.floor(short.got)} even if the target answers every request, so the search stopped (not the target's limit): raise from to at least ${short.fromNeeded} it/s or hold.max to at least ${short.holdNeeded}s.`
      }
      if (cause?.known === true)
        return `${held}; stage ${cause.stage} at ${rps(cause.rps)} got too few answers by hold.max although its rate could give enough (the target barely answered), so the search stopped.`
      return `${held}; a stage got too few answers by hold.max to judge the SLO (the stage was too short for the SLO's sample, or the target barely answered), so the search stopped.`
    }
    case "target_stop":
      return `${held}; the target stopped answering ${search.decisions.length > 1 ? "on two stages in a row" : "on the first stage"}, so the run stopped.`
    case "stopped":
      return `${held}; the run was stopped before the search ended.`
  }
}

/** Решения поиска по ступеням: частота, исход, что дальше («s4 80 it/s: fail -> 10 s pause, 60 it/s»). */
export function searchDecisionLines(search: SearchSummary): string[] {
  return search.decisions.map((decision) => searchDecisionLine(decision, search))
}

/** Решение поиска по одной ступени: в сводке и в живом ходе (исход живого хода — строка, неизвестный печатается как есть). */
export function searchDecisionLine(
  decision: Omit<NonNullable<LiveStage["decision"]>, "rps" | "level" | "next_level"> & {
    readonly rps?: number
    readonly level?: number
    readonly next_level?: number
  },
  unit: SearchUnit = {},
): string {
  // Решение поиска комнат несёт level: оно и называет единицу, даже если сводку о ней не спросили.
  const of: SearchUnit = decision.level !== undefined && decision.rps === undefined ? { ...unit, unit: "rooms" } : unit
  const nextValue = decision.next_rps ?? decision.next_level
  const recovery = decision.recovery_timeout === true ? " (recovery timeout)" : ""
  const next =
    nextValue === undefined
      ? "end"
      : `${decision.pause_s !== undefined && decision.pause_s > 0 ? `${Math.round(decision.pause_s)} s pause${recovery}, ` : ""}${searchLevelText(of, nextValue)}`
  const outcome = SEARCH_OUTCOME_EN[decision.outcome as keyof typeof SEARCH_OUTCOME_EN] ?? decision.outcome
  const judged = (decision as { readonly judged?: RoomStage }).judged
  const p95 = judged?.reply_hist === undefined ? undefined : histogramQuantile(judged.reply_hist, 0.95)
  const reply = p95 === undefined ? "" : `, reply p95 ${+p95.toFixed(1)} ms`
  return `${decision.stage} at ${Math.round(decision.start_s)} s, ${searchLevelText(of, decisionLevel(decision))}: ${outcome}${reply} -> ${next}`
}

/**
 * Закрытая ступень живого хода одной строкой (`status --wait`): у ступени поиска — решение, у полки — вердикт и когда
 * закрылась; дальше ответы после перехода, p95 и ошибки. Итог и вердикт отчёта — по сводке.
 */
export function liveStageLine(stage: LiveStage): string {
  const first =
    stage.first_event_p95_ms === undefined ? "" : `, first event p95=${Math.round(stage.first_event_p95_ms)}ms`
  const counts = `${stage.requests} answers, p95 ${+stage.p95_ms.toFixed(1)} ms${first}${stage.failed > 0 ? `, ${stage.failed} failed` : ""}`
  if (stage.decision !== undefined)
    return `${searchDecisionLine(stage.decision, stage.units === undefined ? {} : { unit: "rooms", unit_names: stage.units })} (${counts})`
  const verdict =
    stage.end === "unstable"
      ? "inconclusive (unstable)"
      : stage.verdict === undefined
        ? stage.end
        : (STAGE_OUTCOME_EN[stage.verdict as StageOutcome] ?? stage.verdict)
  return `${stage.id} at ${Math.round(stage.start_s)} s, ${rps(stage.rps)}: ${verdict} after ${Math.round(stage.duration_s)} s (${counts})`
}

/** Короткое название исхода для отчёта, CLI и гейта. */
export const STAGE_OUTCOME_EN: Readonly<Record<StageOutcome, string>> = {
  pass: "pass",
  fail: "fail",
  inconclusive: "inconclusive",
  too_few: "too few answers",
  unmeasured: "SLO not measured",
  not_delivered: "generator did not deliver",
}
