// Вложенные шаги и их структура (`x-capacitylab-load` шага: steps, repeat, while, …). Разбор документа и все проверки
// шагов читают плоский список: блок, за ним его шаги. Дерево и настоящие места держит `BlockLayout`: программу собирают
// по дереву, а указатель ошибки возвращают в написанный документ. Структурные ключи шага и действия переезжают в
// `x-capacitylab-flow`, `$loop…index` — в скрытый вход цикла.
import { bodyNode } from "../../shared/program/body-nodes.js"
import { Predicate } from "effect"
import { ARAZZO_FLOW_KEY, ARAZZO_LOAD_KEY, jsonPointer, type RefusalIssue } from "../contracts/index.js"
import { MAX_BLOCK_DEPTH, MAX_BRANCH_WEIGHT, MAX_BRANCHES } from "../../shared/program/workflow-model.js"
import { type Path, ownValue } from "./arazzo-document.js"

/** Шаг дерева: номер в плоском списке и его вложенные шаги. */
export type StepNode = Readonly<{
  index: number
  steps: readonly StepNode[]
  /** Ветка choose: в программе она не шаг, а место `branches`. */
  branch?: true
}>
export type BlockLayout = Readonly<{
  issues: readonly RefusalIssue[]
  /** Документ с плоскими списками шагов; без структурных ключей — тот же самый объект. */
  document: Readonly<Record<string, unknown>>
  /** Дерево шагов workflow по его номеру; без блоков — плоский список. */
  tree: (workflowIndex: number, steps: number) => readonly StepNode[]
  /** Указатель плоского документа — в написанном. */
  place: (pointer: string) => string
}>

