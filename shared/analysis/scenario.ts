// Что изменилось в сценарии между двумя прогонами (`report.scenario-diff`). Сравнивается скомпилированный план, а не
// текст YAML: порядок ключей и комментарии разницы не дают. Хранится очерк плана — без секретов и строк таблиц.
import { Predicate, Schema } from "effect"
import type { LoadPlan } from "../load-plan.js"

export const SCENARIO_ITEMS_MAX = 50
const VALUE_MAX = 200
/** Текст длиннее в очерк не идёт: от него остаются длина и отпечаток. */
const TEXT_MAX = 2_000

export const ScenarioItem = Schema.Struct({
  op: Schema.Literals(["add", "remove", "change"]),
  path: Schema.String,
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
})
export type ScenarioItem = typeof ScenarioItem.Type

export const ScenarioDiff = Schema.Struct({
  changed: Schema.Boolean,
  items: Schema.Array(ScenarioItem),
  /** Сколько различий всего: в `items` — первые 50. */
  total: Schema.Number,
  /** Сценарий другой, а очерка одного из прогонов уже нет. */
  details: Schema.optionalKey(Schema.Literal("unavailable")),
})
export type ScenarioDiff = typeof ScenarioDiff.Type

/** Поля плана, которые не сценарий: версия компилятора и то, что следует из остального. */
const DERIVED = new Set([
  "schema",
  "compilerVersion",
  "loadPlanDigest",
  "deploymentId",
  "requires",
  "requiredSecretEnv",
  "inputSecretEnvironment",
  "secrets",
  "correlation",
  "preview",
])
/** Имя поля, чьё значение человек мог вписать прямо в сценарий. */
const PRIVATE = /authorization|cookie|passw|secret|token|api-?_?key|credential/iu

/** FNV-1a: отличить два текста, а не защитить их — секретов в них нет. */
const mark = (text: string): string => {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(16).padStart(8, "0")
}

type Tree = string | { readonly [key: string]: Tree }

const nameOf = (value: unknown): string | undefined => {
  if (!Predicate.isObject(value)) return undefined
  for (const key of ["stepId", "name", "id"]) {
    const found = (value as Record<string, unknown>)[key]
    if (typeof found === "string" && found !== "") return found
  }
  return undefined
}

/** Операция показана там, где её зовёт шаг: сама по себе она человеку не известна. */
type Operations = ReadonlyMap<string, LoadPlan["operations"][number]>

/** Очерк значения: списки с именами — по именам, прочие — по местам. */
function treeOf(value: unknown, hide: (text: string) => string, operations: Operations, key = ""): Tree {
  if (typeof value === "string") {
    if (PRIVATE.test(key) && !/^\$|\{/u.test(value)) return "***"
    const shown = hide(value)
    return shown.length > TEXT_MAX ? `${shown.length} characters, #${mark(shown)}` : shown
  }
  if (Array.isArray(value)) {
    const names = value.map(nameOf)
    const named = value.length > 0 && names.every((name) => name !== undefined) && new Set(names).size === names.length
    return Object.fromEntries(
      value.map((item, index) => [
        named ? hide(names[index]!) : String(index + 1),
        treeOf(item, hide, operations, key),
      ]),
    )
  }
  if (!Predicate.isObject(value)) return JSON.stringify(value) ?? "undefined"
  // `{in: header, name: Authorization, value: …}`: о тайне говорит имя рядом, а не ключ `value`.
  const label = "name" in value && typeof value.name === "string" ? value.name : ""
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, item]): [string, Tree][] => {
      if (item === undefined || DERIVED.has(name)) return []
      if (name.endsWith("Milli") && typeof item === "number") return [[name.slice(0, -5), String(item / 1000)]]
      const operation = name === "operationId" && typeof item === "string" ? operations.get(item) : undefined
      if (operation !== undefined) return [["request", treeOf({ ...operation, id: undefined }, hide, operations)]]
      return [[hide(name), treeOf(item, hide, operations, name === "value" && PRIVATE.test(label) ? label : name)]]
    }),
  )
}

