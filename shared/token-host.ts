import type { LoadPlan } from "./load-plan"
import { stepsOf } from "./requirements"
import { targetUrls } from "./target-urls"

/** `tokenUrl` вне целей и `allowHosts`: движок откажется от такого плана, `compile` и сервис говорят об этом раньше. */
export function tokenHostIssue(
  plan: Pick<LoadPlan, "workflows" | "setup" | "teardown" | "targets" | "targetPools" | "allowHosts">,
): string | undefined {
  const target = new Set(targetUrls(plan).map((url) => new URL(url).origin))
  const roles = [plan.setup, plan.teardown].filter((role) => role !== undefined)
  for (const { stepId, http } of stepsOf([...plan.workflows, ...roles])) {
    if (http?.auth?.type !== "oauth2") continue
    const { origin, protocol, host } = new URL(http.auth.tokenUrl)
    const named = (plan.allowHosts ?? []).some((entry) => new URL(`${protocol}//${entry}`).host === host)
    if (!target.has(origin) && !named)
      return `step ${stepId}: \`tokenUrl\` goes to ${host}, which is neither a target nor in \`allowHosts\`: add it to \`x-capacitylab-load.allowHosts\` if it is yours`
  }
  return undefined
}
