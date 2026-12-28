// Вердикт ступени: четыре исхода (design.md own-generator, «Вердикт ступени», «Самоконтроль генератора»).
// Те же правила даёт generator/engine/internal/verdict (Go): меняя одно, меняйте другое. Равенство держит корпус
// generator/engine/testdata/golden/stage-verdicts.json (cli/test/stage-verdict-corpus.test.ts).

export type {
  SoakQuarter as SharedSoakQuarter,
  StageSummary as SharedStageSummary,
  StepCacheHits as SharedStepCacheHits,
  StepFailures as SharedStepFailures,
  StreamSummary as SharedStreamSummary,
  Summary as SharedSummary,
  WebsocketSummary as SharedWebsocketSummary,
} from "./summary"
export type { StopCondition as SharedStopCondition, StopConditions as SharedStopConditions } from "../load-plan"
import {
  type SloBound,
  type SloMetric,
  type StopCondition as SharedStopCondition,
  boundOf,
  checkLimitName,
  checkLimits,
  isGroupMetric,
  metricLimits,
  narrowed,
  onAllRequests,
  percentileName,
} from "../load-plan"
import { type Histogram, histogramCountAtMost, histogramQuantile, histogramTotal } from "./histogram"
import { judgeScopes, limitNeeds, limitTitle, limitValueText, limitUnit, scopeLimits, unevenStage } from "./limits"
import type { ScopeJudge, ScopeLimit } from "./limits"
import {
  type NotDelivered,
  type TimelineLike,
  invalidSecondsIn,
  onlyLateStarts,
  stageNotDelivered,
  unsentSlotViolations,
} from "./self-check"
import { type ShareOutcome, judgeShare, minSample } from "./share-test"
import { MAX_HEALTHY_FAILED_RATE, stageElapsed, stageHealthy, stageRan, stageStartTimes } from "./stages"
import { judgeTimeShare } from "./time-share"
import type { RoomStage, SearchSummary, StageSummary as SharedStageSummary } from "./summary"

export type StageOutcome = ShareOutcome | "not_delivered"

// Вердикт ступени поиска комнат (openspec/changes/room-search; `verdict.RoomStage` движка, корпус
// generator/engine/testdata/golden/room-stage-verdicts.json): reply_pXX по ответам на ходы после рассадки, где
// неотвеченный ход — плохой; errors по ответам HTTP и сессиям участников; правило комнат. Время и устойчивость ступени
// ведёт движок, здесь — исход по её выборке `judged`.

/** Доля сыгранных комнат, павших после рассадки, которая проваливает ступень (не меньше двух комнат). */
export const ROOMS_FAIL_SHARE = 0.1

/** Сколько павших после рассадки комнат проваливает ступень: max(2, ⌈10 % сыгранных⌉). */
export const roomsFailLimit = (played: number): number => Math.max(2, Math.ceil(ROOMS_FAIL_SHARE * played - 1e-9))

/** Цель поиска комнат: reply_pXX или errors без `workflows` и `operations`. */
export const roomJudged = (condition: SharedStopCondition): boolean =>
  condition.severity !== "warn" &&
  onAllRequests(condition) &&
  (boundOf(condition, "reply") !== undefined || (condition.errorRatio ?? 0) > 0)

/** Доля ошибок, которая проваливает ступень, если условия прогона её не задают; `errorRatio: 1` это выключает. */
export const DEFAULT_ERROR_RATIO = 0.05
export const DEFAULT_ERRORS_LABEL = "errors (default)"

/** Задаёт ли долю ошибок условие на все запросы: иначе действует [[DEFAULT_ERROR_RATIO]]. Предупреждение её не задаёт. */
export const limitsErrors = (conditions: ReadonlyArray<SharedStopCondition> | undefined): boolean =>
  (conditions ?? []).some(
    (c) =>
      onAllRequests(c) &&
      c.severity !== "warn" &&
      ((c.errorRatio ?? 0) > 0 ||
        c.limits?.some(
          ({ metric, stat, op }) => metric === "errors" && stat === "share" && op !== "gt" && op !== "ge",
        )),
  )

