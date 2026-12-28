// Досье прогона для операторского агента: capacitylab.dossier/1 из сохранённых публичных
// фактов (PublicRunSpec/runs.spec, summary/2, feedback и история), без полного LoadPlan и без PII.
import type { Summary } from "../analysis/summary"
import type { StopConditions } from "../load-plan"
import type { StructuredFinding } from "../analysis/findings"
import { runFlaw } from "../analysis/run-flaw"
import { stageElapsed } from "../analysis/stages"
import { analyzeStreams, structuredStreamFindings, structuredStreamTransportFindings } from "../analysis/streams"
import { analyzeWebsockets, slotsPerIteration, structuredWebsocketFindings } from "../analysis/websockets"
import {
  triggeredInsightsOf,
  selectInsights,
  type Insight,
  type InsightsOptions,
  type TransactionShares,
} from "../analysis/views/insights"
import { verdictOf } from "../analysis/views/verdict"
import { scenarioGraphOf, transactionSharesOf, type ScenarioPlan } from "./scenario"
import { originsKeyOf, regionKeyOf } from "../analysis/comparability"
import { nextStepDiagnosis } from "../analysis/next-step"

export const DOSSIER_SCHEMA = "capacitylab.dossier/1"
export const RUN_SUMMARY_VIEW_SCHEMA = "capacitylab.run-summary/1"

/** Публичная часть runs.spec, нужная досье (без секретов и полного плана). */
export type DossierRunSpec = {
  readonly target_origin?: string
  readonly target_origins?: ReadonlyArray<string>
  readonly digest: string
  readonly workflows?: ReadonlyArray<unknown>
  readonly rps: number
  readonly duration_s: number
  readonly planned_iterations: number
  readonly smoke: boolean
  readonly region?: string
  readonly regions?: ReadonlyArray<{ readonly region: string; readonly weight: number }>
  readonly tags?: ReadonlyArray<string>
  readonly title?: string
  readonly stop_conditions?: StopConditions
  readonly closed?: { readonly users: number; readonly max_rate?: number } | null
  readonly capabilities?: ReadonlyArray<string>
  readonly schedule?: unknown
  readonly operations?: ReadonlyArray<unknown>
  readonly graph?: unknown
  readonly overlapped?: true
  readonly private_reports?: true
}

export type DossierRunMeta = {
  readonly id: string
  readonly key_id: string
  readonly status: string
  readonly created_at: number
  readonly finished_at: number | null
  readonly price: number
  readonly refunded: number
}

export type DossierFeedback = {
  readonly id: string
  readonly run_id: string | null
  readonly source: string
  readonly status: string
  readonly message: string
  readonly reply: string | null
  readonly created_at: string
  readonly updated_at: string
}

export type DossierInput = {
  readonly run: DossierRunMeta
  readonly spec: DossierRunSpec
  readonly owner: { readonly key_id: string; readonly label: string }
  readonly summary: Summary | null
  readonly feedback: ReadonlyArray<DossierFeedback>
  readonly comparable_total?: number
  /** Ключ помечен private_reports (проверка по runs.spec.private_reports || keys.privateReports). */
  readonly key_private_reports?: boolean
}

