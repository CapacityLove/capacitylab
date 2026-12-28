import { Option, Schema } from "effect"
import { planMetricsSchema } from "../../shared/program/observations.js"
import type { ParsedLoadFolder } from "../folder.js"
import { loadedWorkflows } from "../repeats.js"
import type { Rule } from "./rule.js"

/** Метрики, которые движок шлёт сам (`docs/otel.md`); свои уходят как `custom.<имя>`. */
const SENT = [
  "http.client.request.duration",
  "capacitylab.request.intended_duration",
  "capacitylab.group.duration",
  "capacitylab.group.response",
  "dns.lookup.duration",
  "http.client.connection.duration",
  "capacitylab.iterations",
  "capacitylab.dispatch.delay",
  "capacitylab.slot.wait",
  "capacitylab.in_flight",
  "capacitylab.generator.cpu",
  "capacitylab.generator.memory",
  "capacitylab.generator.sched_p99",
]

/** То же сравнение, что у движка (`src/telemetry/select.blood`): `*` — только в начале или в конце. */
const fits = (rule: string, name: string): boolean =>
  rule === "*" ||
  (rule.startsWith("*")
    ? name.endsWith(rule.slice(1))
    : rule.endsWith("*")
      ? name.startsWith(rule.slice(0, -1))
      : rule === name)

const ownMetrics = Schema.decodeUnknownOption(planMetricsSchema)
const metricNames = ({ settings }: ParsedLoadFolder): readonly string[] => [
  ...SENT,
  ...Option.getOrElse(ownMetrics(settings.run["metrics"]), () => []).flatMap(({ name, kind }) =>
    kind === "rate" ? [`custom.${name}`, `custom.${name}.true`] : [`custom.${name}`],
  ),
]

/** Правило отбора телеметрии, под которое ничего не подходит: чаще всего опечатка. */
export const telemetryRuleUnused: Rule = (folder) => {
  const { telemetry } = folder
  const asked = telemetry === undefined ? [] : [telemetry, ...(telemetry.more ?? [])]
  const selections = asked.flatMap(({ name, metrics }) =>
    metrics === undefined
      ? []
      : [{ metrics, at: name === undefined ? "telemetry.metrics" : `telemetry ${name}: metrics` }],
  )
  if (selections.length === 0) return []
  const steps = loadedWorkflows(folder.workload).flatMap((workflow) =>
    workflow.steps.map(({ stepId }) => stepId as string),
  )
  const unused = (
    at: string,
    place: string,
    rules: readonly string[] | undefined,
    names: readonly string[],
    what: string,
  ) =>
    (rules ?? [])
      .filter((rule) => !names.some((name) => fits(rule, name)))
      .map((rule) => ({ place: `${at}.${place}`, message: `"${rule}" fits no ${what} of this scenario` }))
  const names = metricNames(folder)
  return selections.flatMap(({ metrics, at }) => [
    ...unused(at, "include", metrics.include, names, "metric"),
    ...unused(at, "exclude", metrics.exclude, names, "metric"),
    ...unused(at, "steps.include", metrics.steps?.include, steps, "step"),
    ...unused(at, "steps.exclude", metrics.steps?.exclude, steps, "step"),
  ])
}
