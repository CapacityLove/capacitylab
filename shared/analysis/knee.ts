// Колено: строка, где величина выросла вдвое от начала и не вернулась. Одно правило для ступеней, стримов и WebSocket.

export type Knee<R> = {
  readonly at: R
  readonly before: R
  /** Величина первой строки: от неё считается рост. */
  readonly base: number
  readonly ratio: number
}

/**
 * Первая строка, где величина выросла ≥ 2× и ≥ `minGrowthMs` от первой, а следующая не вернулась (≥ 1,8×).
 * Строки идут по росту нагрузки; последней строке подтверждение не нужно.
 */
export function kneeOf<R>(
  rows: ReadonlyArray<R>,
  valueOf: (row: R) => number,
  minGrowthMs: number,
): Knee<R> | undefined {
  const base = rows.length < 2 ? 0 : valueOf(rows[0]!)
  if (!(base > 0)) return undefined
  const index = rows.findIndex((row, i) => {
    const value = valueOf(row)
    const next = rows[i + 1]
    return value >= base * 2 && value - base >= minGrowthMs && (next === undefined || valueOf(next) >= base * 1.8)
  })
  return index === -1
    ? undefined
    : { at: rows[index]!, before: rows[index - 1]!, base, ratio: valueOf(rows[index]!) / base }
}
