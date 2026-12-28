// The credits model's port: grants, run charges and refunds go to the model's
// Worker over the CREDITS service binding. Tests pass the model itself over their own D1 (test/model-credits.ts) instead.
import { type AccessPort, accessPort } from "../shared/access"
import { type CreditsPort, creditsPort } from "../shared/credits"
import { type SchedulesPort, schedulesPort } from "../shared/schedules"

export type { Applied, CreditsPort } from "../shared/credits"

/** The model as a request sees it: credits and runs, accounts with their keys (`access`), and scheduled runs. */
export type ModelPort = CreditsPort & { readonly access: AccessPort; readonly schedules: SchedulesPort }

/** The request's tag (`Charge`, `Refund`, …) for the call's log line. */
const tagOf = (body: string): string => {
  try {
    const tag = (JSON.parse(body) as { _tag?: unknown })._tag
    return typeof tag === "string" ? tag : "unknown"
  } catch {
    return "unknown"
  }
}

/**
 * Each call logs `credits_call` with its tag, HTTP status (null when the binding threw) and time: the p95 of `Charge`
 * from the Worker is the transition's check (design, «Как проверим»; Workers Observability over a day).
 */
export const creditsOf = (env: { CREDITS: Fetcher }): ModelPort => {
  const send = async (body: string) => {
    const started = Date.now()
    let status: number | null = null
    try {
      const response = await env.CREDITS.fetch("https://credits.internal/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
      status = response.status
      return response
    } finally {
      console.log(JSON.stringify({ event: "credits_call", tag: tagOf(body), status, ms: Date.now() - started }))
    }
  }
  return { ...creditsPort(send), access: accessPort(send), schedules: schedulesPort(send) }
}
