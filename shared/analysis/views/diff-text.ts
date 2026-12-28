// Тексты выводов и факторов сравнения (run-comparison) — одни для CLI, gate, --markdown, отчёта и кабинета.
import type { DiffFinding, Factor } from "./diff.js"
import { formatNumber, formatShare } from "../../views/units.js"

export type DiffLang = "en" | "ru"

/**
 * Как подписывать: язык, частота (кабинет — в выбранных единицах, CLI — it/s) и имя операции (кабинет — имя из
 * сценария, CLI — id). Стрелка «→» везде.
 */
export type TextOptions = {
  readonly lang?: DiffLang
  readonly rate?: (perSecond: number) => string
  readonly name?: (operation: string) => string
}

const ARROW = "→"
const num = (value: number, lang: DiffLang, digits = 0) => formatNumber(value, lang, digits)
const pct = (ratio: number) => `${ratio > 0 ? "+" : ratio < 0 ? "−" : ""}${Math.abs(Math.round(ratio * 100))}%`
const pctOf = (ratio: number, lang: DiffLang) => `${pct(ratio)}`.replace("%", lang === "ru" ? " %" : "%")
const share = (ratio: number, lang: DiffLang) => formatShare(ratio, lang)
/** Миллисекунды: до секунды — целые «180 мс», дальше секунды «1,2 с». */
export function msText(value: number, lang: DiffLang = "en"): string {
  if (value >= 1000) return `${num(value / 1000, lang, value >= 10_000 ? 0 : 1)} ${lang === "ru" ? "с" : "s"}`
  return `${num(value, lang)} ${lang === "ru" ? "мс" : "ms"}`
}
const itPerSecond = (value: number) => `${+value.toFixed(value < 10 ? 2 : 0)} it/s`

const METRIC_EN = {
  first_text: "first text",
  tpot: "TPOT",
  reply: "WebSocket reply",
  turn: "voice turn pause",
} as const
const METRIC_RU = { first_text: "первый текст", tpot: "TPOT", reply: "ответ WebSocket", turn: "пауза хода" } as const
const PHASE_EN = { dial: "connecting", wait: "waiting for the service", receive: "receiving the body" } as const
const PHASE_RU = { dial: "соединение", wait: "ожидание сервиса", receive: "получение тела" } as const
const SHAPE_EN = {
  tail_only: "only the tail moved",
  uniform_shift: "the whole curve shifted",
  mixed: "median and tail moved differently",
  similar: "similar",
} as const
const SHAPE_RU = {
  tail_only: "сдвинулся только хвост",
  uniform_shift: "сдвинулась вся кривая",
  mixed: "медиана и хвост сдвинулись по-разному",
  similar: "похожи",
} as const

