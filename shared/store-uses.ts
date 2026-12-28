// Кто в плане пользуется очередями и картами (`stores`).
import type { LoadPlan, ProgramNode } from "./load-plan"
import { allNodes } from "./workflow-nodes"

type Program = LoadPlan["workflows"][number]["program"]

/** Шаги-запросы программы, простой или структурной, под именами автора. */
export const programSteps = (program: Program) =>
  program.program === undefined
    ? program.steps
    : Object.values(program.program.workflows).flatMap(({ steps }) =>
        allNodes<ProgramNode>(steps).flatMap((node) => (node.kind === "request" ? [node.request] : [])),
      )

/** Входы из хранилищ и действия `put` одной программы. */
export function storeUses(program: Program) {
  const holders = program.program === undefined ? [program] : Object.values(program.program.workflows)
  const inputs = holders.flatMap(({ inputs: own }) =>
    Object.entries(own ?? {}).flatMap(([name, input]) =>
      input.kind === "take" || input.kind === "peek" || input.kind === "size" || input.kind === "get"
        ? [{ name, input }]
        : [],
    ),
  )
  const puts = programSteps(program).flatMap(({ stepId, effects }) =>
    (effects ?? []).flatMap((effect) => (effect.do === "put" ? [{ stepId, put: effect }] : [])),
  )
  return { inputs, puts }
}

/** Действия `save` одной программы. */
export const savesOf = (program: Program) =>
  programSteps(program).flatMap(({ stepId, effects }) =>
    (effects ?? []).flatMap((effect) => (effect.do === "save" ? [{ stepId, save: effect }] : [])),
  )

/** Шаги программы, которые отправляют доставки. */
export const deliversOf = (program: Program) =>
  programSteps(program).flatMap(({ stepId, effects = [] }) => {
    const own = effects.filter((effect) => effect.do === "deliver" || effect.do === "await")
    return own.length === 0 ? [] : [{ stepId, effects: own }]
  })

/** Карту пишет только фон, а его частота делится между машинами: на части из них значение не обновится вовремя. */
export function backgroundOnlyMap(plan: LoadPlan): string | undefined {
  const puts = plan.workflows.flatMap(({ role, program }) => storeUses(program).puts.map(({ put }) => ({ role, put })))
  const name = Object.entries(plan.stores ?? {}).find(([id, { kind }]) => {
    const own = puts.filter(({ put }) => put.store === id)
    return kind === "map" && own.length > 0 && own.every(({ role }) => role === "background")
  })?.[0]
  return name === undefined
    ? undefined
    : `Only background workflows write to map \`${name}\`, and their rate is shared by the machines of the run, so on some of them the value is not renewed in time: run from one region, write it in a workflow of the mix, or take tokens with \`auth: {type: oauth2}\``
}
