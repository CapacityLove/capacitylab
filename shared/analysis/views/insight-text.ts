// Английский текст вывода — один для отчёта, терминала и кабинета (русский кабинета — в src/ui/insights.tsx).
import { formatNumber, formatShare } from "../../views/units"
import type { Insight } from "./insights"

const num = (value: number, digits = 0) => formatNumber(value, "en", digits)
const pct = (share: number) => formatShare(share, "en")
const ms = (value: number) => `${num(value)} ms`
const times = (ratio: number) => `${num(ratio, 1)}×`

/** Доля транзакций плана через операцию, если известна. */
const through = (share: number | undefined) =>
  share === undefined ? "" : `; ${pct(share)} of transactions go through it`

/** Текст вывода: что увидели и что делать; `nameOf` — имя операции из плана. */
export function insightTextEn(
  insight: Insight,
  nameOf: (id: string) => string = (id) => id,
): readonly [seen: string, todo: string] {
  switch (insight.rule) {
    case "not_delivered":
      return [
        `Stage ${insight.stage}: the generator did not deliver the load${insight.why === undefined ? "" : ` — ${insight.why}`}`,
        insight.advice === undefined
          ? "Its numbers are not about the target: run it again"
          : `Its latency is an upper bound, not the target's: ${insight.advice}`,
      ]
    case "slo_stop":
      return [
        `Stopped by the SLO${insight.stage === null ? "" : ` at stage ${insight.stage}`}${insight.held === null ? "" : `; held ${insight.held}`}`,
        "Look for the bottleneck at that stage",
      ]
    case "errors": {
      const who = insight.operation === "" ? "The run" : nameOf(insight.operation)
      const why = insight.reason === null ? "" : `, mostly ${insight.reason}`
      return [
        `${who}: ${pct(insight.rate)} errors${why}${through(insight.transactions)}`,
        "Check the operation's errors in the table",
      ]
    }
    case "fast_fail_distortion":
      return [
        `Errors are faster than OK answers: err p50 ${ms(insight.err_p50_ms)} vs OK ${ms(insight.ok_p50_ms)} (${pct(insight.failed_rate)} errors)`,
        "Read OK latency separately from the errors",
      ]
    case "timeout_distortion":
      return [
        `Timeouts inflate the tail: err p95 ${ms(insight.err_p95_ms)} vs OK ${ms(insight.ok_p95_ms)}, overall p99 ${ms(insight.total_p99_ms)}`,
        "Read the OK p95/p99 separately",
      ]
    case "low_connection_reuse":
      return [
        `Connection reuse ${pct(insight.reuse_rate)} (${insight.new_conns} new of ${insight.requests} requests)${insight.stage_drop === undefined ? "" : `; dropped on ${insight.stage_drop.to_stage} from ${pct(insight.stage_drop.from_rate)} to ${pct(insight.stage_drop.to_rate)}`}`,
        "Check keep-alive on the server and proxy before raising RPS",
      ]
    case "stage_carryover":
      return [
        `Stage ${insight.stage}: the queue did not drain before it started${insight.pause_end_in_flight === undefined ? "" : ` (${num(insight.pause_end_in_flight, 1)} in flight at pause end)`}`,
        "Let the queue drain or lower RPS",
      ]
    case "retrograde_throughput":
      return [
        `Goodput fell ${pct(insight.drop)} from ${insight.from_stage} to ${insight.to_stage} while in-flight grew ${times(insight.to_in_flight_avg / Math.max(0.01, insight.from_in_flight_avg))}`,
        "Stay below the collapse and confirm with a soak",
      ]
    case "failure_onset":
      return insight.kind === "queue_before_errors"
        ? [
            `Stage ${insight.stage}: errors followed a p95 rise ${num(insight.lead_s ?? 0, 1)} s earlier`,
            "The target queued up: lower RPS and check the pool",
          ]
        : [
            `Stage ${insight.stage}: errors began at once without a p95 rise`,
            "Looks like a rate limit or WAF: check the codes and limits",
          ]
    case "attribution":
      return [
        `p95 degradation +${num(insight.delta_p95_ms)} ms: ${insight.scope === "region" ? `region ${insight.region ?? "?"}` : "common origin"}`,
        "Look for the cause in that scope, not the whole setup",
      ]
    case "regional_tail_spread":
      return [
        `Region ${insight.region}: p99−p50 tail ${num(insight.spread_ms)} ms vs ${num(insight.other_median_spread_ms)} ms elsewhere`,
        "Look for a local problem in that region",
      ]
    case "odd_machine":
      return [
        `Generator machine ${insight.name} is worse than the other ${insight.others}: p95 ${ms(insight.p95_ms)}, errors ${pct(insight.failed_rate)}`,
        "Suspect that machine or its network before the target",
      ]
    case "rate_limited":
      return [
        `Answers 429 grew to ${pct(insight.share)} at ${insight.stage} (${pct(insight.first_share)} on the first stage): a rate limiter may be answering`,
        `It would see ${insight.addresses === 1 ? "one address of ours" : `${insight.addresses} of our addresses`}: let the load through or raise its limit, then compare`,
      ]
    case "knee":
      return [
        `Knee at ${insight.stage}: p95 ${ms(insight.p95)}, ${times(insight.ratio)} the start`,
        "The limit is the stage before it",
      ]
    case "timing_phase":
      return [
        `Phase ${insight.phase} explains ${pct(insight.share)} of p95 growth (+${num(insight.delta_ms)} ms) from ${insight.from_stage} to ${insight.to_stage}`,
        "Look for the bottleneck in that HTTP phase",
      ]
    case "tail_shape":
      return insight.kind === "tail_only"
        ? [
            `The tail grew faster than the median: p99 ×${num(insight.p99_ratio, 1)}, p50 ×${num(insight.p50_ratio, 2)}`,
            "Check locks, pool, GC or contention",
          ]
        : [
            `The whole curve shifted: p50 ×${num(insight.p50_ratio, 1)}, p99 ×${num(insight.p99_ratio, 1)}`,
            "Check CPU, SQL or network saturation",
          ]
    case "coordinated_omission":
      return [
        `${nameOf(insight.operation)}: slot wait added ~${num(insight.queue_delay_p95_ms)} ms (intended p95 ${ms(insight.intended_p95_ms)} vs actual ${ms(insight.actual_p95_ms)})`,
        "Coordinated omission: read intended latency and cap in-flight",
      ]
    case "drift":
      return [
        `p95 drift: ${ms(insight.start_p95_ms)} → ${ms(insight.end_p95_ms)}${insight.slope_ms_per_min === undefined ? "" : ` (+${num(insight.slope_ms_per_min, 1)} ms/min)`}${insight.eta_to_slo_min === undefined ? "" : `, ETA to SLO ~${num(insight.eta_to_slo_min)} min`}`,
        "Look for a leak or growing queue, confirm with a soak",
      ]
    case "changepoint": {
      const delta = `${insight.delta_p95_ms >= 0 ? "+" : ""}${num(insight.delta_p95_ms)}`
      return [
        `p95 step ${insight.delta_p95_ms >= 0 ? "up" : "down"} at ${num(insight.at_s)} s: ${ms(insight.before_p95_ms)} → ${ms(insight.after_p95_ms)} (${delta} ms)`,
        insight.delta_p95_ms >= 0
          ? "Look for an event or degradation at that moment"
          : "Check what improved: cache, scaling or released resources",
      ]
    }
    case "periodic_spikes":
      return [
        `Periodic p99 spikes every ~${num(insight.period_s)} s (${insight.count} times, peak ${ms(insight.peak_p99_ms)})`,
        "Look for GC, checkpoint or cron at that period",
      ]
    case "bimodal":
      return [
        `${insight.operation === undefined ? "Latency" : nameOf(insight.operation)}: two modes ${ms(insight.modes[0].center_ms)} (${pct(insight.modes[0].share)}) and ${ms(insight.modes[1].center_ms)} (${pct(insight.modes[1].share)})`,
        "Check cache hit/miss, retries or a sick node",
      ]
    case "payload_anomaly":
      return [
        `Response size of ${nameOf(insight.operation)} changed ${num(insight.from_bytes)} → ${num(insight.to_bytes)} B (×${num(insight.ratio, 2)})`,
        "Check response compression and payload",
      ]
    case "faster":
      return [
        `${nameOf(insight.operation)}: p95 ${ms(insight.from)} → ${ms(insight.to)}, faster than the load${through(insight.transactions)}`,
        "Start with this operation",
      ]
    case "cache":
      return [
        `${nameOf(insight.operation)}: ${pct(insight.share)} of answers from a cache${through(insight.transactions)}`,
        "The load misses the server: bypass the cache",
      ]
    case "holds":
      return ["Every stage held without errors", "Raise the load in the next run"]
  }
}

/** Вывод одной строкой: «Knee at s3: p95 900 ms, 3× the start. The limit is the stage before it.» */
export const insightLineEn = (insight: Insight): string => {
  const [seen, todo] = insightTextEn(insight)
  return `${seen}. ${todo}.`
}
