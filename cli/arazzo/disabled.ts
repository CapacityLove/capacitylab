/**
 * Выключенные части сценария: `x-capacitylab-load: {disabled: "причина"}` у шага и workflow. Они уходят из документа
 * сразу после разбора, до импорта, поэтому план равен плану папки, где их нет; так же и шаг внутри блока. Форма
 * выключенного проверяется, ссылки из него — нет; ссылка на выключенное из включённого места — ошибка с обоими
 * местами. Чистые функции.
 */
import { Predicate } from "effect"
import { jsonPointer, type RefusalIssue } from "../../shared/program/ids.js"
import { ARAZZO_LOAD_KEY } from "../contracts/arazzo.js"

/** Версия CLI, с которой `disabled` понимается: старый CLI молча исполнил бы выключенный шаг. */
export const DISABLED_MIN_CLI = "0.39.0"
const REASON_MAX_CHARS = 200

type JsonObject = Readonly<Record<string, unknown>>
type Path = readonly PropertyKey[]
export type DisabledPart = Readonly<{ workflow: string; step?: string; reason: string }>
export type DisabledResult = Readonly<{
  /** Документ без выключенного; тот же объект, если выключенного нет. */
  document: unknown
  /** Документ со всеми частями, но без пометок `disabled`: по нему проверяется форма выключенного. */
  whole: unknown
  disabled: readonly DisabledPart[]
  /** Секреты, которые брало только выключенное. */
  secrets: ReadonlySet<string>
  issues: readonly RefusalIssue[]
  /** Указатель сокращённого документа → указатель исходного. */
  origin: (pointer: string) => string
}>

const isObject = (value: unknown): value is JsonObject => Predicate.isObject(value) && !Array.isArray(value)
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const field = (value: unknown, key: string): unknown =>
  isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined
const text = (value: unknown): string => (typeof value === "string" ? value : "")

const markOf = (value: unknown): unknown => field(field(value, ARAZZO_LOAD_KEY), "disabled")

/** Шаг или workflow без пометки; пустой блок уходит вместе с ней. */
function unmarked(value: unknown): unknown {
  const block = field(value, ARAZZO_LOAD_KEY)
  if (!isObject(value) || !isObject(block)) return value
  if (!Object.hasOwn(block, "disabled")) return { ...value, [ARAZZO_LOAD_KEY]: unmarkedInside(block) }
  const { disabled: _disabled, ...own } = block
  const rest = unmarkedInside(own) as JsonObject
  const { [ARAZZO_LOAD_KEY]: _block, ...bare } = value
  return Object.keys(rest).length === 0 ? bare : { ...bare, [ARAZZO_LOAD_KEY]: rest }
}

/** Настройки шага, во вложенных списках `steps` которых сняты пометки. */
function unmarkedInside(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unmarkedInside)
  if (!isObject(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === "steps" && Array.isArray(item) ? item.map(unmarked) : unmarkedInside(item),
    ]),
  )
}
/** Есть ли выключенный шаг: сам или внутри блока. */
const hasMark = (step: unknown): boolean => markOf(step) !== undefined || marksInside(field(step, ARAZZO_LOAD_KEY))
const marksInside = (value: unknown): boolean =>
  isObject(value)
    ? Object.entries(value).some(([key, item]) =>
        key === "steps" && Array.isArray(item) ? item.some(hasMark) : marksInside(item),
      )
    : Array.isArray(value) && value.some(marksInside)

/** Блоки `{<workflow>: …}` и `{<workflow>: {<шаг>: …}}` документа. */
const BY_WORKFLOW = [
  "mix",
  "units",
  "inputs",
  "checks",
  "businessRefusals",
  "limits",
  "stepOperations",
  "rooms",
  "background",
]
const BY_STEP = ["checks", "businessRefusals", "limits", "stepOperations"]

/** Имена секретов, которые называют входы `{kind: secret, name}`. */
function secretNamesOf(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(secretNamesOf)
  if (!isObject(value)) return []
  if (value["kind"] === "secret" && typeof value["name"] === "string") return [value["name"]]
  return Object.values(value).flatMap(secretNamesOf)
}

