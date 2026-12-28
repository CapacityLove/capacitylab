// `trace`: в каком виде цель получает номер трассы, что едет в `baggage` и кому они не уходят.
import { Schema } from "effect"
import { allowHostsSchema } from "./allow-hosts"

export const TRACE_FORMS = ["w3c", "b3", "b3multi", "jaeger"] as const
/** Заголовки каждого вида: сам шаг такой заголовок задать не может. */
export const TRACE_FORM_HEADERS: Readonly<Record<(typeof TRACE_FORMS)[number], readonly string[]>> = {
  w3c: ["traceparent"],
  b3: ["b3"],
  b3multi: ["x-b3-traceid", "x-b3-spanid", "x-b3-sampled"],
  jaeger: ["uber-trace-id"],
}
const fields = {
  propagation: Schema.optionalKey(
    Schema.Array(Schema.Literals(TRACE_FORMS)).check(Schema.isMinLength(1), Schema.isUnique()),
  ),
  baggage: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/u, { expected: "a header token" })),
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    ).check(Schema.isMinProperties(1), Schema.isMaxProperties(8)),
  ),
  hosts: Schema.optionalKey(allowHostsSchema),
}
const off = Schema.Literal("off")
/** `steps[].http.trace` плана. */
export const stepTraceSchema = Schema.Union([off, Schema.Struct(fields)])
/** На шаге; в документе и workflow ещё `off` — операции без трассы. */
export const traceSettingSchema = Schema.Union([
  off,
  Schema.Struct({
    ...fields,
    off: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  }),
])
