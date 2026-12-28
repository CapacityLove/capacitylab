// `capacitylab.verdict/1`: итог условий и ворот прогона. Единственный источник для JUnit, CSV, извещения, API и кода
// возврата CLI: сначала строится список условий, потом из него — всё остальное.
import { type ApdexTarget, apdexRules } from "./apdex.js"
import { Schema } from "effect"
import { checkLimitName } from "../load-plan"
import { type Ending, EXIT_CODES, type ExitReason, PASSED, runEnding } from "./ending"
import { unsentShare } from "./run-flaw"
import { type LimitUnit, limitUnit, limitValueText } from "./limits"
import { searchFirstInconclusive } from "./search-answer"
import { invalidSecondsIn } from "./self-check"
import { foldShapes } from "./shapes"
import { minSample, type ShareOutcome, wilson } from "./share-test"
import { budgetText, MIN_HEALTHY_DELIVERED, notStartedText } from "./stages"
import type { StageSummary, Summary } from "./summary"
import {
  DEFAULT_ERROR_RATIO,
  DEFAULT_ERRORS_LABEL,
  type JudgedCondition,
  limitsErrors,
  type SharedStopCondition,
  type StageVerdict,
  stageVerdict,
  stageVerdicts,
  worstOfWorkflows,
} from "./verdict"

export const VERDICT_SCHEMA = "capacitylab.verdict/1"
const Outcome = Schema.Literals(["pass", "fail", "inconclusive", "too_few", "not_measured", "not_delivered"])
export type VerdictOutcome = typeof Outcome.Type
/** Исход прогона целиком: то же и `not_run`. */
export const RunOutcome = Schema.Literals([...Outcome.literals, "not_run"])
const Reasons = Schema.Literals(Object.keys(EXIT_CODES) as [ExitReason, ...ExitReason[]])

