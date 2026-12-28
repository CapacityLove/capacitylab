// Выводы между прогонами (run-comparison): что изменилось у прогона против его базы (`summary.previous`)
// и какие факторы объясняют разницу или запрещают сравнение. Одна чистая функция для отчёта, кабинета,
// CLI, gate и API.
import { dnsSelectDiffers, environmentDiffers, variablesDiffer } from "../comparability.js"
import { Schema } from "effect"
import { compareDistributions } from "../analytics.js"
import { histogramCountAtMost, histogramTotal, type Histogram } from "../histogram.js"
import { measuredView } from "../measured.js"
import { engineName, heldHoldsOf, isStepped, limitFailRpsOf, type PreviousRun } from "../previous.js"
import type { StopCondition } from "../../load-plan.js"
import type { StageSummary, Summary } from "../summary.js"
import { runFlaw, unsentShare } from "../run-flaw.js"
import { wilson } from "../share-test.js"
import { MIN_HEALTHY_DELIVERED } from "../stages.js"
import { heldIsLowerBound, heldTargetRps } from "../staircase.js"

/** Столько ответов нужно для p95 (как в оценке SLO): меньше — правило по задержке молчит. */
export const MIN_ANSWERS = 73
/** Допуск регресса по умолчанию — как у `--gate-p95`. */
export const DEFAULT_MAX_REGRESSION = 0.2
/** Столько выводов показывают кабинет, отчёт и CLI. */
export const SHOWN_FINDINGS = 6

/** Группа правил, которую фактор может запретить. */
export const DiffFamily = Schema.Literals([
  "latency",
  "stage",
  "shape",
  "phase",
  "stream",
  "voice",
  "limit",
  "errors",
  "cache",
  "outcomes",
])
export type DiffFamily = typeof DiffFamily.Type
const ALL: readonly DiffFamily[] = [
  "latency",
  "stage",
  "shape",
  "phase",
  "stream",
  "voice",
  "limit",
  "errors",
  "cache",
  "outcomes",
]
const TIMING: readonly DiffFamily[] = ["latency", "stage", "shape", "phase", "stream", "voice"]
/** Числа всего прогона: при другом расписании их условия разные. */
const WHOLE_RUN: readonly DiffFamily[] = ["latency", "shape", "phase", "stream", "voice"]

const Side = Schema.Literals(["base", "run"])
const factor = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({
    effect: Schema.Literals(["blocks", "explains", "note"]),
    blocks: Schema.Array(DiffFamily),
    ...fields,
  })
/** Различие базы и прогона: объясняет разницу или запрещает сравнение семейств `blocks` (схема ответа `GET /compare`). */
export const Factor = Schema.Union([
  factor({ kind: Schema.Literal("not_comparable"), side: Side, reason: Schema.String }),
  factor({ kind: Schema.Literal("other_region"), region: Schema.String }),
  factor({ kind: Schema.Literal("other_schedule") }),
  factor({ kind: Schema.Literal("other_scenario") }),
  factor({
    kind: Schema.Literal("tag"),
    key: Schema.String,
    base: Schema.optionalKey(Schema.String),
    run: Schema.optionalKey(Schema.String),
  }),
  factor({ kind: Schema.Literal("other_phases") }),
  factor({ kind: Schema.Literal("time_apart"), hours: Schema.Number }),
  factor({ kind: Schema.Literal("few_answers"), side: Side, requests: Schema.Number }),
])
export type Factor = typeof Factor.Type

export const DiffSeverity = Schema.Literals(["bad", "warn", "good"])
export type DiffSeverity = typeof DiffSeverity.Type
const change = { base: Schema.Number, run: Schema.Number, change: Schema.Number, allowed: Schema.Number }
const pair = { base: Schema.Number, run: Schema.Number }
const finding = <F extends Schema.Struct.Fields>(fields: F) => Schema.Struct({ severity: DiffSeverity, ...fields })
/** Вывод сравнения прогона с базой (схема ответа `GET /compare`). Новое правило — новая ветвь и подъём CLI_MIN_VERSION. */
export const DiffFinding = Schema.Union([
  finding({
    rule: Schema.Literal("limit_change"),
    base_rps: Schema.Number,
    run_rps: Schema.Number,
    change: Schema.Number,
    run_fail_rps: Schema.optionalKey(Schema.Number),
  }),
  finding({
    rule: Schema.Literal("latency_change"),
    scope: Schema.Literals(["all", "operation", "workflow"]),
    name: Schema.String,
    ...change,
  }),
  finding({ rule: Schema.Literal("stage_latency"), rate: Schema.Number, ...change }),
  finding({
    rule: Schema.Literal("new_error_reason"),
    operation: Schema.String,
    reason: Schema.String,
    count: Schema.Number,
    rate: Schema.Number,
  }),
  finding({ rule: Schema.Literal("error_rate_change"), operation: Schema.String, ...pair }),
  finding({
    rule: Schema.Literal("shape_shift"),
    rate: Schema.optionalKey(Schema.Number),
    shape: Schema.Literals(["uniform_shift", "tail_only", "mixed", "similar"]),
    ks: Schema.Number,
    delta_p50_ms: Schema.Number,
    delta_p95_ms: Schema.Number,
  }),
  finding({
    rule: Schema.Literal("phase_shift"),
    phase: Schema.Literals(["dial", "wait", "receive"]),
    ...pair,
    share: Schema.Number,
  }),
  finding({ rule: Schema.Literal("cache_change"), operation: Schema.String, ...pair }),
  finding({
    rule: Schema.Literal("stream_shift"),
    metric: Schema.Literals(["first_text", "tpot", "reply"]),
    ...change,
  }),
  finding({ rule: Schema.Literal("finish_shift"), ...pair }),
  finding({ rule: Schema.Literal("voice_shift"), metric: Schema.Literal("turn"), ...change }),
  finding({ rule: Schema.Literal("voice_shift"), metric: Schema.Literals(["no_audio", "timeout"]), ...pair }),
])
export type DiffFinding = typeof DiffFinding.Type

