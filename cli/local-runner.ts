// Private Enterprise offline runner: runs a compiled LOAD/ plan with the CapacityLab engine
// (`capacitylab-engine run --plan --summary`) inside the client's network perimeter, zero egress to CapacityLab.
// IMPORTANT: Never import this file from cli/cli.ts (the public CLI is strictly cloud-only).
import { targetUrls } from "../shared/target-urls.js"
import { failedSetup } from "../shared/analysis/setups.js"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { Option, Result, Schema } from "effect"
import { Summary } from "../shared/analysis/summary.js"
import type { CloudRunState, CloudRunSummary } from "./cloud-runner.js"
import { loadOfflineBaseline } from "./report.js"
import type { CompiledExecutionSpec } from "./spec.js"
import { runEngine, type EngineCertificates, type EngineJob, type EngineMachines } from "./engine-process.js"

/** Последняя строка stdout движка (generator/engine/internal/offline). */
const OFFLINE_RESULT_SCHEMA = "capacitylab.offline-result/1"
/** Снимок хода прогона: строка stdout движка раз в секунду (`capacitylab.progress/2`). */
const PROGRESS_SCHEMA = "capacitylab.progress/2"

const EngineProgress = Schema.Struct({
  schema: Schema.Literal(PROGRESS_SCHEMA),
  elapsed_s: Schema.Finite,
  iterations: Schema.Finite,
  in_flight: Schema.Finite,
  stopping: Schema.optionalKey(Schema.Boolean),
  /** The rest is read by liveProgressOf, field by field. */
  sent: Schema.optionalKey(Schema.Unknown),
  failed: Schema.optionalKey(Schema.Unknown),
  p99_ms: Schema.optionalKey(Schema.Unknown),
  transactions_total: Schema.optionalKey(Schema.Unknown),
  operations: Schema.optionalKey(Schema.Unknown),
  media_failed: Schema.optionalKey(Schema.Unknown),
  queue_buildup: Schema.optionalKey(Schema.Unknown),
  stages: Schema.optionalKey(Schema.Unknown),
})
export type EngineProgress = typeof EngineProgress.Type
const EngineResult = Schema.Struct({
  schema: Schema.Literal(OFFLINE_RESULT_SCHEMA),
  outcome: Schema.Literals(["completed", "self_stop", "stopped", "aborted"]),
  reason: Schema.optionalKey(Schema.String),
})
type EngineResult = typeof EngineResult.Type
/** One stdout line of the engine: a progress snapshot, the result, or anything else (its log), which is not ours. */
const decodeEngineLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([EngineProgress, EngineResult])))
const decodeSummary = Schema.decodeUnknownResult(Schema.fromJsonString(Summary))

export type LocalRunOptions = EngineCertificates &
  Readonly<{
    compiled: CompiledExecutionSpec
    /** Secret values by slot (resolveSecrets): the engine gets them in a 0600 file, never in argv or env. */
    secrets: Readonly<Record<string, string>>
    digest?: string
    runId?: string
    tags?: readonly string[]
    /** The offline baseline, read before the engine starts (offlineBaseline). */
    previous?: CloudRunSummary["previous"]
    /** The debug journal's file (`--debug`): the engine creates it and refuses an existing one. */
    journalPath?: string
    /** Подготовка отдельно от нагрузки: ключи движка (`setupArgs`). */
    setupArgs?: readonly string[]
    /** The file of failed requests (`capture`); the engine replaces an existing one. */
    failuresPath?: string
    /** Папка файлов `captures` или начало их имён. */
    capturesTo?: string
    /** The file of details; the engine replaces an existing one. */
    detailPath?: string
    /** The file of raw requests; `overwrite` replaces the one of another run. */
    samplesPath?: string
    overwrite?: boolean
    /** `--source-addresses`: where the engine's connections leave from. */
    sourceAddresses?: string
    /** `--tls-keylog`: the engine appends the TLS keys of its connections to the targets. */
    keylogPath?: string
    /** `--profile-self`: the engine writes where the time of its threads goes. */
    profilePath?: string
    /** `--no-proxy`: не брать прокси из `HTTP_PROXY`, `HTTPS_PROXY` и `NO_PROXY`. */
    noProxy?: boolean
    /** The engine binary ($CAPACITYLAB_ENGINE_BIN through cliEnv); default `capacitylab-engine` on PATH. */
    engineBin?: string
    /** PATH comes from this map (defaults to process.env); nothing else is inherited. */
    env?: Readonly<Record<string, string | undefined>>
    /** Run on several of the operator's machines; this one only coordinates. */
    machines?: EngineMachines
    /** Stops the engine like the operator's first signal. */
    signal?: AbortSignal
    /** Run next to another run on this machine; both reports say so. */
    allowParallel?: boolean
    /** `--stop-grace`: how long a stop lets the started iterations run, seconds. */
    stopGraceS?: number
    /** The engine's log (stderr). */
    onOutput?: (chunk: string) => void
    /** A progress snapshot, once a second. */
    onProgress?: (progress: EngineProgress) => void
  }>

