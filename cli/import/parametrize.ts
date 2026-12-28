/** Замена записанных данных столбцами таблиц (`--replace 42=products.id`) и список того, что осталось буквальным. */
import { SECRET_FIELD } from "./secrets.js"
import { importLimits, refuse } from "./limits.js"
import {
  allScenarios,
  generated,
  joined,
  literal,
  literalText,
  mapPlanRequests,
  mapValues,
  requestsOf,
  Template,
  type JsonTree,
  type Part,
  type Plan,
  type Table,
  type Value,
} from "./model.js"
import { isDate, isUuid } from "./path-template.js"
import type { LiteralRow } from "./report.js"

export type Replacement = Readonly<{ value: string; table: string; column: string }>

/** `42=products.id` → что и чем заменить. Значение в ошибку не попадает: им бывает почта пользователя. */
export function parseReplacement(text: string, index: number): Replacement {
  const match = /^([\s\S]+)=([A-Za-z0-9_-]{1,64})\.([^.=\s]+)$/u.exec(text)
  if (match === null)
    refuse("replace_syntax", `--replace number ${index + 1}: write <value>=<table>.<column>, e.g. 42=products.id`)
  const [, value = "", table = "", column = ""] = match!
  if (SECRET_FIELD.test(column))
    refuse(
      "secret_column",
      `--replace number ${index + 1}: a table cannot hold credentials (column ${column}). Use one shared secret; a table of secrets is auth.secret-table`,
    )
  if (!/^[a-z][a-z0-9_]{0,39}$/u.test(column))
    refuse("replace_syntax", `--replace number ${index + 1}: a column is a lower-case name such as id or user_email`)
  return { value, table, column }
}

/** Пары из файла (`--replace @файл`), по одной в строке: значение не остаётся в истории оболочки. */
export const replacementLines = (text: string): readonly string[] =>
  text.split(/\r?\n/u).filter((line) => line.trim() !== "" && !line.startsWith("#"))

/** Заменяет целые значения: сегмент пути, параметр, поле, лист JSON; внутри длинной строки не трогает. */
export function replacePass(plan: Plan, replacements: readonly Replacement[]): Plan {
  if (replacements.length > importLimits.replacements)
    refuse("too_many_replacements", `At most ${importLimits.replacements} --replace`)
  const byValue = new Map(replacements.map((replacement) => [replacement.value, replacement]))
  const used = new Set<string>()
  const numeric = new Map<string, Set<string>>()
  const column = (replacement: Replacement): Part => {
    used.add(replacement.value)
    return { _tag: "Column", table: replacement.table, column: replacement.column }
  }
  const encoded = (text: string) => {
    try {
      return byValue.get(decodeURIComponent(text)) ?? byValue.get(text)
    } catch {
      return byValue.get(text)
    }
  }
  const next = mapPlanRequests(plan, (request) =>
    mapValues(
      request,
      (value, place) => {
        if (place.in === "path")
          return joined(
            value.flatMap((part): Value => {
              if (part._tag !== "Literal") return [part]
              return part.text.split(/(\/)/u).flatMap((segment): Value => {
                const replacement = encoded(segment)
                return replacement === undefined ? literal(segment) : [column(replacement)]
              })
            }),
          )
        const text = literalText(value)
        const replacement = text === undefined ? undefined : byValue.get(text)
        return replacement === undefined ? value : [column(replacement)]
      },
      (scalar): JsonTree => {
        const replacement = typeof scalar === "number" ? byValue.get(String(scalar)) : undefined
        if (replacement === undefined) return scalar
        const columns = numeric.get(replacement.table) ?? new Set<string>()
        numeric.set(replacement.table, columns.add(replacement.column))
        return new Template([column(replacement)], true)
      },
    ),
  )
  const missing = replacements.findIndex(({ value }) => !used.has(value))
  if (missing !== -1)
    refuse(
      "replace_not_found",
      `--replace number ${missing + 1} (for ${replacements[missing]!.table}.${replacements[missing]!.column}): the value stands nowhere as a whole path segment, parameter, field or JSON leaf`,
    )
  const tables: Record<string, Table> = { ...next.tables }
  for (const { value, table, column: name } of replacements) {
    const before = tables[table] ?? { columns: [], rows: [[]], order: "sequential" as const }
    if (plan.tables[table] !== undefined)
      refuse("replace_table_taken", `--replace: the table ${table} already comes from the source`)
    if (before.columns.includes(name)) refuse("replace_syntax", `--replace: two values for ${table}.${name}`)
    tables[table] = {
      ...before,
      columns: [...before.columns, name],
      rows: [[...before.rows[0]!, value]],
      ...(numeric.has(table) ? { numeric: numeric.get(table)! } : {}),
    }
  }
  return { ...next, tables }
}

/** Заголовок идемпотентности обязан отличаться в каждой итерации. */
export const idempotencyPass = (plan: Plan): Plan =>
  mapPlanRequests(plan, (request) =>
    mapValues(request, (value, place) =>
      place.in === "header" && /^(?:x-)?idempotency-key$/iu.test(place.name) && literalText(value) !== undefined
        ? generated({ kind: "uuid" })
        : value,
    ),
  )

/** Записанные значения, которые одинаковы во всех итерациях: что стоит заменить. */
export function literalRows(plan: Plan, replacements: readonly Replacement[] = []): readonly LiteralRow[] {
  const rows: LiteralRow[] = []
  const seen = new Set<string>()
  const addRow = (step: string, place: string, kind: LiteralRow["kind"], suggestion: string) => {
    const key = `${step}\n${place}`
    if (seen.has(key) || rows.length >= importLimits.literals) return
    seen.add(key)
    rows.push({ step, place, kind, suggestion })
  }
  const add = (step: string, place: string, text: string) => {
    const kind = isUuid(text)
      ? ("looks_like_uuid" as const)
      : isDate(text)
        ? ("date" as const)
        : /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(text)
          ? ("email" as const)
          : /^\d+$/u.test(text)
            ? ("number" as const)
            : undefined
    const inside = replacements.find(({ value }) => text.includes(value))
    if (inside !== undefined)
      return addRow(
        step,
        place,
        "constant",
        `holds the value of ${inside.table}.${inside.column} inside a longer text: --replace changes whole values only`,
      )
    if (kind === undefined) return
    const suggestion =
      kind === "looks_like_uuid"
        ? "a new id in each iteration: the input generator `uuid`"
        : kind === "date"
          ? "a date that does not grow old: the input generator `date`"
          : kind === "email"
            ? "--replace <value>=users.email and more rows in data/users.csv"
            : "--replace <value>=items.id and more rows in data/items.csv"
    addRow(step, place, kind, suggestion)
  }
  for (const scenario of allScenarios(plan))
    for (const request of requestsOf(scenario.nodes))
      mapValues(
        request,
        (value, place) => {
          for (const part of value) {
            if (part._tag !== "Literal") continue
            if (place.in === "path")
              part.text
                .split("/")
                .forEach((segment, index) => add(request.stepId ?? request.name, `path segment ${index}`, segment))
            else if (part.text.length <= 200)
              add(request.stepId ?? request.name, `${place.in} ${place.pointer ?? place.name}`, part.text)
          }
          return value
        },
        (scalar, place) => {
          if (typeof scalar === "number" && scalar > 9)
            add(request.stepId ?? request.name, `json ${place.pointer ?? ""}`, String(scalar))
          return scalar
        },
      )
  return rows
}