export type RunComparison = {
  readonly previous: PreviousRun
  readonly factors: readonly Factor[]
  /** Все выводы, сначала `bad`, потом `warn`, потом `good`; показывают первые `SHOWN_FINDINGS`. */
  readonly findings: readonly DiffFinding[]
  /** Выдержанные удержания прогона: по ним рисуются графики выводов. */
  readonly holds: ReadonlyArray<StageSummary>
  /** Операции и сценарии, сравнённые по p95 без изменения за допуском. */
  readonly unchanged: number
  /** Показатели, которые не сравнивались: у какой-то стороны меньше 73 ответов (имя и меньшее число ответов). */
  readonly few: ReadonlyArray<{ readonly name: string; readonly answers: number }>
  /** Показатели, чей p95 вышел за допуск, но без гистограммы прогона (старый генератор): изменение не подтвердить. */
  readonly unconfirmed: readonly string[]
}

export type DiffOptions = {
  readonly maxRegression?: number
  /** SLO прогона: по ним ступень выдержана или нет. */
  readonly conditions: ReadonlyArray<StopCondition> | undefined
}

type DiffSummary = Pick<
  Summary,
  | "dns_select"
  | "variables"
  | "environment"
  | "preview"
  | "previous"
  | "requests"
  | "latency_ms"
  | "latency_hist"
  | "operations"
  | "workflows"
  | "failures"
  | "cache_hits"
  | "timing_ms"
  | "timing_version"
  | "stages"
  | "duration_s"
  | "slo_stop"
  | "search"
  | "stream"
  | "websocket"
  | "voice"
  | "noise"
  | "unsent_dispatch"
  | "unsent_slot"
  | "failed_rate"
> &
  Partial<
    Pick<
      Summary,
      | "business_operations"
      | "setup"
      | "target_stop"
      | "generator_stop"
      | "generator_abort"
      | "regions"
      | "engine"
      | "measured"
    >
  >

/**
 * Причины несравнимости пары, после которых сравнивать нечего: `comparableReason` базы и, у пары по запросу, smoke
 * или пересечение самого прогона.
 */
export const BLOCKING_REASONS: ReadonlySet<string> = new Set([
  "other_origin",
  "smoke",
  "overlapped",
  "run_flaw",
  "overloaded",
  "unfinished",
])

/** Ступенчатая база: в снимке есть признак, а у старого снимка — удержания, точность поиска или верх интервала. */
const baseStepped = (previous: PreviousRun): boolean =>
  previous.stepped === true ||
  (previous.stages ?? []).length > 1 ||
  previous.search_precision !== undefined ||
  previous.limit_fail_rps !== undefined

