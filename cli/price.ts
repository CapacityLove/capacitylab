// Credits given on the command line: a price ceiling, a key's budget.
import { Result } from "effect"
import { USD_PER_CREDIT, usd } from "../shared/views/units.js"

/** `10` is credits; `2usd` or `'$2'` is dollars, rounded down to whole credits. */
export function parseCredits(raw: string): Result.Result<number, string> {
  const match = /^(\$)?(\d+(?:\.\d+)?)(usd)?$/iu.exec(raw.trim())
  const dollars = match?.[1] !== undefined || match?.[3] !== undefined
  const value = Number(match?.[2])
  if (match === null || (!dollars && !Number.isInteger(value)))
    return Result.fail(`"${raw}": use whole credits, e.g. 10, or dollars, e.g. 2usd`)
  // A cent is not exact in binary: 0.15 / 0.05 is 2.999….
  return Result.succeed(dollars ? Math.floor(value / USD_PER_CREDIT + 1e-9) : value)
}

/** `40 credits ($2.00)` */
export const creditsText = (credits: number): string =>
  `${credits} ${credits === 1 ? "credit" : "credits"} (${usd(credits)})`
