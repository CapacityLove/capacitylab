// Действия шага (`effects`) и память пользователя: что читают их значения и где они разрешены.
import { roleEntries } from "../../shared/plan-roles.js"
import { Result } from "effect"
import { insertionsOf } from "../../shared/program/functions.js"
import {
  parseResponseSelector,
  parseStepValue,
  stepValueReferences,
} from "../../shared/program/business-expressions.js"
import { USER_BUILT_IN, USER_VALUES_MAX } from "../../shared/program/step-effects.js"
import { opensConnections } from "../../shared/engine-load.js"
import { allNodes } from "../../shared/workflow-nodes.js"
import { userSides } from "../../shared/program/user-care.js"
import type { LoadPlan, ProgramNode } from "../../shared/load-plan.js"
import { referenceIssues, secretInput, type Issue, type Path, type StepContext } from "./business-step-issues.js"
import type { BusinessOperationStep } from "./index.js"

/** Выходы шага: свои и числа, которым дал имя `put` с `as`. */
export const outputNames = (step: Pick<BusinessOperationStep, "outputs" | "effects">): readonly string[] => [
  ...Object.keys(step.outputs),
  ...(step.effects ?? []).flatMap((effect) => (effect.do === "put" && effect.as !== undefined ? [effect.as] : [])),
]

/** Значения действий: видны и выходы самого шага; секрет в памяти пользователя остался бы без учёта. */
export function effectIssues(step: BusinessOperationStep, context: StepContext, path: Path): Issue[] {
  const own = { ...context, earlier: new Map([...context.earlier, [step.stepId, outputNames(step)] as const]) }
  const valueIssues = (value: unknown, at: Path, secret: string): Issue[] => {
    if (typeof value === "object" && value !== null)
      return Object.entries(value).flatMap(([name, item]) => valueIssues(item, [...at, name], secret))
    if (typeof value !== "string" || Result.isSuccess(parseResponseSelector(value))) return []
    const parsed = parseStepValue(value)
    if (Result.isFailure(parsed)) return [{ path: [...at], issue: parsed.failure }]
    return stepValueReferences(parsed.success).flatMap((reference) =>
      secretInput(reference, context) ? [{ path: [...at], issue: secret }] : referenceIssues(reference, own, [...at]),
    )
  }
  return (step.effects ?? []).flatMap((effect, index) => {
    const at = [...path, "effects", index]
    if (effect.do === "put")
      return (["key", "value", "add"] as const).flatMap((name) =>
        valueIssues(
          effect[name],
          [...at, name],
          "secret_in_store: a store keeps no secret, read it where it is needed",
        ),
      )
    if (effect.do === "save")
      return Object.entries(effect.fields).flatMap(([name, value]) =>
        valueIssues(value, [...at, "fields", name], "secret_in_capture: a file keeps no secret: drop this field"),
      )
    if (effect.do === "deliver") return valueIssues(effect.key, [...at, "key"], "The key of a delivery is no secret")
    if (effect.do === "await") return []
    return Object.entries(effect.set ?? {}).flatMap(([name, value]) =>
      valueIssues(value, [...at, "set", name], "A user keeps no secret: read the secret where the request needs it"),
    )
  })
}

/** Почему подготовка пользователя здесь не сработает. */
function careRefusal(load: LoadPlan["workflows"][number]): string | undefined {
  const pool = load.userOptions?.pool
  if (load.userSetup === undefined && load.userTeardown === undefined) return undefined
  if (load.role === "background") return "runs in the background: only the mix has users to prepare"
  if (load.room !== undefined) return "runs in rooms: a room keeps no user state"
  if (load.connections === "per-iteration")
    return "prepares a user with its connections, but `connections: per-iteration` closes them after every iteration"
  if (load.arrivals.kind === "open" && pool === undefined)
    return "prepares users, and the open model has none: add `pool` to `userSetup`, the number of ready sessions, or use `model: {kind: closed}`"
  if (load.arrivals.kind === "closed" && pool !== undefined)
    return "has `userSetup.pool`: a pool belongs to the open model; in the closed one every user prepares itself"
  return undefined
}

/** Сообщение шага читает его ответ, его выходы и всё, что видит запрос; секрет в нём движок печатает меткой. */
export function messageIssues(step: BusinessOperationStep, context: StepContext, path: Path): Issue[] {
  return step.log === undefined ? [] : textIssues(step.log, afterStep(step, context), [...path, "log"])
}

/** Выходы самого шага видны: его ответ уже разобран. */
export const afterStep = (step: BusinessOperationStep, context: StepContext): StepContext => ({
  ...context,
  earlier: new Map([...context.earlier, [step.stepId, outputNames(step)] as const]),
})