/** Факторы пары: чем различались база и прогон и что из этого запрещает. */
export function factorsOf(summary: DiffSummary, previous: PreviousRun): Factor[] {
  const out: Factor[] = []
  // База, названная клиентом (`--baseline`) или закреплённая, обходит выбор базы, но не факторы: со smoke-, перегруженной
  // или чужого адреса базой сравнивать нечего. Остановка базы по SLO — не причина: так и находят предел.
  // У лестницы и поиска не начатые итерации копятся на ступенях выше предела по замыслу: там недовоз — ответ, а не
  // недостаток (и у базы, и у прогона).
  for (const reason of previous.reasons ?? []) {
    if (!BLOCKING_REASONS.has(reason) || (reason === "overloaded" && baseStepped(previous))) continue
    out.push({ kind: "not_comparable", side: "base", reason, effect: "blocks", blocks: ALL })
  }
  // Сам прогон: генератор не довёз нагрузку или прогон не измерение — его числа ни с чем не сравнивают.
  const overloaded = !isStepped(summary) && unsentShare(summary) > 1 - MIN_HEALTHY_DELIVERED
  const flaw = runFlaw(summary) ?? (overloaded ? "overloaded" : undefined)
  if (flaw !== undefined) out.push({ kind: "not_comparable", side: "run", reason: flaw, effect: "blocks", blocks: ALL })
  // Разогрев исключён у одной стороны: её числа не о том же отрезке.
  if ((previous.measured === true) !== (summary.measured !== undefined))
    out.push({ kind: "not_comparable", side: "base", reason: "other_measured", effect: "blocks", blocks: ALL })
  const engine = summary.engine === undefined ? undefined : engineName(summary.engine)
  // Движок без паспорта в сводке мерил иначе (доставка, потолок частоты, порог ошибок): сравнение — запрет. Дальше
  // смена версии только названа; версия, меняющая замер, добавит границу сюда.
  if (previous.requests !== undefined && previous.engine === undefined && engine !== undefined)
    out.push({ kind: "not_comparable", side: "base", reason: "older_engine", effect: "blocks", blocks: ALL })
  if (previous.engine !== undefined && previous.engine !== engine)
    out.push({
      kind: "tag",
      key: "engine",
      base: previous.engine,
      ...(engine === undefined ? {} : { run: engine }),
      effect: "explains",
      blocks: [],
    })
  for (const tag of previous.differs?.tags ?? []) out.push({ kind: "tag", ...tag, effect: "explains", blocks: [] })
  const dns = dnsSelectDiffers(previous.dns_select, summary.dns_select)
  if (dns !== undefined) out.push({ kind: "tag", ...dns, effect: "explains", blocks: [] })
  const environment = environmentDiffers(previous.environment, summary.environment)
  if (environment !== undefined) out.push({ kind: "tag", ...environment, effect: "explains", blocks: [] })
  // Формат и смысл пробной возможности меняются между версиями движка.
  const preview = [...new Set([...(previous.preview ?? []), ...(summary.preview ?? [])])].join(", ")
  if (previous.engine !== undefined && preview !== "")
    out.push({
      kind: "tag",
      key: `preview ${preview}, engine`,
      base: previous.engine,
      ...(engine === undefined ? {} : { run: engine }),
      effect: "explains",
      blocks: [],
    })
  for (const variable of variablesDiffer(previous.variables, summary.variables))
    out.push({ kind: "tag", ...variable, effect: "explains", blocks: [] })
  // У прежних движков `wait` включал отправку тела: рост или спад фазы был бы сменой смысла.
  if (
    previous.timing_p95 !== undefined &&
    summary.timing_ms !== undefined &&
    previous.timing_version !== summary.timing_version
  )
    out.push({ kind: "other_phases", effect: "blocks", blocks: ["phase"] })
  if (previous.other_region !== undefined)
    out.push({ kind: "other_region", region: previous.other_region, effect: "blocks", blocks: TIMING })
  if (!previous.same_schedule) out.push({ kind: "other_schedule", effect: "blocks", blocks: WHOLE_RUN })
  // Другой `LOAD/`: задержку и предел не сравнивают (как gate) — шаги, данные или настройки уже другие.
  if (!previous.same_scenario) out.push({ kind: "other_scenario", effect: "blocks", blocks: [...TIMING, "limit"] })
  if (previous.differs?.hours_apart !== undefined)
    out.push({ kind: "time_apart", hours: previous.differs.hours_apart, effect: "note", blocks: [] })
  if (summary.requests < MIN_ANSWERS)
    out.push({ kind: "few_answers", side: "run", requests: summary.requests, effect: "note", blocks: [] })
  else if (previous.requests !== undefined && previous.requests < MIN_ANSWERS)
    out.push({ kind: "few_answers", side: "base", requests: previous.requests, effect: "note", blocks: [] })
  return out
}

/** Изменение за допуском: доля роста, допуск и абсолютный минимум; undefined — в пределах. */
function changeOf(
  base: number,
  run: number,
  allowed: number,
  minAbs: number,
): { severity: DiffSeverity; change: number } | undefined {
  if (!(base > 0)) return undefined
  const change = run / base - 1
  if (Math.abs(run - base) < minAbs) return undefined
  if (change > allowed) return { severity: "bad", change }
  if (change < -allowed) return { severity: "good", change }
  return undefined
}

const MIN_LATENCY_MS = 10

