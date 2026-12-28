/**
 * Сценарий LOAD/ кодом: чистые функции, которые собирают документ. `capacitylab-load generate LOAD.ts --out ./LOAD`
 * исполняет файл один раз и пишет обычную папку; `check` и `run` этого кода не видят.
 * Файл не зависит ни от чего, кроме `schema.d.ts` рядом: его текст CLI отдаёт проверке типов пользователя.
 */
import type { LoadBlock, StepDocument } from "./schema"

declare const held: unique symbol
/**
 * Значение, которое станет известно в прогоне: его нельзя сравнить, сложить или вставить в строку при порождении.
 * Строка с ним собирается через text`Bearer ${login.token}`.
 */
export type Ref<T = string> = symbol & { (valueIsKnownOnlyDuringTheRun: never): never; readonly [held]: T }

/** Поле блока или шага: где схема ждёт строку, годится и ссылка. */
export type WithRefs<T> = T extends string
  ? T | Ref<unknown>
  : T extends number | boolean | null | undefined
    ? T
    : T extends readonly unknown[]
      ? { readonly [K in keyof T]: WithRefs<T[K]> }
      : T extends object
        ? { readonly [K in keyof T]: WithRefs<T[K]> }
        : T
/** Тело JSON: значения, известные сейчас, и ссылки. */
export type Json = string | number | boolean | null | Ref<unknown> | readonly Json[] | { readonly [key: string]: Json }

class RefValue {
  constructor(
    /** Выражение Arazzo: `$steps.login.outputs.token`; у собранного текста — сам текст с `{…}`. */
    readonly expression: string,
    readonly template = false,
  ) {}
  [Symbol.toPrimitive](): never {
    throw new TypeError(
      `${this.expression} is known only during the run: build a string with text\`…\${ref}\`, and a branch with a condition of the scenario`,
    )
  }
  toJSON(): never {
    return this[Symbol.toPrimitive]()
  }
}
const refOf = <T>(expression: string, template = false): Ref<T> =>
  new RefValue(expression, template) as unknown as Ref<T>

/** Строка со ссылками: text`user-${ref}`. */
export function text(parts: TemplateStringsArray, ...values: readonly (string | number | Ref<unknown>)[]): Ref<string> {
  return refOf(
    parts
      .map((part, index) => {
        const value: unknown = values[index]
        if (index >= values.length) return part
        if (!(value instanceof RefValue)) return part + String(value)
        return part + (value.template ? value.expression : `{${value.expression}}`)
      })
      .join(""),
    true,
  )
}

/** Документ со ссылками → документ сценария: ссылка становится выражением. */
export function resolved(value: unknown): unknown {
  if (value instanceof RefValue) return value.expression
  if (Array.isArray(value)) return value.map(resolved)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => (item === undefined ? [] : [[key, resolved(item)]])),
  )
}

// ---- Входы ----

type InputDocument = Readonly<{ kind: string; [field: string]: unknown }>
/** Вход сценария и то, что от него видит его код. */
export type Input<R> = Readonly<{ document: InputDocument; type: "object" | "string"; ref: (name: string) => R }>
/** Строка таблицы. */
export type Row = Readonly<{ column: (name: string) => Ref<string> }>

/** Строка таблицы `data`; без `order` — случайная. */
export const row = (
  data: string,
  options: Readonly<{ order?: string; [field: string]: unknown }> = {},
): Input<Row> => ({
  document: { kind: "row", data, order: "random", ...options },
  type: "object",
  ref: (name) => ({
    column: (column) => refOf(`$inputs.${name}#/${column.replaceAll("~", "~0").replaceAll("/", "~1")}`),
  }),
})
/** Секрет: в папку попадает только имя. */
export const secret = (name: string): Input<Ref<string>> => ({
  document: { kind: "secret", name },
  type: "string",
  ref: (input) => refOf(`$inputs.${input}`),
})
/** Любой другой вход: `input({kind: "generated", …})`. */
export const input = (document: InputDocument): Input<Ref<string>> => ({
  document,
  type: "string",
  ref: (name) => refOf(`$inputs.${name}`),
})

// ---- Шаги ----

