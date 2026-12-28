// Итоги подготовки прогона: единственной и списком.
import { outputLimitText } from "./texts"
import type { Summary } from "./summary"

type Roles = Partial<
  Pick<Summary, "setup" | "setups" | "teardown" | "teardowns" | "workflows_dropped" | "setup_reused" | "requests">
>
type Row = NonNullable<Summary["setups"]>[number]

/** Из-за чего нагрузки не было; undefined — подготовка её не остановила. */
export function failedSetup(summary: Roles): (Partial<Row> & { ok: boolean }) | undefined {
  if (summary.setup?.ok === false) return summary.setup
  const required = (summary.setups ?? []).find((row) => !row.ok && row.required !== false && row.outcome !== "skipped")
  if (required !== undefined) return required
  const dropped = summary.workflows_dropped ?? []
  return dropped.length > 0 && summary.requests === 0
    ? { ok: false, workflow: dropped.map((row) => row.reason.replace(/^setup /u, "")).join(", ") }
    : undefined
}

/** Где и чем кончилась: « (seed) at step login (HTTP 500)». */
export const setupPlace = ({ workflow, step, status, output_limit, outcome }: Partial<Row>): string =>
  `${workflow === undefined ? "" : ` (${workflow})`}${outcome === "timeout" ? ": no result in its timeout" : ""}${step ? ` at step ${step}` : ""}${status ? ` (HTTP ${status})` : ""}${output_limit ? `, ${outputLimitText(output_limit)}` : ""}`

/** «Setup failed (seed) at step login (HTTP 500)». */
export const failedSetupText = (row: Partial<Row>): string => `etup failed${setupPlace(row)}`

/** Что ещё сказать о подготовке и уборке прогона, у которого нагрузка была. */
export function setupNotes(summary: Roles): string[] {
  const teardowns = [...(summary.teardown === undefined ? [] : [summary.teardown]), ...(summary.teardowns ?? [])]
  return [
    ...(summary.setup_reused === true
      ? ["the setup did not run (--no-setup): the load used the data of another run, and its teardown is still to do"]
      : []),
    ...(summary.workflows_dropped ?? []).map(
      ({ workflow, reason }) =>
        `${workflow} did not run (${reason}): the numbers are of the other workflows only, so the run is not a measurement of the whole load`,
    ),
    ...(summary.setups ?? [])
      .filter((row) => !row.ok && row.required === false)
      .map(
        (row) => `optional s${row.outcome === "skipped" ? `etup ${row.workflow} was skipped` : failedSetupText(row)}`,
      ),
    ...teardowns
      .filter((row: Partial<Row>) => row.ok === false && row.outcome !== "skipped")
      .map((row: Partial<Row>) => `teardown failed${setupPlace(row)}: test data may be left on the target`),
  ]
}