/** Рост процентиля `q` за `limit` мс подтверждён: доля ответов прогона не дольше `limit` достоверно ниже доли эталона. */
export const growthConfirmed = (hist: Histogram, baseN: number, limit: number, q: number): boolean =>
  wilson(histogramCountAtMost(hist, limit), histogramTotal(hist)).hi < wilson(Math.ceil(q * baseN), baseN).lo

/**
 * Изменение p95 подтверждено выборками обеих сторон. p95 базы сам оценка: доля её ответов не дольше своего p95 лежит
 * в интервале Уилсона для 95 % из её n. Регресс — доля ответов прогона не дольше `база × (1 + допуск)` достоверно ниже
 * нижней границы базы (значит, и ниже 0,95); улучшение — доля не дольше `база × (1 − допуск)` достоверно выше верхней.
 * Без гистограммы прогона изменение не подтвердить: оно попадает в `unconfirmed`, а не в выводы.
 */
function confirmed(hist: Histogram, baseN: number, base: number, allowed: number, severity: DiffSeverity): boolean {
  const n = histogramTotal(hist)
  if (n < MIN_ANSWERS || baseN < MIN_ANSWERS) return false
  const baseShare = wilson(Math.ceil(0.95 * baseN), baseN)
  if (severity === "bad") return growthConfirmed(hist, baseN, base * (1 + allowed), 0.95)
  return wilson(histogramCountAtMost(hist, base * (1 - allowed)), n).lo > baseShare.hi
}

type Ctx = {
  readonly summary: DiffSummary
  readonly previous: PreviousRun
  readonly allowed: (family: DiffFamily) => boolean
  readonly maxRegression: number
  /** База или прогон — лестница или поиск: числа всего прогона не сравнивают. */
  readonly stepped: boolean
  /** Выдержанные удержания прогона с исходной гистограммой. */
  readonly holds: ReadonlyArray<StageSummary>
  readonly conditions: DiffOptions["conditions"]
  readonly few: Array<{ name: string; answers: number }>
  readonly unconfirmed: string[]
}

type Item = {
  readonly name: string
  readonly base: number | undefined
  readonly run: number
  readonly n: readonly [number | undefined, number | undefined]
  readonly hist: Histogram | undefined
  readonly spread: number | undefined
  readonly minAbs: number
}

/** Сравнение одного p95: undefined — не сравнивался; иначе изменение за допуском (или null — в пределах). */
function compareItem(
  ctx: Ctx,
  item: Item,
): ({ severity: DiffSeverity; change: number; allowed: number } | null) | undefined {
  const [runN, baseN] = item.n
  if (item.base === undefined || runN === undefined || baseN === undefined) return undefined
  if (Math.min(runN, baseN) < MIN_ANSWERS) {
    ctx.few.push({ name: item.name, answers: Math.min(runN, baseN) })
    return undefined
  }
  const allowed = ctx.maxRegression + (item.spread ?? 0)
  const found = changeOf(item.base, item.run, allowed, item.minAbs)
  if (found === undefined) return null
  if (item.hist === undefined) {
    ctx.unconfirmed.push(item.name)
    return undefined
  }
  return confirmed(item.hist, baseN, item.base, allowed, found.severity) ? { ...found, allowed } : null
}

function latencyFindings(ctx: Ctx): { findings: DiffFinding[]; unchanged: number } {
  const { summary, previous } = ctx
  if (!ctx.allowed("latency") || ctx.stepped) return { findings: [], unchanged: 0 }
  const noise = summary.noise
  const items: Array<Item & { scope: "all" | "operation" | "workflow" }> = [
    {
      scope: "all",
      name: "all requests",
      run: summary.latency_ms.p95,
      base: previous.latency_ms.p95,
      spread: noise?.p95,
      n: [summary.requests, previous.requests],
      hist: summary.latency_hist,
      minAbs: MIN_LATENCY_MS,
    },
    ...(summary.operations ?? []).map((row) => ({
      scope: "operation" as const,
      name: row.operation,
      run: row.latency_ms.p95,
      base: previous.operations_p95?.[row.operation],
      spread: noise?.operations[row.operation],
      n: [row.requests, previous.operations_requests?.[row.operation]] as const,
      hist: row.latency_hist,
      minAbs: MIN_LATENCY_MS,
    })),
    ...(summary.workflows ?? []).map((row) => ({
      scope: "workflow" as const,
      name: row.workflow,
      run: row.duration_ms.p95,
      base: previous.workflows_p95?.[row.workflow],
      spread: noise?.workflows[row.workflow],
      n: [row.iterations, previous.workflows_iterations?.[row.workflow]] as const,
      hist: row.duration_hist,
      minAbs: MIN_LATENCY_MS,
    })),
  ]
  const findings: DiffFinding[] = []
  let unchanged = 0
  for (const item of items) {
    const hit = compareItem(ctx, item)
    if (hit === undefined) continue
    if (hit === null) {
      if (item.scope !== "all") unchanged++
      continue
    }
    findings.push({
      rule: "latency_change",
      severity: hit.severity,
      scope: item.scope,
      name: item.name,
      base: item.base!,
      run: item.run,
      change: hit.change,
      allowed: hit.allowed,
    })
  }
  return { findings, unchanged }
}

