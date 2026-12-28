// Доля хороших ответов против цели: интервал Уилсона и наименьшая выборка. Те же числа считает движок (см. verdict.ts).

/** Квантиль нормального распределения для двустороннего 95% интервала. */
export const WILSON_Z = 1.959963984540054

/**
 * Исход ступени по одному SLO. `unmeasured` — в сводке нет того, что судит SLO: ни замера, ни нарушения; это не pass.
 * `not_delivered` (у ступени) — генератор не довёз нагрузку, SLO не проверялись.
 */
export type ShareOutcome = "pass" | "fail" | "inconclusive" | "too_few" | "unmeasured"

/** 95% интервал Уилсона для доли good из n. */
export function wilson(good: number, n: number): { readonly lo: number; readonly hi: number } {
  if (n <= 0) return { lo: 0, hi: 1 }
  const p = good / n
  const z2 = WILSON_Z * WILSON_Z
  const den = 1 + z2 / n
  const center = (p + z2 / (2 * n)) / den
  const half = (WILSON_Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den
  return { lo: Math.max(0, center - half), hi: Math.min(1, center + half) }
}

/**
 * Наименьшее n, при котором pass вообще возможен: n/(n+z²) ≥ target ⇔ n ≥ target·z²/(1−target).
 * 73 для 0,95 и 381 для 0,99.
 */
export function minSample(target: number): number {
  if (!(target > 0 && target < 1)) throw new RangeError("minSample: target must be in (0, 1)")
  return Math.ceil((target * WILSON_Z * WILSON_Z) / (1 - target) - 1e-9)
}

/** Исход утверждения «доля good из n ≥ target» (p95 < T: good — ответы ≤ T, target 0,95). */
export function judgeShare(good: number, n: number, target: number): ShareOutcome {
  if (n < minSample(target)) return "too_few"
  const { lo, hi } = wilson(good, n)
  if (lo >= target) return "pass"
  if (hi < target) return "fail"
  return "inconclusive"
}
