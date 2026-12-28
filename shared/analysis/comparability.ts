// Один предикат сравнимости для сравнения с прошлым прогоном («previous»), разброса («noise») и
// операторской истории. Чистые данные без D1: сравнение берёт факты из сводки, история — из
// денормализованных колонок runs.
import { DEFAULT_REGION } from "../run-limits"
import { runFlaw, unsentShare } from "./run-flaw"
import { MIN_HEALTHY_DELIVERED } from "./stages"
import type { SharedSummary } from "./verdict"

export type ComparabilityReason =
  | "smoke"
  | "unfinished"
  | "no_summary"
  | "overlapped"
  | "other_origin"
  | "other_region"
  | "run_flaw"
  | "slo_stop"
  | "overloaded"
  | "private_reports"

/** Публичная часть спеки, нужная фактам сравнимости (структурно совпадает с PublicRunSpec). */
export type ComparableSpec = {
  readonly target_origin?: string
  readonly target_origins?: ReadonlyArray<string>
  readonly region?: string
  readonly regions?: ReadonlyArray<{ readonly region: string; readonly weight: number }>
  readonly digest: string
  readonly rps: number
  readonly duration_s: number
  readonly planned_iterations: number
  readonly smoke: boolean
  readonly overlapped?: boolean
  readonly private_reports?: boolean
}

export type ComparableFactsInput = {
  readonly status?: string
  readonly hasSummary?: boolean
  readonly runFlaw?: string | null
  readonly sloStopped?: boolean | number | null
  readonly unsentShare?: number | null
}

export type ComparableFacts = {
  readonly status: string
  readonly hasSummary: boolean
  readonly smoke: boolean
  readonly overlapped?: boolean
  readonly targetOrigins: readonly string[]
  readonly region: string
  readonly digest: string
  readonly rps: number
  readonly durationS: number
  readonly plannedIterations: number
  readonly runFlaw?: string
  readonly sloStopped?: boolean
  readonly unsentShare?: number
  readonly privateReports?: boolean
}

/**
 * Единая сборка ComparableFacts: из PublicRunSpec + статус/сводка или из лёгкой строки истории с
 * денормализованными колонками. Нормализует пустые значения в одном месте.
 */
export function comparableFactsOf(spec: ComparableSpec, input: ComparableFactsInput = {}): ComparableFacts {
  const runFlaw = input.runFlaw === null || input.runFlaw === "" ? undefined : input.runFlaw
  const sloStopped = input.sloStopped === null || input.sloStopped === undefined ? undefined : Boolean(input.sloStopped)
  const unsentShare =
    input.unsentShare === null || input.unsentShare === undefined ? undefined : Number(input.unsentShare)
  return {
    status: input.status ?? "done",
    hasSummary: input.hasSummary ?? true,
    smoke: spec.smoke,
    overlapped: spec.overlapped === true,
    targetOrigins: originsKeyOf(spec),
    region: regionKeyOf(spec),
    digest: spec.digest,
    rps: spec.rps,
    durationS: spec.duration_s,
    plannedIterations: spec.planned_iterations,
    ...(runFlaw === undefined ? {} : { runFlaw }),
    ...(sloStopped === undefined ? {} : { sloStopped }),
    ...(unsentShare === undefined ? {} : { unsentShare }),
    ...(spec.private_reports === true ? { privateReports: true } : {}),
  }
}

/** Факты из summary/2: те же колонки, что пишутся в runs при приёмке результата. */
export function comparableFactsFromSummary(
  spec: ComparableSpec,
  summary: SharedSummary,
  status = "done",
): ComparableFacts {
  const columns = comparabilityColumnsOf(summary)
  return comparableFactsOf(spec, {
    status,
    hasSummary: true,
    runFlaw: columns.runFlaw,
    sloStopped: columns.sloStopped,
    unsentShare: columns.unsentShare,
  })
}

export type Comparability = {
  readonly comparable: boolean
  readonly same_scenario: boolean
  readonly same_schedule: boolean
  readonly reasons: readonly ComparabilityReason[]
}

/**
 * Регион плана как в сравнении: один код или отсортированные доли с сокращёнными весами; без поля — fra.
 * Осознанная постоянная совместимость: старые runs.spec (40 строк в D1 на 2026-12-15) региона не хранят;
 * убрать fallback после их перезаписи/истечения (#517).
 */
export function regionKeyOf(spec: {
  readonly region?: string
  readonly regions?: ReadonlyArray<{ readonly region: string; readonly weight: number }>
}): string {
  if (spec.regions === undefined) return spec.region ?? DEFAULT_REGION
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
  const divisor = spec.regions.reduce((common, part) => gcd(common, part.weight), 0) || 1
  return [...spec.regions]
    .sort((a, b) => a.region.localeCompare(b.region))
    .map((part) => `${part.region}:${part.weight / divisor}`)
    .join(",")
}

