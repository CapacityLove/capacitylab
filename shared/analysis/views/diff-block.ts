// Блок «Сравнение» (run-comparison, D4): полоса факторов и до шести выводов, у каждого — текст и свой SVG-график.
// HTML строкой: его вставляют и HTML-отчёт (shared/analysis/report.ts), и кабинет (страница прогона и /account/compare).
import { findingChart, type ChartLang } from "./diff-chart.js"
import { factorText, findingText } from "./diff-text.js"
import {
  runComparisonOf,
  SHOWN_FINDINGS,
  type DiffFinding,
  type DiffOptions,
  type Factor,
  type RunComparison,
} from "./diff.js"
import type { Summary } from "../summary.js"

const esc = (text: string) =>
  text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;")

// Иконки Lucide (ban, tag, info) — штрихом текущего цвета.
const ICON = {
  blocks: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
  explains:
    '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5"/>',
  note: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
} as const
const icon = (effect: Factor["effect"]) =>
  `<svg class="diff-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[effect]}</svg>`

const SEVERITY = {
  en: { bad: "worse", warn: "check", good: "better" },
  ru: { bad: "хуже", warn: "проверить", good: "лучше" },
} as const

/** Стили блока: на токенах кабинета с запасными значениями для отдельного отчёта (те же, что у графиков). */
export const DIFF_BLOCK_CSS = `.diff-factors{list-style:none;padding:0;margin:.5rem 0;display:flex;flex-wrap:wrap;gap:6px 14px;font-size:.9rem}
.diff-factors li{display:flex;gap:5px;align-items:center}.diff-factors .blocks{color:var(--destructive,#c2361b)}.diff-factors .note,.diff-factors .explains{color:var(--muted-foreground,#666)}
.diff-findings{list-style:none;padding:0;margin:.5rem 0;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(360px,100%),1fr));gap:16px}
.diff-findings.list{display:flex;flex-direction:column;gap:8px}
.diff-findings li{display:flex;flex-direction:column;gap:6px;min-width:0}.diff-findings .diff-chart{max-width:100%;height:auto;color:var(--foreground,#1a1a1a)}
.diff-sev{font-weight:600;margin-right:6px}.diff-sev.bad{color:var(--destructive,#c2361b)}.diff-sev.warn{color:var(--warning,#8a5300)}.diff-sev.good{color:var(--success,#3b6500)}`

export type DiffBlockOptions = {
  /** У скольких первых выводов рисовать график (страница прогона — у главного; по умолчанию у всех показанных). */
  readonly charts?: number
  /** Показать все выводы, а не первые шесть (страница сравнения). */
  readonly all?: boolean
  /** Правила, для которых график уже есть на странице (кривая ёмкости, «было → стало» по операциям): без своего. */
  readonly drawnElsewhere?: ReadonlySet<DiffFinding["rule"]>
  /** Факторы, которые страница уже называет сама (предупреждения сравнения). */
  readonly omitFactor?: (factor: Factor) => boolean
  /** Ссылка на полный список, когда выводов больше показанных. */
  readonly moreHref?: string
  readonly rate?: (perSecond: number) => string
  readonly name?: (operation: string) => string
}

/**
 * Блок сравнения из готового сравнения. Пусто, если выводов нет и ничего не запрещено: норма без бейджей. Без выводов
 * при запрещающем факторе — только полоса факторов, без «ничего не изменилось»: сравнения не было.
 */
export function diffBlockHtml(
  comparison: Pick<RunComparison, "factors" | "findings" | "unchanged" | "holds">,
  summary: Parameters<typeof findingChart>[1],
  lang: ChartLang = "en",
  options: DiffBlockOptions = {},
): string {
  const text = {
    lang,
    ...(options.rate === undefined ? {} : { rate: options.rate }),
    ...(options.name === undefined ? {} : { name: options.name }),
  }
  const findings = comparison.findings.filter((f) => findingText(f, text) !== "")
  const factors = comparison.factors.filter((f) => factorText(f, lang) !== "" && options.omitFactor?.(f) !== true)
  // Без выводов блок нужен только ради запрета, и только если его видно: запрет, который страница уже назвала сама
  // (`omitFactor`), — тоже пусто, даже если рядом остались тег или время суток.
  if (findings.length === 0 && !factors.some((f) => f.effect === "blocks")) return ""
  const strip =
    factors.length === 0
      ? ""
      : `<ul class="diff-factors">${factors.map((f) => `<li class="${f.effect}">${icon(f.effect)}<span>${esc(factorText(f, lang))}</span></li>`).join("")}</ul>`
  const shown = options.all === true ? findings : findings.slice(0, SHOWN_FINDINGS)
  const charts = options.charts ?? shown.length
  const list =
    shown.length === 0
      ? ""
      : `<ul class="diff-findings${charts <= 1 ? " list" : ""}">${shown
          .map((f, i) => {
            const chart =
              i < charts && options.drawnElsewhere?.has(f.rule) !== true
                ? (findingChart(f, summary, comparison.holds, text) ?? "")
                : ""
            return `<li><p><span class="diff-sev ${f.severity}">${SEVERITY[lang][f.severity]}</span>${esc(findingText(f, text))}</p>${chart}</li>`
          })
          .join("")}</ul>`
  const more = findings.length - shown.length
  const moreText = lang === "ru" ? `ещё выводов: ${more}` : `${more} more findings`
  const rest = [
    more > 0
      ? options.moreHref === undefined
        ? esc(moreText)
        : `<a href="${esc(options.moreHref)}">${esc(moreText)}</a>`
      : "",
    comparison.unchanged > 0 && shown.length > 0
      ? esc(
          lang === "ru"
            ? `без изменений: ${comparison.unchanged} шагов и сценариев`
            : `${comparison.unchanged} more steps and workflows unchanged`,
        )
      : "",
  ].filter(Boolean)
  return `<section class="diff-block">${strip}${list}${rest.length > 0 ? `<p class="muted">${rest.join("; ")}</p>` : ""}</section>`
}

/** Блок по сводке с `previous` (база прогона); без базы — пусто. */
export function summaryDiffHtml(
  summary: Summary,
  conditions: DiffOptions["conditions"],
  lang: ChartLang = "en",
): string {
  const comparison = runComparisonOf(summary, { conditions })
  return comparison === undefined ? "" : diffBlockHtml(comparison, summary, lang)
}
