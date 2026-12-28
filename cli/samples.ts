/**
 * Pre-flight sample-size warnings (non-blocking): warns when a profile or compiled run plans
 * too few iterations for reliable p95 (< 100) or p99 (< 500 when a p99 SLO/stop is declared).
 */
import { limitNeeds, limitTitle } from "../shared/analysis/limits.js"
import { boundOf, isGroupMetric, metricLimits, type LoadPlan, type StopCondition } from "../shared/load-plan.js"
import type { ParsedLoadFolder } from "./folder.js"
import type { CompiledExecutionSpec } from "./spec.js"
import { stageStarts } from "./schedule-forms.js"
import type { StopConditions } from "./stop.js"

export const MIN_P95_ITERATIONS = 100
export const MIN_P99_ITERATIONS = 500

export type SampleWarning = Readonly<{
  scope: string
  plannedIterations: number
  recommended: number
  percentile: 95 | 99
}>

function usesP99(stop?: StopConditions, folder?: ParsedLoadFolder): boolean {
  if (stop?.conditions.some((c) => boundOf(c, "latency")?.percentile === 99)) return true
  const slo = folder?.workload.slo
  if (slo?.aggregate?.latency?.percentile === "p99" || slo?.default?.latency?.percentile === "p99") return true
  return false
}

/** Planned iterations of each stage of a compiled open-model run, or of the whole run. */
export function sampleWarningsForCompiled(compiled: CompiledExecutionSpec, folder?: ParsedLoadFolder): SampleWarning[] {
  if (compiled.smoke) return []
  const needP99 = usesP99(compiled.stopConditions, folder)
  const threshold = needP99 ? MIN_P99_ITERATIONS : MIN_P95_ITERATIONS
  const percentile: 95 | 99 = needP99 ? 99 : 95
  const warnings: SampleWarning[] = []

  const byPhase = new Map<string, number>()
  for (const workflow of compiled.plan.workflows) {
    if (workflow.role === "background" || workflow.arrivals.kind === "once") continue
    for (const phase of workflow.phases) {
      // Отрезок формы судят вместе с остальными, окно без стартов — никак.
      if (phase.shape !== undefined || phase.startRateMilli + phase.rateMilli === 0) continue
      if (phase.measure === false) continue
      const avgRps = (phase.startRateMilli + phase.rateMilli) / 2000
      byPhase.set(phase.id, (byPhase.get(phase.id) ?? 0) + avgRps * phase.durationSeconds)
    }
  }
  if (byPhase.size >= 2) {
    for (const [phaseId, planned] of byPhase) {
      const rounded = Math.round(planned)
      if (rounded < threshold) {
        warnings.push({ scope: `stage ${phaseId}`, plannedIterations: rounded, recommended: threshold, percentile })
      }
    }
  } else if (byPhase.size === 1) {
    const [, planned] = [...byPhase.entries()][0]!
    const rounded = Math.round(planned)
    if (rounded < threshold) {
      warnings.push({ scope: "run", plannedIterations: rounded, recommended: threshold, percentile })
    }
  }
  return warnings
}

/** Check declared profiles in `x-capacitylab-load.runs` for low sample counts during `check`. */
export function sampleWarningsForFolder(folder: ParsedLoadFolder): SampleWarning[] {
  const profiles = folder.profiles
  if (!profiles) return []
  const warnings: SampleWarning[] = []
  for (const [name, profile] of Object.entries(profiles)) {
    const needP99 = usesP99(profile.stop === "none" ? undefined : (profile.stop ?? folder.stop), folder)
    const threshold = needP99 ? MIN_P99_ITERATIONS : MIN_P95_ITERATIONS
    const percentile: 95 | 99 = needP99 ? 99 : 95
    if (profile.stages && profile.stages.length > 0) {
      const starts = stageStarts(profile.stages, profile.startRps)
      profile.stages.forEach((stage, index) => {
        // Отрезок формы судят вместе с остальными.
        if (stage.shape !== undefined) return
        const planned = Math.round(((starts[index]! + stage.targetRps) / 2) * stage.durationSeconds)
        if (stage.measure !== false && planned < threshold) {
          warnings.push({
            scope: `profile ${name} stage ${index + 1}`,
            plannedIterations: planned,
            recommended: threshold,
            percentile,
          })
        }
      })
    } else if (profile.rps !== undefined && profile.durationSeconds !== undefined) {
      const planned = Math.round(profile.rps * profile.durationSeconds)
      if (planned < threshold) {
        warnings.push({ scope: `profile ${name}`, plannedIterations: planned, recommended: threshold, percentile })
      }
    }
  }
  return warnings
}

export const describeSample = ({ plannedIterations, recommended, percentile }: SampleWarning): string =>
  `~${plannedIterations} iterations planned (aim for >= ${recommended} for p${percentile})`

export function formatSampleWarnings(warnings: readonly SampleWarning[]): string | undefined {
  if (warnings.length === 0) return undefined
  const shown = warnings.slice(0, 5)
  const lines = [
    "Sample-size warnings (too few iterations for stable tail percentiles; raise duration or RPS):",
    ...shown.map((warning) => `  - ${warning.scope}: ${describeSample(warning)}`),
  ]
  if (warnings.length > shown.length) lines.push(`  ... and ${warnings.length - shown.length} more`)
  return lines.join("\n")
}

/** Conditions a stage of the plan is too short to pass: `p99.9` needs 3838 answers. A search counts its own stages. */
export function conditionSampleWarnings(plans: readonly LoadPlan[]): string[] {
  return [
    ...new Set(
      plans.flatMap((plan) =>
        plan.search !== undefined
          ? []
          : (plan.stopConditions?.conditions ?? []).flatMap((condition) =>
              metricLimits(condition).flatMap((limit) => {
                // Сколько проходов даст группа, решают ветки и циклы: заранее не сосчитать.
                if (isGroupMetric(limit.metric)) return []
                const needed = limitNeeds(limit)
                const got = answersPerStage(plan, condition, limit.metric === "iteration")
                return needed === 1 || got === undefined || needed <= got
                  ? []
                  : [
                      `${condition.label}: ${limitTitle(limit)} needs ${needed} answers per stage, and the plan gives about ${Math.floor(got)}: it cannot pass`,
                    ]
              }),
            ),
      ),
    ),
  ]
}

/** Answers of the shortest judged stage within a condition: its requests, or its iterations. */
function answersPerStage(plan: LoadPlan, condition: StopCondition, iterations: boolean): number | undefined {
  const byPhase = new Map<string, number>()
  for (const { id, role, arrivals, phases, program } of plan.workflows) {
    if (role === "background" || arrivals.kind !== "open") continue
    if (condition.workflows !== undefined && !condition.workflows.includes(id)) continue
    const steps = program.steps.filter(({ operationId }) => condition.operations?.includes(operationId) ?? true).length
    for (const phase of phases) {
      if (phase.shape !== undefined || phase.measure === false || phase.startRateMilli + phase.rateMilli === 0) continue
      const starts = ((phase.startRateMilli + phase.rateMilli) / 2000) * phase.durationSeconds
      byPhase.set(phase.id, (byPhase.get(phase.id) ?? 0) + starts * (iterations ? 1 : steps))
    }
  }
  return byPhase.size === 0 ? undefined : Math.min(...byPhase.values())
}
