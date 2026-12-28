// Программы плана вне нагрузки: единственные setup и teardown и списки setups и teardowns.
import { Predicate } from "effect"
import type { LoadPlan } from "./load-plan"
import { SETUP_TEARDOWN_S } from "./multi-machine"

type Roles = Pick<LoadPlan, "setup" | "teardown" | "setups" | "teardowns">

/** Столько подготовок движок ведёт сразу. */
const SETUPS_AT_ONCE = 4

export const setupEntries = ({ setup, setups = [] }: Pick<Roles, "setup" | "setups">) =>
  [setup, ...setups].filter(Predicate.isNotUndefined)
export const teardownEntries = ({ teardown, teardowns = [] }: Pick<Roles, "teardown" | "teardowns">) =>
  [teardown, ...teardowns].filter(Predicate.isNotUndefined)
export const roleEntries = (plan: Roles) => [...setupEntries(plan), ...teardownEntries(plan)]

/** План, где каждая такая программа заменена на `change` от неё. */
export function withRoles<A extends Roles>(plan: A, change: <E extends NonNullable<Roles["setup"]>>(entry: E) => E): A {
  const { setup, teardown, setups, teardowns } = plan
  return {
    ...plan,
    ...(setup === undefined ? {} : { setup: change(setup) }),
    ...(teardown === undefined ? {} : { teardown: change(teardown) }),
    ...(setups === undefined ? {} : { setups: setups.map((row) => change(row)) }),
    ...(teardowns === undefined ? {} : { teardowns: teardowns.map((row) => change(row)) }),
  }
}

type Timed = Readonly<{ id: string; timeoutSeconds: number; dependsOn: readonly string[] }>

/** Самый долгий путь по `dependsOn`; строк больше, чем движок ведёт сразу, — ещё и ожидание очереди. */
export function setupSeconds(rows: readonly Timed[]): number {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const path = (row: Timed, seen: readonly string[]): number =>
    row.timeoutSeconds +
    Math.max(
      0,
      ...row.dependsOn.flatMap((id) => {
        const next = byId.get(id)
        return next === undefined || seen.includes(id) ? [] : [path(next, [...seen, id])]
      }),
    )
  const longest = Math.max(0, ...rows.map((row) => path(row, [row.id])))
  const queued = rows.length <= SETUPS_AT_ONCE ? 0 : rows.reduce((sum, row) => sum + row.timeoutSeconds, 0) - longest
  return longest + Math.ceil(queued / SETUPS_AT_ONCE)
}

/** Сколько секунд сверх длительности могут занять подготовка и уборка; уборки идут по одной. */
export const roleSeconds = (plan: Roles): number =>
  (plan.setup === undefined ? setupSeconds(plan.setups ?? []) : SETUP_TEARDOWN_S) +
  (plan.teardown === undefined
    ? (plan.teardowns ?? []).reduce((sum, row) => sum + row.timeoutSeconds, 0)
    : SETUP_TEARDOWN_S)
