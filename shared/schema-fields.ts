// Общие поля Effect Schema: строка с пределом длины и целое в границах. Ими пользуются план, сводка и протоколы.
import { Schema } from "effect"

export const text = (max: number) => Schema.String.check(Schema.isMaxLength(max))
export const intBetween = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

/** Свои метрики и метаданные: их знают и план, и сводка. */
export const METRICS_MAX = 32
export const METADATA_MAX = 8
export const metricKindSchema = Schema.Literals(["counter", "gauge", "rate", "histogram"])

/** Коды gRPC, имена — как в `google.rpc.Code`. */
export const GRPC_CODES = [
  "OK",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
] as const
