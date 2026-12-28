/** A table of accounts: LOAD/ and the plan hold its name and columns, the rows travel beside the secrets of the run. */
import { Schema } from "effect"

export const SECRET_TABLE_LIMITS = {
  tables: 5,
  rows: 10_000,
  bytes: 1024 * 1024,
  columns: 32,
  valueBytes: 16_384,
} as const
/** A run on this machine stores the rows nowhere: ten thousand certificates with keys fit. */
export const LOCAL_SECRET_ROWS_BYTES = 64 * 1024 * 1024
/** The slots of the job that carry the rows; the engine tells them from single secrets by this prefix. */
export const SECRET_TABLE_SLOT = "CAPACITYLAB_DATA_"

const column = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]{0,39}$/u, { message: "is a column such as login or user_id" }),
)
const columns = Schema.Array(column).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SECRET_TABLE_LIMITS.columns),
  Schema.isUnique(),
)
/** What a `row` input knows of its secret table; the folder writes it, never an author. */
export const secretColumnsSchema = Schema.Struct({ columns, public: Schema.optionalKey(columns) })

/** `secretData` of the plan. */
export const PlanSecretData = Schema.Record(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  Schema.Struct({
    env: Schema.String.check(Schema.isPattern(/^CAPACITYLAB_DATA_\d$/u)),
    columns,
    public: Schema.optionalKey(columns),
  }),
).check(Schema.isMaxProperties(SECRET_TABLE_LIMITS.tables))
export type PlanSecretData = typeof PlanSecretData.Type

/** `secret_data` of `POST /runs`: rows of texts by table, in the order of the plan's columns. */
export const SecretRows = Schema.Record(
  Schema.String.check(Schema.isMaxLength(128)),
  Schema.Array(Schema.Array(Schema.String.check(Schema.isMaxLength(SECRET_TABLE_LIMITS.valueBytes)))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(SECRET_TABLE_LIMITS.rows),
  ),
).check(Schema.isMaxProperties(SECRET_TABLE_LIMITS.tables))
export type SecretRows = typeof SecretRows.Type

/** Why these rows do not fit the plan's tables; never with a value. */
export function secretRowsIssue(
  tables: PlanSecretData,
  rows: SecretRows,
  limit: number = SECRET_TABLE_LIMITS.bytes,
): string | undefined {
  const unknown = Object.keys(rows).find((name) => !Object.hasOwn(tables, name))
  if (unknown !== undefined) return `The plan has no secret table "${unknown}".`
  for (const [name, { columns }] of Object.entries(tables)) {
    const given = Object.hasOwn(rows, name) ? rows[name] : undefined
    if (given === undefined) return `The rows of the secret table "${name}" were not passed.`
    const wrong = given.findIndex((row) => row.length !== columns.length)
    if (wrong >= 0) return `Row ${wrong + 1} of the secret table "${name}" does not have ${columns.length} values.`
  }
  const bytes = new TextEncoder().encode(JSON.stringify(rows)).length
  if (bytes > limit) return `The secret tables take ${bytes} bytes; the limit is ${limit}.`
  return undefined
}

/** The rows as the job's secrets: slot → JSON. */
export const secretTableSlots = (tables: PlanSecretData, rows: SecretRows): Record<string, string> =>
  Object.fromEntries(Object.entries(tables).map(([name, { env }]) => [env, JSON.stringify(rows[name] ?? [])]))