/** Один вывод одной строкой: «что: было → стало (изменение)». Неизвестное правило (ответ нового API) — пустая строка. */
export function findingText(f: DiffFinding, options: TextOptions | DiffLang = {}): string {
  const o: TextOptions = typeof options === "string" ? { lang: options } : options
  const lang = o.lang ?? "en"
  const ru = lang === "ru"
  const m = (value: number) => msText(value, lang)
  const rate = o.rate ?? itPerSecond
  const name = o.name ?? ((operation: string) => operation)
  const allowed = (value: number) =>
    ru ? `допуск ${pctOf(value, lang).replace("+", "")}` : `allowed ${pct(value).replace("+", "")}`
  switch (f.rule) {
    case "limit_change":
      if (f.run_rps === 0 && f.run_fail_rps !== undefined) {
        return ru
          ? `предел ${rate(f.base_rps)} ${ARROW} не выдержана ни одна частота (срыв на ${rate(f.run_fail_rps)})`
          : `limit ${rate(f.base_rps)} ${ARROW} no rate held (failed at ${rate(f.run_fail_rps)})`
      }
      return ru
        ? `предел ${rate(f.base_rps)} ${ARROW} ${rate(f.run_rps)} (${pctOf(f.change, lang)})`
        : `limit ${rate(f.base_rps)} ${ARROW} ${rate(f.run_rps)} (${pct(f.change)})`
    case "latency_change": {
      const what =
        f.scope === "all"
          ? ru
            ? "всех запросов"
            : "all requests"
          : f.scope === "workflow"
            ? ru
              ? `сценария ${f.name}`
              : `workflow ${f.name}`
            : name(f.name)
      return ru
        ? `p95 ${what}: ${m(f.base)} ${ARROW} ${m(f.run)} (${pctOf(f.change, lang)}, ${allowed(f.allowed)})`
        : `p95 of ${what}: ${m(f.base)} ${ARROW} ${m(f.run)} (${pct(f.change)}, ${allowed(f.allowed)})`
    }
    case "stage_latency":
      return ru
        ? `p95 на ${rate(f.rate)}: ${m(f.base)} ${ARROW} ${m(f.run)} (${pctOf(f.change, lang)})`
        : `p95 at ${rate(f.rate)}: ${m(f.base)} ${ARROW} ${m(f.run)} (${pct(f.change)})`
    case "new_error_reason":
      return ru
        ? `новая причина ошибки у ${name(f.operation)}: ${f.reason} ×${f.count} (${share(f.rate, lang)})`
        : `new error reason in ${name(f.operation)}: ${f.reason} ×${f.count} (${share(f.rate, lang)})`
    case "error_rate_change":
      return ru
        ? `ошибки ${name(f.operation)}: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
        : `errors in ${name(f.operation)}: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
    case "shape_shift": {
      const at = f.rate === undefined ? "" : ru ? ` на ${rate(f.rate)}` : ` at ${rate(f.rate)}`
      return ru
        ? `форма задержки${at}: ${SHAPE_RU[f.shape]} (KS ${num(f.ks, lang, 2)})`
        : `latency shape${at}: ${SHAPE_EN[f.shape]} (KS ${num(f.ks, lang, 2)})`
    }
    case "phase_shift":
      return ru
        ? `время ушло в ${PHASE_RU[f.phase]}: p95 ${m(f.base)} ${ARROW} ${m(f.run)} (${num(f.share * 100, lang)} % роста)`
        : `the time went to ${PHASE_EN[f.phase]}: p95 ${m(f.base)} ${ARROW} ${m(f.run)} (${num(f.share * 100, lang)}% of the growth)`
    case "cache_change":
      return ru
        ? `попадания в кэш ${name(f.operation)}: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
        : `cache hits in ${name(f.operation)}: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
    case "stream_shift":
      return ru
        ? `p95 ${METRIC_RU[f.metric]}: ${m(f.base)} ${ARROW} ${m(f.run)} (${pctOf(f.change, lang)}, ${allowed(f.allowed)})`
        : `p95 of ${METRIC_EN[f.metric]}: ${m(f.base)} ${ARROW} ${m(f.run)} (${pct(f.change)}, ${allowed(f.allowed)})`
    case "finish_shift":
      return ru
        ? `ответы, обрезанные по длине: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
        : `answers cut at the length limit: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
    case "voice_shift":
      if (f.metric === "turn") {
        return ru
          ? `p95 паузы хода: ${m(f.base)} ${ARROW} ${m(f.run)} (${pctOf(f.change, lang)})`
          : `p95 of the voice turn pause: ${m(f.base)} ${ARROW} ${m(f.run)} (${pct(f.change)})`
      }
      return f.metric === "no_audio"
        ? ru
          ? `ходы без звука: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
          : `turns without audio: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
        : ru
          ? `ходы по таймауту: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
          : `turns that timed out: ${share(f.base, lang)} ${ARROW} ${share(f.run, lang)}`
    default:
      return ""
  }
}

const REASON_EN: Record<string, string> = {
  other_origin: "the baseline tested another address",
  smoke: "one of the runs is a smoke run",
  overlapped: "a run overlapped another run on the target",
  run_flaw: "the baseline lost a region or sent nothing",
  overloaded: "the baseline's generator was overloaded",
  unfinished: "the baseline did not finish",
  other_measured: "only one of the runs excludes its warm-up",
  older_engine: "the baseline ran on an engine that measured differently",
}
const RUN_REASON_EN: Record<string, string> = {
  overloaded: "the generator did not deliver this run's load",
  setup_failed: "this run's setup failed",
  target_stop: "the target stopped answering in this run",
  generator_stop: "the generator stopped this run itself, short of its own resources or of its proxy",
  generator_abort: "the generator cut this run short",
  lost_region: "this run lost a region's result",
  no_requests: "this run sent no requests",
}
const RUN_REASON_RU: Record<string, string> = {
  overloaded: "генератор не довёз нагрузку прогона",
  setup_failed: "setup прогона не прошёл",
  target_stop: "цель перестала отвечать в прогоне",
  generator_stop: "генератор сам остановил прогон: ему не хватило своих ресурсов или подвёл прокси",
  generator_abort: "генератор оборвал прогон",
  lost_region: "прогон потерял результат региона",
  no_requests: "прогон не отправил запросов",
}
const REASON_RU: Record<string, string> = {
  other_origin: "база проверяла другой адрес",
  smoke: "один из прогонов — smoke",
  overlapped: "прогон шёл одновременно с другим на ту же цель",
  run_flaw: "база потеряла регион или ничего не отправила",
  overloaded: "генератор базы был перегружен",
  unfinished: "база не завершилась",
  other_measured: "разогрев исключён только у одного из прогонов",
  older_engine: "базу мерил движок, который считал иначе",
}

/** Фактор одной строкой: что различалось и что из-за этого не сравнивается. */
export function factorText(f: Factor, lang: DiffLang = "en"): string {
  return factorTextOf(f, lang) ?? ""
}

function factorTextOf(f: Factor, lang: DiffLang): string | undefined {
  const ru = lang === "ru"
  switch (f.kind) {
    case "not_comparable": {
      const why =
        f.side === "run" ? (ru ? RUN_REASON_RU : RUN_REASON_EN)[f.reason] : (ru ? REASON_RU : REASON_EN)[f.reason]
      return ru ? `не сравнивается: ${why ?? f.reason}` : `not comparable: ${why ?? f.reason}`
    }
    case "other_region":
      return ru
        ? `база шла из другого региона (${f.region}): задержка не сравнивается`
        : `the baseline ran from another region (${f.region}): latency is not compared`
    case "other_schedule":
      return ru
        ? "другое расписание: сравниваются предел и удержания, не числа всего прогона"
        : "a different schedule: the limit and holds are compared, not whole-run numbers"
    case "other_scenario":
      return ru
        ? "LOAD/ изменился: задержка и предел не сравниваются"
        : "LOAD/ changed: latency and the limit are not compared"
    case "other_phases":
      return ru
        ? "фазы запроса: у одного из прогонов ожидание включало отправку тела"
        : "request phases: one of the runs counted sending the body as wait"
    case "tag":
      return `${f.key}: ${f.base ?? "—"} ${ARROW} ${f.run ?? "—"}`
    case "time_apart":
      return ru ? `разница во времени суток ${formatNumber(f.hours, lang, 1)} ч` : `${f.hours} h apart in time of day`
    case "few_answers": {
      const side = f.side === "base" ? (ru ? "у базы" : "the baseline has") : ru ? "у прогона" : "this run has"
      return ru ? `${side} ${f.requests} ответов (p95 нужно 73)` : `${side} ${f.requests} answers (a p95 needs 73)`
    }
    default:
      return undefined
  }
}

const MARK = { bad: "worse", warn: "check", good: "better" } as const

/**
 * Сравнение строками для терминала и gate: факторы («Differs: …», «Not compared: …»), потом выводы — до шести
 * (все с `all`), каждый с меткой worse/check/better, и сколько операций не изменилось. Пусто — нечего сказать.
 * `ids` — пара для подсказки `capacitylab-load compare`; без неё (офлайн) подсказки нет.
 */
export function diffLines(
  diff: { readonly factors: readonly Factor[]; readonly findings: readonly DiffFinding[]; readonly unchanged: number },
  options: {
    readonly all?: boolean
    readonly shown?: number
    readonly ids?: { readonly base: string; readonly run: string }
  } = {},
): string[] {
  const lines: string[] = []
  const blocking = diff.factors
    .filter((f) => f.effect === "blocks")
    .map((f) => factorText(f))
    .filter(Boolean)
  const context = diff.factors
    .filter((f) => f.effect !== "blocks")
    .map((f) => factorText(f))
    .filter(Boolean)
  if (context.length > 0) lines.push(`  Differs: ${context.join("; ")}`)
  if (blocking.length > 0) lines.push(`  Not compared: ${blocking.join("; ")}`)
  const known = diff.findings.filter((f) => findingText(f) !== "")
  const shown = options.all === true ? known : known.slice(0, options.shown ?? 6)
  for (const finding of shown) lines.push(`  ${MARK[finding.severity]}: ${findingText(finding)}`)
  const hidden = known.length - shown.length
  if (hidden > 0)
    lines.push(
      `  … ${hidden} more${options.ids === undefined ? "" : ` (capacitylab-load compare ${options.ids.base} ${options.ids.run})`}`,
    )
  if (diff.unchanged > 0 && shown.length > 0)
    lines.push(`  ${diff.unchanged} more steps and workflows within the allowed regression`)
  return lines
}