const VerdictCondition = Schema.Struct({
  name: Schema.String,
  source: Schema.Literals(["stop", "slo", "default"]),
  /** Нет — условие остановило прогон, но у ступени его не судят (условие на сценарий). */
  metric: Schema.optionalKey(Schema.String),
  /** Имя проверки у `metric: checks`; нет — все проверки. */
  check: Schema.optionalKey(Schema.String),
  stat: Schema.optionalKey(Schema.String),
  op: Schema.optionalKey(Schema.Literals(["lt", "le", "gt", "ge", "between"])),
  limit: Schema.optionalKey(Schema.Finite),
  /** Верхний край у `between`; `limit` — нижний. */
  limit_high: Schema.optionalKey(Schema.Finite),
  /** Нет — единица своей метрики. */
  unit: Schema.optionalKey(Schema.Literals(["ms", "ratio", "count", "per_second", "bytes", "bytes_per_second"])),
  scope: Schema.optionalKey(
    Schema.Struct({
      operations: Schema.optionalKey(Schema.Array(Schema.String)),
      workflows: Schema.optionalKey(Schema.Array(Schema.String)),
      group: Schema.optionalKey(Schema.String),
      /** Группы, чьи проходы судили `group_duration` и `group_response`. */
      groups: Schema.optionalKey(Schema.Array(Schema.String)),
      labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
  stage: Schema.String,
  value: Schema.optionalKey(Schema.Finite),
  good: Schema.optionalKey(Schema.Finite),
  n: Schema.optionalKey(Schema.Finite),
  target: Schema.optionalKey(Schema.Finite),
  /** Сколько замеров нужно, чтобы условие могло пройти. */
  needed: Schema.optionalKey(Schema.Finite),
  interval: Schema.optionalKey(Schema.Tuple([Schema.Finite, Schema.Finite])),
  outcome: Outcome,
  level: Schema.Literals(["fail", "warn"]),
  reason: Schema.String,
})
export type VerdictCondition = typeof VerdictCondition.Type

const GateRule = Schema.Struct({
  rule: Schema.String,
  limit: Schema.optionalKey(Schema.Finite),
  value: Schema.optionalKey(Schema.Finite),
  /** У правила `regression`: что сравнили, с чем и обычный разброс показателя (доля эталона). */
  metric: Schema.optionalKey(Schema.String),
  stat: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  baseline: Schema.optionalKey(Schema.Finite),
  noise: Schema.optionalKey(Schema.Finite),
  outcome: Outcome,
  reason: Schema.optionalKey(Schema.String),
})
export type GateRule = typeof GateRule.Type
/** Имя строки ворот для JUnit, таблиц и списков: `regression latency p99 (checkout)`. */
export const gateRuleName = ({ rule, metric, stat, scope }: GateRule): string =>
  [rule, metric, stat, scope === undefined ? undefined : `(${scope})`].filter((part) => part !== undefined).join(" ")

export const VerdictFile = Schema.Struct({
  schema: Schema.Literal(VERDICT_SCHEMA),
  run_id: Schema.optionalKey(Schema.String),
  outcome: RunOutcome,
  exit_code: Schema.Finite,
  reason: Reasons,
  /** Чем кончился прогон словами, когда условий для этого мало: сервис отказал, setup не прошёл. */
  message: Schema.optionalKey(Schema.String),
  conditions: Schema.Array(VerdictCondition),
  gate: Schema.Array(GateRule),
})
export type VerdictFile = typeof VerdictFile.Type

/** Ступень прогона постоянной частоты: у него ступеней нет. */
export const WHOLE_RUN = "run"

/**
 * Ступень, по которой судят прогон: последняя, что шла, или прогон постоянной частоты целиком. У сценариев со своим
 * расписанием — худшая из последних ступеней каждого, с условиями всех.
 */
export function judgedStage(
  summary: Summary,
  conditions: ReadonlyArray<SharedStopCondition> | undefined,
): StageVerdict | undefined {
  summary = foldShapes(summary)
  return (summary.stages ?? []).length > 0
    ? worstOfWorkflows(stageVerdicts(summary, conditions).rows)
    : stageVerdict(wholeRunStage(summary), {
        elapsed: summary.duration_s,
        invalidSeconds: invalidSecondsIn(summary, 0, summary.duration_s),
        ...(conditions === undefined ? {} : { conditions }),
        coarse: summary.precision === "coarse",
      })
}

const outcomeOf = (outcome: ShareOutcome): VerdictOutcome => (outcome === "unmeasured" ? "not_measured" : outcome)
const rounded = (value: number, digits: number) => +value.toFixed(digits)
const SIGNS = { lt: "<", le: "<=", gt: ">", ge: ">=" } as const

const valueText = (value: number, unit: LimitUnit | undefined): string =>
  unit === "ms"
    ? `${rounded(value, 1)} ms`
    : unit === "ratio"
      ? `${rounded(value * 100, 3)}%`
      : limitValueText(value, unit)

/** Предел без метрики: `800 ms`, `1000 B…200000 B`. */
const boundText = ({ limit = 0, limit_high, unit }: VerdictCondition): string =>
  limit_high === undefined ? valueText(limit, unit) : `${valueText(limit, unit)}…${valueText(limit_high, unit)}`

/** Предел условия словами: `p95 <= 800 ms`. */
export function limitText(row: VerdictCondition): string {
  if (row.limit === undefined) return row.name
  const { op = "le" } = row
  return `${statText(row)} ${op === "between" ? "in" : SIGNS[op]} ${boundText(row)}`
}
const statText = (row: Pick<VerdictCondition, "metric" | "stat" | "check">): string =>
  row.metric === "errors" && row.stat === "share"
    ? "errors"
    : row.metric === "checks"
      ? checkLimitName(row)
      : row.metric === "latency"
        ? (row.stat ?? "")
        : `${row.metric} ${row.stat}`

/** Чьи запросы судило условие: `order, checkout, tier=premium`; все — пусто. */
export const scopeText = ({ scope }: Pick<VerdictCondition, "scope">): string =>
  scope === undefined
    ? ""
    : [
        ...(scope.workflows ?? []),
        ...(scope.operations ?? []),
        ...(scope.group === undefined ? [] : [scope.group]),
        ...(scope.groups ?? []),
        ...Object.entries(scope.labels ?? {}).map(([name, value]) => `${name}=${value}`),
      ].join(", ")

function scopeOf({ operation, workflow, group, labels, own }: JudgedCondition): Pick<VerdictCondition, "scope"> {
  const scope = {
    ...(operation === undefined ? {} : { operations: [operation] }),
    ...(workflow === undefined ? {} : { workflows: [workflow] }),
    ...(group === undefined ? {} : { group }),
    ...(own?.groups === undefined ? {} : { groups: own.groups }),
    ...(labels === undefined ? {} : { labels }),
  }
  return Object.keys(scope).length === 0 ? {} : { scope }
}

function conditionRow(judged: JudgedCondition, stage: string, source: "stop" | "slo"): VerdictCondition {
  const { own } = judged
  const checks = judged.metric === "checks"
  const share = checks || (judged.metric === "errors" && own === undefined)
  const unit = own === undefined ? (share ? "ratio" : "ms") : limitUnit(own)
  const { lo, hi } = wilson(judged.good, judged.n)
  // У прямого сравнения (среднее, наибольшее, штуки, частота) доли и интервала нет.
  const direct = own !== undefined && judged.target === 0
  const row = {
    name: judged.name,
    source,
    metric: judged.metric,
    ...(judged.check === undefined ? {} : { check: judged.check }),
    stat: own?.stat ?? (share ? "share" : `p${judged.percentile}`),
    op: own?.op ?? (checks ? ("lt" as const) : ("le" as const)),
    limit: judged.limit,
    ...(own?.high === undefined ? {} : { limit_high: own.high }),
    ...(unit === undefined ? {} : { unit }),
    ...scopeOf(judged),
    stage,
    ...(judged.value === undefined ? {} : { value: rounded(judged.value, unit === "ratio" ? 6 : 3) }),
    good: judged.good,
    n: judged.n,
    ...(direct ? {} : { target: rounded(judged.target, 6) }),
    ...(judged.needed === undefined ? {} : { needed: judged.needed }),
    ...(judged.n === 0 || direct || judged.during ? {} : { interval: [rounded(lo, 4), rounded(hi, 4)] as const }),
    outcome: outcomeOf(judged.outcome),
    level: judged.level ?? ("fail" as const),
  }
  const left =
    judged.leftOut === undefined
      ? ""
      : `; ${judged.leftOut} failed ${own?.groups === undefined ? "iterations" : "passes"} are left out`
  return { ...row, reason: `${judged.why ?? conditionReason({ ...row, reason: "" })}${left}` }
}

/** Фазы есть только у новых соединений: при повторном использовании замеров нет. */
const NEW_CONNECTIONS: ReadonlySet<string | undefined> = new Set(["dns", "connect", "tls"])

function conditionReason(row: VerdictCondition): string {
  const limit = boundText(row)
  const measured = `${statText(row)} ${row.value === undefined ? "?" : valueText(row.value, row.unit)}`
  switch (row.outcome) {
    case "pass":
      return `${measured} is within ${limit}`
    case "fail":
      return row.value !== undefined && row.value <= (row.limit ?? 0)
        ? `${measured}, but only ${row.good} of ${row.n} are within ${limit}: the others got no answer or no slot`
        : `${measured} > ${limit}`
    case "inconclusive":
      return `${measured} is too near ${limit} to decide: ${row.good} of ${row.n} within it`
    case "too_few":
      return `too few answers: ${row.n}, needs ${row.needed ?? minSample(row.target ?? 0)}`
    default:
      return `the run has no data for ${statText(row)}${NEW_CONNECTIONS.has(row.metric) ? ": only new connections have it, and every request took an open one" : ""}`
  }
}

/** Порог ошибок, которого никто не задал. */
function defaultRow(stage: StageSummary): VerdictCondition {
  const failed = Math.round(stage.failed_rate * stage.requests)
  const fails = stage.failed_rate >= DEFAULT_ERROR_RATIO
  const value = valueText(stage.failed_rate, "ratio")
  return {
    name: DEFAULT_ERRORS_LABEL,
    source: "default",
    metric: "errors",
    stat: "share",
    op: "lt",
    limit: DEFAULT_ERROR_RATIO,
    unit: "ratio",
    stage: stage.id,
    value: rounded(stage.failed_rate, 6),
    good: stage.requests - failed,
    n: stage.requests,
    target: 1 - DEFAULT_ERROR_RATIO,
    outcome: fails ? "fail" : "pass",
    level: "fail",
    reason: `errors ${value} ${fails ? ">=" : "<"} ${valueText(DEFAULT_ERROR_RATIO, "ratio")}`,
  }
}

/** Строки условий судимой ступени; условие, которое остановило прогон, а у ступени не видно, — отдельной строкой. */
function conditionRows(summary: Summary, stage: StageVerdict, input: VerdictInput): VerdictCondition[] {
  const source = input.source ?? "stop"
  const rows = stage.judged.map((judged) => conditionRow(judged, judged.stage ?? stage.stage.id, source))
  if (stage.outcome !== "not_delivered" && !limitsErrors(input.conditions) && input.errorLimit !== false)
    rows.push(defaultRow(stage.stage))
  const stop = summary.slo_stop
  if (stop !== undefined && rows.every((row) => row.outcome !== "fail" || row.level === "warn"))
    rows.push(
      ...stop.breached.map((breached) => ({
        name: breached,
        source,
        stage: stop.stage_id ?? stage.stage.id,
        outcome: "fail" as const,
        level: "fail" as const,
        reason: `the run stopped on it: ${breached}`,
      })),
    )
  return rows
}

export type VerdictInput = Readonly<{
  runId?: string
  summary: Summary | null
  conditions?: ReadonlyArray<SharedStopCondition>
  /** Откуда условия: остановка прогона или SLO документа. */
  source?: "stop" | "slo"
  /** false — порог ошибок задали ворота, порога по умолчанию нет. */
  errorLimit?: false
  ending: Ending
  /** Код процесса, если он не из таблицы (`--legacy-exit-codes`). */
  exitCode?: number
  gate?: readonly GateRule[]
  message?: string
}>

/** Худший исход первым. */
const ORDER: readonly VerdictOutcome[] = ["not_delivered", "fail", "inconclusive", "not_measured", "too_few", "pass"]
const worst = (rows: ReadonlyArray<Readonly<{ outcome: VerdictOutcome; level?: "fail" | "warn" }>>): VerdictOutcome =>
  ORDER.find((outcome) => rows.some((row) => row.level !== "warn" && row.outcome === outcome)) ?? "pass"

/** Исход файла не спорит с причиной: причина уже выбрала главное из нескольких. */
function fileOutcome(reason: ExitReason, summary: Summary, stage: StageVerdict, rows: readonly VerdictCondition[]) {
  switch (reason) {
    case "generator_failed":
      return "not_delivered"
    case "target_down":
    case "target_not_ready":
    case "gate_failed":
      return "fail"
    case "stopped":
    case "interrupted":
      return "not_measured"
    default: {
      if (stage.outcome === "not_delivered") return "not_delivered"
      if (reason === "passed" && summary.search !== undefined) return "pass"
      const outcome = stage.outcome === "fail" && stage.judged.length > 0 ? "fail" : worst(rows)
      return reason === "not_measured" && (outcome === "pass" || outcome === "fail") ? "not_measured" : outcome
    }
  }
}

const NOT_RUN: ReadonlySet<ExitReason> = new Set([
  "no_result",
  "no_requests",
  "schedule_failed",
  "armed_expired",
  "usage",
  "window_closed",
  "setup_failed",
  "refused",
])

export function verdictFile(input: VerdictInput): VerdictFile {
  const { summary, ending } = input
  const head = {
    schema: VERDICT_SCHEMA,
    ...(input.runId === undefined ? {} : { run_id: input.runId }),
  } as const
  const tail = {
    exit_code: input.exitCode ?? EXIT_CODES[ending.reason],
    reason: ending.reason,
    ...(input.message === undefined ? {} : { message: input.message }),
  }
  const stage = summary === null || NOT_RUN.has(ending.reason) ? undefined : judgedStage(summary, input.conditions)
  if (summary === null || stage === undefined) return { ...head, outcome: "not_run", ...tail, conditions: [], gate: [] }
  // Ступени поиска выше предела проваливаются намеренно: их условия — не вердикт прогона.
  const conditions = summary.search === undefined ? conditionRows(summary, stage, input) : []
  return {
    ...head,
    outcome: fileOutcome(ending.reason, summary, stage, conditions),
    ...tail,
    conditions,
    gate: input.gate ?? [],
  }
}

/** Правило ворот и всякого вердикта: генератор начал почти все итерации плана. */
export function deliveredRule(summary: Summary): GateRule {
  const missed = unsentShare(summary)
  return {
    rule: "delivered",
    limit: MIN_HEALTHY_DELIVERED,
    value: rounded(1 - missed, 6),
    outcome: missed > 1 - MIN_HEALTHY_DELIVERED ? "fail" : "pass",
  }
}

/** Правила на сделанную работу: число итераций и сценарии, которые так и не начались; недоделанная работа проходного вердикта не даёт. */
export function budgetRules({ iteration_budget: budget, workflows = [] }: Summary): GateRule[] {
  const missing = workflows.flatMap(({ workflow, not_started: why }) =>
    why === undefined
      ? []
      : [{ rule: "started", scope: workflow, outcome: "inconclusive" as const, reason: notStartedText(workflow, why) }],
  )
  if (budget === undefined) return missing
  return [
    ...missing,
    {
      rule: "iterations",
      limit: budget.planned,
      value: budget.finished,
      outcome: budget.finished >= budget.planned ? "pass" : "inconclusive",
      reason: budgetText(budget),
    },
  ]
}

type FinishedRun = Readonly<{ id: string; status: string; summary: Summary | null; error?: string | null }>

/** Чем кончился прогон по одним его условиям: у API и извещения ворот нет. То же даёт `--fail-on-slo`. */
export function conditionsEnding(
  run: FinishedRun,
  conditions: ReadonlyArray<SharedStopCondition> | undefined,
  apdex?: ApdexTarget,
): Ending {
  const ended = runEnding(run)
  const { summary } = run
  if (ended.reason !== "passed") return ended
  if (summary === null) return { reason: "no_result" }
  if (summary.search !== undefined)
    switch (summary.search.end) {
      case "precision":
      case "inconclusive_zone":
      case "holds_to":
        return PASSED
      case "below_from":
        return {
          reason:
            searchFirstInconclusive(summary.search, summary.stages) === undefined ? "gate_failed" : "not_measured",
        }
      case "target_stop":
        return { reason: "target_down" }
      case "not_delivered":
        return { reason: "generator_failed" }
      default:
        return { reason: "not_measured" }
    }
  const stage = judgedStage(summary, conditions)
  if (stage === undefined) return { reason: "no_result" }
  if (stage.outcome === "not_delivered") return { reason: "generator_failed" }
  const rows = conditionRows(summary, stage, { summary, ending: PASSED, ...(conditions && { conditions }) })
  switch (worst([...rows, deliveredRule(summary), ...budgetRules(summary), ...apdexRules(summary, apdex)])) {
    case "pass":
      return PASSED
    case "fail":
      return { reason: "gate_failed" }
    default:
      return { reason: "not_measured" }
  }
}

/** Вердикт завершённого прогона по его собственным условиям остановки. */
export const runVerdict = (
  run: FinishedRun,
  conditions: ReadonlyArray<SharedStopCondition> | undefined,
  apdex?: ApdexTarget,
): VerdictFile =>
  verdictFile({
    runId: run.id,
    summary: run.summary,
    ending: conditionsEnding(run, conditions, apdex),
    ...(conditions === undefined ? {} : { conditions }),
    ...(run.summary === null
      ? {}
      : { gate: [deliveredRule(run.summary), ...budgetRules(run.summary), ...apdexRules(run.summary, apdex)] }),
  })

/** Нарушенные предупреждения: в окнах движка и у судимой ступени, строкой на условие. */
export function warnedConditions(
  summary: Summary,
  conditions: ReadonlyArray<SharedStopCondition> | undefined,
): string[] {
  const inWindows = summary.slo_warned ?? []
  const soft = (conditions ?? []).filter((c) => c.severity === "warn")
  if (soft.length === 0) return [...inWindows]
  const judged = summary.search === undefined ? (judgedStage(summary, soft)?.judged ?? []) : []
  return [
    ...inWindows,
    ...judged
      .filter((row) => row.outcome === "fail" && !inWindows.some((line) => line.startsWith(`${row.label}: `)))
      .map((row) => `${row.label}: ${conditionRow(row, "run", "stop").reason}`),
  ]
}

/** Проваленные условия и правила ворот именами — для извещения и выходов CI. */
export const failedConditions = (verdict: VerdictFile): string[] => [
  ...verdict.conditions
    .filter((row) => row.outcome === "fail" && row.level === "fail")
    .map((row) => (row.scope === undefined ? row.name : `${row.name} (${scopeText(row)})`)),
  ...verdict.gate.filter((row) => row.outcome === "fail").map((row) => row.reason ?? row.rule),
]

/** Прогон постоянной частоты как одна ступень: итоги, гистограмма, поток, разбивка по шагам и неначатые итерации. */
function wholeRunStage(summary: Summary): StageSummary {
  const failedByOp = new Map((summary.failures ?? []).map((row) => [row.operation, row.failed]))
  const steps = (summary.operations ?? []).map((op) => ({
    operation: op.operation,
    requests: op.requests,
    failed: failedByOp.get(op.operation) ?? 0,
    latency_ms: { med: op.latency_ms.med, p95: op.latency_ms.p95 },
    ...(op.latency_hist === undefined ? {} : { latency_hist: op.latency_hist }),
    ...(op.intended_hist === undefined ? {} : { intended_hist: op.intended_hist }),
    ...(op.stream === undefined ? {} : { stream: op.stream }),
    ...(op.voice === undefined ? {} : { voice: op.voice }),
  }))
  return {
    id: WHOLE_RUN,
    duration_s: summary.duration_s,
    start_rps: summary.rps_actual,
    target_rps: summary.rps_actual,
    requests: summary.requests,
    business_operations: summary.business_operations ?? summary.requests,
    failed_rate: summary.failed_rate,
    latency_ms: { med: summary.latency_ms.med, p95: summary.latency_ms.p95, p99: summary.latency_ms.p99 },
    ...(summary.latency_hist === undefined ? {} : { latency_hist: summary.latency_hist }),
    ...(summary.stream === undefined ? {} : { stream: summary.stream }),
    ...(summary.websocket === undefined ? {} : { websocket: summary.websocket }),
    ...(summary.voice === undefined ? {} : { voice: summary.voice }),
    ...(steps.length === 0 ? {} : { steps }),
    ...(summary.judged_checks === undefined ? {} : { judged_checks: summary.judged_checks }),
    ...(summary.planned === undefined ? {} : { planned: summary.planned }),
    unsent_dispatch: summary.unsent_dispatch,
    unsent_slot: summary.unsent_slot,
  }
}