/** Условия остановки без ушедших workflow и операций; условие только о них уходит целиком. */
function stopWithout(
  stop: unknown,
  gone: Readonly<{ workflows: ReadonlySet<string>; operations: ReadonlySet<string> }>,
) {
  if (!isObject(stop) || !Array.isArray(stop["when"])) return stop
  const kept = (names: unknown, kind: "workflows" | "operations") =>
    Array.isArray(names) ? names.filter((name) => !gone[kind].has(text(name))) : names
  const when = stop["when"].flatMap((condition) => {
    if (!isObject(condition)) return [condition]
    const next: Record<string, unknown> = { ...condition }
    for (const kind of ["workflows", "operations"] as const) {
      const before = condition[kind]
      if (!Array.isArray(before)) continue
      const after = kept(before, kind) as unknown[]
      if (before.length > 0 && after.length === 0) return []
      next[kind] = after
    }
    const exclude = condition["exclude"]
    if (isObject(exclude)) {
      const lists = Object.entries(exclude)
        .map(([kind, names]) => [kind, kept(names, kind as "workflows" | "operations")] as const)
        .filter(([kind, names]) => !(Array.isArray(names) && names.length === 0 && list(exclude[kind]).length > 0))
      if (lists.length === 0) delete next["exclude"]
      else next["exclude"] = Object.fromEntries(lists)
    }
    return [next]
  })
  return when.length === 0 && stop["when"].length > 0 ? undefined : { ...stop, when }
}

/** Ссылки `$steps.<шаг>.` и `$workflows.<workflow>.` в строках значения. */
function references(
  value: unknown,
  path: Path,
  visit: (kind: "steps" | "workflows", name: string, at: Path) => void,
): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\$(steps|workflows)\.([A-Za-z0-9_-]+)/gu))
      visit(match[1] as "steps" | "workflows", match[2]!, path)
    return
  }
  if (Array.isArray(value)) return value.forEach((item, index) => references(item, [...path, index], visit))
  if (isObject(value)) for (const [key, item] of Object.entries(value)) references(item, [...path, key], visit)
}

/** Входы workflow, которые брали только выключенные шаги: без них папка этих входов бы и не объявляла. */
function unusedInputs(workflow: JsonObject, steps: readonly unknown[], stays: readonly unknown[]): ReadonlySet<string> {
  const { steps: _steps, inputs: _inputs, ...rest } = workflow
  const namesIn = (value: unknown) =>
    new Set([...(JSON.stringify(value) ?? "").matchAll(/\$inputs\.([A-Za-z0-9_-]+)/gu)].map((match) => match[1]!))
  const used = namesIn([rest, ...stays])
  return new Set([...namesIn(steps)].filter((name) => !used.has(name)))
}

/** Шаги внутри блока, на любой глубине. */
export function innerSteps(step: unknown): readonly unknown[] {
  const walk = (value: unknown): readonly unknown[] => {
    if (Array.isArray(value)) return value.flatMap(walk)
    if (!isObject(value)) return []
    return Object.entries(value).flatMap(([key, item]) =>
      key === "steps" && Array.isArray(item) ? item.flatMap((inner) => [inner, ...innerSteps(inner)]) : walk(item),
    )
  }
  return walk(field(step, ARAZZO_LOAD_KEY))
}

const without = (record: unknown, names: ReadonlySet<string>): unknown =>
  isObject(record) ? Object.fromEntries(Object.entries(record).filter(([name]) => !names.has(name))) : record

/** Workflow с оставшимися шагами и без входов, которые больше никто не читает. */
function shortened(workflow: JsonObject, stays: readonly unknown[], names: ReadonlySet<string>) {
  const next: Record<string, unknown> = { ...workflow, steps: stays }
  const inputs = workflow["inputs"]
  if (names.size === 0 || !isObject(inputs) || !isObject(inputs["properties"])) return next
  const properties = without(inputs["properties"], names)
  if (Object.keys(properties as JsonObject).length === 0) delete next["inputs"]
  else
    next["inputs"] = {
      ...inputs,
      properties,
      ...(Array.isArray(inputs["required"])
        ? { required: inputs["required"].filter((name) => !names.has(text(name))) }
        : {}),
    }
  return next
}