/**
 * Пары удержаний одной частоты (±5 %), выдержанных обеими сторонами (у базы в снимке только выдержанные), у обеих не
 * меньше 73 ответов; по росту частоты.
 */
function stagePairs({ holds, previous }: Ctx) {
  return (previous.stages ?? [])
    .flatMap((base) => {
      const run = holds.find((stage) => Math.abs(stage.target_rps - base.rate) <= 0.05 * base.rate)
      return run === undefined || base.requests < MIN_ANSWERS || run.requests < MIN_ANSWERS ? [] : [{ base, run }]
    })
    .sort((a, b) => a.base.rate - b.base.rate)
}

/** Удержания одной частоты — только у лестницы и поиска: у прогона постоянной частоты это тот же p95 всего прогона. */
function stageFindings(ctx: Ctx, overall: readonly DiffFinding[]): DiffFinding[] {
  if (!ctx.allowed("stage") || !ctx.stepped || overall.some((f) => f.rule === "limit_change" && f.severity === "bad"))
    return []
  const hits = stagePairs(ctx).flatMap(({ base, run }) => {
    const hit = compareItem(ctx, {
      name: `${base.rate}`,
      base: base.p95,
      run: run.latency_ms.p95,
      n: [run.requests, base.requests],
      hist: run.latency_hist,
      spread: undefined,
      minAbs: MIN_LATENCY_MS,
    })
    return hit === undefined || hit === null
      ? []
      : [
          {
            rule: "stage_latency" as const,
            severity: hit.severity,
            rate: base.rate,
            base: base.p95,
            run: run.latency_ms.p95,
            change: hit.change,
            allowed: hit.allowed,
          },
        ]
  })
  // Одна ступень: худший регресс, а без него — лучшее улучшение.
  const worst = hits.filter((h) => h.severity === "bad").sort((a, b) => b.change - a.change)[0]
  return worst !== undefined ? [worst] : hits.sort((a, b) => a.change - b.change).slice(0, 1)
}

function limitFindings(ctx: Ctx): DiffFinding[] {
  const { summary, previous } = ctx
  const base = previous.held_rps
  if (!ctx.allowed("limit") || base === undefined || !(base > 0)) return []
  const run = heldTargetRps(summary, ctx.conditions)
  const runFail = limitFailRpsOf(summary, ctx.conditions)
  const baseFail = previous.limit_fail_rps
  // Прогон не выдержал ни одной частоты, а сорвался там, где база держала.
  if (run === undefined)
    return runFail !== undefined && runFail <= base
      ? [{ rule: "limit_change", severity: "bad", base_rps: base, run_rps: 0, change: -1, run_fail_rps: runFail }]
      : []
  const change = run / base - 1
  if (baseFail !== undefined || runFail !== undefined) {
    // Предел лежит между выдержанной частотой и первой сорвавшейся. Регресс — прогон сорвался там, где база держала;
    // улучшение — прогон выдержал частоту, на которой база сорвалась.
    if (runFail !== undefined && runFail <= base)
      return [{ rule: "limit_change", severity: "bad", base_rps: base, run_rps: run, change, run_fail_rps: runFail }]
    if (baseFail !== undefined && run >= baseFail)
      return [{ rule: "limit_change", severity: "good", base_rps: base, run_rps: run, change }]
    return []
  }
  if (previous.stepped === true) return []
  // Снимок до run-comparison (без верха интервала): изменение больше max(точность поиска, 10 %); нижняя граница
  // (поиск без провала) говорит только «не меньше».
  const threshold = Math.max(previous.search_precision ?? 0, summary.search?.precision ?? 0, 0.1)
  if (change <= -threshold && !heldIsLowerBound(summary))
    return [{ rule: "limit_change", severity: "bad", base_rps: base, run_rps: run, change }]
  if (change >= threshold && previous.held_lower_bound !== true)
    return [{ rule: "limit_change", severity: "good", base_rps: base, run_rps: run, change }]
  return []
}

/** Доли `a` из `n` и `b` из `m` различаются достоверно: интервалы Уилсона не пересекаются. */
const sharesDiffer = (a: number, n: number, b: number, m: number): boolean => {
  const x = wilson(a, n)
  const y = wilson(b, m)
  return x.hi < y.lo || y.hi < x.lo
}