/** Провал ступени по `DEFAULT_ERROR_RATIO`: порог грубый, без интервала Уилсона и минимума ответов. */
function defaultErrors(
  failed: number,
  requests: number,
  conditions: ReadonlyArray<SharedStopCondition>,
): ConditionVerdict[] {
  return limitsErrors(conditions) || requests === 0 || failed / requests < DEFAULT_ERROR_RATIO
    ? []
    : [
        {
          label: DEFAULT_ERRORS_LABEL,
          outcome: "fail",
          good: requests - failed,
          n: requests,
          target: 1 - DEFAULT_ERROR_RATIO,
        },
      ]
}

/** Худший исход первым: «не определено» не прячет «мало данных» другого SLO. */
const OUTCOME_ORDER: ReadonlyArray<ShareOutcome> = ["fail", "inconclusive", "unmeasured", "too_few", "pass"]

/** Худший из исходов; none — условий нет. */
const worstOutcome = (conditions: ReadonlyArray<ConditionVerdict>, none: ShareOutcome): ShareOutcome =>
  OUTCOME_ORDER.find((o) => conditions.some((c) => c.outcome === o && counts(c))) ?? none

/** Входит ли исход условия в исход ступени: предупреждение только показывают. */
const counts = (condition: ConditionVerdict): boolean => condition.level !== "warn"
/** Условие нарушено, и это провал. */
export const conditionFails = (condition: ConditionVerdict): boolean =>
  condition.outcome === "fail" && counts(condition)

/** Исход ступени поиска комнат по её выборке: худший из целей и правила комнат. */
export function roomStageVerdict(
  stage: RoomStage,
  conditions: ReadonlyArray<SharedStopCondition>,
): Readonly<{ outcome: ShareOutcome; conditions: ReadonlyArray<ConditionVerdict> }> {
  const out: ConditionVerdict[] = []
  const errorsAt: number[] = []
  let reply = false
  const add = (label: string, good: number, n: number, target: number) =>
    out.push({ label, outcome: judgeShare(good, n, target), good, n, target })
  for (const condition of conditions) {
    if (!roomJudged(condition)) continue
    const bound = boundOf(condition, "reply")
    if (bound !== undefined) {
      const hist = stage.reply_hist
      const good = hist === undefined ? 0 : histogramCountAtMost(hist, bound.maxMs)
      const n = hist === undefined ? 0 : histogramTotal(hist)
      add(condition.label, good, n + stage.unanswered, bound.percentile / 100)
      reply = true
    }
    if ((condition.errorRatio ?? 0) > 0) {
      add(condition.label, stage.requests - stage.failed, stage.requests, 1 - condition.errorRatio!)
      errorsAt.push(out.length - 1)
    }
  }
  // Партия держит сессии всю игру: без минимума выборки errors не мешает пройти по reply_pXX.
  if (reply) for (const i of errorsAt) if (out[i]!.outcome === "too_few") out[i] = { ...out[i]!, outcome: "pass" }
  out.push(...defaultErrors(stage.failed, stage.requests, conditions))
  if (stage.rooms_failed >= roomsFailLimit(stage.rooms_played))
    out.push({
      label: "rooms",
      outcome: "fail",
      good: stage.rooms_played - stage.rooms_failed,
      n: stage.rooms_played,
      target: 1 - ROOMS_FAIL_SHARE,
    })
  return { outcome: worstOutcome(out, "too_few"), conditions: out }
}

/** Минимум ответов ступени без SLO, которые судит вердикт: как у p95 (`MinSample(0.95)` в `verdict.MinAnswers` движка). */
export const NO_SLO_MIN_ANSWERS = 73

/**
 * Сколько ответов нужно ступени, чтобы pass вообще был возможен, и какое SLO столько требует: наибольший minSample по
 * всем SLO без `workflows` и не о группах (у них минимум свой, по проходам) — перцентилю задержки (p95 — 73, p99 — 381) и доле ошибок (errors<1% — 381); без них 73.
 * То же правило — `verdict.MinAnswers` движка (корпус generator/engine/testdata/golden/min-answers.json).
 */