const DOC_BY_RULE: Record<string, string> = {
  not_delivered: "https://capacitylab.dev/docs/results.md",
  slo_stop: "https://capacitylab.dev/docs/optimize-by-archetype.md",
  errors: "https://capacitylab.dev/docs/diagnose-result.md",
  fast_fail_distortion: "https://capacitylab.dev/docs/diagnose-result.md",
  timeout_distortion: "https://capacitylab.dev/docs/diagnose-result.md",
  low_connection_reuse: "https://capacitylab.dev/docs/optimize-by-archetype.md",
  cache: "https://capacitylab.dev/docs/cache-layers.md",
  stage_carryover: "https://capacitylab.dev/docs/diagnose-result.md",
  retrograde_throughput: "https://capacitylab.dev/docs/optimize-by-archetype.md",
  failure_onset: "https://capacitylab.dev/docs/diagnose-result.md",
  attribution: "https://capacitylab.dev/docs/diagnose-result.md",
  regional_tail_spread: "https://capacitylab.dev/docs/diagnose-result.md",
  odd_machine: "https://capacitylab.dev/docs/results.md",
  rate_limited: "https://capacitylab.dev/docs/access.md",
  knee: "https://capacitylab.dev/docs/find-capacity.md",
  timing_phase: "https://capacitylab.dev/docs/diagnose-result.md",
  tail_shape: "https://capacitylab.dev/docs/diagnose-result.md",
  coordinated_omission: "https://capacitylab.dev/docs/diagnose-result.md",
  drift: "https://capacitylab.dev/docs/monitoring-setup.md",
  changepoint: "https://capacitylab.dev/docs/diagnose-result.md",
  periodic_spikes: "https://capacitylab.dev/docs/diagnose-result.md",
  faster: "https://capacitylab.dev/docs/diagnose-result.md",
  bimodal: "https://capacitylab.dev/docs/optimize-by-archetype.md",
  payload_anomaly: "https://capacitylab.dev/docs/optimize-by-archetype.md",
  holds: "https://capacitylab.dev/docs/results.md",
  next_step: "https://capacitylab.dev/docs/optimize-by-archetype.md",
}

const docOf = (rule: string): string => DOC_BY_RULE[rule] ?? "https://capacitylab.dev/docs/optimize-by-archetype.md"

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

const isPrivate = (input: DossierInput): boolean =>
  input.key_private_reports === true || input.spec.private_reports === true

function runMeta(input: DossierInput) {
  const { spec, run } = input
  const summary = isPrivate(input) ? null : input.summary
  return {
    id: run.id,
    status: run.status,
    created_at: iso(run.created_at),
    finished_at: iso(run.finished_at),
    title: spec.title ?? null,
    tags: spec.tags ?? [],
    regions:
      spec.regions === undefined
        ? spec.region === undefined
          ? []
          : [spec.region]
        : spec.regions.map((part) => part.region),
    price: run.price,
    refunded: run.refunded,
    verdict: summary === null ? null : verdictOf(summary, spec.stop_conditions?.conditions),
    private_reports: isPrivate(input),
  }
}

function streamFacts(stream: NonNullable<Summary["stream"]>, scope: string, precision: Summary["precision"]) {
  return {
    scope,
    unit: "streams",
    samples: stream.requests,
    precision,
    requests: stream.requests,
    events: stream.events,
    output_tokens: stream.output_tokens,
    tokens_per_stream: stream.requests > 0 ? stream.output_tokens / stream.requests : null,
    first_event_ms: {
      scope,
      unit: "milliseconds",
      samples: stream.requests,
      precision,
      p50_ms: stream.first_event_ms.med,
      p95_ms: stream.first_event_ms.p95,
      p99_ms: stream.first_event_ms.p99,
    },
    duration_ms: stream.duration_ms ?? null,
    no_first_event: stream.no_first_event ?? null,
    first_text_ms: stream.first_text_ms ?? null,
    no_first_text: stream.no_first_text ?? null,
    first_tool_ms: stream.first_tool_ms ?? null,
    no_first_tool: stream.no_first_tool ?? null,
    itl_ms: stream.itl_ms ?? null,
    itl_gaps: stream.itl_gaps ?? null,
    tpot_ms: stream.tpot_ms ?? null,
    no_tpot: stream.no_tpot ?? null,
    finish: stream.finish ?? null,
    cost_micros: stream.cost_micros ?? null,
    priced_streams: stream.priced_streams ?? null,
    no_cost: stream.no_cost ?? null,
    /** Кеш и рассуждения; `null` — провайдер о них не сказал. */
    usage:
      stream.usage === undefined
        ? null
        : {
            cache_read: stream.usage.cache_read ?? null,
            cache_write: stream.usage.cache_write ?? null,
            cache_input: stream.usage.cache_input ?? null,
            cache_known: stream.usage.cache_known,
            cache_hits: stream.usage.cache_hits ?? null,
            reasoning: stream.usage.reasoning ?? null,
            reasoning_output: stream.usage.reasoning_output ?? null,
            reasoning_known: stream.usage.reasoning_known,
            input_len: stream.usage.input_len ?? null,
            output_len: stream.usage.output_len ?? null,
            first_event_hit_ms: stream.usage.first_event_hit_ms ?? null,
            first_event_miss_ms: stream.usage.first_event_miss_ms ?? null,
          },
    tool_calls: stream.tool_calls ?? null,
    input_tokens: stream.input_tokens ?? null,
    endings: stream.endings ?? null,
    reconnects: stream.reconnects ?? null,
    reconnect_failed: stream.reconnect_failed ?? null,
    http1_streams: stream.http1_streams ?? null,
    http2_streams: stream.http2_streams ?? null,
    buffered_streams: stream.buffered_streams ?? null,
    requested_transport: stream.requested_transport ?? null,
    hold_ms: stream.hold_ms ?? null,
    reply_ms: stream.reply_ms ?? null,
    reply_unanswered: stream.reply_unanswered ?? null,
    moves: stream.moves ?? null,
    tally: stream.tally ?? null,
    provenance: "summary.stream",
  }
}

