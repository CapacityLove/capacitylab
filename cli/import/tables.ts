/** Таблицы данных чужих форматов: имена столбцов LOAD/ и сами строки. Диалект CSV исходника здесь и кончается. */
import { Result } from "effect"
import { parseCsv } from "../contracts/load-folder.js"
import type { Table, Value } from "./model.js"
import { cleanName, Names } from "./names.js"

/** Имя таблицы по пути файла, в том числе с чужой машины. */
export const tableName = (path: string): string =>
  cleanName(
    path
      .split(/[/\\]/u)
      .at(-1)!
      .replace(/\.\w+$/u, ""),
    "table",
    40,
  )

export function tableOf(
  header: readonly string[],
  rows: readonly (readonly string[])[],
  options: Readonly<{ order?: Table["order"]; numeric?: ReadonlySet<string> }> = {},
): Readonly<{ table: Table; columns: ReadonlyMap<string, string> }> {
  const names = new Names(40)
  const columns = new Map(
    header.map((column) => [
      column,
      names.claim(
        cleanName(column, "column", 36)
          .replaceAll("-", "_")
          .replace(/^(?=\d)/u, "c"),
      ),
    ]),
  )
  const numeric = new Set([...(options.numeric ?? [])].map((column) => columns.get(column)!))
  return {
    columns,
    table: {
      columns: [...columns.values()],
      rows: rows.map((row) => header.map((_, index) => row[index] ?? "")),
      order: options.order ?? "random",
      ...(numeric.size === 0 ? {} : { numeric }),
    },
  }
}

/** Строки CSV без пустых; undefined — не CSV. */
export function csvRows(text: string, delimiter: string): readonly (readonly string[])[] | undefined {
  const parsed = parseCsv(text, delimiter)
  if (Result.isFailure(parsed)) return undefined
  return parsed.success.filter((row) => row.some((value) => value !== ""))
}

/** Значения столбца — числа, записанные как число: такой столбец в JSON-теле остаётся числом. */
export const numericColumns = (header: readonly string[], rows: readonly (readonly string[])[]): ReadonlySet<string> =>
  new Set(
    header.filter(
      (_, index) => rows.length > 0 && rows.every((row) => /^(?:0|-?[1-9]\d{0,14})$/u.test(row[index] ?? "")),
    ),
  )

export const columnValue = (table: string, column: string): Value => [{ _tag: "Column", table, column }]
