// Готовность цели до setup и нагрузки (`rpc.grpc-health`): `grpc.health.v1.Health/Check` раз в секунду до SERVING.
import { Schema } from "effect"

export const READY_PROBES_MAX = 8
/** Все пробы вместе ждут не дольше: столько машина стоит впустую. */
export const READY_TOTAL_MS = 120_000
export const READY_DEFAULT_MS = 30_000

/** `""` — готовность всего сервера. */
export const healthService = Schema.String.check(Schema.isPattern(/^(?:[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)?$/u)).check(
  Schema.isMaxLength(127),
)

const probe = Schema.Struct({
  kind: Schema.Literal("grpc"),
  /** Имя цели из `targets`. */
  deploymentId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  service: healthService,
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: READY_TOTAL_MS })),
})
export const readySchema = Schema.Array(probe)
  .check(Schema.isMinLength(1), Schema.isMaxLength(READY_PROBES_MAX))
  .check(
    Schema.makeFilter(
      (probes: readonly (typeof probe.Type)[]) =>
        probes.reduce((sum, { timeoutMs }) => sum + timeoutMs, 0) <= READY_TOTAL_MS ||
        `the probes of \`ready\` wait at most ${READY_TOTAL_MS / 1000}s together`,
    ),
  )
export type Ready = typeof readySchema.Type

/** Сколько секунд пробы могут занять до setup. */
export const readySeconds = ({ ready = [] }: Readonly<{ ready?: Ready }>): number =>
  Math.ceil(ready.reduce((sum, { timeoutMs }) => sum + timeoutMs, 0) / 1000)