export function stageMinAnswers(conditions: ReadonlyArray<SharedStopCondition> | undefined): {
  readonly answers: number
  readonly by: string
} {
  let best = { answers: 0, by: "" }
  const take = (answers: number, by: string) => {
    if (answers > best.answers) best = { answers, by }
  }
  for (const condition of conditions ?? []) {
    if (condition.workflows !== undefined || condition.severity === "warn" || condition.timeShare !== undefined)
      continue
    for (const bound of condition.bounds) take(minSample(bound.percentile / 100), percentileName(bound))
    const { errorRatio } = condition
    if (errorRatio !== undefined && errorRatio > 0 && errorRatio < 1)
      take(minSample(1 - errorRatio), `errors<${+(errorRatio * 100).toFixed(4)}%`)
    if (condition.limits !== undefined)
      for (const limit of scopeLimits({ ...condition, bounds: [] }))
        if (!isGroupMetric(limit.metric)) take(limitNeeds(limit), limitTitle(limit))
    for (const limit of checkLimits(condition))
      take(minSample(1 - limit.value), `${checkLimitName(limit)}<${+(limit.value * 100).toFixed(4)}%`)
  }
  return best.answers === 0 ? { answers: NO_SLO_MIN_ANSWERS, by: "a stage without an SLO" } : best
}

export type ConditionVerdict = Readonly<{
  label: string
  outcome: ShareOutcome
  good: number
  n: number
  target: number
  /** У пределов `limits` и условий на сценарий, группу и метку: измеренное, сколько замеров нужно и чем нарушено. */
  value?: number
  needed?: number
  why?: string
  /** Виден, но в исход ступени не входит: `severity: warn` и мало ответов у одного из имён `each`. */
  level?: "warn"
}>

/** Исход одной границы со всем, что о ней известно: из него строится `capacitylab.verdict/1`. */
export type JudgedCondition = ConditionVerdict &
  Readonly<{
    /** Имя условия без шага; шаг — в `operation`. */
    name: string
    metric: string | "checks"
    /** Имя проверки у предела на одну из них. */
    check?: string
    /** Перцентиль границы; у доли ошибок нет. */
    percentile?: number
    /** Предел: мс, у ошибок — доля. */
    limit: number
    operation?: string
    workflow?: string
    group?: string
    labels?: Readonly<Record<string, string>>
    /** Предел из `limits` или строки сценария: его и пишут словами. */
    own?: ScopeLimit
    /** Неуспешные итерации, которых в замере нет. */
    leftOut?: number
    /** Условие с `each`: его строки — одна проверка на многих операциях. */
    each?: true
    /** Условие с `during`: `good` и `n` — отрезки времени, а не ответы. */
    during?: true
    /** Id ступени, если условия собраны с нескольких. */
    stage?: string
    /** Измеренное значение в единице предела; замеров нет — нет и поля. */
    value?: number
  }>

export type StageVerdict<S extends SharedStageSummary = SharedStageSummary> = Readonly<{
  stage: S
  elapsed: number
  outcome: StageOutcome
  /** Проверенные SLO; пусто — у прогона нет условий, исход по прежнему правилу (`stageHealthy`). */
  conditions: ReadonlyArray<ConditionVerdict>
  /** Те же исходы с метрикой, пределом и измеренным значением, строка в строку. */
  judged: ReadonlyArray<JudgedCondition>
  notDelivered?: NotDelivered
  /** Ступень нужной длины дошла до `hold.max` с pass, но без стабильности: исход — «не определено». */
  unstable?: true
  /**
   * Сводка переведена из прежнего формата (корзины в 21%): счёт ответов до порога приблизительный.
   * В D1 ещё 172 coarse-сводки на 2026-12-15; ветка нужна до решения о старой истории (#517).
   */
  coarse: boolean
}>

const percentileOf = (stage: SharedStageSummary, percentile: number): number | undefined =>
  percentile === 50
    ? stage.latency_ms.med
    : percentile === 95
      ? stage.latency_ms.p95
      : percentile === 99
        ? stage.latency_ms.p99
        : undefined

type Step = NonNullable<SharedStageSummary["steps"]>[number]
/** Ступень целиком или один её шаг: где лежат замеры метрик. */
type Measured = Pick<Step, "latency_hist" | "intended_hist" | "stream" | "websocket" | "voice">
/** Замеры метрики: гистограмма и число неответов — они вне любого порога. */
type Samples = Readonly<{ hist: Histogram | undefined; missed: number }>

/** Ни гистограммы, ни счётчика неответов — замеров нет (undefined). */
const samples = (hist: Histogram | undefined, missed: number | undefined): Samples | undefined =>
  hist === undefined && missed === undefined ? undefined : { hist, missed: missed ?? 0 }

/**
 * Откуда метрика SLO берёт замеры — одно место на все проверки (та же таблица — `metrics` в
 * generator/engine/internal/verdict). `unsentSlot` — тики без слота считаются её нарушениями; `lateness` — опоздание
 * генератора могло увеличить замер (ответы WebSocket отсчитываются от своей отправки).
 */
