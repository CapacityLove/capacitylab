// `userSetup` и `userTeardown` пишутся внутри своего workflow, а проверяются и компилируются как обычные: их шаги
// выносятся в отдельные workflow документа до разбора, в настройках остаются сроки и повторы.
import { Predicate, Result, Schema } from "effect"
import { ARAZZO_LOAD_KEY } from "../contracts/arazzo.js"
import { parseDurationSeconds } from "../duration.js"
import { jsonPointer, type RefusalIssue } from "../../shared/program/ids.js"
import { USER_OPTIONS, USER_POOL_MAX, renewStatusesSchema, type UserOptions } from "../../shared/program/user-care.js"

type JsonObject = Readonly<Record<string, unknown>>
const SIDES = [
  ["userSetup", "user-setup"],
  ["userTeardown", "user-teardown"],
] as const
/** Настройки workflow, которые касаются его итераций, а не запросов. */
const OWN = new Set(["user", "userSetup", "userTeardown", "disabled"])
/** Блоки документа `{<workflow>: {<шаг>: …}}` и `{<workflow>: {<вход>: …}}`. */
const BY_STEP = ["checks", "businessRefusals", "limits", "stepOperations"]

const objectOf = (value: unknown): JsonObject =>
  Predicate.isObject(value) && !Array.isArray(value) ? (value as JsonObject) : {}
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const pick = (value: JsonObject, keep: (key: string) => boolean): JsonObject =>
  Object.fromEntries(Object.entries(value).filter(([key]) => keep(key)))

const duration = (minimum: number, maximum: number) =>
  Schema.String.check(
    Schema.makeFilter((value) => {
      const seconds = parseDurationSeconds(value)
      if (Result.isFailure(seconds)) return seconds.failure
      return (seconds.success >= minimum && seconds.success <= maximum) || `From ${minimum}s to ${maximum}s`
    }),
  )
const secondsOf = (value: string) => Result.getOrThrow(parseDurationSeconds(value))
const steps = { steps: Schema.optionalKey(Schema.Array(Schema.Json)) }
export const userSetupSetting = Schema.Struct({
  ...steps,
  timeout: Schema.optionalKey(duration(1, 300)),
  retry: Schema.optionalKey(
    Schema.Struct({
      times: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 }))),
      delay: Schema.optionalKey(duration(1, 600)),
    }),
  ),
  renewOn: Schema.optionalKey(renewStatusesSchema),
  pool: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: USER_POOL_MAX }))),
  over: Schema.optionalKey(duration(1, 3600)),
}).check(Schema.makeFilter(({ pool, over }) => over === undefined || pool !== undefined || "`over` needs `pool`"))
export const userTeardownSetting = Schema.Struct(steps)

export const userOptionsOf = (value: typeof userSetupSetting.Type): UserOptions => ({
  timeoutSeconds: value.timeout === undefined ? USER_OPTIONS.timeoutSeconds : secondsOf(value.timeout),
  retryTimes: value.retry?.times ?? USER_OPTIONS.retryTimes,
  retryDelayMs: value.retry?.delay === undefined ? USER_OPTIONS.retryDelayMs : secondsOf(value.retry.delay) * 1000,
  renewStatuses: value.renewOn ?? [],
  ...(value.pool === undefined
    ? {}
    : { pool: value.pool, poolOverSeconds: value.over === undefined ? 0 : secondsOf(value.over) }),
})

export type HoistedUserSteps = Readonly<{
  document: JsonObject
  issues: readonly RefusalIssue[]
  /** Указатель вынесенного workflow → место, где шаги написаны. */
  place: (pointer: string) => string
}>

