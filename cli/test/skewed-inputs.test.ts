import { describe, expect, test } from "bun:test"
import { Result, Schema } from "effect"
import { dataGeneratorSchema } from "../../shared/program/program"

const decode = Schema.decodeUnknownResult(dataGeneratorSchema)
const refusal = (input: unknown) => {
  const decoded = decode(input)
  return Result.isFailure(decoded) ? String(decoded.failure) : undefined
}

describe("uneven inputs", () => {
  test("what works", () => {
    for (const input of [
      { kind: "row", data: "t", order: "random", skew: { zipf: 1 } },
      { kind: "row", data: "t", order: "random", weight: "sales", count: 3 },
      { kind: "pick", from: "$steps.list.outputs.items", weight: "sales" },
      { kind: "random", min: 0, max: 9, distribution: "normal", mean: 5, stddev: 2 },
      { kind: "random", min: 1, max: 1_000_000, distribution: "zipf", zipf: 1.2 },
      { kind: "naughty" },
      { kind: "naughty", sets: ["paths"], order: "random" },
    ])
      expect(refusal(input)).toBeUndefined()
  })
  test("what is refused, and why", () => {
    for (const [input, why] of [
      [{ kind: "row", data: "t", order: "sequential", skew: { zipf: 1 } }, "order: random"],
      [{ kind: "row", data: "t", order: "random", skew: { zipf: 1 }, weight: "w" }, "not both"],
      [{ kind: "row", data: "t", order: "random", groupBy: "a", weight: "w" }, "groupBy"],
      [{ kind: "row", data: "t", order: "random", skew: { zipf: 3 } }, "2"],
      [{ kind: "random", min: 0, max: 9, distribution: "normal", mean: 5 }, "stddev"],
      [{ kind: "random", min: 5, max: 9, distribution: "exponential", mean: 5 }, "above it"],
      [{ kind: "random", min: 0, max: 1e9, distribution: "zipf" }, "1,000,000"],
      [{ kind: "random", min: 0, max: 9, mean: 5 }, "goes with"],
      [{ kind: "naughty", sets: ["bombs"] }, "unicode"],
    ] as const)
      expect(refusal(input)).toContain(why)
  })
})