function voiceFacts(voice: NonNullable<Summary["voice"]>, scope: string, precision: Summary["precision"]) {
  return {
    scope,
    unit: "turns",
    samples: voice.turns,
    precision,
    turns: voice.turns,
    completed: voice.completed,
    no_audio: voice.no_audio,
    timeout: voice.timeout,
    turn_ms: {
      scope,
      unit: "milliseconds",
      samples: voice.completed,
      precision,
      p50_ms: voice.turn_ms.med,
      p95_ms: voice.turn_ms.p95,
      p99_ms: voice.turn_ms.p99,
    },
    agent_speech_ms: {
      scope,
      unit: "milliseconds",
      samples: voice.completed,
      precision,
      p50_ms: voice.agent_speech_ms.med,
      p95_ms: voice.agent_speech_ms.p95,
      p99_ms: voice.agent_speech_ms.p99,
    },
    failed: voice.failed ?? null,
    provenance: "summary.voice",
  }
}

function websocketFacts(socket: NonNullable<Summary["websocket"]>, scope: string, precision: Summary["precision"]) {
  return {
    scope,
    unit: "websocket_sessions",
    samples: socket.sessions,
    precision,
    sessions: socket.sessions,
    dropped: { value: socket.dropped, samples: socket.sessions, denominator: socket.sessions, unit: "sessions" },
    dropped_rate: {
      value: socket.sessions > 0 ? socket.dropped / socket.sessions : 0,
      samples: socket.sessions,
      denominator: socket.sessions,
      unit: "share",
    },
    messages: { value: socket.messages, unit: "websocket_messages", scope },
    connect_ms: {
      scope,
      unit: "milliseconds",
      samples: socket.sessions,
      precision,
      p50_ms: socket.connect_ms.med,
      p95_ms: socket.connect_ms.p95,
      p99_ms: socket.connect_ms.p99,
    },
    reply_ms: {
      scope,
      unit: "milliseconds",
      samples: socket.sessions,
      precision,
      p50_ms: socket.reply_ms.med,
      p95_ms: socket.reply_ms.p95,
      p99_ms: socket.reply_ms.p99,
    },
    session_ms: {
      scope,
      unit: "milliseconds",
      samples: socket.sessions,
      precision,
      avg_ms: socket.session_ms.avg,
      p50_ms: socket.session_ms.med,
      p95_ms: socket.session_ms.p95,
    },
    endings: socket.endings ?? null,
    moves: socket.moves ?? null,
    tally: socket.tally ?? null,
    answer_unanswered: socket.answer_unanswered ?? null,
    answer_skipped: socket.answer_skipped ?? null,
    undecoded: socket.undecoded ?? null,
    provenance: "summary.websocket",
  }
}

