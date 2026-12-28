// Один график на вывод сравнения (run-comparison, D5): SVG строкой, нарисованный на сервере, для кабинета и
// HTML-отчёта. Форма зависит от правила: две лестницы (предел, удержания), гантели «было → стало» с полосой
// допуска (задержка), две гистограммы на логарифмической оси (форма, первый текст, TPOT, пауза хода), исходы рядом
// (ошибки, кэш, finish, ходы без звука). База подписана «было», прогон — «стало»: разница читается без цвета.
import { downscale, histogramTotal, type Histogram } from "../histogram.js"
import type { PreviousRun } from "../previous.js"
import type { StageSummary, Summary } from "../summary.js"
import type { DiffFinding, DiffSeverity } from "./diff.js"
import { msText } from "./diff-text.js"
import { formatShare } from "../../views/units.js"

export type ChartLang = "en" | "ru"
/** Язык и подписи: частота в единицах кабинета и имя операции из сценария (по умолчанию it/s и id). */
export type ChartOptions = {
  readonly lang?: ChartLang
  readonly rate?: (perSecond: number) => string
  readonly name?: (operation: string) => string
}
type ChartSummary = Pick<Summary, "latency_hist" | "stream" | "voice" | "timing_ms"> & {
  readonly previous?: PreviousRun
}
const itPerSecond = (value: number) => `${+value.toFixed(value < 10 ? 2 : 0)} it/s`

const W = 360
const BASE = "var(--muted-foreground, #666)"
const TEXT = "var(--muted-foreground, #666)"
const GRID = "var(--border, #dfe2da)"
const BAND = "var(--muted, #eceee8)"
const RUN: Record<DiffSeverity, string> = {
  bad: "var(--destructive, #c2361b)",
  warn: "var(--warning, #8a5300)",
  good: "var(--success, #3b6500)",
}

const words = (lang: ChartLang) => (lang === "ru" ? { before: "было", now: "стало" } : { before: "before", now: "now" })
const esc = (text: string) =>
  text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;")
const n = (value: number) => (Number.isFinite(value) ? +value.toFixed(1) : 0)

const svg = (height: number, label: string, body: string) =>
  `<svg class="diff-chart" viewBox="0 0 ${W} ${height}" width="${W}" height="${height}" role="img" aria-label="${esc(label)}" font-size="11" font-family="inherit">${body}</svg>`

const scale = (min: number, max: number, from: number, to: number) => {
  const span = max > min ? max - min : 1
  return (value: number) => n(from + ((value - min) / span) * (to - from))
}

/** Гантели: строка на показатель, «было» — полый кружок, «стало» — закрашенный, полоса — допуск от базы; справа числа. */
function dumbbells(
  rows: ReadonlyArray<{
    readonly label: string
    readonly base: number
    readonly run: number
    readonly allowed?: number
  }>,
  format: (value: number) => string,
  severity: DiffSeverity,
  lang: ChartLang,
): string {
  const w = words(lang)
  const rowH = 26
  const top = 20
  const height = top + rows.length * rowH + 4
  const left = 104
  const right = W - 104
  const values = rows.flatMap((r) => [r.base, r.run, r.allowed === undefined ? r.base : r.base * (1 + r.allowed)])
  const x = scale(0, Math.max(...values) * 1.05, left, right)
  const color = RUN[severity]
  const body = rows
    .map((row, i) => {
      const y = top + i * rowH + 10
      const band =
        row.allowed === undefined
          ? ""
          : `<rect x="${x(row.base)}" y="${y - 7}" width="${n(x(row.base * (1 + row.allowed)) - x(row.base))}" height="14" rx="2" fill="${BAND}"/>`
      return `<text x="0" y="${y + 4}" fill="currentColor"><title>${esc(row.label)}</title>${esc(row.label.length > 16 ? `${row.label.slice(0, 15)}…` : row.label)}</text>
<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="${GRID}"/>${band}<line x1="${x(row.base)}" y1="${y}" x2="${x(row.run)}" y2="${y}" stroke="${color}" stroke-width="2"/>
<circle cx="${x(row.base)}" cy="${y}" r="5" fill="var(--card, #fff)" stroke="${BASE}" stroke-width="2"/>
<circle cx="${x(row.run)}" cy="${y}" r="5" fill="${color}" stroke="var(--card, #fff)" stroke-width="2"/>
<text x="${W}" y="${y + 4}" text-anchor="end" fill="currentColor"><tspan fill="${TEXT}">${esc(format(row.base))} →</tspan> ${esc(format(row.run))}</text>`
    })
    .join("")
  const legend = `<text x="${left}" y="10" fill="${TEXT}">○ ${w.before}   ● ${w.now}${rows.some((r) => r.allowed !== undefined) ? (lang === "ru" ? "   ▭ допуск" : "   ▭ allowed") : ""}</text>`
  return svg(
    height,
    rows.map((r) => `${r.label}: ${w.before} ${format(r.base)}, ${w.now} ${format(r.run)}`).join("; "),
    legend + body,
  )
}