type ObjectValue = Readonly<Record<string, unknown>>
const LOOP_KINDS = ["repeat", "while", "until", "during", "foreach"] as const
/** Ключи блока `x-capacitylab-load` шага, которые строят программу; остальные — настройки (load-settings.ts). */
export const FLOW_KEYS: readonly string[] = [
  "steps",
  ...LOOP_KINDS,
  "maxTimes",
  "maxDuration",
  "onLimit",
  "pace",
  "cut",
  "as",
  "collect",
  "when",
  "whenEach",
  "else",
  "switch",
  "cases",
  "default",
  "choose",
  "pick",
  "probability",
  "onError",
  "affectsOutcome",
  "group",
  "successWhen",
  "failWhen",
  "order",
  "scope",
  "maxTotal",
  "atMostEvery",
  "jitter",
  "background",
]
/** Эти ключи раскладываются здесь в блоки. */
const UNFOLDED: readonly string[] = ["steps", "else", "switch", "cases", "default", "choose", "pick", "probability"]
const LOOP_ITEM_ALONE = /^\{?\$item(?![A-Za-z0-9_-])/u
const NETWORK_KEYS = [
  "parameters",
  "requestBody",
  "outputs",
  "timeout",
  "x-capacitylab-client",
  "x-capacitylab-stream",
  "x-capacitylab-websocket",
  "x-capacitylab-voice",
  "x-capacitylab-room",
] as const

export const STEP_IDS_UNIQUE = "Step ids are unique across the workflow and its blocks"
/** Действие `stop` пишут и на workflow: цикл вокруг ему не нужен. */
const stopsRun = (action: unknown): boolean => Object.hasOwn(objectOf(objectOf(action)[ARAZZO_LOAD_KEY]), "stop")
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const objectOf = (value: unknown): ObjectValue => (Predicate.isObject(value) ? (value as ObjectValue) : {})

/** Цикл вокруг шага; `input` — скрытый вход с номером прохода, `used` — его кто-то читает. */
type Loop = {
  readonly stepId: unknown
  readonly name: unknown
  readonly input: string
  /** Вход с элементом: только у foreach. */
  readonly item?: string
  used: boolean
}
const LOOP_ITEM = /\$item(?![A-Za-z0-9_-])/gu
const LOOP_INDEX = /\$loop(?:\.([A-Za-z0-9_-]+))?\.index(?![A-Za-z0-9_-])/gu

/** Написанный или разложенный шаг: где он стоит и где его вложенный список. */
type Item = Readonly<{
  raw: unknown
  at: Path
  inner: Path
  /** Ветка choose и готовый список шага. */
  branch?: Branch
  nested?: readonly Item[]
}>
type Branch = Readonly<{ name: string; weight: number }>
const WEIGHT_DIGITS = 6
const MAX_CASES = 32
const written = (steps: readonly unknown[], at: Path): readonly Item[] =>
  steps.map((raw, offset) => ({ raw, at: [...at, offset], inner: [...at, offset, ARAZZO_LOAD_KEY, "steps"] }))
const branch = (stepId: string, when: string | readonly string[], value: unknown, at: Path): Item => ({
  raw: { stepId, [ARAZZO_LOAD_KEY]: { when, steps: objectOf(value)["steps"] } },
  at,
  inner: [...at, "steps"],
})

/** Имена, которые человек дал шагам списка и всем вложенным. */
const writtenIds = (steps: unknown): readonly string[] =>
  listOf(steps).flatMap((raw) => {
    const { stepId, [ARAZZO_LOAD_KEY]: load } = objectOf(raw)
    const block = objectOf(load)
    const lists = [
      block,
      block["else"],
      block["default"],
      ...listOf(block["choose"]),
      ...Object.values(objectOf(block["cases"])),
    ]
    return [
      ...(typeof stepId === "string" ? [stepId] : []),
      ...lists.flatMap((one) => writtenIds(objectOf(one)["steps"])),
    ]
  })
/** Имена блоков, которых человек не писал: `<шаг>_<часть>`, а занятое получает `_` на конце. */
const generatedNames = (steps: unknown) => {
  const taken = new Set(writtenIds(steps))
  const given = new Map<string, string>()
  return (kind: "else" | "case" | "branch" | "chance", owner: unknown, part: string | number): string => {
    const key = JSON.stringify([kind, owner, part])
    const known = given.get(key)
    if (known !== undefined) return known
    let name = `${owner}_${part}`
    while (taken.has(name)) name += "_"
    taken.add(name)
    given.set(key, name)
    return name
  }
}

export function layoutBlocks(document: ObjectValue): BlockLayout {
  const issues: RefusalIssue[] = []
  const issue = (path: Path, message: string) => issues.push({ pointer: jsonPointer(path), message })
  const trees = new Map<number, readonly StepNode[]>()
  const places = new Map<string, string>()
  const rooms = objectOf(objectOf(document[ARAZZO_LOAD_KEY])["rooms"])
  let changed = false
  let generated = generatedNames([])

  const named = (loops: readonly Loop[], name: unknown) =>
    name === undefined || name === true
      ? loops.at(-1)
      : loops.findLast((loop) => loop.name === name || loop.stepId === name)
  /** `$loop.index` и `$loop.<имя>.index` — вход цикла. */
  const indexed = (value: unknown, loops: readonly Loop[], at: Path, repeated = false): unknown => {
    if (typeof value === "string") {
      const item = loops.findLast((loop) => loop.item !== undefined)?.item
      const text = item === undefined || repeated ? value : value.replaceAll(LOOP_ITEM, () => `$inputs.${item}`)
      if (!repeated && text === value && LOOP_ITEM_ALONE.test(value)) issue(at, "$item: no `foreach` around this step")
      return text.replaceAll(LOOP_INDEX, (text, name: string | undefined) => {
        if (repeated && name === undefined) return text
        const loop = named(loops, name)
        if (loop === undefined) {
          issue(at, `${text}: no such loop around this step`)
          return text
        }
        loop.used = true
        return `$inputs.${loop.input}`
      })
    }
    if (Array.isArray(value)) return value.map((item: unknown, index) => indexed(item, loops, [...at, index], repeated))
    if (!Predicate.isObject(value)) return value
    // Внутри `$repeat` тела `$item` и `$loop.index` — его собственные.
    const repeat = bodyNode(value) === "repeat"
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        indexed(item, loops, [...at, key], repeated || (repeat && key === "value")),
      ]),
    )
  }
  /** `break` и `continue` действия называют цикл по stepId. */
  /** Ветка — ровно `{steps: [...]}`. */
  const branchIssues = (value: unknown, at: Path) => {
    if (!Predicate.isObject(value) || !Array.isArray((value as ObjectValue)["steps"])) {
      issue(at, "A branch is {steps: [...]}")
      return
    }
    for (const key of Object.keys(value)) if (key !== "steps") issue([...at, key], "A branch takes `steps` only")
  }
  /** `else` — блок сразу после шага, если шаг пропущен. */
  const withElse = (item: Item): readonly Item[] => {
    const step = objectOf(item.raw)
    const load = objectOf(step[ARAZZO_LOAD_KEY])
    if (!Object.hasOwn(load, "else")) return [item]
    const at = [...item.at, ARAZZO_LOAD_KEY, "else"]
    if (load["when"] === undefined) issue(at, "`else` belongs to a step with `when`")
    branchIssues(load["else"], at)
    return [
      item,
      branch(
        generated("else", step["stepId"], "else"),
        `$steps.${step["stepId"]}.outcome == 'skipped'`,
        load["else"],
        at,
      ),
    ]
  }
  /** Ветки `switch`: блоки друг за другом, каждый — если прежние пропущены и значение равно. */
  const casesOf = (id: unknown, load: ObjectValue, at: Path): readonly Item[] => {
    const value = load["switch"]
    if (typeof value !== "string" || !value.startsWith("$"))
      issue([...at, "switch"], "`switch` names one value, such as $inputs.role")
    const cases = Object.entries(objectOf(load["cases"]))
    if (cases.length === 0 || cases.length > MAX_CASES) issue([...at, "cases"], `A switch has 1 to ${MAX_CASES} cases`)
    const fallback = load["default"]
    if (fallback === undefined) issue([...at, "switch"], "A switch needs `default`: `skip` or {steps: [...]}")
    const skipped = (count: number) =>
      Array.from({ length: count }, (_, index) => `$steps.${generated("case", id, index + 1)}.outcome == 'skipped'`)
    return [
      ...cases.map(([name, steps], index) => {
        const here = [...at, "cases", name]
        branchIssues(steps, here)
        return branch(
          generated("case", id, index + 1),
          [...skipped(index), `${value} == '${name.replaceAll("'", "''")}'`],
          steps,
          here,
        )
      }),
      ...(fallback === undefined || fallback === "skip"
        ? []
        : [
            (branchIssues(fallback, [...at, "default"]),
            branch(generated("case", id, cases.length + 1), skipped(cases.length), fallback, [...at, "default"])),
          ]),
    ]
  }
  /** Дробные веса — целыми, с теми же долями. */
  const whole = (weights: readonly unknown[], at: (index: number) => Path): readonly number[] => {
    const numbers = weights.map((weight, index) => {
      if (typeof weight === "number" && Number.isFinite(weight) && weight >= 0) return weight
      issue(at(index), "A weight is a number, 0 or more")
      return 1
    })
    for (let digits = 0; digits <= WEIGHT_DIGITS; digits++) {
      const scaled = numbers.map((weight) => weight * 10 ** digits)
      if (scaled.every((weight) => Math.abs(weight - Math.round(weight)) < 1e-6)) {
        const large = scaled.findIndex((weight) => weight > MAX_BRANCH_WEIGHT)
        if (large < 0) return scaled.map(Math.round)
        issue(at(large), `A weight is at most ${MAX_BRANCH_WEIGHT}, counted in the smallest decimals written`)
        return numbers.map(() => 1)
      }
    }
    issue(at(0), `Weights have at most ${WEIGHT_DIGITS} decimals`)
    return numbers.map(() => 1)
  }
  const branchItem = (id: unknown, branch: Branch, steps: unknown, at: Path, nested?: readonly Item[]): Item => ({
    raw: { stepId: generated("branch", id, branch.name), [ARAZZO_LOAD_KEY]: { steps } },
    at,
    inner: [...at, "steps"],
    branch,
    ...(nested === undefined ? {} : { nested }),
  })
  /** Ветки `choose` — по блоку `<id>_<ветка>` на каждую. */
  const choiceOf = (id: unknown, load: ObjectValue, at: Path): readonly Item[] => {
    const here = [...at, "choose"]
    const list = listOf(load["choose"])
    if (list.length === 0 || list.length > MAX_BRANCHES) {
      issue(here, `\`choose\` is a list of 1 to ${MAX_BRANCHES} branches: {name, weight, steps}`)
      return []
    }
    const weights = whole(
      list.map((raw) => objectOf(raw)["weight"]),
      (index) => [...here, index, "weight"],
    )
    if (weights.every((weight) => weight === 0)) issue(here, "The weights add up to nothing")
    const names = new Set<unknown>()
    return list.map((raw, index) => {
      const { name, weight: _weight, steps = [], ...rest } = objectOf(raw)
      for (const key of Object.keys(rest))
        issue([...here, index, key], "A branch takes `name`, `weight` and `steps` only")
      if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(name) || names.has(name))
        issue([...here, index, "name"], "A branch has a name of its own, of letters, digits, _ and -")
      if (!Array.isArray(steps)) issue([...here, index, "steps"], "`steps` is a list of steps")
      names.add(name)
      return branchItem(id, { name: String(name), weight: weights[index]! }, steps, [...here, index])
    })
  }
  /** `probability` — выбор из двух веток `<id>_chance`: шаг или ничего. */
  const withChance = (item: Item): Item => {
    const step = objectOf(item.raw)
    const load = objectOf(step[ARAZZO_LOAD_KEY])
    if (!Object.hasOwn(load, "probability")) return item
    const at = [...item.at, ARAZZO_LOAD_KEY]
    const { probability, ...rest } = load
    const { dependsOn, [ARAZZO_LOAD_KEY]: _load, ...body } = step
    if (Object.hasOwn(load, "else")) issue([...at, "else"], "`else` does not go with `probability`: write `choose`")
    const chance = typeof probability === "number" && probability >= 0 && probability <= 1 ? probability : undefined
    if (chance === undefined) issue([...at, "probability"], "`probability` is a number from 0 to 1")
    const [yes = 1, no = 0] = whole([chance ?? 1, 1 - (chance ?? 1)], () => [...at, "probability"])
    const id = generated("chance", step["stepId"], "chance")
    const inside = { ...item, raw: { ...body, ...(Object.keys(rest).length === 0 ? {} : { [ARAZZO_LOAD_KEY]: rest }) } }
    return {
      raw: { stepId: id, ...(dependsOn === undefined ? {} : { dependsOn }), [ARAZZO_LOAD_KEY]: { choose: [] } },
      at: item.at,
      inner: item.inner,
      nested: [
        branchItem(id, { name: "yes", weight: yes }, [], item.at, [inside]),
        branchItem(id, { name: "no", weight: no }, [], item.at),
      ],
    }
  }
  const actionOf = (raw: unknown, loops: readonly Loop[], at: Path): unknown => {
    if (!Predicate.isObject(raw) || !Object.hasOwn(raw, ARAZZO_LOAD_KEY)) return raw
    const { [ARAZZO_LOAD_KEY]: block, ...action } = raw as ObjectValue
    changed = true
    return {
      ...action,
      [ARAZZO_FLOW_KEY]: Object.fromEntries(
        Object.entries(objectOf(block)).map(([key, value]) => {
          if (key !== "break" && key !== "continue") return [key, value]
          const loop = named(loops, value)
          if (loop === undefined) issue([...at, ARAZZO_LOAD_KEY, key], "No such loop around this step")
          return [key, loop?.stepId ?? value]
        }),
      ),
    }
  }
  const unsupportedActions = (list: unknown, at: Path) => {
    for (const [key, action] of Object.entries(objectOf(list)))
      if (Object.hasOwn(objectOf(action), ARAZZO_LOAD_KEY) && !stopsRun(action))
        issue([...at, key, ARAZZO_LOAD_KEY], "Write this action on the step inside the loop")
  }
  const componentsIn = objectOf(document["components"])
  const components = { ...componentsIn }
  for (const key of ["successActions", "failureActions"]) {
    unsupportedActions(componentsIn[key], ["components", key])
    if (Object.values(objectOf(componentsIn[key])).some(stopsRun))
      components[key] = Object.fromEntries(
        Object.entries(objectOf(componentsIn[key])).map(([name, action]) => [
          name,
          stopsRun(action) ? actionOf(action, [], ["components", key, name]) : action,
        ]),
      )
  }

  const workflows = listOf(document["workflows"]).map((raw, workflowIndex) => {
    if (!Predicate.isObject(raw)) return raw
    const given = raw as ObjectValue
    const shared = Object.fromEntries(
      ["successActions", "failureActions"].flatMap((key) => {
        unsupportedActions({ ...listOf(given[key]) }, ["workflows", workflowIndex, key])
        return listOf(given[key]).some(stopsRun)
          ? [
              [
                key,
                listOf(given[key]).map((action, index) =>
                  stopsRun(action) ? actionOf(action, [], ["workflows", workflowIndex, key, index]) : action,
                ),
              ],
            ]
          : []
      }),
    )
    const workflow = { ...given, ...shared }
    const flat: unknown[] = []
    generated = generatedNames(given["steps"])
    const seen = new Set<string>()
    const nodes = (steps: readonly Item[], depth: number, outer: readonly Loop[]): readonly StepNode[] => {
      // Кто ждёт шаг, ждёт и его `else`.
      const branched = new Set(
        steps.flatMap(({ raw }) => {
          const step = objectOf(raw)
          return Object.hasOwn(objectOf(step[ARAZZO_LOAD_KEY]), "else") ? [step["stepId"]] : []
        }),
      )
      const chanced = new Set(
        steps.flatMap(({ raw }) => {
          const step = objectOf(raw)
          return Object.hasOwn(objectOf(step[ARAZZO_LOAD_KEY]), "probability") ? [step["stepId"]] : []
        }),
      )
      const items = steps.map(withChance).flatMap(withElse)
      return items.map(({ raw: rawStep, at: here, inner, branch: branchOfChoice, nested: given }) => {
        const index = flat.length
        places.set(jsonPointer(["workflows", workflowIndex, "steps", index]), jsonPointer(here))
        flat.push(rawStep)
        if (!Predicate.isObject(rawStep)) return { index, steps: [] }
        const {
          [ARAZZO_FLOW_KEY]: _own,
          [ARAZZO_LOAD_KEY]: load,
          onSuccess,
          onFailure,
          dependsOn,
          ...body
        } = rawStep as ObjectValue
        const id = body["stepId"]
        if (typeof id === "string" && seen.has(id)) issue([...here, "stepId"], STEP_IDS_UNIQUE)
        if (typeof id === "string") seen.add(id)
        const block = objectOf(load)
        const loops = LOOP_KINDS.some((key) => Object.hasOwn(block, key))
          ? [
              ...outer,
              {
                stepId: id,
                name: block["as"] ?? objectOf(block["repeat"])["as"] ?? objectOf(block["foreach"])["as"],
                ...(Object.hasOwn(block, "foreach")
                  ? { item: String(objectOf(block["foreach"])["as"] ?? `loop_item_${index}`) }
                  : {}),
                input: `loop_index_${index}`,
                used: false,
              },
            ]
          : outer
        const choice = Object.hasOwn(block, "choose")
        if (Object.hasOwn(block, "pick") && (!choice || !["random", "rotate", "cycle"].includes(String(block["pick"]))))
          issue([...here, ARAZZO_LOAD_KEY, "pick"], "`pick` is random, rotate or cycle, next to `choose`")
        const chosen = choice || ["switch", "cases", "default"].some((key) => Object.hasOwn(block, key))
        const isBlock = chosen || Object.hasOwn(block, "steps")
        const own = loops === outer ? undefined : loops.at(-1)
        const actions = Object.fromEntries(
          Object.entries({ onSuccess, onFailure })
            .filter(([, list]) => list !== undefined)
            .map(([key, list]) => [
              key,
              Array.isArray(list)
                ? list.map((action: unknown, number) =>
                    actionOf(indexed(action, outer, [...here, key, number]), outer, [...here, key, number]),
                  )
                : list,
            ]),
        )
        const step = {
          ...(indexed(body, loops, here) as ObjectValue),
          ...actions,
          ...(dependsOn === undefined
            ? {}
            : {
                dependsOn: Array.isArray(dependsOn)
                  ? dependsOn.flatMap((name: unknown) =>
                      chanced.has(name)
                        ? [generated("chance", name, "chance")]
                        : branched.has(name)
                          ? [name, generated("else", name, "else")]
                          : [name],
                    )
                  : dependsOn,
              }),
        }
        // `retry` блока повторяет его целиком; у запроса повтор — в `client`.
        const idle = ["operationPath", "operationId", "workflowId"].every((key) => body[key] === undefined)
        const flowKeys = isBlock
          ? [...FLOW_KEYS, "retry"]
          : idle
            ? [...FLOW_KEYS, "pause", "simulate", "stopBackground", "gather", "set"]
            : [...FLOW_KEYS, "set"]
        if (block["pause"] !== undefined && (isBlock || !idle))
          issue(
            [...here, ARAZZO_LOAD_KEY, "pause"],
            "`pause` is a step of its own, with no request; before or after a request it is `x-capacitylab-client: {pause: {before, after}}`",
          )
        if (block["background"] !== undefined && (chosen || !isBlock))
          issue([...here, ARAZZO_LOAD_KEY, "background"], "`background` goes with `steps`: the steps it repeats")
        if (block["simulate"] !== undefined && (isBlock || !idle || block["pause"] !== undefined))
          issue([...here, ARAZZO_LOAD_KEY, "simulate"], "`simulate` is a step of its own, in place of a request")
        const alone = ["pause", "simulate", "stopBackground", "gather", "set"].some((key) => block[key] !== undefined)
        if (
          block["set"] !== undefined &&
          (isBlock || ["stopBackground", "simulate", "gather"].some((key) => block[key] !== undefined))
        )
          issue(
            [...here, ARAZZO_LOAD_KEY, "set"],
            "`set` goes with a request, a call, a pause or alone: add a step with `set` instead",
          )
        if (block["stopBackground"] !== undefined && (isBlock || !idle || block["pause"] !== undefined))
          issue([...here, ARAZZO_LOAD_KEY, "stopBackground"], "`stopBackground` is a step of its own, with no request")
        if (
          block["gather"] !== undefined &&
          (isBlock || !idle || ["pause", "simulate", "stopBackground"].some((key) => block[key] !== undefined))
        )
          issue([...here, ARAZZO_LOAD_KEY, "gather"], "`gather` is a step of its own, with no request")
        const structured = flowKeys.some((key) => Object.hasOwn(block, key))
        const settings = Object.fromEntries(Object.entries(block).filter(([key]) => !flowKeys.includes(key)))
        const kept = load === undefined || (structured && Object.keys(settings).length === 0)
        if (structured) {
          changed = true
          if (typeof workflow["workflowId"] === "string" && ownValue(rooms, workflow["workflowId"]) !== undefined)
            issue(here, "Rooms take plain step lists only")
        }
        if (chosen && Object.hasOwn(block, "steps"))
          issue(inner, `A step has \`steps\` or \`${choice ? "choose" : "switch"}\`, not both`)
        if (choice && Object.hasOwn(block, "switch")) issue([...here, ARAZZO_LOAD_KEY], "Write `choose` or `switch`")
        const nested =
          given ??
          (choice
            ? choiceOf(id, block, [...here, ARAZZO_LOAD_KEY])
            : chosen
              ? casesOf(id, block, [...here, ARAZZO_LOAD_KEY])
              : Array.isArray(block["steps"])
                ? written(block["steps"], inner)
                : [])
        if (isBlock || (idle && alone)) {
          for (const key of NETWORK_KEYS)
            if (body[key] !== undefined)
              issue(
                [...here, key],
                `A ${isBlock ? "block" : block["simulate"] !== undefined ? "simulated step" : block["stopBackground"] !== undefined ? "stop of a background" : block["gather"] !== undefined ? "gather" : block["pause"] !== undefined ? "pause" : "`set` step"} has no \`${key}\`${isBlock ? ": write it on the steps inside" : ""}`,
              )
          if (isBlock && !chosen && branchOfChoice === undefined && nested.length === 0)
            issue(inner, "A block is a non-empty list of steps")
          if (depth >= MAX_BLOCK_DEPTH) issue(inner, `Blocks nest at most ${MAX_BLOCK_DEPTH} levels`)
        }
        const children = isBlock && depth < MAX_BLOCK_DEPTH ? nodes(nested, choice ? depth : depth + 1, loops) : []
        const flow = Object.fromEntries(
          Object.entries(block)
            .filter(([key]) => !UNFOLDED.includes(key) && flowKeys.includes(key))
            .map(([key, value]) => [
              key,
              indexed(value, key === "while" || key === "until" ? loops : outer, [...here, ARAZZO_LOAD_KEY, key]),
            ]),
        )
        flat[index] = {
          ...step,
          ...(kept ? {} : { [ARAZZO_LOAD_KEY]: structured ? settings : load }),
          ...(structured
            ? {
                [ARAZZO_FLOW_KEY]: {
                  ...flow,
                  ...(isBlock ? { block: true } : {}),
                  ...(choice ? { pick: block["pick"] ?? "random" } : {}),
                  ...(branchOfChoice === undefined ? {} : { branch: branchOfChoice }),
                  ...(own?.used === true ? { indexInput: own.input } : {}),
                  ...(own?.item === undefined ? {} : { itemInput: own.item }),
                },
              }
            : {}),
        }
        return { index, steps: children, ...(branchOfChoice === undefined ? {} : { branch: true as const }) }
      })
    }
    const tree = nodes(written(listOf(workflow["steps"]), ["workflows", workflowIndex, "steps"]), 0, [])
    if (tree.some(({ steps }) => steps.length > 0)) trees.set(workflowIndex, tree)
    return { ...workflow, steps: flat }
  })

  const flatSteps = workflows.flatMap((workflow) => listOf(objectOf(workflow)["steps"]).map(objectOf))
  if (
    flatSteps.some((step) => objectOf(step[ARAZZO_FLOW_KEY])["simulate"] !== undefined) &&
    flatSteps.every((step) => step["operationPath"] === undefined && step["operationId"] === undefined)
  )
    issue(["workflows"], "Every step only pretends to send: a scenario needs at least one real request")

  const place = (pointer: string): string => {
    const match = /^(\/workflows\/\d+\/steps\/\d+)(.*)$/su.exec(pointer)
    if (match === null) return pointer
    return `${places.get(match[1]!) ?? match[1]!}${match[2]!.replace(`/${ARAZZO_FLOW_KEY}`, `/${ARAZZO_LOAD_KEY}`)}`
  }
  return {
    // Без блоков повтор имени по-прежнему называет сама программа.
    issues: trees.size === 0 ? issues.filter(({ message }) => message !== STEP_IDS_UNIQUE) : issues,
    document: changed
      ? { ...document, ...(document["components"] === undefined ? {} : { components }), workflows }
      : document,
    tree: (workflowIndex, steps) =>
      trees.get(workflowIndex) ?? Array.from({ length: steps }, (_, index) => ({ index, steps: [] })),
    place: changed ? place : (pointer) => pointer,
  }
}

/** Шаги дерева под этим узлом, вместе с ним. */
export const withInner = (node: StepNode): readonly number[] => [node.index, ...node.steps.flatMap(withInner)]