function errorFindings(ctx: Ctx): DiffFinding[] {
  const { summary, previous } = ctx
  const known = previous.operations_requests
  // У лестницы и поиска ошибки целиком — со ступеней перегрузки: сравнивать их нечестно.
  if (!ctx.allowed("errors") || known === undefined || ctx.stepped) return []
  const out: DiffFinding[] = []
  const withNewReason = new Set<string>()
  for (const row of summary.failures ?? []) {
    if (known[row.operation] === undefined || row.requests <= 0) continue
    const baseReasons = previous.failure_reasons?.[row.operation] ?? {}
    const baseRequests = known[row.operation]!
    // Отсутствие причины у базы что-то значит, только если при той же доле база увидела бы её хотя бы 3 раза.
    const top = Object.entries(row.reasons)
      .filter(
        ([reason, count]) =>
          baseReasons[reason] === undefined &&
          count >= 3 &&
          count / row.requests >= 0.005 &&
          (baseRequests * count) / row.requests >= 3,
      )
      .sort((a, b) => b[1] - a[1])[0]
    if (top === undefined) continue
    withNewReason.add(row.operation)
    out.push({
      rule: "new_error_reason",
      severity: "bad",
      operation: row.operation,
      reason: top[0],
      count: top[1],
      rate: top[1] / row.requests,
    })
  }
  const runFailed = new Map((summary.failures ?? []).map((row) => [row.operation, row]))
  for (const op of summary.operations ?? []) {
    const baseRequests = known[op.operation]
    if (baseRequests === undefined || baseRequests <= 0 || op.requests <= 0 || withNewReason.has(op.operation)) continue
    const baseFailed = previous.operations_failed?.[op.operation] ?? 0
    const failed = runFailed.get(op.operation)?.failed ?? 0
    const base = baseFailed / baseRequests
    const run = failed / op.requests
    // Доля изменилась на пункт и больше, и выборки это подтверждают (3 из 300 против 0 из 100 — нет).
    if (
      Math.abs(run - base) >= 0.01 &&
      Math.max(failed, baseFailed) >= 3 &&
      sharesDiffer(failed, op.requests, baseFailed, baseRequests)
    ) {
      out.push({
        rule: "error_rate_change",
        severity: run > base ? "warn" : "good",
        operation: op.operation,
        base,
        run,
      })
    }
  }
  return out
}

function cacheFindings(ctx: Ctx): DiffFinding[] {
  const { summary, previous } = ctx
  // У старой базы или прогона без учёта кэша (`cache_hits`) доли нет вовсе, а не 0.
  if (
    !ctx.allowed("cache") ||
    previous.operations_requests === undefined ||
    previous.cache_share === undefined ||
    summary.cache_hits === undefined
  )
    return []
  const runShare = new Map(
    summary.cache_hits.filter((row) => row.requests > 0).map((row) => [row.operation, row.hits / row.requests]),
  )
  return (summary.operations ?? []).flatMap((op) => {
    const baseRequests = previous.operations_requests![op.operation]
    if (baseRequests === undefined || baseRequests < 20 || op.requests < 20) return []
    const base = previous.cache_share?.[op.operation] ?? 0
    const run = runShare.get(op.operation) ?? 0
    return Math.abs(run - base) >= 0.3
      ? [{ rule: "cache_change" as const, severity: "warn" as const, operation: op.operation, base, run }]
      : []
  })
}

/** Задержка выросла: форма и фаза — пояснения к этому выводу, а не самостоятельные выводы. */
const regressed = (found: readonly DiffFinding[]) =>
  found.some((f) => (f.rule === "latency_change" || f.rule === "stage_latency") && f.severity === "bad")

function shapeFindings(ctx: Ctx, found: readonly DiffFinding[]): DiffFinding[] {
  const { summary, previous } = ctx
  if (!ctx.allowed("shape") || !regressed(found)) return []
  // Удержания одной частоты: самая высокая пара с гистограммами; без ступеней — весь прогон при том же расписании.
  const pairs = stagePairs(ctx).filter(
    ({ base, run }) => base.latency_hist !== undefined && run.latency_hist !== undefined,
  )
  const pair = pairs[pairs.length - 1]
  const compared =
    pair !== undefined
      ? { rate: pair.base.rate, result: compareDistributions(pair.base.latency_hist!, pair.run.latency_hist!) }
      : !ctx.stepped &&
          previous.same_schedule &&
          previous.latency_hist !== undefined &&
          summary.latency_hist !== undefined &&
          histogramTotal(previous.latency_hist) >= MIN_ANSWERS &&
          histogramTotal(summary.latency_hist) >= MIN_ANSWERS
        ? { rate: undefined, result: compareDistributions(previous.latency_hist, summary.latency_hist) }
        : undefined
  const result = compared?.result
  if (result === undefined || result.shape === "similar") return []
  return [
    {
      rule: "shape_shift",
      severity: "warn",
      ...(compared!.rate === undefined ? {} : { rate: compared!.rate }),
      shape: result.shape,
      ks: result.ks,
      delta_p50_ms: result.delta_p50_ms,
      delta_p95_ms: result.delta_p95_ms,
    },
  ]
}

