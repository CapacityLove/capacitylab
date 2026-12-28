/** `check --data`: what each table of LOAD/data was read as. Values that look personal are masked: the output lands in CI logs. */
import type { Schema } from "effect"
import type { ParsedLoadFolder } from "./folder.js"
import type { LoadPlan } from "../shared/load-plan.js"
import { rowsLast } from "./repeats.js"

const SAMPLES = 3
const SAMPLE_CHARACTERS = 60
const PERSONAL_COLUMN = /(?:^|_)(?:e?mail|phone|tel|telephone|mobile|msisdn)(?:_|$)/u
/** Имена и адреса людей: совет, а не маска. */
const PERSON_COLUMN = /^(?:name|fio)$|(?:^|_)(?:first|last|full|middle|given|family|sur)_?name(?:_|$)/u
const EMAIL = /[^\s@"]+@[^\s@"]+\.[^\s@"]+/u
/** A value that is only a phone number: a plus or at least one separator, so ids stay readable. */
const PHONE = /^(?:\+[0-9][0-9 ()-]{8,18}|\(?[0-9]{3}\)?[ -][0-9 -]{6,14})$/u

export type TablePreview = Readonly<{
  name: string
  rows: number
  columns: ReadonlyArray<
    Readonly<{
      name: string
      type: string
      distinct: number
      absent: number
      masked: boolean
      samples: readonly string[]
    }>
  >
  lasts: readonly string[]
}>

const typeOf = (value: Schema.Json): string =>
  value === null
    ? "null"
    : typeof value === "object"
      ? "json"
      : typeof value === "number"
        ? Number.isInteger(value)
          ? "integer"
          : "number"
        : typeof value
function typeNames(values: readonly Schema.Json[]): string {
  const types = new Set(values.map(typeOf))
  if (types.has("number")) types.delete("integer")
  return [...types].sort((left, right) => Number(left === "null") - Number(right === "null")).join(" | ")
}

const looksPersonal = (column: string, values: readonly Schema.Json[]) =>
  PERSONAL_COLUMN.test(column) ||
  values.some((value) => EMAIL.test(JSON.stringify(value)) || (typeof value === "string" && PHONE.test(value)))

/** Столбцы, похожие на почту, телефон или имя. */
export const personalColumns = (rows: readonly Readonly<Record<string, Schema.Json>>[]): string[] =>
  [...new Set(rows.flatMap((row) => Object.keys(row)))].filter(
    (column) =>
      PERSON_COLUMN.test(column) ||
      looksPersonal(
        column,
        rows.flatMap((row) => (Object.hasOwn(row, column) ? [row[column]!] : [])),
      ),
  )

export function tablePreviews(
  folder: Pick<ParsedLoadFolder, "parsedData">,
  plans: readonly LoadPlan[],
  showValues: boolean,
): TablePreview[] {
  return Object.entries(folder.parsedData).map(([name, rows]) => ({
    name,
    rows: rows.length,
    columns: [...new Set(rows.flatMap((row) => Object.keys(row)))].map((column) => {
      const values = rows.flatMap((row) => (Object.hasOwn(row, column) ? [row[column]!] : []))
      const texts = values.map((value) => JSON.stringify(value))
      const masked = !showValues && looksPersonal(column, values)
      return {
        name: column,
        type: typeNames(values),
        distinct: new Set(texts).size,
        absent: rows.length - values.length,
        masked,
        samples: masked
          ? []
          : texts
              .slice(0, SAMPLES)
              .map((text) => (text.length > SAMPLE_CHARACTERS ? `${text.slice(0, SAMPLE_CHARACTERS)}…` : text)),
      }
    }),
    lasts: [...new Set(plans.flatMap((plan) => rowsLast(plan, name)))],
  }))
}

const number = (value: number) => value.toLocaleString("en-US")

/** Tables outside the plan: no samples, the whole file was only checked. */
export const externalLines = (folder: Pick<ParsedLoadFolder, "externalData">, plans: readonly LoadPlan[]): string[] =>
  Object.entries(folder.externalData).flatMap(([name, { file, plan }]) => {
    const wide = Math.max(...plan.columns.map((column) => column.name.length))
    return [
      `${name}  ${number(plan.rows)} rows, ${plan.columns.length} columns, outside the plan: ${file}`,
      ...[...new Set(plans.flatMap((each) => rowsLast(each, name)))].map((line) => `  ${line}`),
      ...plan.columns.map(
        ({ name: column, type, nullable }) =>
          `  ${column.padEnd(wide)}  ${type ?? (plan.format === "csv" ? "string" : "any")}${nullable === true ? " | null" : ""}`,
      ),
    ]
  })

export function previewLines(tables: readonly TablePreview[]): string[] {
  return tables.flatMap(({ name, rows, columns, lasts }) => {
    const wide = (pick: (column: TablePreview["columns"][number]) => string) =>
      Math.max(...columns.map((column) => pick(column).length))
    const [names, types] = [wide((column) => column.name), wide((column) => column.type)]
    return [
      `${name}  ${number(rows)} rows, ${columns.length} columns`,
      ...lasts.map((line) => `  ${line}`),
      ...columns.map((column) =>
        [
          `  ${column.name.padEnd(names)}  ${column.type.padEnd(types)}  ${number(column.distinct)} distinct`,
          ...(column.absent === 0 ? [] : [`absent in ${number(column.absent)}`]),
          column.masked ? "*** (looks personal; --show-values prints it)" : column.samples.join(", "),
        ].join("  "),
      ),
    ]
  })
}