/** Доли исходов рядом: две полосы «было» и «стало» на одной шкале. */
function outcomes(label: string, base: number, run: number, severity: DiffSeverity, lang: ChartLang): string {
  const w = words(lang)
  const left = 60
  const right = W - 56
  const x = scale(0, Math.max(base, run, 0.01) * 1.1, left, right)
  const bar = (y: number, value: number, name: string, color: string) =>
    `<text x="0" y="${y + 11}" fill="${TEXT}">${name}</text><rect x="${left}" y="${y}" width="${Math.max(2, n(x(value) - left))}" height="14" rx="2" fill="${color}"/><text x="${n(x(value)) + 6}" y="${y + 11}" fill="currentColor">${formatShare(value, lang)}</text>`
  return svg(
    62,
    `${label}: ${w.before} ${formatShare(base, lang)}, ${w.now} ${formatShare(run, lang)}`,
    `<text x="0" y="10" fill="currentColor">${esc(label)}</text>${bar(18, base, w.before, BASE)}${bar(40, run, w.now, RUN[severity])}`,
  )
}

/** Две лестницы: p95 по выдержанной частоте у базы и прогона; вертикали — предел обеих сторон. */
function ladders(
  base: ReadonlyArray<readonly [number, number]>,
  run: ReadonlyArray<readonly [number, number]>,
  marks: { readonly base?: number; readonly run?: number; readonly title: string },
  severity: DiffSeverity,
  o: Required<Pick<ChartOptions, "lang" | "rate">>,
): string {
  const lang = o.lang
  const w = words(lang)
  const height = 150
  const left = 48
  const right = W - 12
  const top = 22
  const bottom = height - 22
  const rates = [...base, ...run].map(([rate]) => rate).concat([marks.base ?? 0, marks.run ?? 0].filter((v) => v > 0))
  const peak = Math.max(...[...base, ...run].map(([, p95]) => p95))
  const x = scale(Math.min(...rates) * 0.9, Math.max(...rates) * 1.05, left, right)
  const y = scale(0, peak * 1.1, bottom, top)
  const line = (points: ReadonlyArray<readonly [number, number]>) =>
    points.map(([r, p], i) => `${i === 0 ? "M" : "L"}${x(r)},${y(p)}`).join("")
  const mark = (rate: number | undefined, color: string, dash: string) =>
    rate === undefined
      ? ""
      : `<line x1="${x(rate)}" y1="${top}" x2="${x(rate)}" y2="${bottom}" stroke="${color}" stroke-width="1.5" stroke-dasharray="${dash}"/>`
  const dots = (points: ReadonlyArray<readonly [number, number]>, color: string, hollow: boolean) =>
    points
      .map(
        ([r, p]) =>
          `<circle cx="${x(r)}" cy="${y(p)}" r="4" fill="${hollow ? "var(--card, #fff)" : color}" stroke="${hollow ? color : "var(--card, #fff)"}" stroke-width="2"/>`,
      )
      .join("")
  const color = RUN[severity]
  const points = (side: ReadonlyArray<readonly [number, number]>) =>
    side.map(([r, p]) => `${o.rate(r)} ${msText(p, lang)}`).join(", ")
  return svg(
    height,
    `${marks.title}: ${w.before} ${points(base)}; ${w.now} ${points(run)}`,
    `<text x="0" y="10" fill="currentColor">${esc(marks.title)}</text><text x="${W}" y="10" text-anchor="end" fill="${TEXT}">┄ ${w.before}  ━ ${w.now}</text>
<line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="${GRID}"/><line x1="${left}" y1="${y(peak)}" x2="${right}" y2="${y(peak)}" stroke="${GRID}" stroke-dasharray="2 3"/>
<text x="${left - 4}" y="${y(peak) + 4}" text-anchor="end" fill="${TEXT}">${esc(msText(peak, lang))}</text><text x="${left - 4}" y="${bottom + 4}" text-anchor="end" fill="${TEXT}">0</text>
<text x="${left}" y="${height - 6}" fill="${TEXT}">${esc(o.rate(Math.min(...rates)))}</text><text x="${right}" y="${height - 6}" text-anchor="end" fill="${TEXT}">${esc(o.rate(Math.max(...rates)))}</text>
${mark(marks.base, BASE, "4 3")}${mark(marks.run, color, "0")}
<path d="${line(base)}" fill="none" stroke="${BASE}" stroke-width="2" stroke-dasharray="4 3"/>
<path d="${line(run)}" fill="none" stroke="${color}" stroke-width="2"/>
${dots(base, BASE, true)}${dots(run, color, false)}`,
  )
}

