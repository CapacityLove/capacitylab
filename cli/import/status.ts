/** Доводка импорта (6.19): какие записи отчёта ещё ждут решения. Отчёт лежит в папке: LOAD/.import-report.json. */
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { Result, Schema } from "effect"
import type { DisabledPart } from "../arazzo/disabled.js"
import { withoutDisabled } from "../arazzo/disabled.js"
import { splitExisting } from "./emit.js"
import { get, parseYamlFile, refuse, textOf } from "./limits.js"
import { type ImportReport, importReportSchema, type ReportItem } from "./report.js"

export const IMPORT_REPORT_FILE = ".import-report.json"

const decodeReport = Schema.decodeUnknownResult(Schema.fromJsonString(importReportSchema))

export type OpenItem = Readonly<{
  /** Номер записи в отчёте, с единицы: его берёт `--resolve`. */
  number: number
  item: ReportItem
  /** Шаги этой записи, которые ещё выключены. */
  disabled: readonly string[]
}>
export type ImportStatus = Readonly<{
  report: ImportReport
  open: readonly OpenItem[]
  resolved: number
  /** Все выключенные части папки. */
  parts: readonly DisabledPart[]
}>

export function readReport(dir: string): ImportReport {
  const path = join(dir, IMPORT_REPORT_FILE)
  if (!statSync(path, { throwIfNoEntry: false })?.isFile())
    return refuse(
      "import_report_missing",
      `${path} is not there: import with --report ${path} to follow what is left to decide`,
    )
  const decoded = decodeReport(readFileSync(path, "utf8"))
  return Result.isSuccess(decoded)
    ? decoded.success
    : refuse("import_report_invalid", `${path} is not a report of this version of import`)
}

/** Выключенные части читаются из документа: папка, где выключено всё, ещё не проходит `check`. */
function disabledParts(dir: string): readonly DisabledPart[] {
  const readme = join(dir, "README.md")
  if (!statSync(readme, { throwIfNoEntry: false })?.isFile())
    return refuse("load_folder_file_missing", `${readme} is not there`)
  const file =
    textOf(get(parseYamlFile(splitExisting(readFileSync(readme, "utf8")).front, "README.md"), "arazzo")) ?? ""
  const path = join(dir, file)
  if (!/^[\w.-]+$/u.test(file) || !statSync(path, { throwIfNoEntry: false })?.isFile())
    return refuse("load_folder_file_missing", "README.md names no Arazzo file of the folder")
  return withoutDisabled(parseYamlFile(readFileSync(path, "utf8"), file)).disabled
}

export function importStatus(dir: string): ImportStatus {
  const report = readReport(dir)
  const parts = disabledParts(dir)
  const off = (name: string) =>
    parts.some(
      ({ workflow, step }) => name === `${workflow}/${step}` || (step === undefined && name.startsWith(`${workflow}/`)),
    )
  const done = new Set((report.resolutions ?? []).map(({ item }) => item))
  const rows = report.items.map(
    (item, index): OpenItem => ({
      number: index + 1,
      item,
      disabled: (item.dependents ?? []).filter(off),
    }),
  )
  // Решение записано, но шаг снова выключен — запись опять открыта.
  const open = rows.filter(({ number, disabled }) => !done.has(number) || disabled.length > 0)
  return { report, open, resolved: rows.length - open.length, parts }
}

/** Отчёт с записанным решением. */
export function resolveItem(status: ImportStatus, number: number, reason: string, at: string): ImportReport {
  const { report, open } = status
  if (report.items[number - 1] === undefined)
    return refuse("import_item_unknown", `The report has no item ${number}: its items are 1 to ${report.items.length}`)
  const left = open.find((item) => item.number === number)?.disabled ?? []
  if (left.length > 0)
    return refuse(
      "import_item_disabled",
      `Item ${number} is not resolved while its steps are switched off: ${left.join(", ")}. Enable each step, or delete it when the person decided so`,
    )
  const others = (report.resolutions ?? []).filter(({ item }) => item !== number)
  return { ...report, resolutions: [...others, { item: number, reason, at }] }
}
