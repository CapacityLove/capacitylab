// `setup` и `teardown` документа: имя workflow, как раньше, или список до 16 строк со своими сроками.
import { Result, Schema } from "effect"
import { parseDurationSeconds } from "../duration.js"

const MAX_ROWS = 16
export const DEFAULT_SETUP_SECONDS = 60
const MAX_SETUP_SECONDS = 600

const NAME = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
const names = Schema.Array(NAME).check(Schema.isMinLength(1), Schema.isMaxLength(64))
const timeout = Schema.String.check(
  Schema.makeFilter((raw) => {
    const seconds = parseDurationSeconds(raw)
    return (
      (Result.isSuccess(seconds) && seconds.success >= 1 && seconds.success <= MAX_SETUP_SECONDS) ||
      `timeout is from 1s to ${MAX_SETUP_SECONDS / 60}m, e.g. 5m`
    )
  }),
)
const row = { workflow: NAME, timeout: Schema.optionalKey(timeout), dependsOn: Schema.optionalKey(names) }
const list = <S extends Schema.Top>(item: S) =>
  Schema.Union([
    NAME,
    Schema.Array(Schema.Union([NAME, item])).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_ROWS)),
  ])

export const setupSchema = list(
  Schema.Struct({ ...row, for: Schema.optionalKey(names), required: Schema.optionalKey(Schema.Boolean) }),
)
export const teardownSchema = list(Schema.Struct(row))

export type SetupValue = typeof setupSchema.Type

export type SetupRow = Readonly<{
  workflow: string
  timeoutSeconds: number
  /** Сценарии, для которых она нужна; пусто — для читающих её выходы. */
  for: readonly string[]
  required: boolean
  dependsOn: readonly string[]
}>

/** Строки `setup` или `teardown`; имя — одна строка с умолчаниями. */
export const setupRows = (value: SetupValue | undefined): readonly SetupRow[] =>
  (value === undefined ? [] : typeof value === "string" ? [value] : value).map((item) => {
    const {
      workflow,
      timeout: limit,
      dependsOn = [],
      for: serves = [],
      required = true,
    } = typeof item === "string" ? { workflow: item } : item
    const seconds = limit === undefined ? undefined : parseDurationSeconds(limit)
    return {
      workflow,
      timeoutSeconds: seconds !== undefined && Result.isSuccess(seconds) ? seconds.success : DEFAULT_SETUP_SECONDS,
      for: serves,
      required,
      dependsOn,
    }
  })

export const setupWorkflows = (value: SetupValue | undefined): readonly string[] =>
  setupRows(value).map(({ workflow }) => workflow)
