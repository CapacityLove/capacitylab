// The run options as written: think time and a Workload model's own rate.
import { Result } from "effect"
import { durationRangeMs, parseDurationSeconds } from "./duration.js"
import type { WorkloadModel } from "./contracts/index.js"

/** The model's default rate: the open model's nominal rate, the closed model's ceiling. */
export function modelRate(model: WorkloadModel): number {
  return model.kind === "open" ? model.nominalRate : model.maxRate
}

/** The closed model's own ramp-up in seconds (0 for the open model or an unreadable value). */
export function modelRampUpSeconds(model: WorkloadModel): number {
  if (model.kind !== "closed" || model.rampUp === undefined) return 0
  const parsed = parseDurationSeconds(String(model.rampUp))
  return Result.isSuccess(parsed) ? parsed.success : 0
}

/** The longest think pause, in milliseconds (10 minutes). */
const MAX_THINK_MS = 600_000

/** `2s`, `500ms` or a uniform range `1s-5s` → milliseconds, at most 10 minutes. */
export function parseThink(input: string): Result.Result<Readonly<{ minMs: number; maxMs: number }>, string> {
  const range = durationRangeMs(input)
  if (range === undefined) return Result.fail(`Invalid think "${input}" (use e.g. 2s, 500ms or a range 1s-5s)`)
  const [minMs, maxMs] = range
  if (maxMs < minMs) return Result.fail(`think "${input}": the range goes from the shorter pause to the longer`)
  if (maxMs > MAX_THINK_MS) return Result.fail(`think "${input}": at most 10 minutes`)
  return Result.succeed({ minMs, maxMs })
}