const METRICS: Readonly<
  Record<SloMetric, Readonly<{ of: (part: Measured) => Samples | undefined; unsentSlot: boolean; lateness: boolean }>>
> = {
  // Intended внутри ступени пишется только у первого шага workflow (design.md, «Сводка summary/2»).
  latency: {
    of: (part) => samples(part.intended_hist ?? part.latency_hist, undefined),
    unsentSlot: true,
    lateness: true,
  },
  first_event: {
    of: ({ stream }) => samples(stream?.first_event_hist, stream?.no_first_event),
    unsentSlot: true,
    lateness: true,
  },
  // Поток без текста или вызова инструмента — не нарушение: их в ответе могло и не быть.
  first_text: {
    of: ({ stream }) => samples(stream?.first_text_hist, stream?.no_first_text === undefined ? undefined : 0),
    unsentSlot: false,
    lateness: true,
  },
  first_tool: {
    of: ({ stream }) => samples(stream?.first_tool_hist, stream?.no_first_tool === undefined ? undefined : 0),
    unsentSlot: false,
    lateness: true,
  },
  tpot: { of: ({ stream }) => samples(stream?.tpot_hist, stream?.no_tpot), unsentSlot: false, lateness: true },
  // Ответы на команды двухканального потока или на сообщения WebSocket.
  reply: {
    of: ({ stream, websocket }) =>
      samples(stream?.reply_hist, stream?.reply_unanswered) ??
      samples(websocket?.reply_hist, websocket?.answer_unanswered || undefined),
    unsentSlot: false,
    lateness: false,
  },
  turn: {
    of: ({ voice }) => (voice === undefined ? undefined : samples(voice.turn_hist, voice.no_audio + voice.timeout)),
    unsentSlot: false,
    lateness: true,
  },
}

/**
 * Исходы SLO одной ступени: у каждой границы условия — свой, по всем запросам или по шагам `operations`. Граница, для
 * которой в сводке нет ни одного замера, — `unmeasured`. Сценарии, группы, метки и `limits` судит [[judgeScopes]].
 */
