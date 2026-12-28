// `x-capacitylab-load.ready`: какие службы ждать до setup и нагрузки.
import { Schema } from "effect"
import { healthService, READY_DEFAULT_MS, READY_PROBES_MAX, READY_TOTAL_MS } from "../../shared/program/ready.js"
import type { LoadPlan } from "../../shared/load-plan.js"
import { durationMs } from "../duration.js"

const timeout = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const ms = durationMs(text)
    return (
      (ms !== undefined && ms >= 1000 && ms <= READY_TOTAL_MS) ||
      `timeout is 1s…${READY_TOTAL_MS / 60_000}m, written with ms, s or m, e.g. 30s`
    )
  }),
)

export const authoredReadySchema = Schema.Array(
  Schema.Struct({
    grpc: Schema.Struct({ source: Schema.String.check(Schema.isMinLength(1)), service: healthService }),
    timeout: Schema.optionalKey(timeout),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(READY_PROBES_MAX))

/** `deploymentId` здесь — имя источника: цель плана по нему ставит компилятор. */
export const planReady = (probes: typeof authoredReadySchema.Type) => ({
  ready: probes.map(({ grpc: { source, service }, timeout }) => ({
    kind: "grpc" as const,
    deploymentId: source,
    service,
    timeoutMs: timeout === undefined ? READY_DEFAULT_MS : durationMs(timeout)!,
  })),
})

/** Почему пробы этого плана не пойдут; `undefined` — всё сходится. */
export function readyRefusal({ ready = [], targets, endpoints = {} }: LoadPlan): string | undefined {
  for (const { deploymentId } of ready) {
    if (!Object.hasOwn(targets, deploymentId) || Object.hasOwn(endpoints, deploymentId))
      return `\`ready\` names the source \`${deploymentId}\`, and there is no HTTP source of this name in sourceDescriptions`
  }
  return undefined
}
