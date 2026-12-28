// Числа, которые движок на Go и TypeScript держат каждый у себя: разойтись они могут только молча, поэтому тест читает
// константы из исходников Go и сверяет их с TS и со схемой сводки.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { workflowProgramBounds } from "../shared/program/workflow-model"
import { workflowLeafId } from "../cli/contracts/workflow-program"
import leafIds from "../generator/engine/testdata/golden/leaf-ids.json"
import { LIVE_STAGES_LIMIT } from "../shared/analysis/progress"
import {
  INVALID_SECOND_MS,
  MAX_INVALID_SECONDS_SHARE,
  MAX_UNSENT_DISPATCH_SHARE,
  MIN_INVALID_SECONDS,
} from "../shared/analysis/self-check"
import { BOUNDARY_SLACK_ITERATIONS, MAX_HEALTHY_FAILED_RATE, MIN_HEALTHY_DELIVERED } from "../shared/analysis/stages"
import {
  SERIES_MOVES_MAX,
  SERIES_OPERATIONS_MAX,
  SERIES_WORKFLOWS_MAX,
  Summary,
  SUMMARY_MAX_BYTES,
} from "../shared/analysis/summary"
import { ROOMS_FAIL_SHARE } from "../shared/analysis/verdict"
import {
  ADAPTIVE_HOLD_SHORTEST_SECONDS,
  ADAPTIVE_HOLD_TRANSITION_SECONDS,
  ROOM_SEAT_LIMIT_SECONDS,
  SEARCH_PAUSE_MAX_CAP_SECONDS,
  SEARCH_PAUSE_SECONDS,
  SEARCH_PRECISION,
} from "../shared/load-plan"
import { PROGRESS_MAX_BYTES } from "../src/runs"

const engine = join(import.meta.dirname, "../generator/engine/internal")

/** Константа пакета Go числом: литерал или произведение; длительность — в секундах. Нет такой — ошибка. */
function goConst(pkg: string, name: string): number {
  const values = readdirSync(join(engine, pkg))
    .filter((file) => file.endsWith(".go") && !file.endsWith("_test.go"))
    .flatMap((file) => [
      ...readFileSync(join(engine, pkg, file), "utf8").matchAll(
        new RegExp(`^(?:const |\\t)${name}\\s*= ([^/\\n]+)`, "gm"),
      ),
    ])
    .map((match) => match[1]!.trim())
  if (values.length !== 1) throw new Error(`${pkg}: ${values.length} constants named ${name}`)
  return values[0]!.split(" * ").reduce((product, factor) => {
    const value = { "time.Second": 1, "time.Minute": 60 }[factor] ?? Number(factor.replaceAll("_", ""))
    if (!Number.isFinite(value)) throw new Error(`${pkg}.${name}: cannot read ${values[0]}`)
    return product * value
  }, 1)
}

describe("числа движка и TypeScript совпадают", () => {
  it.each([
    ["search", "MinPrecision", SEARCH_PRECISION.min],
    ["search", "MaxPrecision", SEARCH_PRECISION.max],
    ["search", "MinHoldMax", ADAPTIVE_HOLD_SHORTEST_SECONDS],
    ["search", "Pause", SEARCH_PAUSE_SECONDS],
    ["search", "PauseMaxCap", SEARCH_PAUSE_MAX_CAP_SECONDS],
    ["runner", "holdTransition", ADAPTIVE_HOLD_TRANSITION_SECONDS],
    ["runner", "roomSeatLimit", ROOM_SEAT_LIMIT_SECONDS],
    ["summary", "InvalidSecondMs", INVALID_SECOND_MS],
    ["summary", "InvalidStageShare", MAX_INVALID_SECONDS_SHARE],
    ["summary", "MinInvalidSeconds", MIN_INVALID_SECONDS],
    ["summary", "UnsentDispatchShare", MAX_UNSENT_DISPATCH_SHARE],
    ["summary", "MaxBytes", SUMMARY_MAX_BYTES],
    ["summary", "SeriesWorkflowsMax", SERIES_WORKFLOWS_MAX],
    ["summary", "SeriesStepsMax", SERIES_OPERATIONS_MAX],
    ["summary", "GameMovesMax", SERIES_MOVES_MAX],
    ["verdict", "MaxHealthyFailedRate", MAX_HEALTHY_FAILED_RATE],
    ["verdict", "MinHealthyDelivered", MIN_HEALTHY_DELIVERED],
    ["verdict", "BoundarySlackIterations", BOUNDARY_SLACK_ITERATIONS],
    ["verdict", "RoomsFailShare", ROOMS_FAIL_SHARE],
    ["workflow", "maxProgramDepth", workflowProgramBounds.depth],
  ])("%s.%s", (pkg, name, expected) => {
    expect(goConst(pkg, name)).toBe(expected)
  })

  it("полка короче holdShortest движка — короче ADAPTIVE_HOLD_SHORTEST_SECONDS", () => {
    const shortest =
      goConst("runner", "holdTransition") + goConst("runner", "holdWindows") * goConst("runner", "holdWindow")
    expect(shortest).toBe(ADAPTIVE_HOLD_SHORTEST_SECONDS)
  })

  it("снимок хода помещается в пределы Worker", () => {
    expect(goConst("job", "SnapshotMax")).toBeLessThanOrEqual(PROGRESS_MAX_BYTES)
    expect(goConst("runner", "liveLimit")).toBeLessThanOrEqual(LIVE_STAGES_LIMIT)
  })
})

/** Список или имя длиннее, чем пускает схема, Worker отвергает вместе со всей сводкой (или теряет ключ). */
describe("пределы списков сводки движка — пределы схемы", () => {
  type Node = Readonly<{
    maxItems?: number
    maxLength?: number
    maxProperties?: number
    items?: Node
    properties?: Record<string, Node>
  }>
  const fields = (Schema.toJsonSchemaDocument(Summary).schema as Node).properties!
  const failure = fields.failures!.items!.properties!
  it.each([
    ["summary", "maxTimeline", fields.timeline?.maxItems],
    ["summary", "maxExemplars", fields.exemplars?.maxItems],
    ["summary", "maxStatuses", fields.statuses?.maxProperties],
    ["summary", "maxReasons", failure.reasons?.maxProperties],
    ["summary", "maxBackground", fields.background?.maxItems],
    ["summary", "maxBreached", fields.slo_stop?.properties?.breached?.maxItems],
    ["summary", "maxCacheRows", fields.cache_hits?.maxItems],
    ["summary", "maxWorkflowRows", fields.workflows?.maxItems],
    ["summary", "maxNameLen", failure.operation?.maxLength],
    ["plan", "MaxCapabilities", fields.capabilities_used?.maxItems],
  ])("%s.%s", (pkg, name, expected) => {
    expect(goConst(pkg, name)).toBe(expected)
  })
})

// Разойдутся id — запрос шага не найдёт свой предел, и каждая итерация упадёт с workflow_requests_exhausted.
it("id шага структурной программы тот же, что у движка (TestLeafIDCorpus)", () => {
  expect(leafIds.cases.map((c) => workflowLeafId(c.workflow, c.step))).toEqual(leafIds.cases.map((c) => c.leaf))
})