/** Две гистограммы на одной логарифмической оси времени: доля ответов по корзинам. */
function histograms(
  title: string,
  base: Histogram,
  run: Histogram,
  severity: DiffSeverity,
  lang: ChartLang,
  numbers: string,
): string | undefined {
  const w = words(lang)
  const [a, b] = [downscale(base, 2), downscale(run, 2)]
  const [ta, tb] = [histogramTotal(a), histogramTotal(b)]
  // Только нулевые ответы (`zero`) — рисовать нечего.
  if (ta === 0 || tb === 0 || a.scale !== b.scale || a.counts.length === 0 || b.counts.length === 0) return undefined
  const height = 130
  const left = 8
  const right = W - 48
  const top = 18
  const bottom = height - 22
  const lo = Math.min(a.offset, b.offset)
  const hi = Math.max(a.offset + a.counts.length, b.offset + b.counts.length)
  const x = scale(lo, hi, left, right)
  const share = (h: Histogram, total: number) => h.counts.map((count, i) => [h.offset + i, count / total] as const)
  const peak = Math.max(...share(a, ta).map(([, v]) => v), ...share(b, tb).map(([, v]) => v))
  const y = scale(0, peak * 1.1, bottom, top)
  const steps = (points: ReadonlyArray<readonly [number, number]>) =>
    points.map(([i, v], k) => `${k === 0 ? `M${x(i)},${bottom}` : ""}L${x(i)},${y(v)}L${x(i + 1)},${y(v)}`).join("") +
    `L${x(points[points.length - 1]![0] + 1)},${bottom}`
  const msAt = (index: number) => 2 ** (index / 2 ** a.scale) / 1000
  // Метки 1–2–5 в пределах оси, не теснее 40 px: так у узкого распределения (200–420 мс) они тоже есть.
  const ladder = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 20_000, 50_000, 100_000]
  const at = (ms: number) => x(Math.log2(ms * 1000) * 2 ** a.scale)
  const ticks = ladder
    .filter((ms) => ms >= msAt(lo) && ms <= msAt(hi))
    .reduce<number[]>(
      (kept, ms) => (kept.length === 0 || at(ms) - at(kept[kept.length - 1]!) >= 40 ? [...kept, ms] : kept),
      [],
    )
  const tick = (ms: number) =>
    `<line x1="${at(ms)}" y1="${bottom}" x2="${at(ms)}" y2="${bottom + 4}" stroke="${GRID}"/><text x="${at(ms)}" y="${height - 6}" text-anchor="middle" fill="${TEXT}">${esc(msText(ms, lang))}</text>`
  const color = RUN[severity]
  return svg(
    height,
    `${title}: ${lang === "ru" ? "распределения" : "distributions"} ${w.before} / ${w.now}${numbers === "" ? "" : `, ${numbers}`}`,
    `<text x="0" y="10" fill="currentColor">${esc(title)}</text><text x="${W}" y="10" text-anchor="end" fill="${TEXT}">┄ ${w.before}  ━ ${w.now}</text>
<line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="${GRID}"/>${ticks.map(tick).join("")}
<path d="${steps(share(a, ta))}" fill="none" stroke="${BASE}" stroke-width="2" stroke-dasharray="4 3"/>
<path d="${steps(share(b, tb))}" fill="none" stroke="${color}" stroke-width="2"/>`,
  )
}