function factsOf(spec: DossierRunSpec, summary: Summary) {
  const stages = summary.stages ?? []
  const operations = summary.operations ?? []
  const workflows = summary.workflows ?? []
  const start = summary.planned === undefined ? null : summary.planned - summary.unsent_dispatch - summary.unsent_slot
  return {
    iterations: {
      unit: "workflow_iterations",
      planned: summary.planned ?? null,
      started: start,
      completed: summary.business_operations ?? null,
      failed: null,
      refused: null,
      unsent_dispatch: summary.unsent_dispatch,
      unsent_slot: summary.unsent_slot,
      provenance: "summary.planned, summary.business_operations, summary.unsent_dispatch, summary.unsent_slot",
      gaps: ["failed/refused iteration counters and client retry attempts are not stored in summary/2 (backlog #513)"],
    },
    requests: {
      value: summary.requests,
      unit: "http_requests",
      rate_per_s: summary.rps_actual,
      duration_s: summary.duration_s,
      failed_rate: {
        value: summary.failed_rate,
        unit: "share",
        samples: summary.requests,
        denominator: summary.requests,
      },
      statuses: summary.statuses,
      bytes_in: summary.bytes_in === undefined ? null : { value: summary.bytes_in, unit: "bytes" },
      check_passed: summary.response_check_passed ?? null,
      provenance: "summary.requests, summary.rps_actual, summary.failed_rate, summary.statuses",
    },
    latency: {
      scope: "run",
      unit: "milliseconds",
      samples: summary.requests,
      precision: summary.precision,
      avg_ms: summary.latency_ms.avg,
      min_ms: summary.latency_ms.min,
      p50_ms: summary.latency_ms.med,
      p90_ms: summary.latency_ms.p90,
      p95_ms: summary.latency_ms.p95,
      p99_ms: summary.latency_ms.p99,
      max_ms: summary.latency_ms.max,
      provenance: "summary.latency_ms",
    },
    stages: stages.map((stage) => ({
      id: stage.id,
      scope: `stage:${stage.id}`,
      unit: "http_requests",
      requests: stage.requests,
      business_operations: stage.business_operations,
      planned: stage.planned ?? null,
      unsent_dispatch: stage.unsent_dispatch ?? null,
      unsent_slot: stage.unsent_slot ?? null,
      failed_rate: { value: stage.failed_rate, unit: "share", samples: stage.requests, denominator: stage.requests },
      start_rps: stage.start_rps,
      target_rps: stage.target_rps,
      duration_s: stage.duration_s,
      latency_ms: {
        scope: `stage:${stage.id}`,
        unit: "milliseconds",
        samples: stage.requests,
        precision: summary.precision,
        p50_ms: stage.latency_ms.med,
        p95_ms: stage.latency_ms.p95,
        p99_ms: stage.latency_ms.p99,
      },
      ...(stage.stream === undefined
        ? {}
        : { stream: streamFacts(stage.stream, `stage:${stage.id}`, summary.precision) }),
      ...(stage.websocket === undefined
        ? {}
        : { websocket: websocketFacts(stage.websocket, `stage:${stage.id}`, summary.precision) }),
      ...(stage.media === undefined ? {} : { media: { ...stage.media, scope: `stage:${stage.id}` } }),
      ...(stage.voice === undefined ? {} : { voice: voiceFacts(stage.voice, `stage:${stage.id}`, summary.precision) }),
    })),
    operations: operations.map((op) => {
      const failure = summary.failures?.find((row) => row.operation === op.operation)
      return {
        operation: op.operation,
        method: op.method,
        path: op.path,
        scope: `operation:${op.operation}`,
        unit: "http_requests",
        requests: op.requests,
        failed: failure?.failed ?? null,
        failed_rate:
          failure === undefined
            ? null
            : {
                value: op.requests > 0 ? failure.failed / op.requests : 0,
                unit: "share",
                samples: op.requests,
                denominator: op.requests,
              },
        latency_ms: {
          scope: `operation:${op.operation}`,
          unit: "milliseconds",
          samples: op.requests,
          precision: summary.precision,
          p50_ms: op.latency_ms.med,
          p95_ms: op.latency_ms.p95,
          p99_ms: op.latency_ms.p99,
        },
        bytes_in: op.bytes_in ?? null,
        ...(op.stream === undefined
          ? {}
          : { stream: streamFacts(op.stream, `operation:${op.operation}`, summary.precision) }),
      }
    }),
    workflows: workflows.map((workflow) => ({
      workflow: workflow.workflow,
      scope: `workflow:${workflow.workflow}`,
      unit: "iterations",
      iterations: workflow.iterations,
      samples: workflow.iterations,
      precision: summary.precision,
      duration_ms: {
        scope: `workflow:${workflow.workflow}`,
        unit: "milliseconds",
        samples: workflow.iterations,
        precision: summary.precision,
        p50_ms: workflow.duration_ms.med,
        p95_ms: workflow.duration_ms.p95,
        p99_ms: workflow.duration_ms.p99,
      },
    })),
    regions: (summary.regions ?? []).map((region) => ({
      region: region.region,
      weight: region.weight,
      share: region.share,
      scope: `region:${region.region}`,
      unit: "http_requests",
      lost: region.lost === true,
      requests: region.requests ?? null,
      failed_rate:
        region.failed_rate === undefined
          ? null
          : {
              value: region.failed_rate,
              unit: "share",
              samples: region.requests ?? null,
              denominator: region.requests ?? null,
            },
      rps_actual: region.rps_actual ?? null,
      latency_ms:
        region.latency_ms === undefined
          ? null
          : {
              scope: `region:${region.region}`,
              unit: "milliseconds",
              samples: region.requests ?? null,
              precision: summary.precision,
              p50_ms: region.latency_ms.med,
              p95_ms: region.latency_ms.p95,
              p99_ms: region.latency_ms.p99,
            },
    })),
    failures: summary.failures ?? [],
    cache_hits: summary.cache_hits ?? [],
    stream: summary.stream === undefined ? null : streamFacts(summary.stream, "run", summary.precision),
    websocket: summary.websocket === undefined ? null : websocketFacts(summary.websocket, "run", summary.precision),
    media: summary.media === undefined ? null : { ...summary.media, scope: "run" },
    voice: summary.voice === undefined ? null : voiceFacts(summary.voice, "run", summary.precision),
    rooms:
      summary.room_members_max === undefined
        ? null
        : {
            scope: "run",
            unit: "room_members",
            max_in_flight: summary.room_members_max,
            provenance: "summary.room_members_max",
          },
    setup: summary.setup ?? null,
    teardown: summary.teardown ?? null,
    ...(summary.setups === undefined ? {} : { setups: summary.setups }),
    ...(summary.teardowns === undefined ? {} : { teardowns: summary.teardowns }),
    ...(summary.workflows_dropped === undefined ? {} : { workflows_dropped: summary.workflows_dropped }),
    background: summary.background ?? null,
    background_iterations: summary.background_iterations ?? null,
    generator:
      summary.generator === undefined
        ? null
        : { ...summary.generator, scope: "generator", provenance: "summary.generator" },
    generator_stop: summary.generator_stop ?? null,
    target_stop: summary.target_stop ?? null,
    scenario_stop: summary.scenario_stop ?? null,
    slo_stop: summary.slo_stop ?? null,
    generator_abort: summary.generator_abort ?? null,
  }
}