export type LocalRunResult = Readonly<{
  run: CloudRunState
  engineExitCode: number
  /** The operator stopped it (SIGINT or SIGTERM): the summary covers the run up to the stop. */
  stopped: boolean
}>

/** What a run of this plan loads: the rate, the length and smoke, as a baseline compares them. */
function plannedLoad(compiled: CompiledExecutionSpec) {
  return {
    rps: compiled.workflows.reduce((sum, w) => sum + w.peakRps, 0),
    duration_s: compiled.totalDurationSeconds,
    smoke: compiled.smoke,
  }
}

/** Where the plan's load goes, one origin per target. */
const targetOrigins = (compiled: CompiledExecutionSpec): string[] =>
  targetUrls(compiled.plan).map((url) => (/^https?:/u.test(url) ? new URL(url).origin : url))

/**
 * The offline `--baseline` for this plan, read before the engine starts: a missing, broken or older
 * file is refused before any load, and a measured run is never lost to it.
 */
export function offlineBaseline(
  baselinePath: string,
  compiled: CompiledExecutionSpec,
  digest: string | undefined,
  tags: readonly string[] = [],
) {
  return loadOfflineBaseline(baselinePath, {
    ...(digest ? { digest } : {}),
    ...plannedLoad(compiled),
    origins: targetOrigins(compiled),
    tags,
    conditions: compiled.plan.stopConditions?.conditions,
    createdAt: Date.now(),
  })
}

function parseLine(line: string): { progress?: EngineProgress; result?: EngineResult } {
  const value = Option.getOrUndefined(decodeEngineLine(line))
  if (value === undefined) return {}
  return value.schema === PROGRESS_SCHEMA ? { progress: value } : { result: value }
}

/** The id of an offline run. */
export const localRunId = () => `local_${randomUUID().slice(0, 12)}`

