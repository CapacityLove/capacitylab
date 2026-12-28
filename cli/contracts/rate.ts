import { Schema } from "effect"

/** A whole number of milli-RPS, zero allowed (a stage may start from rest). */
export function isWholeMilliRpsOrZero(value: number): boolean {
  if (!Number.isFinite(value) || value < 0) return false
  const milli = value * 1000
  const rounded = Math.round(milli)
  return Number.isSafeInteger(rounded) && Math.abs(milli - rounded) <= 1e-6
}

const wholeMilliRpsOrZero = Schema.makeFilter(isWholeMilliRpsOrZero, {
  message: "RPS must be non-negative and representable in whole milli-RPS increments",
})

/** A non-negative rate representable in whole milli-RPS: a schedule's start or target. */
export const rpsSchema = Schema.Finite.check(wholeMilliRpsOrZero)

/** A positive rate on the same grid. */
export const positiveRpsSchema = rpsSchema.check(Schema.isGreaterThan(0))