/** Где выросло время: фаза с наибольшим ростом p95, если на неё приходится не меньше половины роста. */
function phaseFindings(ctx: Ctx, found: readonly DiffFinding[]): DiffFinding[] {
  const { summary, previous } = ctx
  // Фазы — по всему прогону: у лестницы и поиска их смешали ступени перегрузки.
  if (
    !ctx.allowed("phase") ||
    ctx.stepped ||
    !regressed(found) ||
    summary.timing_ms === undefined ||
    previous.timing_p95 === undefined
  )
    return []
  const run = summary.timing_ms
  const phases = [
    { phase: "dial" as const, base: previous.timing_p95.dial, run: run.dial?.p95 },
    { phase: "wait" as const, base: previous.timing_p95.wait, run: run.wait.p95 },
    { phase: "receive" as const, base: previous.timing_p95.receive, run: run.receive.p95 },
  ].flatMap((p) =>
    p.base === undefined || p.run === undefined
      ? []
      : [{ phase: p.phase, base: p.base, run: p.run, delta: p.run - p.base }],
  )
  const growth = phases.filter((p) => p.delta > 0).reduce((sum, p) => sum + p.delta, 0)
  const top = [...phases].sort((a, b) => b.delta - a.delta)[0]
  if (top === undefined || top.delta < MIN_LATENCY_MS || growth <= 0 || top.delta / growth < 0.5) return []
  return [
    {
      rule: "phase_shift",
      severity: "warn",
      phase: top.phase,
      base: top.base,
      run: top.run,
      share: top.delta / growth,
    },
  ]
}

function streamFindings(ctx: Ctx): DiffFinding[] {
  const { summary, previous } = ctx
  // Потоки — по всему прогону: у лестницы и поиска их смешали ступени перегрузки.
  if (ctx.stepped) return []
  const noise = summary.noise
  const out: DiffFinding[] = []
  const metric = (name: "first_text" | "tpot" | "reply", item: Omit<Item, "name">) => {
    const hit = compareItem(ctx, {
      ...item,
      name: name === "first_text" ? "first text" : name === "tpot" ? "TPOT" : "WebSocket reply",
    })
    if (hit !== undefined && hit !== null)
      out.push({
        rule: "stream_shift",
        metric: name,
        severity: hit.severity,
        base: item.base!,
        run: item.run,
        change: hit.change,
        allowed: hit.allowed,
      })
  }
  const stream = summary.stream
  const baseStream = previous.stream
  if (ctx.allowed("stream") && stream !== undefined && baseStream !== undefined) {
    // Первый текст и первое событие — разные метрики: у базы без первого текста сравниваем первое событие с первым событием.
    const firstEvent = baseStream.first_event === true
    const runFirst = firstEvent ? stream.first_event_ms : stream.first_text_ms
    if (runFirst !== undefined) {
      metric("first_text", {
        base: baseStream.first_text_ms.p95,
        run: runFirst.p95,
        n: [stream.requests, baseStream.requests],
        hist: firstEvent ? stream.first_event_hist : stream.first_text_hist,
        spread: noise?.first_text,
        minAbs: 20,
      })
    }
    if (stream.tpot_ms !== undefined) {
      metric("tpot", {
        base: baseStream.tpot_ms?.p95,
        run: stream.tpot_ms.p95,
        n: [stream.requests - (stream.no_tpot ?? 0), baseStream.tpot_streams],
        hist: stream.tpot_hist,
        spread: noise?.tpot,
        minAbs: 2,
      })
    }
  }
  const ws = summary.websocket
  if (ctx.allowed("stream") && ws !== undefined && previous.websocket !== undefined) {
    metric("reply", {
      base: previous.websocket.reply_ms.p95,
      run: ws.reply_ms.p95,
      n: [ws.messages, previous.websocket.messages],
      hist: ws.reply_hist,
      spread: noise?.reply,
      minAbs: MIN_LATENCY_MS,
    })
  }
  // `finish: length` — модель обрезала ответ по лимиту токенов. Не задержка: регион не мешает, а несравнимая пара — да.
  if (ctx.allowed("outcomes") && stream?.finish !== undefined && baseStream?.finish !== undefined) {
    const total = (finish: Readonly<Record<string, number>>) =>
      Object.values(finish).reduce((sum, count) => sum + count, 0)
    const [baseTotal, runTotal] = [total(baseStream.finish), total(stream.finish)]
    const [baseLength, runLength] = [baseStream.finish["length"] ?? 0, stream.finish["length"] ?? 0]
    if (
      baseTotal >= 20 &&
      runTotal >= 20 &&
      runLength / runTotal - baseLength / baseTotal >= 0.1 &&
      sharesDiffer(runLength, runTotal, baseLength, baseTotal)
    ) {
      out.push({ rule: "finish_shift", severity: "warn", base: baseLength / baseTotal, run: runLength / runTotal })
    }
  }
  return out
}

