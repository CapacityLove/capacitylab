/** Какая из машин прогона выбивается; те же правила, что у склейки движка (`summary/outliers.blood`). */
import { median } from "./analytics"
import type { RunMachine } from "./summary"

const MIN_MACHINES = 3
const MIN_REQUESTS = 200
const TIMES = 1.5
const MIN_DELTA = { latency: 10, errors: 0.01 }

/** Дописывает строкам `outlier`. Задержку сравнивают внутри региона; лучшая машина — не выброс. */
export function markOutliers(machines: ReadonlyArray<RunMachine>): RunMachine[] {
  const live = machines.filter((row) => row.requests !== undefined && row.lost_at_s === undefined)
  if (live.length < MIN_MACHINES || live.some((row) => row.requests! < MIN_REQUESTS)) return [...machines]
  const standsOut = (row: RunMachine, others: RunMachine[], least: number, of: (row: RunMachine) => number) => {
    const usual = median(others.map(of))
    return others.length >= MIN_MACHINES - 1 && of(row) > usual * TIMES && of(row) - usual > least
  }
  return machines.map((row) => {
    if (!live.includes(row)) return row
    const others = live.filter((other) => other !== row)
    const near = others.filter(({ region }) => region === row.region)
    const outlier = [
      ...(standsOut(row, near, MIN_DELTA.latency, (x) => x.latency_ms?.p95 ?? 0) ? (["latency"] as const) : []),
      ...(standsOut(row, others, MIN_DELTA.errors, (x) => x.failed_rate ?? 0) ? (["errors"] as const) : []),
    ]
    return outlier.length === 0 ? row : { ...row, outlier }
  })
}

export type OddMachine = Pick<RunMachine, "name" | "region"> &
  Readonly<{ outlier: NonNullable<RunMachine["outlier"]>; p95_ms: number; failed_rate: number; others: number }>

/** Машины с пометкой `outlier`, худшая первой. */
export const oddMachinesOf = (machines: ReadonlyArray<RunMachine> | undefined): OddMachine[] =>
  (machines ?? []).flatMap(({ name, region, outlier, latency_ms, failed_rate }) =>
    outlier === undefined
      ? []
      : [
          {
            name,
            ...(region === undefined ? {} : { region }),
            outlier,
            p95_ms: latency_ms?.p95 ?? 0,
            failed_rate: failed_rate ?? 0,
            others: machines!.length - 1,
          },
        ],
  )
