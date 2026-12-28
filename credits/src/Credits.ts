import * as Schema from "effect/Schema"

/** Whole credits: money is never fractional, so every rule stays exact. */
export const Credits = Schema.Int