/** Run a compiled plan locally with the engine, returning the same CloudRunState shape as cloud runs. */
export async function runLoadLocally(options: LocalRunOptions): Promise<LocalRunResult> {
  const runId = options.runId ?? localRunId()
  const createdAt = new Date().toISOString()
  let engineResult: EngineResult | undefined
  const job: EngineJob = {
    plan: options.compiled.plan,
    secrets: options.secrets,
    ...(options.compiled.dataPaths === undefined ? {} : { dataPaths: options.compiled.dataPaths }),
    runId,
    ...(options.tags === undefined ? {} : { tags: options.tags }),
    engineBin: options.engineBin ?? "capacitylab-engine",
    certificates: options,
    args: () => [
      ...(options.journalPath ? ["--debug-journal", resolve(options.journalPath)] : []),
      ...(options.stopGraceS === undefined ? [] : ["--stop-grace", `${Math.round(options.stopGraceS * 1000)}ms`]),
      ...(options.setupArgs ?? []),
      ...(options.failuresPath ? ["--failures", resolve(options.failuresPath)] : []),
      // Косая черта в конце отличает папку от начала имён.
      ...(options.capturesTo ? ["--captures", options.capturesTo] : []),
      ...(options.detailPath ? ["--detail", resolve(options.detailPath)] : []),
      ...(options.samplesPath ? ["--samples", resolve(options.samplesPath)] : []),
      ...(options.overwrite === true ? ["--overwrite"] : []),
      ...(options.allowParallel === true ? ["--allow-parallel"] : []),
      ...(options.keylogPath ? ["--tls-keylog", resolve(options.keylogPath)] : []),
      ...(options.profilePath ? ["--profile-self", resolve(options.profilePath)] : []),
      ...(options.noProxy === true ? ["--no-proxy"] : []),
      ...(options.sourceAddresses ? ["--source-addresses", options.sourceAddresses] : []),
    ],
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.machines === undefined ? {} : { machines: options.machines }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    onLine: (line) => {
      const { progress, result } = parseLine(line)
      if (progress) options.onProgress?.(progress)
      if (result) engineResult = result
    },
    ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
  }
  return runEngine(job, ({ exitCode: engineExitCode, stderrTail, summary: written }) => {
    const plan = options.compiled.plan
    const { rps: totalRps, duration_s: totalDuration } = plannedLoad(options.compiled)
    const plannedIterations = options.compiled.smoke
      ? options.compiled.workflows.length
      : Math.round(totalRps * totalDuration)

    let summary: CloudRunSummary | null = null
    let summaryError: string | undefined
    if (written !== undefined) {
      // A summary cut short (a second Ctrl+C, SIGKILL) is not JSON: the same refusal as a wrong schema.
      const decoded = decodeSummary(written)
      if (Result.isFailure(decoded)) {
        summaryError = "the engine wrote a summary that is not capacitylab.summary/2"
      } else {
        const parsed = decoded.success
        // Сводка сама называет причину: генератор цел, прогон не начат из-за setup или цели.
        const explained = parsed.setup?.ok === false || parsed.target_stop !== undefined
        const reason = engineResult?.reason ?? stderrTail.trim().split("\n").slice(-1)[0]
        const withAbort: CloudRunSummary =
          // Движок кончает прогон без подготовки ненулевым кодом: это исход сценария, а не обрыв генератора.
          failedSetup(parsed) === undefined &&
          ((engineResult?.outcome === "aborted" && !explained) || (engineResult === undefined && engineExitCode !== 0))
            ? {
                ...parsed,
                generator_abort: {
                  exit_code: Math.min(Math.max(engineExitCode, 1), 255),
                  ...(reason ? { reason: reason.slice(0, 200) } : {}),
                },
              }
            : parsed
        summary = options.previous === undefined ? withAbort : { ...withAbort, previous: options.previous }
      }
    }

    const origins = targetOrigins(options.compiled)
    const workflows = plan.workflows.map((w) => ({
      id: w.id,
      name: w.program.name,
      steps: w.program.steps.length,
      ...(w.role === "background" ? { background: true as const } : {}),
    }))

    const status = summary !== null ? "done" : "failed"
    const error =
      summary === null
        ? (summaryError ?? `the engine exited with code ${engineExitCode} without writing a summary`)
        : null
    const run: CloudRunState = {
      id: runId,
      status,
      price: 0,
      refunded: 0,
      summary,
      error,
      status_url: `local://${runId}`,
      report_url: null,
      ...(options.tags && options.tags.length > 0 ? { tags: options.tags } : {}),
      created_at: createdAt,
      target: {
        origin: origins[0] ?? "unknown",
        ...(origins.length > 1 ? { origins } : {}),
        ...(options.digest ? { digest: options.digest } : {}),
        workflows,
        rps: totalRps,
        duration_s: totalDuration,
        planned_iterations: plannedIterations,
        smoke: options.compiled.smoke,
        ...(options.compiled.closed
          ? {
              closed: {
                users: options.compiled.closed.users,
                ...(options.compiled.closed.maxRate !== undefined ? { max_rate: options.compiled.closed.maxRate } : {}),
              },
            }
          : {}),
        ...(options.compiled.stopConditions ? { stop_conditions: options.compiled.stopConditions } : {}),
        ...(options.compiled.apdex === undefined ? {} : { apdex: options.compiled.apdex }),
        local: true,
      },
    }

    const stopped = engineResult?.outcome === "stopped"
    return { run, engineExitCode, stopped }
  })
}