type StepLoad = NonNullable<StepDocument["x-capacitylab-load"]>
type Selector = string | Exclude<NonNullable<StepDocument["outputs"]>[string], string>
type Values = Readonly<Record<string, string | number | boolean | Ref<unknown>>>
type FormField = Readonly<{ name: string } & ({ value: string | Ref<unknown> } | { file: string })>
type RequestOptions = Readonly<{
  /** Имя из `origins`; без него — первое. */
  origin?: string
  description?: string
  /** Значения `{…}` пути. */
  path?: Values
  query?: Values
  headers?: Values
  json?: Json
  form?: Values
  multipart?: readonly FormField[]
  /** Любое другое тело. */
  body?: Readonly<{ contentType: string; payload: Json }>
}>
interface Methods<O extends string> {
  /** Статусы, с которыми шаг удался, или условия Arazzo: `$response.body#/status == 'confirmed'`. */
  expect(...conditions: readonly (number | string)[]): Built<O>
  /** Выход шага: указатель JSON (`/token`), выражение или селектор; дальше он — `шаг.имя`. */
  output<N extends string>(name: N extends keyof Methods<never> ? never : N, selector: Selector): Built<O | N>
  header(name: string, value: string | number | Ref<unknown>): Built<O>
  query(name: string, value: string | number | boolean | Ref<unknown>): Built<O>
  bearer(token: string | Ref<unknown>): Built<O>
  /** Настройки шага из `x-capacitylab-load`: паузы, сроки, повторы. */
  settings(settings: WithRefs<StepLoad>): Built<O>
}
export type Built<O extends string = never> = Methods<O> & { readonly [K in O]: Ref<string> }
type Verb = (path: string, options?: RequestOptions) => Built
type Verbs = Readonly<Record<"get" | "post" | "put" | "patch" | "delete" | "head" | "options", Verb>>
export type AnyStep = Built<string> | Built | StepNode

/** Собранный шаг и место его вызова в файле пользователя. */
export class StepNode {
  constructor(
    readonly document: Record<string, unknown>,
    readonly at: string | undefined,
  ) {}
}
/** Кадр стека вызвавшего: `файл:строка`; путь отрезает тот, кто пишет папку. */
const callerOf = (above: Function): string | undefined => {
  const holder: { stack?: string } = {}
  ;(Error as unknown as { captureStackTrace: (target: object, above: Function) => void }).captureStackTrace(
    holder,
    above,
  )
  return /\(?((?:file:\/\/)?[^\s()]+:\d+):\d+\)?\s*$/u.exec(holder.stack?.split("\n")[1] ?? "")?.[1]
}

const plain = (value: string | number | boolean | Ref<unknown>) =>
  (value as unknown) instanceof RefValue ? value : String(value)
const listed = (values: Values, place: "path" | "query" | "header") =>
  Object.entries(values).map(([name, value]) => ({ name, in: place, value: plain(value) }))

function requestOf(id: string, method: string, path: string, options: RequestOptions): Record<string, unknown> {
  const parameters = [
    ...listed(options.path ?? {}, "path"),
    ...listed(options.query ?? {}, "query"),
    ...listed(options.headers ?? {}, "header"),
  ]
  const body =
    options.json !== undefined
      ? { contentType: "application/json", payload: options.json }
      : options.form !== undefined
        ? {
            contentType: "application/x-www-form-urlencoded",
            payload: Object.entries(options.form).map(([name, value]) => ({ name, value: plain(value) })),
          }
        : options.multipart !== undefined
          ? { contentType: "multipart/form-data", payload: options.multipart }
          : options.body
  const pointer = path.replaceAll("~", "~0").replaceAll("/", "~1")
  return {
    stepId: id,
    ...(options.description === undefined ? {} : { description: options.description }),
    // Источник без имени подставляет `load`: он знает первый.
    operationPath: `{$sourceDescriptions.${options.origin ?? ""}.url}#/paths/${pointer}/${method}`,
    ...(parameters.length === 0 ? {} : { parameters }),
    ...(body === undefined ? {} : { requestBody: body }),
  }
}

