// Прогноз прогона до запуска: те же расчёты, что у допуска сервиса (`admitPlan`, `engineLoadOf`). Чего без прогона не
// узнать — null, а не 0.
import { Result } from "effect"
import { connectionsOf, engineLoadOf, peakSum, phaseIterations, schedulesEnd } from "../shared/engine-load.js"
import type { AdmitOptions } from "../shared/admission.js"
import type { LoadPlan } from "../shared/load-plan.js"
import { averageRequests } from "../shared/workflow-nodes.js"
import { spaced } from "../shared/analysis/run-notes.js"
import { manyMachinesWarnings, quoteOf } from "./machines.js"
import { creditsText } from "./price.js"
import { spanOf } from "./profiles.js"

export type Forecast = ReturnType<typeof forecastOf>

/** Байт запроса, как он написан в плане: строка, заголовки и тело; подстановки считаются своим текстом. */
function requestBytes(plan: LoadPlan, id: string): number {
  const operation = plan.operations.find((one) => one.id === id)
  if (operation === undefined) return 0
  const { method, path, headers = {}, body } = operation
  const lines = Object.entries(headers).reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0)
  const host = Object.values(plan.targets)[0]!.length
  const content = body === undefined ? 0 : Buffer.byteLength(JSON.stringify(body))
  return method.length + path.length + 12 + host + 8 + lines + content
}

/** `averages` — запросов в итерации, где их назвал автор (`requestsPerIteration`). */
export function forecastOf(
  plan: LoadPlan,
  options: AdmitOptions = {},
  averages: Readonly<Record<string, number>> = {},
) {
  const load = plan.workflows.filter(({ role }) => role === "load")
  const open = load.every(({ arrivals }) => arrivals.kind === "open")
  const operations = new Map(load.map((workflow) => [workflow.id, averageRequests(workflow.program)]))
  const perIteration = new Map(
    load.map(({ id }) => {
      const found = operations.get(id)!
      return [id, averages[id] ?? (typeof found === "string" ? null : [...found.values()].reduce((a, b) => a + b, 0))]
    }),
  )
  const known = [...perIteration.values()].every((value) => value !== null)
  const told = [...operations.values()].every((value) => typeof value !== "string")
  const counted = load.map((workflow) => ({
    id: workflow.id,
    iterations: workflow.phases.reduce((sum, phase) => sum + phaseIterations(phase), 0),
  }))
  // Закрытую модель ведут ответы цели: сколько итераций выйдет, заранее неизвестно.
  const iterations = open ? Math.round(counted.reduce((sum, one) => sum + one.iterations, 0)) : null
  const seconds = schedulesEnd(plan.workflows)
  const round = (value: number) => Math.round(value * 1000) / 1000
  const quoted = quoteOf(plan, options)
  const quote = Result.isSuccess(quoted) ? quoted.success : undefined
  return {
    peak_iterations_per_s: round(peakSum(load)),
    avg_iterations_per_s: iterations === null || seconds === 0 ? null : round(iterations / seconds),
    peak_requests_per_s: known && open ? round(peakSum(load, ({ id }) => perIteration.get(id)!)) : null,
    iterations,
    requests:
      known && open
        ? Math.round(counted.reduce((sum, one) => sum + one.iterations * perIteration.get(one.id)!, 0))
        : null,
    slots: load.reduce((sum, { maxInFlight }) => sum + maxInFlight, 0),
    connections: load.reduce((sum, workflow) => sum + connectionsOf(plan, workflow), 0),
    bytes_out:
      told && open
        ? Math.round(
            counted.reduce(
              (sum, one) =>
                sum +
                one.iterations *
                  [...(operations.get(one.id) as ReadonlyMap<string, number>)].reduce(
                    (bytes, [id, times]) => bytes + times * requestBytes(plan, id),
                    0,
                  ),
              0,
            ),
          )
        : null,
    /** Ответов цели до прогона никто не видел. */
    bytes_in: null,
    duration_s: seconds,
    drain_s: quote?.drainS ?? null,
    machines: quote?.machines ?? null,
    machine_size: quote === undefined ? null : `${quote.cpus}x`,
    price: quote?.price ?? null,
    /** Чем занята машина и сколько она держит; `measured_at: null` — оценка. */
    capacity: quote?.capacity ?? null,
    /** Больше запросов, чем в среднем: повторы, все ветки и проходы, под них и берётся машина. */
    max_requests_per_s: engineLoadOf(plan).load.requestRate,
    warnings: [...(Result.isFailure(quoted) ? [quoted.failure] : manyMachinesWarnings([plan], options))],
    per_iteration: Object.fromEntries(perIteration),
  }
}

const bytesText = (bytes: number): string =>
  bytes < 1e6
    ? `${Math.max(1, Math.round(bytes / 1e3))} KB`
    : bytes < 1e9
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${(bytes / 1e9).toFixed(1)} GB`

/** Две строки `check`: нагрузка с разбивкой по сценариям и чего она стоит. */
export function forecastLines(forecast: Forecast, mix: Readonly<Record<string, number>>): string[] {
  const { peak_requests_per_s: requests, peak_iterations_per_s: rate, per_iteration: per } = forecast
  const ids = Object.keys(per)
  const total = ids.reduce((sum, id) => sum + (mix[id] ?? 0), 0)
  const shown = ids.map(
    (id) => `${id} ${+(per[id] ?? 0).toFixed(2)} × ${+(((mix[id] ?? 0) / total) * 100).toFixed(1)}%`,
  )
  const rounded = (value: number) => (value < 100 ? String(+value.toFixed(2)) : spaced(value))
  return [
    requests === null || rate === 0
      ? `forecast: up to ${rounded(rate)} iterations/s, at most ${spaced(forecast.max_requests_per_s)} requests/s`
      : `forecast: ${rounded(requests)} requests/s = ${rounded(rate)} iterations/s × ${+(requests / rate).toFixed(2)} requests (${shown.join(", ")})`,
    `  ${[
      ...(forecast.iterations === null ? [] : [`${spaced(forecast.iterations)} iterations`]),
      `${spaced(forecast.slots)} slots`,
      `up to ${spaced(forecast.connections)} connections`,
      ...(forecast.bytes_out === null ? [] : [`at least ${bytesText(forecast.bytes_out)} sent`]),
      `${spanOf(forecast.duration_s)}${forecast.drain_s === null || forecast.drain_s === 0 ? "" : ` + up to ${spanOf(Math.ceil(forecast.drain_s))}`}`,
      ...(forecast.machines === null
        ? []
        : [
            `${forecast.machines} machine${forecast.machines === 1 ? "" : "s"} ${forecast.machine_size}, ${creditsText(forecast.price!)}`,
          ]),
    ].join(" · ")}`,
    ...(forecast.capacity === null || forecast.capacity.per_machine === 0 ? [] : [capacityLine(forecast.capacity)]),
  ]
}

const CAPACITY_UNITS = { requests: "requests/s", connections: "new connections/s", sessions: "sessions" }
/** «machine size set by requests: 5 625 requests/s on a machine that carries 5 880 (70% of the measured 2026-12-26)». */
const capacityLine = ({ limited_by, per_machine, limit, measured_at }: NonNullable<Forecast["capacity"]>): string =>
  `  machine size set by ${limited_by}: ${spaced(per_machine)} ${CAPACITY_UNITS[limited_by]} on a machine that carries ${spaced(limit)} (${measured_at === null ? "an estimate, not a measurement" : `70% of what was measured on ${measured_at.slice(0, 10)}`})`
