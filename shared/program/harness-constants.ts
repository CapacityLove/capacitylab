import { Schema } from "effect"

export const EXTERNAL_HTTP_COMPILER_VERSION = "2.8.0" as const
export const CAPACITYLAB_LOAD_RUN_CORRELATION_HEADER = "x-capacitylab-load-run-id" as const
export const EXTERNAL_HTTP_TRACE_CONTEXT = "w3c" as const
export const TARGET_TELEMETRY_CORRELATION_PROFILE = "capacitylab_target_telemetry" as const

export const externalHttpCorrelationProfileSchema = Schema.Struct({
  profile: Schema.Literal(TARGET_TELEMETRY_CORRELATION_PROFILE),
  traceContext: Schema.Literal(EXTERNAL_HTTP_TRACE_CONTEXT),
  loadRunIdHeader: Schema.Literal(CAPACITYLAB_LOAD_RUN_CORRELATION_HEADER),
})
