// Хранилища плана: кто кладёт и кто берёт, где им быть нельзя, и о чём предупредить.
import type { LoadPlan } from "../../shared/load-plan.js"
import { roleEntries, setupEntries } from "../../shared/plan-roles.js"
import { userSides } from "../../shared/program/user-care.js"
import { plannedTicks } from "../../shared/segments.js"
import { backgroundOnlyMap, programSteps, storeUses } from "../../shared/store-uses.js"

/** Почему хранилища этого плана не сработают; `undefined` — всё сходится. */
export function storeRefusal(plan: LoadPlan, regions = false): string | undefined {
  const stores = plan.stores ?? {}
  const named = Object.keys(stores).join(", ") || "none"
  const loads = [...plan.workflows, ...userSides(plan)].map(({ id, program }) => ({ id, ...storeUses(program) }))
  for (const { id, program } of roleEntries(plan)) {
    const { inputs, puts } = storeUses(program)
    if (inputs.length + puts.length > 0)
      return `Workflow "${id}" runs before or after the load and has no stores: fill one with \`seed: {from: $steps.<stepId>.outputs.<name>}\``
  }
  for (const { id, inputs, puts } of loads) {
    for (const { name, input } of inputs) {
      const refuse = (why: string) => `Input \`${name}\` of workflow "${id}": ${why}`
      const store = stores[input.store]
      if (store === undefined) return refuse(`no store \`${input.store}\` in \`stores\`: ${named}`)
      if (input.kind !== "size" && (input.kind === "get") !== (store.kind === "map"))
        return refuse(
          `\`${input.store}\` is a ${store.kind}: read it with ${store.kind === "map" ? "`kind: get`" : "`kind: take` or `peek`"}`,
        )
    }
    for (const { stepId, put } of puts) {
      const refuse = (why: string) => `Step \`${stepId}\` of workflow "${id}": ${why}`
      const store = stores[put.store]
      if (store === undefined) return refuse(`no store \`${put.store}\` in \`stores\`: ${named}`)
      if ((store.kind === "map") !== (put.key !== undefined))
        return refuse(
          store.kind === "map"
            ? `\`${put.store}\` is a map: name the \`key\``
            : `\`${put.store}\` is a queue: it has no \`key\``,
        )
    }
  }
  for (const [name, store] of Object.entries(stores)) {
    const reads = loads.some(({ inputs }) => inputs.some(({ input }) => input.store === name && input.kind !== "size"))
    const fills = loads.some(({ puts }) => puts.some(({ put }) => put.store === name && put.delete === undefined))
    if (
      !reads &&
      !(
        store.kind === "map" &&
        loads.some(({ puts }) => puts.some(({ put }) => put.store === name && put.as !== undefined))
      )
    )
      return `Nothing takes from store \`${name}\`: add an input \`{kind: ${store.kind === "map" ? "get" : "take"}, store: ${name}}\``
    if (!fills && store.seed === undefined)
      return `Nothing puts into store \`${name}\`: add \`put: {store: ${name}, value: ...}\` to a step or a \`seed\``
    const seed = seedRefusal(plan, name)
    if (seed !== undefined) return seed
  }
  return regions ? backgroundOnlyMap(plan) : undefined
}

function seedRefusal(plan: LoadPlan, name: string): string | undefined {
  const store = plan.stores?.[name]
  if (store?.seed === undefined) return undefined
  if ("data" in store.seed) {
    const { data } = store.seed
    const rows = plan.dataFiles?.[data]?.rows ?? plan.data?.[data]?.length
    if (plan.secretData?.[data] !== undefined)
      return `secret_in_store: store \`${name}\` cannot keep the secret table \`${data}\``
    if (rows === undefined) return `Store \`${name}\`: no data \`${data}\` in the README`
    return rows <= store.capacity
      ? undefined
      : `Store \`${name}\`: \`${data}\` has ${rows} rows and \`capacity\` is ${store.capacity}`
  }
  const { from, workflow } = store.seed
  const [, step, output] = /^\$steps\.(.+)\.outputs\.(.+)$/u.exec(from) ?? []
  const given = setupEntries(plan).some(
    ({ id, program }) =>
      (workflow === undefined || workflow === id) &&
      programSteps(program).some(({ stepId, outputs }) => stepId === step && Object.hasOwn(outputs, output!)),
  )
  return given ? undefined : `Store \`${name}\`: \`seed.from\` reads \`${from}\`, and no setup step has that output`
}

/** О чём сказать до прогона: своя очередь у каждой машины и потребитель быстрее производителя. */
export function storeWarnings(plan: LoadPlan, smoke = false): string[] {
  const uses = plan.workflows.map((load) => ({ load, ...storeUses(load.program) }))
  return Object.entries(plan.stores ?? {}).flatMap(([name, store]) => {
    if (smoke)
      return uses.flatMap(({ load, inputs }) =>
        inputs.flatMap(({ input }) =>
          input.store === name && input.kind === "take" && (input.waitMs ?? 0) < 1000
            ? [
                `${load.id} waits less than 1s for \`${name}\`: in a smoke run the workflow that puts may not be ready yet`,
              ]
            : [],
        ),
      )
    const sum = (rows: readonly (readonly [LoadPlan["workflows"][number], number])[]) =>
      rows.reduce((all, [load, times]) => all + plannedTicks(load) * times, 0)
    const puts = sum(uses.map(({ load, puts: own }) => [load, own.filter(({ put }) => put.store === name).length]))
    const takes = sum(
      uses.map(({ load, inputs }) => [
        load,
        inputs.filter(({ input }) => input.store === name && input.kind === "take").length,
      ]),
    )
    return [
      `store \`${name}\` is kept by each machine of the run: a value put in one region is not seen in another`,
      ...(store.kind === "queue" && store.seed === undefined && puts > 0 && takes > puts * 1.05
        ? [
            `store \`${name}\`: the plan takes about ${Math.round(takes)} values and puts about ${Math.round(puts)}: the rest wait and find it empty`,
          ]
        : []),
    ]
  })
}