/** Выносит шаги подготовки и прощания в свои workflow; документ без них — тот же объект. */
export function hoistUserSteps(document: JsonObject): HoistedUserSteps {
  const load = objectOf(document[ARAZZO_LOAD_KEY])
  const written = listOf(document["workflows"])
  const issues: RefusalIssue[] = []
  const issue = (path: readonly PropertyKey[], message: string) => issues.push({ pointer: jsonPointer(path), message })
  if (load["userSteps"] !== undefined)
    issue([ARAZZO_LOAD_KEY, "userSteps"], "Write `userSetup` and `userTeardown` in the workflow's own block")
  // Настройки документа, которые запрос берёт из входов: без них вход пользователя шёл бы другими соединениями.
  const common = pick(load, (name) => ["connections", "cookies", "proxy", "sources", "auth"].includes(name))
  const names = new Set(written.map((workflow) => objectOf(workflow)["workflowId"]))
  const added: { from: number; key: string; id: string; workflow: JsonObject }[] = []
  const owners = new Map<string, Record<string, string>>()
  const blocks = new Map<string, Record<string, unknown>>(
    ["inputs", ...BY_STEP].map((name) => [name, { ...objectOf(load[name]) }]),
  )
  const workflows = written.map((item, from) => {
    const workflow = objectOf(item)
    const block = objectOf(workflow[ARAZZO_LOAD_KEY])
    const owner = workflow["workflowId"]
    if (typeof owner !== "string") return item
    let left = block
    for (const [key, suffix] of SIDES) {
      if (block[key] === undefined) continue
      const at = ["workflows", from, ARAZZO_LOAD_KEY, key]
      const side = objectOf(block[key])
      if (listOf(side["steps"]).length === 0) {
        issue([...at, "steps"], `\`${key}\` needs at least one step`)
        continue
      }
      const id = `${owner}-${suffix}`
      if (names.has(id)) issue(at, `A workflow named \`${id}\` already exists`)
      const shared = pick(block, (name) => !OWN.has(name))
      const text = JSON.stringify([side["steps"], shared, common])
      const inputs = blocks.get("inputs")!
      const table = (name: string) => objectOf(objectOf(inputs[owner])[name])["data"]
      const reads = (name: string) =>
        new RegExp(`\\$inputs\\.${RegExp.escape(name)}(?![A-Za-z0-9_-])`, "u").test(text) ||
        // Столбец строки у прокси: `{data: "people.proxy"}`.
        (typeof table(name) === "string" && text.includes(`{"data":"${table(name)}.`))
      const schema = objectOf(workflow["inputs"])
      const properties = pick(objectOf(schema["properties"]), reads)
      added.push({
        from,
        key,
        id,
        workflow: {
          workflowId: id,
          ...(Object.keys(properties).length === 0
            ? {}
            : {
                inputs: {
                  ...schema,
                  properties,
                  ...(schema["required"] === undefined
                    ? {}
                    : {
                        required: listOf(schema["required"]).filter((name) => Object.hasOwn(properties, String(name))),
                      }),
                },
              }),
          ...(Object.keys(shared).length === 0 ? {} : { [ARAZZO_LOAD_KEY]: shared }),
          steps: side["steps"],
        },
      })
      owners.set(owner, { ...owners.get(owner), [key]: id })
      const own = pick(objectOf(inputs[owner]), reads)
      if (Object.keys(own).length > 0) inputs[id] = own
      const [stepIds, mainIds] = [side["steps"], workflow["steps"]].map(
        (list) => new Set(listOf(list).map((step) => objectOf(step)["stepId"])),
      )
      for (const name of BY_STEP) {
        const rows = blocks.get(name)!
        const mine = pick(objectOf(rows[owner]), (step) => stepIds!.has(step))
        if (Object.keys(mine).length === 0) continue
        rows[id] = mine
        rows[owner] = pick(objectOf(rows[owner]), (step) => !stepIds!.has(step) || mainIds!.has(step))
      }
      const { steps: _steps, ...options } = side
      left = { ...left, [key]: options }
    }
    return left === block ? item : { ...workflow, [ARAZZO_LOAD_KEY]: left }
  })
  if (added.length === 0) return { document, issues, place: (pointer) => pointer }
  return {
    document: {
      ...document,
      workflows: [...workflows, ...added.map(({ workflow }) => workflow)],
      [ARAZZO_LOAD_KEY]: {
        ...load,
        ...Object.fromEntries([...blocks].filter(([, rows]) => Object.keys(rows).length > 0)),
        userSteps: Object.fromEntries(owners),
      },
    },
    issues,
    place: (pointer) => {
      const block = /^(\/x-capacitylab-load\/[A-Za-z]+\/)([^/]+)(.*)$/u.exec(pointer)
      const hoisted = block === null ? undefined : added.find(({ id }) => id === block[2])
      if (hoisted !== undefined) return `${block![1]}${objectOf(written[hoisted.from])["workflowId"]}${block![3]}`
      const match = /^\/workflows\/(\d+)(.*)$/u.exec(pointer)
      const side = match === null ? undefined : added[Number(match[1]) - written.length]
      return side === undefined
        ? pointer
        : `${jsonPointer(["workflows", side.from, ARAZZO_LOAD_KEY, side.key])}${match![2]}`
    },
  }
}