function transactionSharesFor(spec: DossierRunSpec): TransactionShares | undefined {
  if (spec.graph === undefined || typeof spec.graph !== "object" || spec.graph === null) return undefined
  try {
    return transactionSharesOf(scenarioGraphOf(spec.graph as ScenarioPlan))
  } catch {
    return undefined
  }
}

function diagnosticsOf(spec: DossierRunSpec, summary: Summary) {
  const conditions = spec.stop_conditions?.conditions
  const options: InsightsOptions = {
    ...(conditions === undefined ? {} : { conditions }),
    targetOriginsCount: originsKeyOf(spec).length,
  }
  const triggered = triggeredInsightsOf(summary, transactionSharesFor(spec), options)
  const selected = selectInsights(triggered)
  const shown = (insight: Insight): boolean => selected.some((candidate) => candidate === insight)
  const diagnostics: Array<Record<string, unknown>> = triggered.map((insight) => {
    const { rule, severity, ...rest } = insight as Insight & Record<string, unknown>
    const scope =
      typeof rest.stage === "string"
        ? { stage: rest.stage }
        : typeof rest.operation === "string"
          ? { operation: rest.operation }
          : typeof rest.region === "string"
            ? { region: rest.region }
            : { scope: "run" }
    return {
      rule,
      severity,
      scope,
      evidence: rest,
      doc: docOf(rule),
      shown_in_cabinet: shown(insight),
    }
  })
  const addStructured = (finding: StructuredFinding, shownInCabinet = false) => {
    diagnostics.push({
      rule: finding.rule,
      severity: finding.severity,
      scope: finding.scope,
      evidence: finding.evidence,
      doc: docOf(finding.rule),
      shown_in_cabinet: shownInCabinet,
      message: finding.message,
    })
  }
  const stages = summary.stages ?? []
  const elapsed = stageElapsed(stages, summary.duration_s)
  if (stages.length > 0 || summary.stream !== undefined) {
    const analysis = analyzeStreams(stages, elapsed)
    for (const finding of structuredStreamFindings(analysis)) addStructured(finding)
    for (const finding of structuredStreamTransportFindings(summary)) addStructured(finding)
  }
  if (stages.length > 0 || summary.websocket !== undefined) {
    const analysis = analyzeWebsockets(stages, elapsed, slotsPerIteration(summary))
    for (const finding of structuredWebsocketFindings(analysis)) addStructured(finding)
  }
  const next = nextStepDiagnosis(summary, { ...options, closed: spec.closed !== undefined })
  if (next !== undefined) addStructured(next)
  return diagnostics
}

