// Таблица ёмкости машины (`distributed.capacity-table`): что машина показала на замере и во что это превращается.
// shared/generator-capacity.json собирает `bun scripts/capacity-table.ts` из результатов bench/capacity.sh движка;
// руками его не правят: cli/test/capacity-table.test.ts собирает таблицу заново и сверяет.
import { Result, Schema } from "effect"
import measured from "./generator-capacity.json" with { type: "json" }

const Cpus = Schema.Literals([1, 2, 4, 8])
const Positive = Schema.Finite.check(Schema.isGreaterThan(0))
const Name = Schema.String.check(Schema.isMinLength(1))

/** Доля измеренной ёмкости, которую занимает прогон: остальное — запас на разброс машин. */
export const CAPACITY_SHARE = 0.7
/** Меньше стольких машин за строкой — не замер. */
export const CAPACITY_RUNS_MIN = 5

export const CapacityTable = Schema.Struct({
  engine: Schema.Literals(["go", "blood"]),
  version: Name,
  measured_at: Name,
  region: Name,
  /** Файл результатов, из которого таблица собрана. */
  results: Name,
  rows: Schema.Array(
    Schema.Struct({
      cpus: Cpus,
      memory_mb: Schema.Int.check(Schema.isGreaterThan(0)),
      requests_per_s: Positive,
      new_tls_per_s: Positive,
      connections: Positive,
      mbit_per_s: Positive,
      runs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(CAPACITY_RUNS_MIN)),
      limited_by: Schema.Array(Name),
    }),
  ).check(Schema.isMinLength(3)),
})
export type CapacityTable = typeof CapacityTable.Type
const Tables = Schema.Struct({ tables: Schema.Array(CapacityTable) })

/** Измеренные таблицы; движка нет — его ёмкость пока оценка (generator-size.ts). */
export const CAPACITY_TABLES = Schema.decodeUnknownSync(Tables)(measured).tables

const LADDERS = { keep: "requests_per_s", tls: "new_tls_per_s", hold: "connections", body: "mbit_per_s" } as const

/** Строка результатов: одна ступень одной лестницы на одной машине. */
const Step = Schema.Struct({
  engine: Schema.Literals(["go", "blood"]),
  version: Name,
  measured_at: Name,
  region: Name,
  /** Какая машина: разные машины — разные имена. */
  machine: Name,
  cpus: Cpus,
  memory_mb: Schema.Int,
  ladder: Schema.Literals(["keep", "tls", "hold", "body"]),
  /** Сколько машина показала в единицах колонки, а не сколько у неё просили. */
  value: Schema.Finite,
  /** Ступень засчитана: генератору всего хватало, не ушло ≤ 0,1 %, p99 отставания старта ≤ 5 мс. */
  valid: Schema.Boolean,
  reason: Schema.optionalKey(Name),
})

/** Таблица из результатов: с каждой машины — последняя засчитанная ступень до первой плохой, в строку — худшая из машин. */
export function capacityTableOf(text: string, results: string): Result.Result<CapacityTable, string> {
  const steps: Array<typeof Step.Type> = []
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue
    const step = Schema.decodeUnknownResult(Schema.fromJsonString(Step))(line)
    if (Result.isFailure(step)) return Result.fail(`${results}:${index + 1}: ${step.failure.message}`)
    steps.push(step.success)
  }
  const [first] = steps
  if (first === undefined) return Result.fail(`${results}: no results`)
  if (steps.some(({ engine, version }) => engine !== first.engine || version !== first.version))
    return Result.fail(`${results}: one file is one version of one engine`)
  const rows: Array<CapacityTable["rows"][number]> = []
  for (const cpus of [...new Set(steps.map((step) => step.cpus))].sort((a, b) => a - b)) {
    const size = steps.filter((step) => step.cpus === cpus)
    const row: Record<string, number> = {}
    const reasons = new Set<string>()
    let runs = Number.POSITIVE_INFINITY
    for (const [ladder, column] of Object.entries(LADDERS)) {
      const byMachine = Map.groupBy(
        size.filter((step) => step.ladder === ladder),
        ({ machine }) => machine,
      )
      const best = [...byMachine.values()].map((machine) => {
        const bad = machine.findIndex(({ valid }) => !valid)
        const held = bad === -1 ? machine : machine.slice(0, bad)
        if (bad !== -1) reasons.add(machine[bad]!.reason ?? "unknown")
        return Math.max(0, ...held.map(({ value }) => value))
      })
      if (best.length < CAPACITY_RUNS_MIN)
        return Result.fail(
          `${results}: ${cpus} CPU, ${ladder}: ${best.length} machines measured, at least ${CAPACITY_RUNS_MIN} are needed`,
        )
      if (Math.min(...best) === 0)
        return Result.fail(
          `${results}: ${cpus} CPU, ${ladder}: a machine failed its first step; start the ladder lower`,
        )
      row[column] = Math.floor(Math.min(...best))
      runs = Math.min(runs, best.length)
    }
    rows.push({ cpus, memory_mb: size[0]!.memory_mb, ...row, runs, limited_by: [...reasons].sort() } as never)
  }
  const table = Schema.decodeUnknownResult(CapacityTable)({
    engine: first.engine,
    version: first.version,
    measured_at: first.measured_at,
    region: first.region,
    results,
    rows,
  })
  return Result.mapError(table, ({ message }) => `${results}: 1, 2 and 4 CPUs must be measured: ${message}`)
}