function judgeConditions(
  stage: SharedStageSummary,
  conditions: ReadonlyArray<SharedStopCondition>,
  how: ScopeJudge,
): JudgedCondition[] {
  const slot = stage.unsent_slot ?? 0
  const out: JudgedCondition[] = []
  for (const condition of conditions) {
    const { label, operations, each } = condition
    if (condition.timeShare !== undefined) {
      if (how.ramp) continue
      out.push({
        ...judgeTimeShare(stage, condition, condition.timeShare),
        label,
        name: label,
        during: true,
        ...(condition.group === undefined ? {} : { group: condition.group }),
        ...(condition.labels === undefined ? {} : { labels: condition.labels }),
        ...(condition.severity === "warn" ? { level: "warn" as const } : {}),
      })
      continue
    }
    const first = out.length
    const steps =
      operations === undefined ? undefined : (stage.steps ?? []).filter((step) => operations.includes(step.operation))
    const push = (row: Omit<JudgedCondition, "label" | "name">) =>
      out.push({
        label: placed(label, row),
        name: label,
        ...(each === undefined ? {} : { each: true as const }),
        ...(condition.group === undefined ? {} : { group: condition.group }),
        ...(condition.labels === undefined ? {} : { labels: condition.labels }),
        ...row,
      })
    for (const { metric, percentile, maxMs } of narrowed(condition) ? [] : condition.bounds) {
      const row = METRICS[metric]
      const target = percentile / 100
      const common = { metric, percentile, limit: maxMs, target }
      const unmeasured = (at: { operation?: string }) =>
        push({ ...common, ...at, outcome: "unmeasured", good: 0, n: 0 })
      const judged = out.length
      /** true — замеры есть и рассужены. */
      const judge = (
        at: { operation?: string },
        part: Measured,
        scope: Parameters<typeof unsentSlotViolations>[1],
      ): boolean => {
        const found = row.of(part)
        if (found === undefined) return false
        const { hist, missed } = found
        const slots = row.unsentSlot ? unsentSlotViolations(slot, scope) : 0
        const good = hist === undefined ? 0 : histogramCountAtMost(hist, maxMs)
        const n = (hist === undefined ? 0 : histogramTotal(hist)) + missed + slots
        const value = hist === undefined ? undefined : histogramQuantile(hist, target)
        push({
          ...common,
          ...at,
          ...(value === undefined ? {} : { value }),
          outcome: judgeShare(good, n, target),
          good,
          n,
        })
        return true
      }
      if (steps === undefined) {
        if (!judge({}, stage, "all_requests") && metric === "latency") {
          // Сводка прежнего движка без гистограммы ступени: только перцентиль, без интервала. Ноль — ответов не замерено.
          const value = percentileOf(stage, percentile)
          const n = stage.requests
          if (value !== undefined && value > 0 && n > 0) {
            const outcome: ShareOutcome = n < minSample(target) ? "too_few" : value <= maxMs ? "pass" : "fail"
            push({ ...common, value, outcome, good: value <= maxMs ? n : 0, n })
          }
        }
      } else {
        // Шаги судятся по одному: шаг слал запросы, а замера границы у него нет — он unmeasured сам, и хорошие
        // ответы соседнего шага этого не прячут.
        for (const step of steps) {
          const at = { operation: step.operation }
          if (!judge(at, step, { stepIndex: step.intended_hist !== undefined ? 0 : 1 }) && step.requests > 0)
            unmeasured(at)
        }
      }
      if (out.length === judged) unmeasured({})
    }
    if (condition.errorRatio !== undefined && !narrowed(condition)) {
      const common = { metric: "errors" as const, limit: condition.errorRatio, target: 1 - condition.errorRatio }
      const add = (at: { operation?: string }, failed: number, requests: number) =>
        push({
          ...common,
          ...at,
          ...(requests === 0 ? {} : { value: failed / requests }),
          // `errorRatio: 1` — ошибки не судить: порог 0 проходит всегда.
          outcome: common.target <= 0 ? "pass" : judgeShare(requests - failed, requests, common.target),
          good: requests - failed,
          n: requests,
        })
      if (steps === undefined) add({}, Math.round(stage.failed_rate * stage.requests), stage.requests)
      else if (steps.length === 0) push({ ...common, outcome: "unmeasured", good: 0, n: 0 })
      else for (const step of steps) add({ operation: step.operation }, step.failed, step.requests)
    }
    for (const { limit, ...row } of judgeScopes(stage, condition, how))
      push(
        limit === undefined
          ? { ...row, metric: "errors", limit: condition.errorRatio! }
          : { ...row, metric: limit.metric, limit: limit.value, own: limit },
      )
    // Доля проваленных среди выполненных проверок; операция без выполненных строки не имеет.
    for (const { check, value: limit } of narrowed(condition) ? [] : checkLimits(condition)) {
      const common = {
        metric: "checks" as const,
        ...(check === undefined ? {} : { check }),
        limit,
        target: 1 - limit,
      }
      const rows = (stage.judged_checks ?? []).filter(
        ({ name, operation, passed, failed }) =>
          name === check &&
          passed + failed > 0 &&
          (operations === undefined
            ? operation === undefined
            : operation !== undefined && operations.includes(operation)),
      )
      if (rows.length === 0) push({ ...common, outcome: "unmeasured", good: 0, n: 0 })
      for (const { operation, passed, failed } of rows)
        push({
          ...common,
          ...(operation === undefined ? {} : { operation }),
          value: failed / (passed + failed),
          outcome: judgeShare(passed, passed + failed, common.target),
          good: passed,
          n: passed + failed,
        })
    }
    // Редкая операция среди рассуженных ступень не проваливает.
    const own = out.slice(first)
    const judgedAny = own.some((row) => row.outcome !== "too_few")
    own.forEach((row, index) => {
      if (condition.severity === "warn" || (each !== undefined && judgedAny && row.outcome === "too_few"))
        out[first + index] = { ...row, level: "warn" }
    })
  }
  return out
}

const placed = (name: string, { workflow, operation }: Pick<JudgedCondition, "workflow" | "operation">): string => {
  const place = [workflow, operation].filter((part) => part !== undefined).join(" ")
  return place === "" ? name : `${name} (${place})`
}

const plain = (row: JudgedCondition): ConditionVerdict => ({
  ...plainRow(row),
  ...(row.own === undefined || row.value === undefined ? {} : { value: row.value }),
  ...(row.needed === undefined ? {} : { needed: row.needed }),
  ...(row.why === undefined ? {} : { why: row.why }),
})
const plainRow = ({ label, outcome, good, n, target, level }: JudgedCondition): ConditionVerdict => ({
  label,
  outcome,
  good,
  n,
  target,
  ...(level === undefined ? {} : { level }),
})

