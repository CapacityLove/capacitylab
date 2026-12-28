/** What a run takes: its generator machines and price, as the service computes them (`machineQuote`), without the network. */
import { targetUrls } from "../shared/target-urls.js"
import { Result } from "effect"
import { admitPlan, machineQuote, paidSeconds, type AdmitOptions } from "../shared/admission.js"
import { CAPACITY_ESTIMATED } from "../shared/generator-size.js"
import { holdsSessions, workflowPeakRate } from "../shared/engine-load.js"
import { ENGINE_MAX_IN_FLIGHT, ENGINE_MAX_SESSIONS, type LoadPlan } from "../shared/load-plan.js"

export const quoteOf = (plan: LoadPlan, options: AdmitOptions) =>
  Result.mapBoth(admitPlan(plan, options), {
    onSuccess: (admitted) => ({
      ...machineQuote(admitted),
      minutes: Math.ceil(paidSeconds(admitted) / 60),
      drainS: admitted.drainS ?? 0,
      estimated: CAPACITY_ESTIMATED[options.engine ?? "go"],
    }),
    onFailure: ({ code, message }) => `${code}: ${message}`,
  })
type Quote = Result.Result.Success<ReturnType<typeof quoteOf>>

/** The answer to give before the charge: where the load goes, on how many machines, for how much. */
export function machinesLine(
  quote: Quote,
  plan: Pick<LoadPlan, "targets" | "targetPools">,
  region: string,
  me?: {
    readonly balance: number
    readonly target_limits?:
      | ReadonlyArray<{ readonly host: string; readonly max_request_rate: number; readonly expires_at: string }>
      | undefined
  },
): string {
  const hosts = [...new Set(targetUrls(plan).map((url) => new URL(url).host))]
  const agreed = (me?.target_limits ?? []).filter(({ host }) => hosts.includes(host))
  return [
    `Up to ${quote.requestRate} requests/s to ${hosts.join(", ")} from ${region}.`,
    `${quote.machines} machines of ${quote.cpus} CPU${quote.cpus === 1 ? "" : "s"}${quote.estimated ? " (by an estimate of what a machine carries, not a measurement)" : ""}, up to ${quote.minutes} min: ${quote.price} credits${me === undefined ? "" : ` of ${me.balance}`}.`,
    ...agreed.map(
      ({ host, max_request_rate, expires_at }) =>
        `Agreed limit of ${host}: ${max_request_rate} requests/s until ${expires_at.slice(0, 10)}.`,
    ),
  ].join("\n")
}

/** What `check` says of a load over one machine: the room of the plan for iterations and the many addresses of the load. */
export function manyMachinesWarnings(plans: ReadonlyArray<LoadPlan>, options: AdmitOptions): string[] {
  const lines = plans.flatMap((plan) => {
    const quote = quoteOf(plan, options)
    if (Result.isFailure(quote) || quote.success.machines === 1) return []
    const full = plan.workflows.flatMap((workflow) => {
      const most = holdsSessions(workflow) ? ENGINE_MAX_SESSIONS : ENGINE_MAX_IN_FLIGHT
      const rate = workflowPeakRate(workflow)
      if (workflow.arrivals.kind !== "open" || workflow.maxInFlight < most) return []
      return [
        `${workflow.id}: at most ${most} iterations run at once over all the machines, so at ${rate} iterations/s one may last ${+(most / rate).toFixed(2)} s on average; when the target is slower, starts are dropped`,
      ]
    })
    return [
      ...full,
      `the load comes from ${quote.success.machines} addresses at once and a WAF or a rate limit may take it for an attack: before the run let the addresses or the header x-capacitylab-load-run-id through`,
    ]
  })
  return [...new Set(lines)]
}
