/** Отчёт импорта `capacitylab.import-report/1`: что потеряно, что изменено и что с этим делать. */
import { Schema } from "effect"
import { visible } from "./foreign-text.js"
import { importLimits } from "./limits.js"
import type { Capability } from "./capabilities.js"
import type { Origin } from "./model.js"

export const IMPORT_REPORT_SCHEMA = "capacitylab.import-report/1"

const originSchema = Schema.Struct({
  file: Schema.String,
  pointer: Schema.String,
  line: Schema.optionalKey(Schema.Int),
})
export const itemSchema = Schema.Struct({
  code: Schema.String,
  level: Schema.Literals(["changed", "lost"]),
  origin: originSchema,
  /** Что стояло в исходнике: имя элемента или начало скрипта, всегда данные. */
  element: Schema.String,
  target: Schema.optionalKey(Schema.Struct({ file: Schema.String, pointer: Schema.String })),
  reason: Schema.String,
  action: Schema.String,
  needs: Schema.optionalKey(Schema.String),
  ask: Schema.Boolean,
  /** Шаги, которые из-за этого выключены или изменены. */
  dependents: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ReportItem = typeof itemSchema.Type
const hostSchema = Schema.Struct({
  host: Schema.String,
  requests: Schema.Int,
  decision: Schema.Literals(["kept", "third_party", "static", "excluded"]),
  source: Schema.optionalKey(Schema.String),
})
export type HostRow = typeof hostSchema.Type
const literalSchema = Schema.Struct({
  step: Schema.String,
  place: Schema.String,
  kind: Schema.Literals(["constant", "looks_like_uuid", "date", "email", "number"]),
  suggestion: Schema.String,
})
export type LiteralRow = typeof literalSchema.Type
export const correlationSchema = Schema.Struct({
  name: Schema.String,
  from: Schema.Struct({ step: Schema.String, selector: Schema.String }),
  to: Schema.Array(Schema.Struct({ step: Schema.String, place: Schema.String })),
  confidence: Schema.Literals(["sure", "ask"]),
  why: Schema.String,
  needs: Schema.optionalKey(Schema.String),
})
export type Correlation = typeof correlationSchema.Type
export const importReportSchema = Schema.Struct({
  schema: Schema.Literal(IMPORT_REPORT_SCHEMA),
  source: Schema.Struct({
    format: Schema.String,
    files: Schema.Array(Schema.Struct({ name: Schema.String, sha256: Schema.String, bytes: Schema.Int })),
  }),
  totals: Schema.Struct({ moved: Schema.Int, changed: Schema.Int, lost: Schema.Int }),
  items: Schema.Array(itemSchema).check(Schema.isMaxLength(importLimits.items)),
  secrets: Schema.Array(
    Schema.Struct({ name: Schema.String, origin: Schema.Array(originSchema), kind: Schema.String }),
  ),
  hosts: Schema.Array(hostSchema),
  /** Связи «ответ → следующий запрос»; значений здесь нет. */
  correlations: Schema.Array(correlationSchema).check(Schema.isMaxLength(importLimits.items)),
  literals: Schema.Array(literalSchema).check(Schema.isMaxLength(importLimits.literals)),
  /** Случайные на вид значения запросов, которых не было ни в одном ответе. */
  unsourced: Schema.optionalKey(Schema.Array(Schema.Struct({ place: Schema.String, steps: Schema.Int }))),
  /** Сколько записей не вошло, по кодам. */
  omitted: Schema.Record(Schema.String, Schema.Int),
  /** Решения человека по записям, номера с единицы: пишет `import-status --resolve`. */
  resolutions: Schema.optionalKey(
    Schema.Array(Schema.Struct({ item: Schema.Int, reason: Schema.String, at: Schema.String })),
  ),
})
export type ImportReport = typeof importReportSchema.Type

type Found = {
  item: Omit<ReportItem, "dependents">
  dependents: string[]
}

/** Записи отчёта в порядке появления. */
export class Reporter {
  private readonly found: Found[] = []
  private readonly once = new Map<string, Found>()

  /** Запись отчёта; возвращает список её зависимых шагов, чтобы дописывать его дальше. */
  add(item: Omit<ReportItem, "ask" | "dependents"> & { ask?: boolean }, dependents: readonly string[] = []): string[] {
    const { ask = false, ...rest } = item
    const entry: Found = {
      item: { ...rest, element: visible(rest.element.slice(0, importLimits.elementCharacters)), ask },
      dependents: [...dependents],
    }
    this.found.push(entry)
    return entry.dependents
  }

  /** Запись по строке таблицы возможностей. */
  row(capability: Capability, origin: Origin, element: string, dependents: readonly string[] = []): string[] {
    const { needs, level, code, reason, action, ask } = capability
    return this.add(
      {
        level,
        code,
        reason,
        action,
        ...(needs === undefined ? {} : { needs }),
        ...(ask ? { ask } : {}),
        origin,
        element,
      },
      dependents,
    )
  }

  /** Одна запись на весь импорт: следующие случаи дописывают только шаг. */
  rowOnce(capability: Capability, origin: Origin, element: string, dependent?: string): void {
    const key = `${capability.code} ${capability.needs ?? ""} ${element}`
    const known = this.once.get(key)
    if (known === undefined) {
      this.row(capability, origin, element, dependent === undefined ? [] : [dependent])
      this.once.set(key, this.found.at(-1)!)
    } else if (dependent !== undefined && !known.dependents.includes(dependent)) known.dependents.push(dependent)
  }

  get items(): readonly ReportItem[] {
    return this.found.map(({ item, dependents }) => ({
      ...item,
      ...(dependents.length === 0 ? {} : { dependents: [...new Set(dependents)] }),
    }))
  }

  count(level: ReportItem["level"]): number {
    return this.found.filter(({ item }) => item.level === level).length
  }
}

/** Записи в пределах отчёта и счёт остальных. */
export function boundedItems(items: readonly ReportItem[]): Pick<ImportReport, "items" | "omitted"> {
  const omitted: Record<string, number> = {}
  for (const item of items.slice(importLimits.items)) omitted[item.code] = (omitted[item.code] ?? 0) + 1
  return { items: items.slice(0, importLimits.items), omitted }
}
