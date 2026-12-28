/** The UTC day and month of a moment, as numbers that only grow: what a key's spending is counted by. */
export const periodsOf = (at: number): { readonly day: number; readonly month: number } => {
  const date = new Date(at)
  return { day: Math.floor(at / 86_400_000), month: date.getUTCFullYear() * 12 + date.getUTCMonth() }
}

/** When the next UTC day or month begins. */
export const nextPeriodAt = (period: "day" | "month", at: number): number => {
  const date = new Date(at)
  return period === "day"
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
    : Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
}
