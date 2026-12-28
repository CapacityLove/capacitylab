// Ряды прогонов через API (группа metrics в shared/api.ts, `output.metrics-api`): считает shared/analysis/metrics.ts, здесь —
// разбор параметров, права на прогоны, свой темп и страницы.
import { Result } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import {
  METRIC_POINTS_MAX,
  METRIC_RUNS_MAX,
  type MetricQuery,
  metricRefusal,
  metricSeries,
  METRICS_SCHEMA,
  metricUnit,
  storedStep,
} from "../../shared/analysis/metrics"
import { Api } from "../../shared/api"
import { HttpError } from "../http"
import { limitMetrics } from "../rate-limit"
import { summaryOfRun } from "../summary-store"
import { ownRun, runWithKey } from "./context"

type Raw = Readonly<
  Partial<
    Record<
      "runs" | "metric" | "stat" | "step" | "workflow" | "stage" | "label" | "from" | "to" | "every" | "cursor",
      string | undefined
    >
  >
>

const seconds = (name: string, text: string | undefined): Result.Result<number | undefined, string> => {
  if (text === undefined) return Result.succeed(undefined)
  const value = /^\d{1,7}(?:\.\d{1,3})?s?$/u.test(text) ? Number(text.replace("s", "")) : NaN
  return Number.isNaN(value) ? Result.fail(`${name} takes seconds: 10 or 10s`) : Result.succeed(value)
}

function readQuery(raw: Raw): Result.Result<Readonly<{ ids: string[]; query: MetricQuery; skip: number }>, string> {
  return Result.gen(function* () {
    const ids = [...new Set((raw.runs ?? "").split(",").filter((id) => id !== ""))]
    if (ids.length === 0 || ids.length > METRIC_RUNS_MAX)
      return yield* Result.fail(`runs takes 1 to ${METRIC_RUNS_MAX} run ids, separated by commas`)
    const { metric = "latency", stat = "p95", step, workflow, stage, label } = raw
    const refused = metricRefusal({ metric, stat })
    if (refused !== undefined) return yield* Result.fail(refused)
    const colon = label?.indexOf(":") ?? -1
    if (label !== undefined && colon < 1) return yield* Result.fail("label takes name:value")
    const from = yield* seconds("from", raw.from)
    const to = yield* seconds("to", raw.to)
    if (from !== undefined && to !== undefined && from >= to) return yield* Result.fail("from must be before to")
    const every = (yield* seconds("every", raw.every)) ?? 0
    if (raw.cursor !== undefined && !/^\d{1,6}$/u.test(raw.cursor))
      return yield* Result.fail("cursor is the `next` of the previous answer")
    return {
      ids,
      skip: Number(raw.cursor ?? 0),
      query: {
        metric,
        stat,
        every,
        ...(step === undefined ? {} : { step }),
        ...(workflow === undefined ? {} : { workflow }),
        ...(stage === undefined ? {} : { stage }),
        ...(label === undefined ? {} : { label: { name: label.slice(0, colon), value: label.slice(colon + 1) } }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      },
    }
  })
}

export const MetricsLive = HttpApiBuilder.group(Api, "metrics", (handlers) =>
  handlers.handle("query", ({ query: raw }) =>
    runWithKey(async ({ env, db }, key) => {
      await limitMetrics(env, key.id)
      const read = readQuery(raw)
      if (Result.isFailure(read)) throw new HttpError(400, "invalid_request", `${read.failure}.`)
      const { ids, query, skip } = read.success
      const rows = await Promise.all(ids.map((id) => ownRun(db, key, id)))
      const summaries = await Promise.all(rows.map((row) => summaryOfRun(env.REPORTS, row)))
      const smallest = Math.max(...summaries.map((summary) => (summary === null ? 0 : (storedStep(summary) ?? 0))))
      if (query.every > 0 && query.every < smallest)
        throw new HttpError(
          400,
          "every_too_small",
          `The points of these runs are kept every ${smallest} s: every must be at least that.`,
          { min_every_s: smallest },
        )
      let left = skip
      let room = METRIC_POINTS_MAX
      const names = Object.fromEntries(
        (["step", "workflow", "stage"] as const).flatMap((name) =>
          query[name] === undefined ? [] : [[name, query[name]]],
        ),
      )
      let more = false
      const series = summaries.map((summary, at) => {
        const run = { run_id: ids[at]!, ...names }
        // Прогон ещё идёт или остался без итога.
        if (summary === null) return { ...run, points: [], total: null, n: 0, unavailable: "no_summary" as const }
        const one = metricSeries(summary, query)
        const points = one.points.slice(left, left + room)
        more ||= one.points.length > left + room
        left = Math.max(0, left - one.points.length)
        room -= points.length
        return { ...run, ...one, points }
      })
      return {
        schema: METRICS_SCHEMA,
        metric: query.metric,
        stat: query.stat,
        unit: metricUnit(query, summaries),
        series,
        next: more ? String(skip + METRIC_POINTS_MAX) : null,
      } as const
    }),
  ),
)
