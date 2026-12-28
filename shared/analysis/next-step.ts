// Серверная (без CompiledExecutionSpec и локальных команд CLI) часть «следующего шага» и статуса прогона.
// Чистые функции над summary/2: используются CLI и операторским досье.
import { measuredStages } from "./measured"
import { runHeld } from "./run-flaw"
import { detectSoakDrift, type SoakDrift } from "./stages"
import type { SharedSummary } from "./verdict"
import type { StructuredFinding } from "./findings"
import { heldStagesOf, heldTargetRps } from "./staircase"
import { type Insight, type InsightsOptions, triggeredInsightsOf } from "./views/insights"

/** Минимальная форма ответа GET /runs, нужная статусу без LOAD/ и compiled-плана. */
export type NextStepRun = {
  readonly status: string
  readonly summary: SharedSummary | null
  readonly target?: {
    readonly smoke?: boolean
    readonly duration_s?: number
    readonly rps?: number
    readonly closed?: { readonly users: number }
    readonly origins?: readonly string[]
    readonly origin?: string
  }
}

/** Частота в совете: целая как есть, иначе два знака. */
export const rateArg = (value: number) => String(Number(value.toFixed(2)))
/** Длительность, как её принимает команда: 3h, 90m или 45s. */
export const durationArg = (seconds: number) =>
  seconds % 3600 === 0 ? `${seconds / 3600}h` : seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`

function cacheDominated(summary: SharedSummary): { hits: number } | undefined {
  const steps = summary.cache_hits ?? []
  const hits = steps.reduce((sum, step) => sum + step.hits, 0)
  return steps[0] !== undefined && summary.requests > 0 && hits * 2 > summary.requests ? { hits } : undefined
}

/** Программа завершена: последний шаг — короткий релизный прогон с гейтом. */
export const programCompleteStep = (release: string) =>
  `the program is complete for now. Re-test every release with a short run and a gate, by hand or in CI if your user agrees (every run is charged; https://capacitylab.dev/docs/ci.md):` +
  release +
  `\n  Re-test after infrastructure changes and before a planned peak, and every 1-3 months take the load profile (mix, nominalRate) again from fresh traffic data: https://capacitylab.dev/docs/workload-profile.md`

/** Постоянный прогон с дрейфом p95 не прошёл: найти утечку и повторить его же; `command` — с нагрузкой, без длительности. */
export function driftStep(drift: SoakDrift, seconds: number, command: string): string {
  const soak = seconds >= 3600
  return `${soak ? "the soak" : "this run"} did not pass: p95 drifted up from ${Math.round(drift.start_p95_ms)} ms (q1) to ${Math.round(drift.end_p95_ms)} ms (q4) at a constant load, so the service degrades over time and the program is not complete. Look for a leak or a growing queue (memory, connections, caches, growing tables or queues), fix it, then repeat the same ${soak ? "soak" : "run"}:\n  ${command} --duration ${durationArg(seconds)}${soak ? " --detach" : ""}`
}

/** Статус без LOAD/: законченный постоянный прогон с дрейфом не прошёл; устойчивый soak вит. */
export function statusNextStep(run: NextStepRun): string | undefined {
  const s = run.summary
  if (
    s === null ||
    run.status !== "done" ||
    !runHeld(s) ||
    run.target?.smoke === true ||
    measuredStages(s.stages).length > 1
  )
    return undefined
  const seconds = run.target?.duration_s ?? s.duration_s
  const closed = run.target?.closed
  const rps = run.target?.rps
  const rate = rps !== undefined ? rateArg(rps) : undefined
  const origins = run.target?.origins ?? (run.target?.origin === undefined ? [] : [run.target.origin])
  const command = `capacitylab-load run <LOAD> ${origins.length === 1 ? `--target ${origins[0]}` : "<the same --target flags>"}`
  const sameSetup = (or: string) => `\n  (use the LOAD/ folder, targets and --secrets-file this run started with${or})`
  const drift = detectSoakDrift(s)
  if (drift !== undefined) {
    const load = closed !== undefined ? `--users ${closed.users}` : `--rps ${rate ?? "<the same rate>"}`
    return `${driftStep(drift, seconds, `${command} --cloud ${load}`)}${sameSetup(", or its run profile")}`
  }
  if (seconds < 3600 || closed !== undefined || cacheDominated(s) !== undefined) return undefined
  const fields = `rps: ${rate ?? "<the soak's rate>"}, duration: 10m, gate: true`
  return programCompleteStep(
    `\n  Keep it in LOAD/ as x-capacitylab-load.runs.release: {${fields}} (or update the one it has), then run --profile release, e.g.` +
      `\n  ${command} --cloud --profile release` +
      sameSetup(""),
  )
}

/** Нагрузка, которую советует диагноз; команду под модель прогона строит CLI. */
export type SuggestedLoad =
  | { readonly kind: "search"; readonly from: number; readonly to: number }
  /** Без `rate` — та же частота, что у этого прогона. */
  | { readonly kind: "constant"; readonly rate?: number; readonly seconds: number }

/** Диагноз, который решает следующий шаг раньше программы испытаний. */
export type NextStepDiagnosis = StructuredFinding & {
  readonly rule: "next_step"
  readonly doc: string
  /** Что случилось — начало `message`. */
  readonly problem: string
  /** Чем заменить общий совет, когда есть команда: текст перед ней и нагрузка. */
  readonly retry?: { readonly text: string; readonly load: SuggestedLoad }
}

const DIAGNOSE = "https://capacitylab.dev/docs/diagnose-result.md"
const OPTIMIZE = "https://capacitylab.dev/docs/optimize-by-archetype.md"

/**
 * Диагноз, с которым рано идти дальше по программе: недренированная очередь, перенос очереди, слабое
 * переиспользование соединений, искажение ошибками, обвал goodput и дрейф со сроком до SLO. Один для досье и CLI;
 * CLI добавляет к нему только команду.
 */
export function nextStepDiagnosis(
  summary: SharedSummary,
  options: InsightsOptions & {
    /** У закрытой модели выдержано число пользователей, а не частота. */
    readonly closed?: boolean
  },
): NextStepDiagnosis | undefined {
  const { search } = summary
  // Выдержанный уровень: у поиска комнат это комнаты, у закрытой модели его нет; `held` — только если это частота.
  const level = options.closed === true ? undefined : heldTargetRps(summary, options.conditions)
  const held = search?.unit === "rooms" ? undefined : level
  const step = (
    finding: Pick<NextStepDiagnosis, "scope" | "evidence" | "doc" | "problem" | "retry">,
    advice?: string,
  ): NextStepDiagnosis => ({
    rule: "next_step",
    severity: "warn",
    ...finding,
    message: advice === undefined ? finding.problem : `${finding.problem} ${advice}`,
  })
  const narrowed =
    level === undefined
      ? {}
      : {
          retry: {
            text: "Repeat a narrowed search around the last pass:",
            load: { kind: "search", from: level * 0.7, to: 1.3 * (search?.first_fail ?? level) },
          } as const,
        }
  const checkTimeouts = "Check the target's timeouts and repeat the run."

  if (search?.decisions.some((d) => d.recovery_timeout === true) === true)
    return step(
      {
        scope: { source: "search.recovery_timeout" },
        evidence: {
          decisions: search.decisions.map((d) => ({
            stage: d.stage,
            outcome: d.outcome,
            recovery_timeout: d.recovery_timeout === true,
          })),
        },
        doc: DIAGNOSE,
        problem:
          "the target did not drain its queue within the recovery pause (recovery_timeout): the next stage may have started on a poisoned queue.",
        ...narrowed,
      },
      checkTimeouts,
    )

  const triggered = triggeredInsightsOf(summary, undefined, options)
  const insight = <R extends Insight["rule"]>(rule: R) =>
    triggered.find((i): i is Extract<Insight, { readonly rule: R }> => i.rule === rule)

  const carryover = insight("stage_carryover")
  if (carryover !== undefined)
    return step(
      {
        scope: { stage: carryover.stage },
        evidence: { stage: carryover.stage, reason: carryover.reason },
        doc: DIAGNOSE,
        problem: `the queue did not drain before stage ${carryover.stage} (stage_carryover): the stage may have inherited earlier load.`,
        ...narrowed,
      },
      checkTimeouts,
    )

  const reuse = insight("low_connection_reuse")
  if (reuse !== undefined)
    return step({
      scope: { scope: "run" },
      evidence: { reuse_rate: reuse.reuse_rate, new_conns: reuse.new_conns, requests: reuse.requests },
      doc: OPTIMIZE,
      problem: `connection reuse is ${(reuse.reuse_rate * 100).toFixed(0)}% (${reuse.new_conns} new connections of ${reuse.requests} requests): do not raise RPS until keep-alive is checked on the server/proxy and the connection pool holds.`,
    })

  const fastFail = insight("fast_fail_distortion")
  if (fastFail !== undefined)
    return step({
      scope: { scope: "run" },
      evidence: { kind: fastFail.rule, ok_p50_ms: fastFail.ok_p50_ms, err_p50_ms: fastFail.err_p50_ms },
      doc: DIAGNOSE,
      problem: `fast errors distort the latency mix (error p50 ${Math.round(fastFail.err_p50_ms)} ms vs OK p50 ${Math.round(fastFail.ok_p50_ms)} ms): do not raise RPS until the fast 4xx/5xx responses are understood and fixed.`,
    })

  const thrashing = (summary.stages ?? []).find((stage) => stage.adaptive_hold?.unstable_reason === "live_thrashing")
  const retrograde = insight("retrograde_throughput")
  if (thrashing !== undefined || retrograde !== undefined) {
    // Сорвавшаяся ступень могла пройти без ошибок: берём выдержанную ниже неё.
    const collapsed = thrashing ?? summary.stages!.find((stage) => stage.id === retrograde!.to_stage)!
    const below = heldStagesOf(summary, options.conditions).filter((s) => s.target_rps < collapsed.target_rps)
    const base = held === undefined ? undefined : below.at(-1)?.target_rps
    const safe = base === undefined ? undefined : base * 0.8
    const soak =
      safe === undefined
        ? ""
        : `Confirm a soak at 80% of the last rate that held (${rateArg(safe)} it/s) for 20 minutes`
    return step(
      {
        scope:
          thrashing === undefined
            ? { stage: retrograde!.from_stage, to_stage: retrograde!.to_stage }
            : { stage: thrashing.id },
        evidence: {
          kind: thrashing !== undefined ? "live_thrashing" : "retrograde_throughput",
          ...(base === undefined ? {} : { held_rps: base, safe_rps: safe }),
          ...(retrograde === undefined
            ? {}
            : { from_goodput_rps: retrograde.from_goodput_rps, to_goodput_rps: retrograde.to_goodput_rps }),
        },
        doc: OPTIMIZE,
        problem:
          thrashing !== undefined
            ? `stage ${thrashing.id} ended in live thrashing (queue and unanswered responses grew): the safe ceiling is below that point.`
            : `goodput fell from ${retrograde!.from_stage} to ${retrograde!.to_stage} while in-flight grew: the safe ceiling is below that point.`,
        ...(safe === undefined
          ? {}
          : { retry: { text: `${soak}:`, load: { kind: "constant", rate: safe, seconds: 1200 } } as const }),
      },
      safe === undefined ? "Confirm a soak below the collapse after finding the last rate that held." : `${soak}.`,
    )
  }

  // Дрейф без срока до SLO программу не прерывает: он есть среди диагнозов, а soak с ним не засчитывается.
  const drift = insight("drift")
  if (drift?.eta_to_slo_min !== undefined && drift.slope_ms_per_min !== undefined) {
    const minutes = Math.max(1, Math.ceil(drift.eta_to_slo_min * 1.2))
    const soak = `Or confirm with a soak of ${minutes} min`
    return step(
      {
        scope: { scope: "run" },
        evidence: {
          start_p95_ms: drift.start_p95_ms,
          end_p95_ms: drift.end_p95_ms,
          slope_ms_per_min: drift.slope_ms_per_min,
          eta_to_slo_min: drift.eta_to_slo_min,
        },
        doc: "https://capacitylab.dev/docs/monitoring-setup.md",
        problem: `p95 drifts upward (${drift.slope_ms_per_min.toFixed(1)} ms/min) and reaches the SLO in ~${Math.round(drift.eta_to_slo_min)} min: profile for a memory/connection leak.`,
        retry: {
          text: `${soak}:`,
          load: { kind: "constant", ...(held === undefined ? {} : { rate: held }), seconds: minutes * 60 },
        },
      },
      `${soak}.`,
    )
  }
  return undefined
}
