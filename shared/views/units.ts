// Единицы, деньги и цвета кабинета (openspec/changes/archive/2026-12-21-cabinet-layout/design.md, «Единицы, деньги и цвета»).
// Чистые функции: страницы плана, прогона и сравнения берут цвет и подписи отсюда.

/** Курс кредита в долларах — та же цифра, что в landing/site/docs/access.md. */
export const USD_PER_CREDIT = 0.05

/** Цена в долларах с двумя знаками: 1 кредит → `$0.05`, 120 → `$6.00`. */
export const usd = (credits: number): string => `$${(credits * USD_PER_CREDIT).toFixed(2)}`

/** 10 категориальных цветов операций; после десятой — нейтральный серый. */
/** 32 различимых цвета по кругу: первые 8 — серии дизайн-системы CapacityLab (≥3:1 в обеих темах), дальше — классическая палитра Grafana; серый — только «Прочие» и операции вне плана. */
export const OPERATION_PALETTE = [
  "#5e9e00",
  "#0f9ab8",
  "#c48600",
  "#d0477e",
  "#7d63e6",
  "#2f9e7a",
  "#4a7fe0",
  "#a0712d",
  "#508642",
  "#CCA300",
  "#447EBC",
  "#C15C17",
  "#890F02",
  "#0A437C",
  "#6D1F62",
  "#584477",
  "#B7DBAB",
  "#F4D598",
  "#70DBED",
  "#F9BA8F",
  "#F29191",
  "#82B5D8",
  "#E5A8E2",
  "#AEA2E0",
  "#629E51",
  "#E5AC0E",
  "#64B0C8",
  "#E0752D",
  "#BF1B00",
  "#0A50A1",
  "#962D82",
  "#614D93",
] as const
export const OPERATION_GREY = "#a3a3a3"

/** Порядок операций сценария — по первому появлению в плане (`PublicRunSpec.operations`). */
export const scenarioOf = (operations: ReadonlyArray<{ readonly id: string }> | undefined): ReadonlyArray<string> => [
  ...new Set((operations ?? []).map((op) => op.id)),
]

/** Цвет операции: одинаковый на всех страницах сценария; неизвестная или после десятой — серая. */
export function colorOf(operation: string, scenario: ReadonlyArray<string>): string {
  const index = scenario.indexOf(operation)
  return index >= 0 ? OPERATION_PALETTE[index % OPERATION_PALETTE.length]! : OPERATION_GREY
}

export type RateUnit = "tps" | "tpm" | "tph"
export const RATE_UNITS: ReadonlyArray<RateUnit> = ["tps", "tpm", "tph"]
const PER_SECOND: Record<RateUnit, number> = { tps: 1, tpm: 60, tph: 3600 }

/** Единица из cookie отображения; иное — TPS. */
export const rateUnitOf = (value: string | undefined): RateUnit =>
  RATE_UNITS.includes(value as RateUnit) ? (value as RateUnit) : "tps"

/** Частота транзакций в выбранных единицах: итераций в секунду × 60 или × 3600. */
export const inUnit = (perSecond: number, unit: RateUnit): number => perSecond * PER_SECOND[unit]

/** Подпись частоты: «2 400 TPM»; меньше десяти — до двух знаков. */
export function formatRate(perSecond: number, unit: RateUnit, lang: "ru" | "en"): string {
  const value = inUnit(perSecond, unit)
  const digits = value >= 10 ? 0 : 2
  return `${new Intl.NumberFormat(lang === "ru" ? "ru-RU" : "en-US", { maximumFractionDigits: digits }).format(value)} ${unit.toUpperCase()}`
}

const numberFormats = new Map<string, Intl.NumberFormat>()

/** Число по-русски или по-английски: «3 960», «16,5»; `digits` — сколько знаков после запятой не больше. */
export function formatNumber(value: number, lang: "ru" | "en", digits = 0): string {
  const key = `${lang}:${digits}`
  let format = numberFormats.get(key)
  if (format === undefined) {
    format = new Intl.NumberFormat(lang === "ru" ? "ru-RU" : "en-US", {
      maximumFractionDigits: digits,
      minimumFractionDigits: 0,
    })
    numberFormats.set(key, format)
  }
  // Неразрывный узкий пробел ICU меняем на обычный неразрывный: так ровнее в моноширинных столбцах.
  return format.format(value).replace(/ /g, " ")
}

/** Частота: до 100 — с одним знаком («16,5»), дальше целая («120»). */
export const formatTps = (value: number, lang: "ru" | "en"): string => formatNumber(value, lang, value < 100 ? 1 : 0)

/** Доля: «0,4 %», «1,9 %», «12 %»; ноль — «0». */
export function formatShare(share: number, lang: "ru" | "en"): string {
  if (share === 0) return "0"
  const percent = share * 100
  return `${formatNumber(percent, lang, percent < 0.1 ? 2 : percent < 10 ? 1 : 0)}${lang === "ru" ? " %" : "%"}`
}