/** Выражение или текст с `{$…}`; `answer` — почему здесь нельзя читать ответ шага. */
export function textIssues(value: string, own: StepContext, at: Path, answer?: string): Issue[] {
  const inserted = [...insertionsOf(value)]
  const rest = inserted.reduceRight(
    (text, { index, length }) => text.slice(0, index) + text.slice(index + length),
    value,
  )
  if (rest.includes("{$")) return [{ path: at, issue: "Malformed value interpolation" }]
  const read = inserted.length === 0 && value.startsWith("$") ? [value] : inserted.map(({ expression }) => expression)
  return read.flatMap((expression) => {
    if (Result.isSuccess(parseResponseSelector(expression)))
      return answer === undefined ? [] : [{ path: at, issue: answer }]
    const parsed = parseStepValue(expression)
    return Result.isFailure(parsed)
      ? [{ path: at, issue: parsed.failure }]
      : stepValueReferences(parsed.success).flatMap((reference) => referenceIssues(reference, own, at))
  })
}

type Entry = LoadPlan["workflows"][number]
const NO_USERS = "keeps the state of a closed-model user; an open model has no users: use `model: {kind: closed}`"

/** Почему память пользователя в этом плане не сработает; `undefined` — всё сходится. */
export function userStateRefusal(plan: LoadPlan): string | undefined {
  const loads = plan.workflows.flatMap((load: Entry) => [
    { load, id: load.id, program: load.program },
    ...userSides({ workflows: [load] }).map((side) => ({ load, ...side })),
  ])
  const alone = roleEntries(plan).map(({ id, program }) => ({ load: undefined, id, program }))
  for (const entry of [...loads, ...alone]) {
    const { load } = entry
    const user = load?.user
    const refuse = (why: string) => `Workflow "${entry.id}" ${why}`
    const cared = load === undefined ? undefined : careRefusal(load)
    if (cared !== undefined) return refuse(cared)
    const steps = [
      ...entry.program.steps,
      ...Object.values(entry.program.program?.workflows ?? {}).flatMap(({ steps }) =>
        allNodes<ProgramNode>(steps).flatMap((node) => (node.kind === "request" ? [node.request] : [])),
      ),
    ]
    const changed = steps.flatMap(({ stepId, effects }) =>
      (effects ?? []).flatMap((effect) =>
        effect.do !== "user"
          ? []
          : [...Object.keys(effect.set ?? {}), ...(Array.isArray(effect.reset) ? effect.reset : [])].map((name) => ({
              stepId,
              name,
            })),
      ),
    )
    const acts = steps.some(({ effects }) => effects?.some((effect) => effect.do === "user") === true)
    const read = [...JSON.stringify(entry.program).matchAll(/\$user\.([A-Za-z0-9_]+)/gu)].map((match) => match[1]!)
    if (user === undefined && !acts && read.length === 0) continue
    if (load === undefined || (load.arrivals.kind === "open" && load.userOptions?.pool === undefined))
      return refuse(NO_USERS)
    if (load.room !== undefined) return refuse("runs in rooms: a room keeps no user state")
    if (user?.keep?.includes("connections") === true && opensConnections(load))
      return refuse(`keeps the user's connections, but \`connections: ${load.connections}\` closes them`)
    const names = Object.keys(user?.values ?? {})
    const taken = names.find((name) => USER_BUILT_IN.includes(name))
    if (taken !== undefined) return refuse(`names a user value \`${taken}\`: \`$user.${taken}\` always exists`)
    if (acts && user === undefined)
      return refuse("changes the user in a step but declares no `user` block with `values`")
    const known = names.length === 0 ? "none" : names.slice(0, USER_VALUES_MAX).join(", ")
    const wrong = changed.find(({ name }) => !names.includes(name))
    if (wrong !== undefined)
      return refuse(
        `changes \`$user.${wrong.name}\` in step \`${wrong.stepId}\`, which \`user.values\` does not declare: ${known}`,
      )
    const unknown = read.find((name) => !names.includes(name) && !USER_BUILT_IN.includes(name))
    if (unknown !== undefined)
      return refuse(`reads \`$user.${unknown}\`, which \`user.values\` does not declare: ${known}`)
  }
  return undefined
}

/** Сертификат итерации — строка таблицы учётных записей с парой: ключу не место в LOAD/. */
export function clientCertificateRefusal(plan: LoadPlan): string | undefined {
  for (const { id, program, sockets } of plan.workflows) {
    const source = sockets?.clientCertificate
    if (source === undefined) continue
    const inputs = program.program?.workflows[program.program.entry]?.inputs ?? program.inputs
    const input = inputs[source.slice("$inputs.".length)]
    const columns = input?.kind === "row" ? plan.secretData?.[input.data]?.columns : undefined
    if (columns?.includes("cert") !== true || !columns.includes("key"))
      return `Workflow "${id}": \`connections.clientCertificate: ${source}\` is an input {kind: row, data: <table>} of a table of \`secretData\` with the columns \`cert\` and \`key\``
  }
  return undefined
}

/** Адрес для заголовка PROXY берётся из входа, которого у запускаемого workflow нет. */
export function proxySourceRefusal(plan: LoadPlan): string | undefined {
  for (const { id, program, sockets } of plan.workflows) {
    const name = sockets?.proxyProtocol?.source.match(/^\$inputs\.(.+)$/u)?.[1]
    const inputs = program.program?.workflows[program.program.entry]?.inputs ?? program.inputs
    if (name !== undefined && !(name in inputs))
      return `Workflow "${id}" reads \`$inputs.${name}\` in \`connections.proxyProtocol.source\` and has no such input`
  }
  return undefined
}