function planOf(spec: DossierRunSpec, summary: Summary) {
  return {
    digest: spec.digest,
    target_origins: originsKeyOf(spec),
    workflows: spec.workflows ?? [],
    operations: spec.operations ?? [],
    graph: spec.graph ?? {},
    schedule: spec.schedule ?? null,
    rps: spec.rps,
    duration_s: spec.duration_s,
    planned_iterations: spec.planned_iterations,
    smoke: spec.smoke,
    stop_conditions: spec.stop_conditions ?? {},
    closed: spec.closed ?? null,
    capabilities: spec.capabilities ?? [],
    capabilities_used: summary.capabilities_used ?? [],
  }
}

function gapsOf(spec: DossierRunSpec, summary: Summary | null): string[] {
  const gaps: string[] = []
  if (spec.schedule === undefined)
    gaps.push("plan.schedule: runs.spec has no saved schedule (profiles/details are not stored)")
  if (spec.operations === undefined) gaps.push("plan.operations: runs.spec has no saved operation list")
  if (spec.graph === undefined) gaps.push("plan.graph: runs.spec has no saved scenario graph")
  if (spec.overlapped === true)
    gaps.push("overlapped: run ran concurrently with another run on the same host; comparison is limited")
  if (spec.smoke === true) gaps.push("smoke: a smoke run is not comparable with full runs")
  if (summary !== null) {
    if (summary.precision === "coarse")
      gaps.push("summary.precision=coarse: histograms have 21% buckets and percentiles are approximate")
    const baseline =
      summary.previous !== undefined && (summary.previous.explicit === true || summary.previous.pinned === true)
    if (summary.previous === undefined) gaps.push("comparison.previous/baseline: no comparable previous run available")
    else if (!baseline) gaps.push("comparison.baseline: no explicit or pinned baseline")
    const flaw = runFlaw(summary)
    if (flaw !== undefined) gaps.push(`run flaw: ${flaw}`)
    if (summary.slo_stop !== undefined) {
      gaps.push(
        `slo_stop${summary.slo_stop.stage_id === undefined ? "" : ` at stage ${summary.slo_stop.stage_id}`}: run stopped by an SLO breach`,
      )
    }
    if (summary.requests < 381) {
      gaps.push(
        `summary.requests=${summary.requests}: too few answers for stable tail percentiles (recommended >= 381)`,
      )
    }
    if (summary.generator === undefined) gaps.push("summary.generator: generator self-check is absent")
  }
  gaps.push(
    "full LoadPlan/profiles and detailed client behavior/step policy are not stored after claimJob; plan is projected from PublicRunSpec + summary.capabilities_used",
  )
  gaps.push("client policy and retry/attempt counters are not stored in runs.spec/summary (backlog #513)")
  gaps.push("failed and refused iteration counters are not stored in summary/2")
  return gaps
}