/** График одного вывода; undefined — для этого вывода данных на график не хватает. */
export function findingChart(
  finding: DiffFinding,
  summary: ChartSummary,
  /** Выдержанные удержания прогона — из сравнения (`RunComparison.holds`). */
  holds: ReadonlyArray<StageSummary>,
  options: ChartOptions | ChartLang = {},
): string | undefined {
  const previous = summary.previous
  if (previous === undefined) return undefined
  const o = typeof options === "string" ? { lang: options } : options
  const lang = o.lang ?? "en"
  const rate = o.rate ?? itPerSecond
  const name = o.name ?? ((operation: string) => operation)
  const ru = lang === "ru"
  const ms = (value: number) => msText(value, lang)
  const p95s = (base: number, run: number) => `p95 ${words(lang).before} ${ms(base)}, ${words(lang).now} ${ms(run)}`
  const ladderOf = () => {
    const base = (previous.stages ?? []).map((s) => [s.rate, s.p95] as const)
    const run = holds.map((s) => [s.target_rps, s.latency_ms.p95] as const)
    return base.length >= 2 && run.length >= 2 ? { base, run } : undefined
  }
  switch (finding.rule) {
    case "limit_change": {
      const l = ladderOf()
      return l === undefined
        ? dumbbells(
            [{ label: ru ? "предел" : "limit", base: finding.base_rps, run: finding.run_rps }],
            rate,
            finding.severity,
            lang,
          )
        : ladders(
            l.base,
            l.run,
            {
              base: finding.base_rps,
              ...(finding.run_rps > 0 ? { run: finding.run_rps } : {}),
              title: ru ? "p95 по частоте, предел — вертикаль" : "p95 by rate, the limit as a vertical",
            },
            finding.severity,
            { lang, rate },
          )
    }
    case "stage_latency": {
      const l = ladderOf()
      if (l === undefined) return undefined
      return ladders(
        l.base,
        l.run,
        {
          run: finding.rate,
          title: ru ? `p95 по частоте, удержание ${rate(finding.rate)}` : `p95 by rate, hold ${rate(finding.rate)}`,
        },
        finding.severity,
        { lang, rate },
      )
    }
    case "latency_change":
      return dumbbells(
        [
          {
            label:
              finding.scope === "all"
                ? ru
                  ? "все запросы"
                  : "all requests"
                : finding.scope === "operation"
                  ? name(finding.name)
                  : finding.name,
            base: finding.base,
            run: finding.run,
            allowed: finding.allowed,
          },
        ],
        ms,
        finding.severity,
        lang,
      )
    case "stream_shift": {
      const label =
        finding.metric === "first_text"
          ? ru
            ? "первый текст"
            : "first text"
          : finding.metric === "tpot"
            ? "TPOT"
            : ru
              ? "ответ WebSocket"
              : "WebSocket reply"
      const firstEvent = previous.stream?.first_event === true
      const pair =
        finding.metric === "first_text"
          ? [
              previous.stream?.first_text_hist,
              firstEvent ? summary.stream?.first_event_hist : summary.stream?.first_text_hist,
            ]
          : finding.metric === "tpot"
            ? [previous.stream?.tpot_hist, summary.stream?.tpot_hist]
            : [undefined, undefined]
      return (
        (pair[0] !== undefined && pair[1] !== undefined
          ? histograms(label, pair[0], pair[1], finding.severity, lang, p95s(finding.base, finding.run))
          : undefined) ??
        dumbbells(
          [{ label: `p95 ${label}`, base: finding.base, run: finding.run, allowed: finding.allowed }],
          ms,
          finding.severity,
          lang,
        )
      )
    }
    case "voice_shift": {
      if (finding.metric !== "turn") {
        return outcomes(
          finding.metric === "no_audio"
            ? ru
              ? "ходы без звука"
              : "turns without audio"
            : ru
              ? "ходы по таймауту"
              : "turns that timed out",
          finding.base,
          finding.run,
          finding.severity,
          lang,
        )
      }
      const label = ru ? "пауза хода" : "voice turn pause"
      const [a, b] = [previous.voice?.turn_hist, summary.voice?.turn_hist]
      return (
        (a !== undefined && b !== undefined
          ? histograms(label, a, b, finding.severity, lang, p95s(finding.base, finding.run))
          : undefined) ??
        dumbbells(
          [{ label: `p95 ${label}`, base: finding.base, run: finding.run, allowed: finding.allowed }],
          ms,
          finding.severity,
          lang,
        )
      )
    }
    case "shape_shift": {
      const stage =
        finding.rate === undefined ? undefined : (previous.stages ?? []).find((s) => s.rate === finding.rate)
      const runStage =
        finding.rate === undefined
          ? undefined
          : holds.find((s) => Math.abs(s.target_rps - finding.rate!) <= 0.05 * finding.rate!)
      const [a, b] =
        stage !== undefined
          ? [stage.latency_hist, runStage?.latency_hist]
          : [previous.latency_hist, summary.latency_hist]
      if (a === undefined || b === undefined) return undefined
      return histograms(ru ? "распределение задержки" : "latency distribution", a, b, finding.severity, lang, "")
    }
    case "phase_shift": {
      const t = previous.timing_p95
      const now = summary.timing_ms
      if (t === undefined || now === undefined) return undefined
      const names = ru
        ? { dial: "соединение", wait: "ожидание", receive: "получение" }
        : { dial: "connect", wait: "wait", receive: "receive" }
      const rows = [
        ...(t.dial === undefined || now.dial === undefined
          ? []
          : [{ label: `p95 ${names.dial}`, base: t.dial, run: now.dial.p95 }]),
        { label: `p95 ${names.wait}`, base: t.wait, run: now.wait.p95 },
        { label: `p95 ${names.receive}`, base: t.receive, run: now.receive.p95 },
      ]
      return dumbbells(rows, ms, finding.severity, lang)
    }
    case "new_error_reason":
      return outcomes(`${name(finding.operation)}: ${finding.reason}`, 0, finding.rate, finding.severity, lang)
    case "error_rate_change":
      return outcomes(
        ru ? `ошибки ${name(finding.operation)}` : `errors in ${name(finding.operation)}`,
        finding.base,
        finding.run,
        finding.severity,
        lang,
      )
    case "cache_change":
      return outcomes(
        ru ? `попадания в кэш ${name(finding.operation)}` : `cache hits in ${name(finding.operation)}`,
        finding.base,
        finding.run,
        finding.severity,
        lang,
      )
    case "finish_shift":
      return outcomes(
        ru ? "обрезано по длине" : "cut at the length limit",
        finding.base,
        finding.run,
        finding.severity,
        lang,
      )
    default:
      return undefined
  }
}
