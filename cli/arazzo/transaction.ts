// Блок `transaction` шага: `begin` и `commit` вокруг вложенных шагов, а их `sql` — на одном соединении. Раскладывается
// в написанном документе до всего остального: дальше это обычный блок.
import { Predicate, Schema } from "effect"
import { Result } from "effect"
import {
  ARAZZO_LOAD_KEY,
  decodeStrictResult,
  jsonPointer,
  schemaRefusalIssues,
  type RefusalIssue,
} from "../contracts/index.js"
import { settingDuration } from "../../shared/program/http-settings.js"
import type { Path } from "./arazzo-document.js"
import { transactionFields } from "./wire/sql.js"

const RETRY_ON = { serialization: "serialization_failure", deadlock: "deadlock" } as const
const transaction = Schema.Struct({
  target: Schema.String,
  ...transactionFields,
  end: Schema.optionalKey(Schema.Literals(["commit", "rollback"])),
  retry: Schema.optionalKey(
    Schema.Struct({
      on: Schema.optionalKey(
        Schema.Array(Schema.Literals(["serialization", "deadlock"])).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(2),
        ),
      ),
      attempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
      delay: Schema.optionalKey(settingDuration("1ms", "600s")),
    }),
  ),
})
type Values = Readonly<Record<string, unknown>>
const objectOf = (value: unknown): Values => (Predicate.isObject(value) ? (value as Values) : {})

export function expandTransactions(document: Values): Readonly<{
  issues: readonly RefusalIssue[]
  document: Values
  notes: readonly string[]
  place: (pointer: string) => string
}> {
  const issues: RefusalIssue[] = []
  const notes: string[] = []
  const issue = (path: Path, message: string) => issues.push({ pointer: jsonPointer(path), message })
  /** Списки, где первым стал `begin`, и сколько в них написанных шагов. */
  const shifted = new Map<string, number>()

  const walk = (raw: unknown, at: Path, inside: string | undefined, target: string | undefined): unknown => {
    const step = objectOf(raw)
    if (inside !== undefined && (step["operationPath"] !== undefined || step["operationId"] !== undefined))
      notes.push(
        `warning: the transaction waits for the HTTP step ${String(step["stepId"])}: its locks and its connection are held all that time`,
      )
    const block = objectOf(step[ARAZZO_LOAD_KEY])
    if (Object.keys(block).length === 0) return raw
    const here = [...at, ARAZZO_LOAD_KEY]
    const { transaction: written, ...rest } = block
    const steps = (name: string | undefined, of: string | undefined) => {
      const next: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(rest)) {
        if (key === "steps" && Array.isArray(value))
          next[key] = value.map((step, index) => walk(step, [...here, key, index], name, of))
        else if ((key === "else" || key === "default") && Array.isArray(objectOf(value)["steps"]))
          next[key] = {
            ...objectOf(value),
            steps: (objectOf(value)["steps"] as readonly unknown[]).map((step, index) =>
              walk(step, [...here, key, "steps", index], name, of),
            ),
          }
        else next[key] = value
      }
      return next
    }
    if (written === undefined) {
      const next = steps(inside, target)
      const sql = objectOf(next["sql"])
      if (
        inside !== undefined &&
        next["sql"] !== undefined &&
        sql["target"] === target &&
        sql["connection"] === undefined
      )
        next["sql"] = { ...sql, connection: inside }
      return { ...step, [ARAZZO_LOAD_KEY]: next }
    }
    const parsed = decodeStrictResult(transaction, written)
    if (Result.isFailure(parsed)) {
      for (const failure of schemaRefusalIssues(parsed.failure))
        issues.push({ pointer: `${jsonPointer([...here, "transaction"])}${failure.pointer}`, message: failure.message })
      return raw
    }
    if (inside !== undefined) issue([...here, "transaction"], "A transaction does not go inside another one")
    if (!Array.isArray(rest["steps"])) {
      issue([...here, "transaction"], "A transaction has `steps`: what runs between begin and commit")
      return raw
    }
    if (rest["retry"] !== undefined) issue([...here, "retry"], "A transaction has its own `retry` inside `transaction`")
    const { target: of, isolation, readOnly, end, retry } = parsed.success
    const id = String(step["stepId"])
    const name = `tx_${id.replaceAll(/[^A-Za-z0-9_-]/gu, "_").slice(0, 24)}`
    const next = steps(name, of)
    const inner = next["steps"] as readonly unknown[]
    shifted.set(jsonPointer([...here, "steps"]), inner.length)
    const own = (suffix: string, sql: Values) => ({
      stepId: `${id}_${suffix}`,
      [ARAZZO_LOAD_KEY]: { sql: { target: of, connection: name, ...sql } },
    })
    return {
      ...step,
      [ARAZZO_LOAD_KEY]: {
        ...next,
        ...(retry === undefined
          ? {}
          : {
              retry: {
                times: retry.attempts,
                ...(retry.delay === undefined ? {} : { delay: retry.delay }),
                on: (retry.on ?? (["serialization", "deadlock"] as const)).map((one) => RETRY_ON[one]),
              },
            }),
        steps: [
          own("begin", {
            begin: {
              ...(isolation === undefined ? {} : { isolation }),
              ...(readOnly === undefined ? {} : { readOnly }),
            },
          }),
          ...inner,
          own(end ?? "commit", { [end ?? "commit"]: true }),
        ],
      },
    }
  }

  const workflows = document["workflows"]
  if (!Array.isArray(workflows) || !JSON.stringify(workflows).includes('"transaction":'))
    return { issues, document, notes, place: (pointer) => pointer }
  const next = workflows.map((workflow: unknown, index) => {
    const steps = objectOf(workflow)["steps"]
    if (!Array.isArray(steps)) return workflow
    return {
      ...objectOf(workflow),
      steps: steps.map((step, k) => walk(step, ["workflows", index, "steps", k], undefined, undefined)),
    }
  })
  return {
    issues,
    document: { ...document, workflows: next },
    notes,
    place: (pointer) => {
      for (const [list, size] of shifted) {
        if (!pointer.startsWith(`${list}/`)) continue
        const [index = "", ...tail] = pointer.slice(list.length + 1).split("/")
        const number = Number(index) - 1
        // Ошибка в наших begin и commit — ошибка самой транзакции.
        if (number < 0 || number >= size) return `${list.slice(0, -"/steps".length)}/transaction`
        return [list, number, ...tail].join("/")
      }
      return pointer
    },
  }
}
