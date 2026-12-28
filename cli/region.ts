/**
 * Where a cloud run's load comes from: the region of the generator machine. There is no default.
 * It is written with the scenario (`x-capacitylab-load.region`) or given as `--region`; the
 * service knows which regions exist and refuses an unknown one with the list.
 */
import { nearestName } from "../shared/analysis/suggest.js"
import { REGION_CITIES } from "../shared/regions.js"
import { MAX_PARTS, MAX_REGIONS, MIN_REGION_SHARE, RUN_LIMITS } from "../shared/run-limits.js"
import { Predicate, Result } from "effect"

const REGION = /^[a-z]{3}$/u
export const REGIONS_DOC = "https://capacitylab.dev/docs/access.md#regions"

/** A city or a misspelt code to its region. */
function suggested(raw: unknown): string {
  if (typeof raw !== "string") return ""
  const names = Object.entries(REGION_CITIES).flatMap(([code, city]) => [code, city])
  const near = nearestName(raw, names)
  const code = Object.keys(REGION_CITIES).find((key) => key === near || REGION_CITIES[key] === near)
  return code === undefined ? "" : ` — did you mean ${code}?`
}

/** A region code as the service names them: three lowercase letters, e.g. fra, iad, sin. */
export function parseRegion(raw: unknown): Result.Result<string, string> {
  return typeof raw === "string" && REGION.test(raw)
    ? Result.succeed(raw)
    : Result.fail(
        `region is a three-letter code of where the load comes from, e.g. fra (Frankfurt) or iad (Virginia)${suggested(raw)}; the list: ${REGIONS_DOC}`,
      )
}

/** What `check` and a cloud run say when neither the document nor `--region` names a region. */
export const REGION_MISSING = `no region: a cloud run needs to know where its load comes from. Add \`region: "fra"\` to x-capacitylab-load (or pass --region); for load from several places at once, \`regions: {fra: 60, iad: 40}\` (or --regions fra:60,iad:40); the list: ${REGIONS_DOC}`

/** Several regions with weights: the plan is split between generators in these regions by weight. */
export type RegionWeights = Readonly<Record<string, number>>

export { MAX_PARTS, MIN_REGION_SHARE } from "../shared/run-limits.js"

const REGIONS_HELP = `regions maps region codes to weights, e.g. {fra: 60, iad: 30, sin: 10}: whole numbers from 1 to 100, at most ${MAX_REGIONS} regions, each at least 5% of the total; the list: ${REGIONS_DOC}`

/** `x-capacitylab-load.regions` (a map) or `--regions fra:60,iad:30` (a string). */
export function parseRegions(raw: unknown): Result.Result<RegionWeights, string> {
  let entries: Array<[string, unknown]>
  if (typeof raw === "string") {
    entries = raw.split(",").map((item) => {
      const match = /^([a-z]{3}):(\d{1,3})$/u.exec(item)
      return match === null ? ["", item] : [match[1]!, Number(match[2])]
    })
  } else if (Predicate.isObject(raw)) {
    entries = Object.entries(raw)
  } else {
    return Result.fail(REGIONS_HELP)
  }
  if (entries.length === 0 || entries.length > MAX_REGIONS) return Result.fail(REGIONS_HELP)
  const weights: Record<string, number> = {}
  for (const [code, weight] of entries) {
    if (!REGION.test(code) || code in weights) return Result.fail(REGIONS_HELP)
    if (typeof weight !== "number" || !Number.isInteger(weight) || weight < 1 || weight > 100)
      return Result.fail(REGIONS_HELP)
    weights[code] = weight
  }
  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0)
  const small = Object.entries(weights).find(([, weight]) => weight / total < MIN_REGION_SHARE)
  if (small !== undefined) return Result.fail(`region ${small[0]} carries less than 5% of the plan; ${REGIONS_HELP}`)
  return Result.succeed(weights)
}

/** Each region's share of the plan, in the order written. */
export function regionShares(weights: RegionWeights): ReadonlyArray<Readonly<{ region: string; share: number }>> {
  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0)
  return Object.entries(weights).map(([region, weight]) => ({ region, share: weight / total }))
}

/** `fra 60%, iad 30%, sin 10%`; with a rate, each region's part of it: `fra 60% (12 it/s)`. */
export function describeRegions(weights: RegionWeights, rate?: number): string {
  return regionShares(weights)
    .map(
      ({ region, share }) =>
        `${region} ${+(share * 100).toFixed(1)}%${rate === undefined ? "" : ` (${+(rate * share).toFixed(2)} it/s)`}`,
    )
    .join(", ")
}

/** The region a smoke run goes from: the heaviest, the first written among equals (as the service picks). */
export function heaviestRegion(weights: RegionWeights): string {
  return Object.entries(weights).reduce((best, entry) => (entry[1] > best[1] ? entry : best))[0]
}

/** `machines` of the document or a profile, or `--machines 4`: equal machines in one region. */
export function parseMachines(raw: unknown): Result.Result<number, string> {
  const value = typeof raw === "string" && /^\d{1,2}$/u.test(raw) ? Number(raw) : raw
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_PARTS
    ? Result.succeed(value)
    : Result.fail(
        `machines is how many generator machines of one region share the load: a whole number from 1 to ${MAX_PARTS} (a key allows ${RUN_LIMITS.machines.default} unless raised); leave it out and the service takes as many as the load needs`,
      )
}

/** `machineSize` of the document or `--machine-size 4`: CPUs of a generator machine. */
export function parseMachineSize(raw: unknown): Result.Result<1 | 2 | 4, string> {
  const value = typeof raw === "string" ? Number(raw) : raw
  return value === 1 || value === 2 || value === 4
    ? Result.succeed(value)
    : Result.fail(
        "machineSize is how many CPUs a generator machine has: 1, 2 or 4; leave it out and the service takes the smallest that carries the load",
      )
}

export const MACHINES_AND_REGIONS =
  "machines does not go with regions: a run from several regions has one machine in each. Keep one of them."

/** What a folder says when it names both a region and regions. */
export const REGION_AND_REGIONS =
  "x-capacitylab-load has both region and regions: keep one. region is a single generator; regions splits the plan between several."