/** Очерк плана для хранения рядом с прогоном; `secrets` — значения по именам, их в очерке не будет. */
export function scenarioOutline(plan: LoadPlan, secrets: Readonly<Record<string, string>> = {}): Tree {
  const values = Object.entries(secrets)
    .filter(([, value]) => value !== "")
    .sort((a, b) => b[1].length - a[1].length)
  const hide = (text: string) => values.reduce((all, [name, value]) => all.replaceAll(value, `{${name}}`), text)
  const { workflows, operations: called, data = {}, files = {}, ...rest } = plan
  const operations: Operations = new Map(called.map((operation) => [operation.id, operation]))
  const large = (items: Readonly<Record<string, unknown>>, unit: (value: unknown) => string) =>
    Object.fromEntries(
      Object.entries(items).map(([name, value]) => [name, `${unit(value)}, #${mark(hide(JSON.stringify(value)))}`]),
    )
  return {
    ...(treeOf(rest, hide, operations) as Record<string, Tree>),
    // Строки таблиц и содержимое файлов — данные клиента: хранится только их отпечаток.
    data: large(data, (rows) => `${(rows as readonly unknown[]).length} rows`),
    files: large(files, () => "file"),
    workflows: Object.fromEntries(
      workflows.map(({ program, ...workflow }) => [
        workflow.id,
        treeOf({ ...workflow, ...program, id: undefined, operationId: undefined }, hide, operations),
      ]),
    ),
  }
}

const isTree = (value: unknown): value is Tree =>
  typeof value === "string" || (Predicate.isObject(value) && Object.values(value).every(isTree))
export const scenarioOutlineOf = (value: unknown): Tree | undefined => (isTree(value) ? value : undefined)

/** Слова пути, которые человеку ничего не говорят: `workflows/checkout/steps/pay` — это `checkout/pay`. */
const pathOf = (path: readonly string[]): string =>
  path.filter((part, index) => part !== "steps" && !(index === 0 && part === "workflows")).join("/")

const short = (text: string): string => (text.length > VALUE_MAX ? `${text.slice(0, VALUE_MAX - 1)}…` : text)

function* differences(base: Tree | undefined, run: Tree | undefined, path: readonly string[]): Generator<ScenarioItem> {
  if (base === undefined || run === undefined) {
    const kept = base ?? run
    if (kept === undefined) return
    if (typeof kept !== "string" && Object.keys(kept).length === 0) return
    // Новый раздел плана называется по своим частям, а новый шаг или сценарий — целиком.
    if (path.length < 2 && typeof kept !== "string") {
      for (const [name, value] of Object.entries(kept))
        yield* base === undefined
          ? differences(undefined, value, [...path, name])
          : differences(value, undefined, [...path, name])
      return
    }
    const value = typeof kept === "string" ? short(kept) : undefined
    yield base === undefined
      ? { op: "add", path: pathOf(path), ...(value === undefined ? {} : { to: value }) }
      : { op: "remove", path: pathOf(path), ...(value === undefined ? {} : { from: value }) }
    return
  }
  if (typeof base === "string" || typeof run === "string") {
    if (base === run) return
    yield {
      op: "change",
      path: pathOf(path),
      ...(typeof base === "string" ? { from: short(base) } : {}),
      ...(typeof run === "string" ? { to: short(run) } : {}),
    }
    return
  }
  for (const name of new Set([...Object.keys(base), ...Object.keys(run)]))
    yield* differences(base[name], run[name], [...path, name])
}

export function scenarioDiffOf(base: Tree, run: Tree): ScenarioDiff {
  const all = [...differences(base, run, [])]
  return { changed: all.length > 0, items: all.slice(0, SCENARIO_ITEMS_MAX), total: all.length }
}

export const SCENARIO_LOST: ScenarioDiff = { changed: true, items: [], total: 0, details: "unavailable" }
export const SCENARIO_SAME: ScenarioDiff = { changed: false, items: [], total: 0 }

const SIGN = { add: "+", remove: "-", change: "~" } as const

/** Разница сценариев строками терминала. */
export function scenarioLines(diff: ScenarioDiff): string[] {
  if (!diff.changed) return []
  if (diff.details === "unavailable") return ["The scenario is different; what changed in it is no longer kept."]
  return [
    "The scenario changed: a difference may come from the test itself.",
    ...diff.items.map(({ op, path, from, to }) =>
      [`  ${SIGN[op]} ${path}`, op === "change" ? `: ${from ?? "…"} → ${to ?? "…"}` : ""].join(""),
    ),
    ...(diff.total > diff.items.length ? [`  … ${diff.total - diff.items.length} more`] : []),
  ]
}
