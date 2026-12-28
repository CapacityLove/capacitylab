/**
 * Values a protobuf field cannot hold. The engine refuses such a message before sending it (`encode_failed`); what is
 * known before the run, a literal of the scenario or a column of LOAD/data, `check` refuses. Pure functions.
 */
import { Result } from "effect"
import { parseStepValue, pointerKey, type DataGenerator } from "./contracts/index.js"
import type { ProtobufCodec, ProtobufField } from "./protobuf-schema.js"
import type { LoadPlan } from "../shared/load-plan.js"
import type { PlanStep } from "../shared/requirements.js"

const [I32, U32, I64, U64] = [2n ** 31n, 2n ** 32n, 2n ** 63n, 2n ** 64n]
/** The smallest value of the type and the first one past its largest. */
const INTEGERS: Readonly<Record<string, readonly [from: bigint, past: bigint]>> = {
  int32: [-I32, I32],
  sint32: [-I32, I32],
  sfixed32: [-I32, I32],
  enum: [-I32, I32],
  uint32: [0n, U32],
  fixed32: [0n, U32],
  int64: [-I64, I64],
  sint64: [-I64, I64],
  sfixed64: [-I64, I64],
  uint64: [0n, U64],
  fixed64: [0n, U64],
}

/** `field qty takes uint32, -1 is out of range`, as the engine says it; nothing for a value that is no number. */
export function rangeIssue(field: ProtobufField, value: unknown): string | undefined {
  const refused = `field ${field.name} takes ${field.type}, ${String(value)} is out of range`
  if (field.type === "float")
    return typeof value === "number" && Number.isFinite(value) && !Number.isFinite(Math.fround(value))
      ? refused
      : undefined
  const range = INTEGERS[field.type]
  if (range === undefined) return undefined
  const whole =
    typeof value === "number" ? Number.isInteger(value) : typeof value === "string" && /^-?\d+$/u.test(value)
  if (!whole) return undefined
  const number = BigInt(value as number | string)
  return number < range[0] || number >= range[1] ? refused : undefined
}

/** The field that `keys` reach from a message, by the names of the .proto or of its JSON form. */
function fieldAt(codec: ProtobufCodec, message: string, keys: readonly string[]): ProtobufField | undefined {
  let current: string | undefined = message
  let field: ProtobufField | undefined
  for (const key of keys) {
    if (field?.repeated === true && /^\d+$/u.test(key)) continue
    if (current === undefined) return undefined
    field = codec.messages[current]?.fields.find(({ name }) => name === key || jsonName(name) === key)
    current = field?.message
  }
  return field
}
const jsonName = (name: string) => name.replace(/_([a-z0-9])/gu, (_, letter: string) => letter.toUpperCase())

/** Every string of a frame template and the keys it stands at. */
function strings(value: unknown, at: readonly string[] = []): Array<readonly [keys: readonly string[], text: string]> {
  if (typeof value === "string") return [[at, value]]
  if (value === null || typeof value !== "object") return []
  return Object.entries(value).flatMap(([key, item]) => strings(item, [...at, key]))
}

type Inputs = Readonly<Record<string, DataGenerator>>

/** Columns of LOAD/data a WebSocket step sends in a protobuf field that cannot hold one of their values. */
export function protobufColumnRefusals(plan: LoadPlan): string[] {
  const steps = plan.workflows.flatMap(
    ({ id, program }): Array<readonly [workflow: string, step: PlanStep, Inputs]> =>
      program.program === undefined
        ? program.steps.map((step) => [id, step, program.inputs] as const)
        : Object.entries(program.program.workflows).flatMap(([name, { steps: nodes, inputs }]) =>
            nodes.flatMap((node) => (node.kind === "request" ? [[name, node.request, inputs] as const] : [])),
          ),
  )
  const found = steps.flatMap(([workflow, step, inputs]) => {
    const declared = step.websocket?.codec?.protobuf
    if (declared === undefined) return []
    const codec = (
      "schema" in declared ? { ...declared, ...plan.protobuf?.[declared.schema] } : declared
    ) as ProtobufCodec
    const heartbeat = step.websocket?.heartbeat
    // The step's body is the array of its messages: the first key is the number of the message.
    const sent = [
      ...step.replacements.flatMap(({ target, value }) =>
        strings(value).map(([keys, text]) => [[...target.split("/").slice(2).map(pointerKey), ...keys], text] as const),
      ),
      ...(step.websocket?.answers ?? []).flatMap((answer) => strings("value" in answer ? answer.value : undefined)),
      ...strings(heartbeat !== undefined && "value" in heartbeat ? heartbeat.value : undefined),
    ]
    return sent.flatMap(([keys, value]) => {
      const parsed = parseStepValue(value)
      if (Result.isFailure(parsed) || parsed.success.kind !== "input") return []
      const input = inputs[parsed.success.name]
      const field = fieldAt(codec, codec.send, keys)
      if (input?.kind !== "row" || field === undefined) return []
      const column = pointerKey(parsed.success.pointer.slice(1))
      const rows = plan.data?.[input.data] ?? []
      const row = rows.findIndex((cells) => rangeIssue(field, cells[column]) !== undefined)
      return row < 0
        ? []
        : [
            `${workflow}.${step.stepId}: ${rangeIssue(field, rows[row]![column])} (data ${input.data}, row ${row + 1}, column ${column})`,
          ]
    })
  })
  return [...new Set(found)]
}
