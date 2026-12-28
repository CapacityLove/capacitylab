// Доставки плана: у каждой есть отправитель и получатель на брокере.
import type { LoadPlan } from "../../shared/load-plan.js"
import { roleEntries } from "../../shared/plan-roles.js"
import { userSides } from "../../shared/program/user-care.js"
import { deliversOf } from "../../shared/store-uses.js"

/** Почему доставки этого плана не сработают; `undefined` — всё сходится. */
export function deliveryRefusal(
  plan: LoadPlan,
  endpoints: Readonly<Record<string, { readonly config: Readonly<Record<string, unknown>> }>> = {},
): string | undefined {
  const deliveries = plan.deliveries ?? {}
  const named = Object.keys(deliveries).join(", ") || "none"
  for (const { id, program } of [...roleEntries(plan), ...userSides(plan)])
    if (deliversOf(program).length > 0)
      return `Workflow "${id}" is not the load itself: \`delivers\` belongs to the workflows of the load`
  const sent = new Set<string>()
  for (const { id, program } of plan.workflows)
    for (const { stepId, effects } of deliversOf(program)) {
      const refuse = (why: string) => `Step \`${stepId}\` of workflow "${id}": ${why}`
      const own = effects.flatMap((effect) => (effect.do === "deliver" ? [effect.delivery] : []))
      for (const { do: what, delivery } of effects) {
        if (deliveries[delivery] === undefined) return refuse(`no delivery \`${delivery}\` in \`deliveries\`: ${named}`)
        if (what === "await" && !own.includes(delivery))
          return refuse(`\`await: ${delivery}\` waits for what the step sends: add \`delivers: {${delivery}: ...}\``)
        sent.add(delivery)
      }
    }
  for (const [name, { target }] of Object.entries(deliveries)) {
    const protocol = endpoints[target]?.config["protocol"]
    if (protocol !== "mqtt" && protocol !== "kafka")
      return `Delivery \`${name}\`: \`receive.target\` is a broker of \`endpoints\`, and \`${target}\` is not one`
    if (!sent.has(name)) return `No step sends delivery \`${name}\`: add \`delivers: {${name}: <key>}\` to a step`
  }
  return undefined
}
