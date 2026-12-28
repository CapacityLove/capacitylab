// Что сценарий говорит о своих запросах: метки, свои метрики и метаданные. На исход шага они не влияют.
import { Schema } from "effect"
import { METADATA_MAX, metricKindSchema, METRICS_MAX } from "../schema-fields"

export const LABELS_PER_STEP_MAX = 4
/** Значений метки, перечисленных в `labelValues`. */
export const LABEL_VALUES_MAX = 64
export const RECORDS_PER_STEP_MAX = 8
/** Своё имя: метка, метрика, поле метаданных. */
export const OBSERVED_NAME = /^[a-z][a-z0-9_]{0,31}$/u
/** Имена, которые разрезы сводки и OTLP уже занимают. */
const TAKEN: ReadonlySet<string> = new Set(["workflow", "step", "stage", "status", "region", "method", "error"])

const nameIssue = (name: string): string | undefined =>
  OBSERVED_NAME.test(name)
    ? undefined
    : `\`${name.slice(0, 40)}\`: a name is lower-case letters, digits and _, up to 32, from a letter`
const labelIssue = (name: string): string | undefined =>
  nameIssue(name) ?? (TAKEN.has(name) ? `\`${name}\`: the summary already splits by it, take another name` : undefined)

const observedName = Schema.String.check(Schema.makeFilter((name) => nameIssue(name) ?? true))
const labelName = Schema.String.check(Schema.makeFilter((name) => labelIssue(name) ?? true))
/** Объект с именами-ключами: у плохого имени — причина, а не «лишнее поле». */
const named = <S extends Schema.Constraint>(value: S, most: number, issue: (name: string) => string | undefined) =>
  Schema.Record(Schema.String, value).check(
    Schema.makeFilter((fields: Readonly<Record<string, unknown>>) => {
      const names = Object.keys(fields)
      return names.length > most
        ? `at most ${most} names, got ${names.length}`
        : (names.map(issue).find((x) => x !== undefined) ?? true)
    }),
  )
/** Выражение, текст с `{$…}` или литерал. */
export const observedValue = Schema.Union([
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  Schema.Finite,
  Schema.Boolean,
])
export const labelsSchema = named(observedValue, LABELS_PER_STEP_MAX, labelIssue)
export const metadataSchema = named(observedValue, METADATA_MAX, nameIssue)

const metricUnit = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16), Schema.isPattern(/^[!-~]+$/))
export const metricSettingSchema = Schema.Struct({ kind: metricKindSchema, unit: Schema.optionalKey(metricUnit) })
export const metricsSettingSchema = named(metricSettingSchema, METRICS_MAX, nameIssue)
export const labelValuesSchema = named(
  Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(LABEL_VALUES_MAX),
  ),
  32,
  labelIssue,
)

const recordFields = {
  metric: observedName,
  labels: Schema.optionalKey(labelsSchema),
  on: Schema.optionalKey(Schema.Literal("always")),
}
/** Запись в LOAD/: `value` — выражение или сравнение `<выражение> <знак> <литерал>`. */
export const authoredRecordSchema = Schema.Struct({ ...recordFields, value: observedValue })
export const recordsSchema = Schema.Array(authoredRecordSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(RECORDS_PER_STEP_MAX),
)
/** Запись в плане: сравнение разобрано. */
export const planRecordsSchema = Schema.Array(
  Schema.Struct({
    ...recordFields,
    value: observedValue,
    op: Schema.optionalKey(Schema.Literals(["==", "!=", "<", "<=", ">", ">=", "exists", "not_exists"])),
    right: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(RECORDS_PER_STEP_MAX))

/** Метки плана: порядок имён здесь — порядок значений в строках сводки. */
export const planLabelsSchema = Schema.Array(
  Schema.Struct({
    name: labelName,
    values: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(LABEL_VALUES_MAX))),
  }),
)
export const planMetricsSchema = Schema.Array(
  Schema.Struct({ name: observedName, ...metricSettingSchema.fields }),
).check(Schema.isMaxLength(METRICS_MAX))