function voiceFindings(ctx: Ctx): DiffFinding[] {
  const { summary, previous } = ctx
  const voice = summary.voice
  const base = previous.voice
  if (ctx.stepped || voice === undefined || base === undefined || voice.turns === 0 || base.turns === 0) return []
  const out: DiffFinding[] = []
  if (ctx.allowed("voice")) {
    const hit = compareItem(ctx, {
      name: "voice turn pause",
      base: base.turn_ms.p95,
      run: voice.turn_ms.p95,
      n: [voice.turns, base.turns],
      hist: voice.turn_hist,
      spread: summary.noise?.turn,
      minAbs: 20,
    })
    if (hit !== undefined && hit !== null)
      out.push({
        rule: "voice_shift",
        metric: "turn",
        severity: hit.severity,
        base: base.turn_ms.p95,
        run: voice.turn_ms.p95,
        change: hit.change,
        allowed: hit.allowed,
      })
  }
  // Ходы без звука и по таймауту — исходы, а не задержка: регион не мешает. Не по одному случаю, не на горстке ходов.
  for (const metric of ctx.allowed("outcomes") ? (["no_audio", "timeout"] as const) : []) {
    const run = voice[metric] / voice.turns
    const was = base[metric] / base.turns
    if (
      voice[metric] >= 3 &&
      voice.turns >= 20 &&
      base.turns >= 20 &&
      run >= 0.05 &&
      run - was >= 0.05 &&
      sharesDiffer(voice[metric], voice.turns, base[metric], base.turns)
    ) {
      out.push({ rule: "voice_shift", metric, severity: "bad", base: was, run })
    }
  }
  return out
}

const SEVERITY_ORDER: Record<DiffSeverity, number> = { bad: 0, warn: 1, good: 2 }

/** Насколько вывод заметен для порядка внутри важности. */
function magnitude(finding: DiffFinding): number {
  switch (finding.rule) {
    case "limit_change":
    case "latency_change":
    case "stage_latency":
    case "stream_shift":
      return Math.abs(finding.change)
    case "voice_shift":
      return finding.metric === "turn" ? Math.abs(finding.change) : finding.run - finding.base
    case "new_error_reason":
      return 1 + finding.rate
    case "error_rate_change":
    case "cache_change":
    case "finish_shift":
      return Math.abs(finding.run - finding.base)
    case "shape_shift":
      return finding.ks
    case "phase_shift":
      return finding.share
  }
}

/**
 * Сравнение прогона с его базой: факторы и выводы. Без `previous` — undefined. `maxRegression` — порог
 * регресса задержки (CLI-gate передаёт `--gate-p95`, остальные — 20 %), к нему прибавляется свой разброс.
 */
export function runComparisonOf(whole: DiffSummary, options: DiffOptions): RunComparison | undefined {
  const summary = measuredView(whole)
  const previous = summary.previous
  if (previous === undefined) return undefined
  const factors = factorsOf(summary, previous)
  const blocked = new Set(factors.flatMap((factor) => factor.blocks))
  const ctx: Ctx = {
    summary,
    previous,
    allowed: (family) => !blocked.has(family),
    maxRegression: options.maxRegression ?? DEFAULT_MAX_REGRESSION,
    stepped: isStepped(summary) || baseStepped(previous),
    holds: heldHoldsOf(summary, options.conditions),
    conditions: options.conditions,
    few: [],
    unconfirmed: [],
  }
  const latency = latencyFindings(ctx)
  const limit = limitFindings(ctx)
  const timing = [...latency.findings, ...stageFindings(ctx, limit)]
  const findings: DiffFinding[] = [
    ...limit,
    ...timing,
    ...phaseFindings(ctx, timing),
    ...errorFindings(ctx),
    ...shapeFindings(ctx, timing),
    ...cacheFindings(ctx),
    ...streamFindings(ctx),
    ...voiceFindings(ctx),
  ]
  // Внутри одной важности сначала предел (ответ на «сколько держит»), потом по величине изменения.
  const headline = (f: DiffFinding) => (f.rule === "limit_change" ? 0 : 1)
  findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      headline(a) - headline(b) ||
      magnitude(b) - magnitude(a),
  )
  return {
    previous,
    factors,
    findings,
    holds: ctx.holds,
    unchanged: latency.unchanged,
    few: ctx.few,
    unconfirmed: ctx.unconfirmed,
  }
}