/**
 * SLO задержки или первого события проваливается и с порогом, поднятым на опоздание генератора: столько генератор
 * мог добавить к каждому ответу, а задержка выше и этого. Тот же счёт — targetBound в generator/engine/internal/verdict.
 */
function targetBound(
  stage: SharedStageSummary,
  conditions: ReadonlyArray<SharedStopCondition>,
  lateness: number,
  elapsed: number,
): boolean {
  // Доля времени негодные секунды уже выбросила.
  const pooled = conditions.filter(({ timeShare }) => timeShare === undefined)
  const raised = pooled.map(({ errorRatio: _errors, limits, ...condition }) => ({
    ...condition,
    // Проваленные проверки, как и ошибки, не доказывают, что цель медленная.
    limits: metricLimits(limits === undefined ? {} : { limits }),
    // Строки сценария сверяются с границами по месту, порог им поднимает `raise`.
    bounds: narrowed(condition)
      ? condition.bounds
      : condition.bounds
          .filter((bound) => METRICS[bound.metric].lateness)
          .map((bound) => ({ ...bound, maxMs: bound.maxMs + lateness })),
  }))
  // Решают только измеренные ответы: тики без слота (unsent_slot) мог не отправить и опоздавший генератор.
  const { unsent_slot: _slot, ...measured } = stage
  return judgeConditions(measured, raised, { elapsed, raise: lateness, slot: false, late: true }).some(conditionFails)
}

/**
 * Вердикт ступени. Сначала самоконтроль генератора («не довёз»), затем каждый SLO по интервалу Уилсона на счётчиках
 * гистограммы; SLO без замеров — `unmeasured`. Без условий SLO — прежнее правило: держит ступень — pass, нет — fail.
 */
export function stageVerdict<S extends SharedStageSummary>(
  stage: S,
  options: Readonly<{
    elapsed?: number
    invalidSeconds?: number
    conditions?: ReadonlyArray<SharedStopCondition>
    coarse?: boolean
  }> = {},
): StageVerdict<S> {
  const elapsed = options.elapsed ?? stage.duration_s
  const coarse = options.coarse ?? false
  const how = { elapsed, ramp: unevenStage(stage) }
  const notDelivered = stageNotDelivered(stage, elapsed, options.invalidSeconds ?? 0)
  if (notDelivered !== undefined) {
    // Цель — узкое место: задержка выше порога больше, чем опоздал сам генератор (`lateness_ms`), — fail по SLO.
    if (
      stage.lateness_ms !== undefined &&
      onlyLateStarts(stage) &&
      targetBound(stage, options.conditions ?? [], stage.lateness_ms, elapsed)
    ) {
      const judged = judgeConditions(stage, options.conditions ?? [], how)
      return { stage, elapsed, outcome: "fail", conditions: judged.map(plain), judged, notDelivered, coarse }
    }
    return { stage, elapsed, outcome: "not_delivered", conditions: [], judged: [], notDelivered, coarse }
  }
  const judged = judgeConditions(stage, options.conditions ?? [], how)
  const conditions =
    judged.length === 0
      ? []
      : [
          ...judged.map(plain),
          ...defaultErrors(Math.round(stage.failed_rate * stage.requests), stage.requests, options.conditions ?? []),
        ]
  const worst: ShareOutcome =
    judged.length === 0 ? (stageHealthy(stage, elapsed) ? "pass" : "fail") : worstOutcome(conditions, "pass")
  // Замеров нет, потому что запросы падают (сессии не открылись): это провал цели, а не «SLO не измерен».
  const outcome = worst === "unmeasured" && stage.failed_rate >= MAX_HEALTHY_FAILED_RATE ? "fail" : worst
  return { stage, elapsed, outcome, conditions, judged, coarse }
}

export type StageVerdicts<S extends SharedStageSummary = SharedStageSummary> = Readonly<{
  /** Ступени, которые шли (не меньше секунды), по порядку. */
  rows: ReadonlyArray<StageVerdict<S>>
  /** Самая высокая pass-ступень ниже первой fail; «не определено», «мало данных», «нет замеров» и «не довёз» границу не двигают. */
  lastPass?: StageVerdict<S>
  firstFail?: StageVerdict<S>
}>