function ownerOf(input: DossierInput) {
  return { key_id: input.owner.key_id, label: input.owner.label }
}

function feedbackOf(input: DossierInput) {
  return input.feedback.map((row) => ({
    id: row.id,
    run_id: row.run_id,
    source: row.source,
    status: row.status,
    message: row.message,
    reply: row.reply,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }))
}

function historyOf(input: DossierInput) {
  const spec = input.spec
  return {
    query: {
      key_id: input.owner.key_id,
      target_origins: originsKeyOf(spec),
      digest: spec.digest,
      region: regionKeyOf(spec),
      rps: spec.rps,
      duration_s: spec.duration_s,
      planned_iterations: spec.planned_iterations,
    },
    comparable_total: input.comparable_total ?? 0,
  }
}

/** Собирает досье операторского агента. Для private_reports — только метаданные, owner, feedback и gaps. */
export function buildDossier(input: DossierInput): Record<string, unknown> & { schema: string } {
  const base = {
    schema: DOSSIER_SCHEMA,
    run: runMeta(input),
    owner: ownerOf(input),
  }
  if (isPrivate(input)) {
    return {
      ...base,
      analysis_available: false,
      reason: "private_reports",
      feedback: feedbackOf(input),
      gaps: ["private_reports: only metadata, owner and feedback are available to the operator layer"],
    }
  }
  if (input.summary === null) {
    return {
      ...base,
      analysis_available: false,
      reason: "summary_not_available",
      feedback: feedbackOf(input),
      gaps: ["summary/2 is not available for this run", ...gapsOf(input.spec, null)],
    }
  }
  const summary = input.summary
  const previous = summary.previous ?? null
  const baseline = previous !== null && (previous.pinned === true || previous.explicit === true) ? previous : null
  return {
    ...base,
    analysis_available: true,
    plan: planOf(input.spec, summary),
    facts: factsOf(input.spec, summary),
    comparison: {
      previous,
      baseline,
      noise: summary.noise ?? null,
    },
    diagnostics: diagnosticsOf(input.spec, summary),
    history: historyOf(input),
    feedback: feedbackOf(input),
    gaps: gapsOf(input.spec, summary),
  }
}

/** Сырой просмотр summary/2 и PublicRunSpec для углубления (не job_payload и не LoadPlan). */
export function buildRunSummaryView(
  spec: DossierRunSpec,
  summary: Summary,
): { schema: string; spec: DossierRunSpec; summary: Summary } {
  return {
    schema: RUN_SUMMARY_VIEW_SCHEMA,
    spec,
    summary,
  }
}