/** Убирает из документа выключенные шаги и workflow. */
export function withoutDisabled(document: unknown): DisabledResult {
  const same: DisabledResult = {
    document,
    whole: document,
    disabled: [],
    secrets: new Set(),
    issues: [],
    origin: (pointer) => pointer,
  }
  const workflows = field(document, "workflows")
  if (!isObject(document) || !Array.isArray(workflows)) return same
  const marked = workflows.some(
    (workflow) => markOf(workflow) !== undefined || list(field(workflow, "steps")).some(hasMark),
  )
  if (!marked) return same

  const issues: RefusalIssue[] = []
  const issue = (code: string, path: Path, message: string) =>
    issues.push({ pointer: jsonPointer(path), message: `${code}: ${message}` })
  const disabled: DisabledPart[] = []
  /** Выключена ли часть; неверная причина — ошибка, но часть всё равно считается выключенной. */
  const off = (value: unknown, path: Path): string | undefined => {
    const reason = markOf(value)
    if (reason === undefined) return undefined
    if (typeof reason === "string" && reason.trim() !== "" && reason.length <= REASON_MAX_CHARS) return reason
    issues.push({
      pointer: jsonPointer([...path, ARAZZO_LOAD_KEY, "disabled"]),
      message: `disabled is the reason, a text of 1-${REASON_MAX_CHARS} characters`,
    })
    return ""
  }

  const block = field(document, ARAZZO_LOAD_KEY)
  const load: JsonObject = isObject(block) ? block : {}
  const idOf = (workflow: unknown) => text(field(workflow, "workflowId"))
  const goneWorkflows = new Map<string, Path>()
  const goneSteps = new Map<string, ReadonlyMap<string, Path>>()
  const goneInputs = new Map<string, ReadonlySet<string>>()
  const operationOf = (workflow: string, step: string) =>
    text(field(field(load["stepOperations"], workflow), step)) || step
  const goneOperations = new Set<string>()
  const keptOperations = new Set<string>()
  /** Прежние индексы оставшихся workflow и их шагов. */
  const kept: { index: number; steps: number[]; value: unknown }[] = []
  /** Вложенный шаг сокращённого документа → его место в исходном. */
  const nested = new Map<string, string>()
  const origin = (pointer: string): string => {
    for (let at = pointer; at.includes(`/${ARAZZO_LOAD_KEY}/`); at = at.slice(0, at.lastIndexOf("/"))) {
      const place = nested.get(at)
      if (place !== undefined) return `${place}${pointer.slice(at.length)}`
    }
    return pointer.replace(
      /^\/workflows\/(\d+)(?:\/steps\/(\d+))?/u,
      (all, workflow: string, step: string | undefined) => {
        const entry = kept[Number(workflow)]
        if (entry === undefined) return all
        return `/workflows/${entry.index}${step === undefined ? "" : `/steps/${entry.steps[Number(step)] ?? step}`}`
      },
    )
  }

  for (const [index, workflow] of workflows.entries()) {
    const id = idOf(workflow)
    const at: Path = ["workflows", index]
    const reason = off(workflow, at)
    const steps = list(field(workflow, "steps"))
    const gone = new Map<string, Path>()
    const stays: number[] = []
    const staying: unknown[] = []
    const newAt: Path = ["workflows", kept.length]
    const count = (stepId: string, isOn: boolean) =>
      (reason === undefined && isOn ? keptOperations : goneOperations).add(operationOf(id, stepId))
    const lose = (step: unknown, stepAt: Path): boolean => {
      const stepId = text(field(step, "stepId"))
      const stepReason = off(step, stepAt)
      count(stepId, stepReason === undefined)
      if (stepReason === undefined) return false
      gone.set(stepId, stepAt)
      if (reason === undefined) disabled.push({ workflow: id, step: stepId, reason: stepReason })
      return true
    }
    /** Шаг без выключенных шагов внутри; `to` — его место в сокращённом документе. */
    const pruned = (step: unknown, stepAt: Path, to: Path): unknown => {
      if (!marksInside(field(step, ARAZZO_LOAD_KEY))) {
        for (const inner of innerSteps(step)) count(text(field(inner, "stepId")), true)
        return step
      }
      const key = ARAZZO_LOAD_KEY
      return { ...(step as JsonObject), [key]: inside(field(step, key), [...stepAt, key], [...to, key]) }
    }
    const inside = (value: unknown, from: Path, to: Path): unknown => {
      if (Array.isArray(value)) return value.map((item, i) => inside(item, [...from, i], [...to, i]))
      if (!isObject(value)) return value
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          if (key !== "steps" || !Array.isArray(item)) return [key, inside(item, [...from, key], [...to, key])]
          const left: unknown[] = []
          for (const [i, step] of item.entries()) {
            const stepAt = [...from, key, i]
            if (lose(step, stepAt)) continue
            const place = [...to, key, left.length]
            nested.set(jsonPointer(place), jsonPointer(stepAt))
            left.push(pruned(step, stepAt, place))
          }
          // Ветка `choose` без шагов — «ничего не делать», остальным спискам пустыми быть нельзя.
          if (item.length > 0 && left.length === 0 && from.at(-2) !== "choose")
            issue(
              "disabled_everything",
              [...from, key],
              "every step of this block is disabled: disable the block itself",
            )
          return [key, left]
        }),
      )
    }
    for (const [stepIndex, step] of steps.entries()) {
      const stepAt: Path = [...at, "steps", stepIndex]
      if (lose(step, stepAt)) continue
      staying.push(reason === undefined ? pruned(step, stepAt, [...newAt, "steps", stays.length]) : step)
      stays.push(stepIndex)
    }
    if (reason !== undefined) {
      goneWorkflows.set(id, at)
      disabled.push({ workflow: id, reason })
      continue
    }
    if (steps.length > 0 && stays.length === 0)
      issue("disabled_everything", at, `every step of \`${id}\` is disabled: disable the workflow itself`)
    if (gone.size === 0) {
      kept.push({ index, steps: stays, value: workflow })
      continue
    }
    goneSteps.set(id, gone)
    const unused = unusedInputs(workflow as JsonObject, steps, staying)
    goneInputs.set(id, unused)
    kept.push({ index, steps: stays, value: shortened(workflow as JsonObject, staying, unused) })
  }

  const roles = new Map(
    (["setup", "teardown"] as const).flatMap((role) =>
      list(typeof load[role] === "string" ? [load[role]] : load[role]).map((row): [string, string] => [
        text(typeof row === "string" ? row : field(row, "workflow")),
        role,
      ]),
    ),
  )
  for (const [id, at] of goneWorkflows) {
    const role = roles.get(id)
    if (role !== undefined)
      issue(
        "disabled_setup",
        [ARAZZO_LOAD_KEY, role],
        `\`${id}\` is disabled at ${jsonPointer(at)}: drop ${role} or enable it`,
      )
  }
  const weighs = (value: unknown) => typeof value === "number" && value > 0
  const mix = isObject(load["mix"]) ? load["mix"] : {}
  if (
    Object.entries(mix).some(([, weight]) => weighs(weight)) &&
    Object.entries(mix).every(([id, weight]) => !weighs(weight) || goneWorkflows.has(id))
  )
    issue(
      "disabled_everything",
      [ARAZZO_LOAD_KEY, "mix"],
      "every workflow of the mix is disabled: nothing is left to load",
    )

  // Ссылки из включённых мест на выключенное.
  const missing = (at: Path, name: string, where: Path) =>
    issues.push({
      pointer: origin(jsonPointer(at)),
      message: `disabled_output_used: uses \`${name}\`, which is disabled at ${jsonPointer(where)}: disable this place too or enable that one`,
    })
  for (const [index, { value }] of kept.entries()) {
    const id = idOf(value)
    const steps = goneSteps.get(id)
    const seen = new Set<string>()
    const named = (kind: "steps" | "workflows", name: string, at: Path) => {
      const where = kind === "steps" ? steps?.get(name) : goneWorkflows.get(name)
      const key = `${jsonPointer(at)} ${name}`
      if (where === undefined || seen.has(key)) return
      seen.add(key)
      missing(at, name, where)
    }
    const check = (part: unknown, at: Path) => {
      references(part, at, named)
      const actions = [
        ...list(field(part, "onSuccess")).map((action, i) => [action, "onSuccess", i] as const),
        ...list(field(part, "onFailure")).map((action, i) => [action, "onFailure", i] as const),
        ...list(field(part, "successActions")).map((action, i) => [action, "successActions", i] as const),
        ...list(field(part, "failureActions")).map((action, i) => [action, "failureActions", i] as const),
      ]
      for (const [action, key, i] of actions)
        for (const target of ["stepId", "workflowId"] as const) {
          const name = field(action, target)
          if (typeof name === "string")
            named(target === "stepId" ? "steps" : "workflows", name, [...at, key, i, target])
        }
      list(field(part, "dependsOn")).forEach((name, i) => named("steps", text(name), [...at, "dependsOn", i]))
      const called = field(part, "workflowId")
      const where =
        typeof called === "string" && field(part, "stepId") !== undefined ? goneWorkflows.get(called) : undefined
      if (where !== undefined)
        issues.push({
          pointer: origin(jsonPointer([...at, "workflowId"])),
          message: `disabled_setup: this step calls \`${text(called)}\`, which is disabled at ${jsonPointer(where)}`,
        })
    }
    const at: Path = ["workflows", index]
    const { steps: _steps, ...rest } = value as JsonObject
    check(rest, at)
    list(field(value, "steps")).forEach((step, stepIndex) => check(step, [...at, "steps", stepIndex]))
  }

  // Блок документа без записей о выключенном.
  const next: Record<string, unknown> = { ...load }
  const drop = (record: unknown, stepsToo: boolean): unknown =>
    isObject(record)
      ? Object.fromEntries(
          Object.entries(record)
            .filter(([id]) => !goneWorkflows.has(id))
            .map(([id, value]) => {
              const gone = goneSteps.get(id)
              return [
                id,
                stepsToo && gone !== undefined && isObject(value)
                  ? Object.fromEntries(Object.entries(value).filter(([step]) => !gone.has(step)))
                  : value,
              ]
            })
            // Записи шагов ушли все: папка без этих шагов их бы и не писала.
            .filter(
              ([id, value]) =>
                !(stepsToo && isObject(value) && Object.keys(value).length === 0 && goneSteps.has(id as string)),
            ),
        )
      : record
  for (const key of BY_WORKFLOW) if (key in next) next[key] = drop(next[key], BY_STEP.includes(key))
  if (isObject(next["inputs"]))
    next["inputs"] = Object.fromEntries(
      Object.entries(next["inputs"])
        .map(([id, inputs]) => [id, without(inputs, goneInputs.get(id) ?? new Set())] as const)
        .filter(([id, inputs]) => !goneInputs.has(id) || !isObject(inputs) || Object.keys(inputs).length > 0),
    )
  if (isObject(next["background"]) && Object.keys(next["background"]).length === 0) delete next["background"]
  if (isObject(next["rooms"]) && Object.keys(next["rooms"]).length === 0) delete next["rooms"]
  if (isObject(next["execution"])) {
    const { limits, steps, ...rest } = next["execution"]
    next["execution"] = {
      ...rest,
      ...(limits === undefined ? {} : { limits: drop(limits, false) }),
      ...(steps === undefined ? {} : { steps: drop(steps, true) }),
    }
  }
  if (isObject(next["slo"]))
    next["slo"] = {
      ...next["slo"],
      ...("workflows" in next["slo"] ? { workflows: drop(next["slo"]["workflows"], false) } : {}),
    }
  const operations = new Set([...goneOperations].filter((operation) => !keptOperations.has(operation)))
  const gone = { workflows: new Set(goneWorkflows.keys()), operations }
  if (next["stop"] !== undefined) {
    const stop = stopWithout(next["stop"], gone)
    if (stop === undefined) delete next["stop"]
    else next["stop"] = stop
  }
  if (isObject(next["runs"]))
    next["runs"] = Object.fromEntries(
      Object.entries(next["runs"]).map(([name, run]) => {
        if (!isObject(run) || run["stop"] === undefined) return [name, run]
        const { stop: before, ...rest } = run
        const stop = stopWithout(before, gone)
        return [name, stop === undefined ? rest : { ...rest, stop }]
      }),
    )
  const stillUsed = new Set(secretNamesOf(next["inputs"]))
  const secrets = new Set(secretNamesOf(load["inputs"]).filter((name) => !stillUsed.has(name)))
  if (Array.isArray(next["secrets"])) next["secrets"] = next["secrets"].filter((name) => !secrets.has(text(name)))

  return {
    document: {
      ...document,
      workflows: kept.map(({ value }) => value),
      ...(isObject(block) ? { [ARAZZO_LOAD_KEY]: next } : {}),
    },
    whole: {
      ...document,
      workflows: workflows.map((workflow) => {
        const bare = unmarked(workflow)
        return isObject(bare) && Array.isArray(bare["steps"]) ? { ...bare, steps: bare["steps"].map(unmarked) } : bare
      }),
    },
    disabled,
    secrets,
    issues,
    origin,
  }
}