/** Вердикты всех ступеней сводки, `lastPass` и `firstFail`. */
export function stageVerdicts<S extends SharedStageSummary>(
  summary: Readonly<{
    stages?: ReadonlyArray<S>
    duration_s: number
    precision?: "exact" | "coarse"
    timeline?: TimelineLike
    generator?: unknown
    search?: Pick<SearchSummary, "decisions">
  }>,
  conditions?: ReadonlyArray<SharedStopCondition>,
): StageVerdicts<S> {
  const stages = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  // Между ступенями поиска бывают паузы: начало ступени — из решений движка, а не суммой длительностей.
  const searchStarts = new Map((summary.search?.decisions ?? []).map((decision) => [decision.stage, decision.start_s]))
  const rows: StageVerdict<S>[] = []
  const starts = stageStartTimes(stages)
  stages.forEach((stage, index) => {
    const seconds = elapsed[index]!
    // Исключённую ступень (разогрев) не судят.
    if (stageRan(seconds) && stage.measure !== false) {
      const row = stageVerdict(stage, {
        elapsed: seconds,
        invalidSeconds: invalidSecondsIn(summary, searchStarts.get(stage.id) ?? starts[index]!, seconds),
        ...(conditions === undefined ? {} : { conditions }),
        coarse: summary.precision === "coarse",
      })
      // Задержка могла ещё ползти вверх под порогом: pass без стабильности засчитывается «не определено».
      rows.push(
        row.outcome === "pass" && stage.adaptive_hold?.end === "unstable"
          ? { ...row, outcome: "inconclusive", unstable: true }
          : row,
      )
    }
  })
  const failAt = rows.findIndex((row) => row.outcome === "fail")
  const firstFail = failAt === -1 ? undefined : rows[failAt]
  let lastPass: StageVerdict<S> | undefined
  for (const row of failAt === -1 ? rows : rows.slice(0, failAt)) {
    const { start_rps: from, target_rps: to } = row.stage
    // Подъём прошёл, а полка на той же частоте сорвалась: частоту он не доказал.
    if (firstFail !== undefined && from < to && to >= firstFail.stage.target_rps) continue
    if (row.outcome === "pass" && (lastPass === undefined || to >= lastPass.stage.target_rps)) lastPass = row
  }
  return { rows, ...(lastPass === undefined ? {} : { lastPass }), ...(firstFail === undefined ? {} : { firstFail }) }
}

const STAGE_ORDER: ReadonlyArray<StageOutcome> = ["not_delivered", ...OUTCOME_ORDER]

/**
 * Последняя ступень каждого сценария, худшая — первой мерой. Условие, которому здесь мерить нечего, а у соседнего
 * сценария измеренное, — не об этой ступени. То же — `run_verdict` движка.
 */
export function worstOfWorkflows<S extends SharedStageSummary>(
  rows: ReadonlyArray<StageVerdict<S>>,
): StageVerdict<S> | undefined {
  const last = [...new Map(rows.map((row) => [row.stage.workflow, row])).values()]
  if (last.length < 2) return last[0]
  const measured = last.flatMap(({ conditions }) => conditions.filter((c) => c.outcome !== "unmeasured"))
  // У измеренного шага имя условия стоит с местом: `p95 (checkout)`.
  const isElsewhere = (label: string) => measured.some((c) => c.label === label || c.label.startsWith(`${label} (`))
  const judged = last.map((row): StageVerdict<S> => {
    const own = <C extends ConditionVerdict>(list: ReadonlyArray<C>) =>
      list.filter((c) => c.outcome !== "unmeasured" || row.stage.requests === 0 || !isElsewhere(c.label))
    const conditions = own(row.conditions)
    const kept = { ...row, conditions, judged: own(row.judged).map((c) => ({ ...c, stage: row.stage.id })) }
    if (conditions.length === row.conditions.length) return kept
    const worst = worstOutcome(conditions, "pass")
    return {
      ...kept,
      outcome: worst === "unmeasured" && row.stage.failed_rate >= MAX_HEALTHY_FAILED_RATE ? "fail" : worst,
    }
  })
  const base = STAGE_ORDER.flatMap((outcome) => judged.filter((row) => row.outcome === outcome))[0]!
  return {
    ...base,
    conditions: judged.flatMap((row) => row.conditions),
    judged: judged.flatMap((row) => row.judged),
  }
}