export function originsKeyOf(spec: {
  readonly target_origin?: string
  readonly target_origins?: ReadonlyArray<string>
}): string[] {
  return [...(spec.target_origins ?? (spec.target_origin === undefined ? [] : [spec.target_origin]))].sort()
}

/** Факты сводки для записи в runs: runFlaw === null — недостатка нет; классифицирован по slo_stopped/unsent_share. */
export function comparabilityColumnsOf(summary: SharedSummary): {
  readonly runFlaw: string | null
  readonly sloStopped: boolean
  readonly unsentShare: number
} {
  return {
    runFlaw: runFlaw(summary) ?? null,
    // Остановленный или помеченный сценарием прогон и прогон, чью нагрузку меняли на ходу, — такая же не база.
    sloStopped:
      summary.slo_stop !== undefined || summary.scenario_stop !== undefined || (summary.control ?? []).length > 0,
    unsentShare: unsentShare(summary),
  }
}

const reasonsInOrder: readonly ComparabilityReason[] = [
  "smoke",
  "unfinished",
  "no_summary",
  "overlapped",
  "other_origin",
  "other_region",
  "run_flaw",
  "slo_stop",
  "overloaded",
  "private_reports",
]

/**
 * Единый предикат предыдущего/сравнимого прогона. digest и расписание не входят в comparable: они дают
 * флаги same_scenario/same_schedule. Явная/закреплённая база comparison обходит предикат отдельно.
 */
export function comparableReason(current: ComparableFacts, candidate: ComparableFacts): Comparability {
  const found = new Set<ComparabilityReason>()
  if (candidate.smoke) found.add("smoke")
  if (candidate.status !== "done") found.add("unfinished")
  if (!candidate.hasSummary) found.add("no_summary")
  if (candidate.overlapped === true) found.add("overlapped")
  if (
    originsKeyOf({ target_origins: candidate.targetOrigins }).join(" ") !==
    originsKeyOf({ target_origins: current.targetOrigins }).join(" ")
  )
    found.add("other_origin")
  if (candidate.region !== current.region) found.add("other_region")
  if (candidate.runFlaw !== undefined && candidate.runFlaw !== "") found.add("run_flaw")
  if (candidate.sloStopped === true) found.add("slo_stop")
  if (candidate.unsentShare !== undefined && candidate.unsentShare > 1 - MIN_HEALTHY_DELIVERED) found.add("overloaded")
  if (candidate.privateReports === true) found.add("private_reports")
  const reasons = reasonsInOrder.filter((reason) => found.has(reason))
  return {
    comparable: reasons.length === 0,
    same_scenario: candidate.digest === current.digest,
    same_schedule:
      candidate.rps === current.rps &&
      candidate.durationS === current.durationS &&
      candidate.plannedIterations === current.plannedIterations,
    reasons,
  }
}

/**
 * Нагрузка пары распределялась по адресам цели по-разному. Объясняет разницу чисел, а не запрещает сравнение: база
 * старого движка правила не сообщает.
 */
export function dnsSelectDiffers(
  base: string | undefined,
  run: string | undefined,
): { key: string; base?: string; run?: string } | undefined {
  if (base === run) return undefined
  return { key: "dns.select", ...(base === undefined ? {} : { base }), ...(run === undefined ? {} : { run }) }
}

/** Параметры `$vars`, у которых в паре разные значения: сценарий тот же, а разницу чисел они объясняют. */
export function variablesDiffer(
  base: Readonly<Record<string, string>> = {},
  run: Readonly<Record<string, string>> = {},
): { key: string; base?: string; run?: string }[] {
  return [...new Set([...Object.keys(base), ...Object.keys(run)])]
    .filter((name) => base[name] !== run[name])
    .map((name) => ({
      key: `$vars.${name}`,
      ...(base[name] === undefined ? {} : { base: base[name] }),
      ...(run[name] === undefined ? {} : { run: run[name] }),
    }))
}

/** Прогоны на разных окружениях: сценарий тот же, а цель и её размеры — нет. */
export function environmentDiffers(
  base: string | undefined,
  run: string | undefined,
): { key: string; base?: string; run?: string } | undefined {
  if (base === run) return undefined
  return { key: "environment", ...(base === undefined ? {} : { base }), ...(run === undefined ? {} : { run }) }
}

/** Строгий поднабор для noise: тот же сценарий и то же расписание. */
export const noiseComparable = (result: Comparability): boolean =>
  result.comparable && result.same_scenario && result.same_schedule