class RequestNode extends StepNode {
  #add(change: Record<string, unknown>): Built<never> {
    const next = new RequestNode({ ...this.document, ...change }, this.at)
    for (const name of Object.keys((next.document["outputs"] ?? {}) as object))
      Object.defineProperty(next, name, { value: refOf(`$steps.${String(next.document["stepId"])}.outputs.${name}`) })
    return next as unknown as Built<never>
  }
  expect(...conditions: readonly (number | string)[]) {
    const statuses = conditions.filter((condition) => typeof condition === "number")
    return this.#add({
      successCriteria: [
        ...((this.document["successCriteria"] ?? []) as object[]),
        ...(statuses.length === 0
          ? []
          : [{ condition: statuses.map((status) => `$statusCode == ${status}`).join(" || ") }]),
        ...conditions.flatMap((condition) => (typeof condition === "string" ? [{ condition }] : [])),
      ],
    })
  }
  output(name: string, selector: Selector) {
    if (name in this) throw new TypeError(`An output cannot be called \`${name}\`: the step has a method of that name`)
    const value = typeof selector === "string" && selector.startsWith("/") ? `$response.body#${selector}` : selector
    return this.#add({ outputs: { ...(this.document["outputs"] as object | undefined), [name]: value } })
  }
  #parameter(place: "query" | "header", name: string, value: string | number | boolean | Ref<unknown>) {
    return this.#add({
      parameters: [...((this.document["parameters"] ?? []) as object[]), ...listed({ [name]: value }, place)],
    })
  }
  header(name: string, value: string | number | Ref<unknown>) {
    return this.#parameter("header", name, value)
  }
  query(name: string, value: string | number | boolean | Ref<unknown>) {
    return this.#parameter("query", name, value)
  }
  bearer(token: string | Ref<unknown>) {
    return this.#parameter("header", "Authorization", text`Bearer ${token}`)
  }
  settings(settings: object) {
    return this.#add({
      "x-capacitylab-load": { ...(this.document["x-capacitylab-load"] as object | undefined), ...settings },
    })
  }
}

/** Шаг-запрос: `step("cart").get("/cart").bearer(login.token).expect(200)`. */
export function step(id: string): Verbs {
  const at = callerOf(step)
  const verb =
    (method: string): Verb =>
    (path, options = {}) =>
      new RequestNode(requestOf(id, method, path, options), at) as unknown as Built
  return {
    get: verb("get"),
    post: verb("post"),
    put: verb("put"),
    patch: verb("patch"),
    delete: verb("delete"),
    head: verb("head"),
    options: verb("options"),
  }
}
/** Любой шаг документа как есть: группы, циклы, сокеты, вызовы другого сценария. */
export function rawStep(document: WithRefs<StepDocument>): StepNode {
  return new StepNode(document as Record<string, unknown>, callerOf(rawStep))
}

// ---- Сценарии и папка ----

type Inputs = Readonly<Record<string, Input<unknown>>>
type Seen<I extends Inputs> = { readonly [K in keyof I]: I[K] extends Input<infer R> ? R : never }
export type Workflow = Readonly<{
  id: string
  summary?: string
  description?: string
  inputs: Inputs
  steps: readonly StepNode[]
  at?: string
}>
/** Сценарий: входы и шаги, которые их видят. */
export function workflow<const I extends Inputs>(
  id: string,
  inputs: I,
  steps: (inputs: Seen<I>) => readonly AnyStep[],
  options: Readonly<{ summary?: string; description?: string }> = {},
): Workflow {
  const at = callerOf(workflow)
  const seen = Object.fromEntries(Object.entries(inputs).map(([name, { ref }]) => [name, ref(name)])) as Seen<I>
  return {
    id,
    ...options,
    inputs,
    steps: steps(seen) as unknown as readonly StepNode[],
    ...(at === undefined ? {} : { at }),
  }
}

type Block = WithRefs<Omit<LoadBlock, "schema" | "inputs" | "mix" | "model" | "objective" | "units" | "correlation">>
export type Settings = Block &
  Readonly<{
    /** Имя приложения в README.md. */
    target: string
    title?: string
    /** Текст README.md. */
    readme?: string
    /** Имена хостов сценария для `--target <имя>=<url>`; без них один — `target`. */
    origins?: readonly string[]
    /** Таблицы и файлы: путь внутри LOAD/ (`data/users.csv`), запись README.md или строки прямо здесь. */
    data?: Readonly<
      Record<
        string,
        string | Readonly<Record<string, unknown>> | readonly Readonly<Record<string, string | number | boolean>>[]
      >
    >
    mix: Readonly<Record<string, number>>
    /** Без неё — открытая модель, 1 итерация в секунду для запуска без частоты. */
    model?: LoadBlock["model"]
    objective?: LoadBlock["objective"]
    units?: LoadBlock["units"]
  }>
/** То, что файл отдаёт `export default`. */
export class Scenario {
  constructor(
    readonly settings: Settings,
    readonly workflows: readonly Workflow[],
  ) {}
}
export const load = (settings: Settings, workflows: readonly Workflow[]): Scenario => new Scenario(settings, workflows)
