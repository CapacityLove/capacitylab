import type { RunDisplay } from "../src/api/cabinet"
import { liveFailuresOf } from "../shared/analysis/progress"
import type { LiveState } from "../src/coordinator/live"
import type { RunRow } from "../src/db"
import { previousDetailsOf } from "../shared/analysis/previous"
import type { Summary } from "../shared/analysis/summary"

// Прогон для модели страницы (runViewOf): два workflow, две операции, ступени 5 и 10 итер/с.
export const T0 = 1_800_000_000_000
export const RUN_ID = "0123456789abcdef0123456789abcdef"
export const BASE_ID = "fedcba9876543210fedcba9876543210"

export const runSpec = (extra: Record<string, unknown> = {}) => ({
  title: "Поиск и главная",
  target_origin: "https://shop.example.com",
  digest: "digest-run-view",
  workflows: [{ id: "browse", name: "Просмотр", steps: 2 }],
  rps: 10,
  duration_s: 30,
  planned_iterations: 225,
  smoke: false,
  region: "fra",
  tags: ["release"],
  operations: [
    { id: "op_search", name: "Поиск", method: "GET", path: "/search" },
    { id: "op_home", name: "Главная", method: "GET", path: "/home" },
  ],
  stop_conditions: {
    windowSeconds: 10,
    conditions: [{ label: "p95", bounds: [{ metric: "latency", percentile: 95, maxMs: 200 }] }],
  },
  schedule: [
    {
      id: "browse",
      phases: [
        { startsAfterSeconds: 0, durationSeconds: 15, startRateMilli: 5_000, rateMilli: 5_000 },
        { startsAfterSeconds: 15, durationSeconds: 15, startRateMilli: 10_000, rateMilli: 10_000 },
      ],
    },
  ],
  graph: {
    workflows: [
      {
        id: "browse",
        role: "load",
        arrivals: { kind: "open" },
        maxInFlight: 40,
        phases: [
          { id: "s5", startsAfterSeconds: 0, durationSeconds: 15, startRateMilli: 5_000, rateMilli: 5_000 },
          { id: "s10", startsAfterSeconds: 15, durationSeconds: 15, startRateMilli: 10_000, rateMilli: 10_000 },
        ],
        program: {
          id: "browse",
          name: "Просмотр",
          steps: [
            { stepId: "a", operationId: "op_search" },
            { stepId: "b", operationId: "op_home" },
          ],
        },
      },
    ],
    operations: [
      { id: "op_search", method: "GET", path: "/search" },
      { id: "op_home", method: "GET", path: "/home" },
    ],
  },
  ...extra,
})

const latency = { avg: 20, min: 5, med: 18, p90: 30, p95: 35, p99: 50, max: 90 }

const stage = (id: string, rate: number, search: number, home: number) => ({
  id,
  duration_s: 15,
  start_rps: rate,
  target_rps: rate,
  requests: rate * 30,
  business_operations: rate * 15,
  failed_rate: 0,
  latency_ms: { med: 10, p95: 40, p99: 60 },
  planned: rate * 15,
  unsent_dispatch: 0,
  unsent_slot: 0,
  steps: [
    { operation: "op_search", requests: rate * 15, failed: 0, latency_ms: { med: search / 2, p95: search } },
    { operation: "op_home", requests: rate * 15, failed: 0, latency_ms: { med: home / 2, p95: home } },
  ],
})

export const summaryOfRun = (search = 300) => ({
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 450,
  failed_rate: 0,
  rps_actual: 15,
  duration_s: 30,
  latency_ms: latency,
  statuses: { "2xx": 450 },
  business_operations: 225,
  unsent_dispatch: 0,
  unsent_slot: 0,
  stages: [stage("s5", 5, 100, 50), stage("s10", 10, search, 55)],
  operations: [
    {
      operation: "op_search",
      method: "GET",
      path: "/search",
      requests: 225,
      latency_ms: { med: 100, p95: search, p99: 400 },
    },
    { operation: "op_home", method: "GET", path: "/home", requests: 225, latency_ms: { med: 25, p95: 55, p99: 70 } },
  ],
  timeline_series: { workflows: ["browse"], operations: ["op_search", "op_home"] },
  timeline: [0, 10, 20].map((t_s) => ({
    t_s,
    seconds: 10,
    sent: 150,
    failed: 0,
    rps: 15,
    med_ms: 10,
    p99_ms: 40,
    in_flight: 1,
    tx: [75],
    tx_total: 75,
    op_sent: [75, 75],
    op_failed: [0, 0],
    op_p95_ms: [100 + t_s, 50],
  })),
})

/** Та же сводка с базой сравнения: в базе поиск отвечал вдвое быстрее. */
export const summaryWithBase = () => {
  const base = summaryOfRun(150)
  return {
    ...summaryOfRun(),
    previous: {
      run_id: BASE_ID,
      finished_at: T0 - 86_400_000,
      requests: base.requests,
      failed_rate: base.failed_rate,
      rps_actual: base.rps_actual,
      p95_ms: base.latency_ms.p95,
      p99_ms: base.latency_ms.p99,
      ...previousDetailsOf(base as unknown as Summary, undefined),
    },
  }
}

export const runRowOf = (over: { spec?: Record<string, unknown> } & Partial<Omit<RunRow, "spec">> = {}): RunRow =>
  ({
    id: RUN_ID,
    seq: 7,
    keyId: "key",
    status: "running",
    price: 1,
    source: null,
    refunded: 0,
    createdAt: T0 - 5_000,
    claimedAt: T0,
    finishedAt: null,
    stopRequestedAt: null,
    armedUntil: null,
    t0Ms: T0,
    overlapped: false,
    error: null,
    ...over,
    spec: JSON.stringify(runSpec(over.spec)),
  }) as unknown as RunRow

export const noParts: LiveState = { points: [], snapshot: {}, stages: [] }

/** Ход на 12-й секунде: 5 итер/с, один провал. */
export const livePartsOfRun = (): LiveState => {
  const points = [2, 4, 6, 8, 10].map((t_s) => ({
    t_s,
    seconds: 2,
    sent: 20,
    failed: t_s === 8 ? 1 : 0,
    p99_ms: 60,
    tx: [10],
    tx_total: 10,
    op_sent: [10, 10],
    op_failed: [0, 0],
    op_p95_ms: [90, 40],
  }))
  const snapshot = {
    elapsed_s: 12,
    in_flight: 3,
    transactions_total: 50,
    transactions: [{ workflow: "browse", iterations: 50 }],
    series: { workflows: ["browse"], operations: ["op_search", "op_home"] },
    operations: [
      {
        operation: "op_search",
        sent: 50,
        failed: 1,
        recent_p95_ms: 90,
        p50_ms: 30,
        p95_ms: 90,
        p99_ms: 120,
        max_ms: 200,
      },
      { operation: "op_home", sent: 50, failed: 0, recent_p95_ms: 40, p50_ms: 12, p95_ms: 40, p99_ms: 60, max_ms: 80 },
    ],
  }
  return {
    points,
    snapshot,
    failures: liveFailuresOf(snapshot),
    stages: [],
    signals: { queue_buildup: { stage_id: "s5" } },
  }
}

export const display = (query = "", cookie = ""): RunDisplay => ({
  params: new URLSearchParams(query),
  columns: undefined,
  now: T0 + 12_000,
  cookie,
})