/** Какие SLO ступень провалила: «checkout p95 < 800 ms: 90 of 100 within the bound, target 95.00%». */
export const breachedOf = (verdict: Pick<StageVerdict, "conditions">): ReadonlyArray<string> =>
  verdict.conditions
    .filter(conditionFails)
    .slice(0, 8)
    .map((c) =>
      c.label === DEFAULT_ERRORS_LABEL
        ? defaultErrorsText(c)
        : c.why !== undefined
          ? `${c.label}: ${c.why}`
          : `${c.label}: ${c.good} of ${c.n} within the bound, target ${(c.target * 100).toFixed(2)}%`,
    )

/** Порог по умолчанию среди исходов ступени, словами; нет — автор задал свой или ошибок мало. */
export const defaultErrorsOf = (conditions: ReadonlyArray<ConditionVerdict>): string | undefined => {
  const found = conditions.find((c) => c.label === DEFAULT_ERRORS_LABEL)
  return found === undefined ? undefined : defaultErrorsText(found)
}

/** «errors 30.0% >= 5% (default; set slo.errorRatio)». */
export const defaultErrorsText = (c: Pick<ConditionVerdict, "good" | "n">): string =>
  `errors ${((1 - c.good / c.n) * 100).toFixed(1)}% >= ${DEFAULT_ERROR_RATIO * 100}% (default; set slo.errorRatio)`

/** Как закрылась ступень нужной длины, для отчёта и CLI: «closed at 21 s of 60: stable pass»; пусто — не она. */
export function adaptiveHoldNote(stage: SharedStageSummary): string {
  const hold = stage.adaptive_hold
  if (hold === undefined) return ""
  const at = `${Math.round(stage.duration_s)} s of ${Math.round(hold.max_s)}`
  switch (hold.end) {
    case "pass":
      return `closed at ${at}: stable pass`
    case "fail":
      return `closed at ${at}: fail`
    case "not_delivered":
      return `closed at ${at}: generator did not deliver`
    case "unstable":
      return hold.unstable_reason === "queue_runaway"
        ? `ran ${at}: unstable (queue ran away)`
        : hold.unstable_reason === "live_thrashing"
          ? `ran ${at}: unstable (live thrashing)`
          : `ran ${at}: unstable, latency may still be creeping up`
    case "hold_max":
      return `ran ${at}: not decided earlier`
    case "stopped":
      return `stopped at ${at}`
  }
}

/** Сколько операций условия `each` перечислять словами: худшие по отношению «значение / предел». */
const EACH_SHOWN = 10

const eachItem = (row: JudgedCondition): string => {
  const { operation, workflow, own, metric, percentile, value, n } = row
  const measured =
    value === undefined
      ? ""
      : own !== undefined
        ? ` ${limitTitle(own)} ${limitValueText(value, limitUnit(own))}`
        : metric === "errors"
          ? ` errors ${+(value * 100).toFixed(2)}%`
          : metric === "checks"
            ? ` ${checkLimitName(row)} ${+(value * 100).toFixed(2)}%`
            : ` ${percentileName({ metric: metric as SloMetric, percentile: percentile as SloBound["percentile"] })} ${Math.round(value)} ms`
  return `${[workflow, operation].filter((part) => part !== undefined).join(" ")}${measured} (n ${n})`
}

/** Условие `each` одной строкой: «2 of 14 operations: checkout p95 912 ms (n 9800), …; too few answers: refund (n 31)». */
export function eachText(rows: ReadonlyArray<JudgedCondition>): string {
  const over = (row: JudgedCondition) => (row.value ?? 0) / row.limit
  const failed = rows.filter((row) => row.outcome === "fail").sort((a, b) => over(b) - over(a))
  const named = (title: string, list: ReadonlyArray<JudgedCondition>) => {
    const more = list.length > EACH_SHOWN ? ` and ${list.length - EACH_SHOWN} more` : ""
    return list.length === 0 ? [] : [`${title}: ${list.slice(0, EACH_SHOWN).map(eachItem).join(", ")}${more}`]
  }
  const operations = (list: ReadonlyArray<JudgedCondition>) => new Set(list.map((row) => placed("", row))).size
  return [
    ...named(`${operations(failed)} of ${operations(rows)} operations`, failed),
    ...named(
      "near the limit",
      rows.filter((row) => row.outcome === "inconclusive"),
    ),
    ...named(
      "no data",
      rows.filter((row) => row.outcome === "unmeasured"),
    ),
    ...named(
      "too few answers",
      rows.filter((row) => row.outcome === "too_few"),
    ),
  ].join("; ")
}
