/** Request headers a scenario does not own: the connection's and the run's (`traceHeaders` in the engine's send.go). */
import { CAPACITYLAB_LOAD_RUN_CORRELATION_HEADER } from "./harness-constants"

/** Hop-by-hop and origin-routing headers: the connection sets them. */
const TRANSPORT = new Set(["connection", "content-length", "host", "transfer-encoding", "upgrade"])
/** W3C trace context, which the engine writes for every request. */
const TRACE_CONTEXT = new Set(["traceparent", "tracestate", "baggage"])

export const isTransportHeader = (name: string): boolean => TRANSPORT.has(name.toLowerCase())
export const isTraceContextHeader = (name: string): boolean => TRACE_CONTEXT.has(name.toLowerCase())
/** The headers that tie a request to its run: the engine replaces whatever a scenario puts there. */
export const isCorrelationHeader = (name: string): boolean =>
  isTraceContextHeader(name) || name.toLowerCase() === CAPACITYLAB_LOAD_RUN_CORRELATION_HEADER

/**
 * Why a literal value cannot fill the header: it would never be sent. A literal `tracestate` or `baggage` is dropped
 * just as silently, but stays accepted: load-format.md documents it, and scenarios may carry one.
 */
export const correlationLiteralIssue = (name: string): string | undefined =>
  isCorrelationHeader(name) && !["tracestate", "baggage"].includes(name.toLowerCase())
    ? `The run writes \`${name}\` itself, so this value would never be sent: remove it`
    : undefined
