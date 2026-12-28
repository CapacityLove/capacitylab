import { targetUrls } from "../../shared/target-urls.js"
import { Result } from "effect"
import { parseStepValue, stepValueReferences } from "../../shared/program/business-expressions.js"
import { COOKIE_JARS_MAX, type PlacedCookie } from "../../shared/program/step-cookies.js"
import type { LoadPlan, PlanWorkflow, ProgramNode } from "../../shared/load-plan.js"
import { allNodes } from "../../shared/workflow-nodes.js"

/** Почему кеш браузера не сработает: шаг или память пользователя просят кеш, которого у сценария нет. */
export function cacheRefusal(plan: LoadPlan): string | undefined {
  for (const entry of [...plan.workflows, plan.setup, plan.teardown]) {
    if (entry === undefined) continue
    const { cache, user } = entry as Partial<PlanWorkflow>
    if (cache !== undefined) continue
    if (user?.keep?.includes("cache") === true)
      return `Workflow "${entry.id}" keeps the cache of a user, and it has none: add \`cache: browser\` or \`cache: conditional\``
    const step = requestsOf(entry.program).find(({ http }) => http?.cache !== undefined)
    if (step !== undefined)
      return `Workflow "${entry.id}", step ${step.stepId}: \`cache: ${step.http?.cache}\` needs the cache of the workflow: add \`cache: browser\` or \`cache: conditional\` to it`
  }
  return undefined
}

const requestsOf = (program: PlanWorkflow["program"]) => [
  ...program.steps,
  ...Object.values(program.program?.workflows ?? {}).flatMap(({ steps }) =>
    allNodes<ProgramNode>(steps).flatMap((node) => (node.kind === "request" ? [node.request] : [])),
  ),
]

/** Почему cookie сценария не сработают в этом плане: чужой домен, лишние банки, начальное значение не из входа. */
export function cookieRefusal(plan: LoadPlan): string | undefined {
  const hosts = [
    ...targetUrls(plan).map((url) => new URL(url).hostname),
    ...(plan.allowHosts ?? []).map((host) => host.replace(/:\d+$/u, "")),
  ].map((host) => host.toLowerCase())
  const foreign = (cookies: readonly PlacedCookie[]) =>
    cookies.find(({ domain }) => {
      const name = domain?.toLowerCase()
      return name !== undefined && !hosts.some((host) => host === name || host.endsWith(`.${name}`))
    })
  for (const entry of [...plan.workflows, plan.setup, plan.teardown]) {
    if (entry === undefined) continue
    const { program } = entry
    const structured = program.program
    const rules = requestsOf(program).flatMap(({ http }) =>
      http?.cookies === undefined || http.cookies === "off" ? [] : [http.cookies],
    )
    const initial = (entry as Partial<PlanWorkflow>).cookies?.initial ?? []
    const wrong = foreign([...initial, ...rules.flatMap(({ set = [] }) => set)])
    if (wrong !== undefined)
      return `Workflow "${entry.id}" sets the cookie \`${wrong.name}\` for ${wrong.domain}, which covers none of the hosts of this run: ${hosts.join(", ")}`
    const jars = new Set(["default", ...rules.flatMap(({ jar }) => (jar === undefined ? [] : [jar]))])
    if (jars.size > COOKIE_JARS_MAX)
      return `Workflow "${entry.id}" has ${jars.size} cookie jars (${[...jars].join(", ")}): at most ${COOKIE_JARS_MAX}, the default one included`
    const inputs = structured === undefined ? program.inputs : (structured.workflows[structured.entry]?.inputs ?? {})
    for (const { name, value } of initial) {
      if (typeof value !== "string" || !value.includes("$")) continue
      const parsed = parseStepValue(value)
      if (Result.isFailure(parsed)) return `Workflow "${entry.id}", initial cookie \`${name}\`: ${parsed.failure}`
      const unknown = stepValueReferences(parsed.success).find(
        (reference) => reference.kind !== "input" || !Object.hasOwn(inputs, reference.name),
      )
      if (unknown !== undefined)
        return `Workflow "${entry.id}", initial cookie \`${name}\`: it is set before the first step, so its value reads only the inputs of this workflow`
    }
  }
  return undefined
}
