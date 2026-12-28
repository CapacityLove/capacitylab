// Значения и указатели LOAD/ против схемы protobuf: что `check` видит до прогона. Правила JSON — protojson.
import type { StepIssue } from "./arazzo/websocket-step.js"
import { rangeIssue } from "./protobuf-ranges.js"
import { knownType, type ProtobufField, type ProtobufTypes } from "./protobuf-schema.js"

type Path = readonly PropertyKey[]

const camel = (name: string) => name.replace(/_([a-z0-9])/gu, (_, letter: string) => letter.toUpperCase())
const fieldNamed = (codec: ProtobufTypes, message: string, name: string): ProtobufField | undefined =>
  codec.messages[message]?.fields.find((field) => field.name === name || camel(field.name) === name)
export const presenceOf = (field: ProtobufField) =>
  field.type === "message" || field.oneof !== undefined || field.optional === true

/** The field a pointer reaches in `message` (`.proto` names, array indexes); a string — why it does not. */
export function pointerField(
  codec: ProtobufTypes,
  message: string,
  pointer: string,
): ProtobufField | string | undefined {
  if (pointer === "") return undefined
  const segments = pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replace(/~1/gu, "/").replace(/~0/gu, "~"))
  let current: string | undefined = message
  let field: ProtobufField | undefined
  if (knownType(message) !== undefined) return undefined
  let indexable = false
  for (const segment of segments) {
    if (field?.map === true && indexable) {
      // Любой ключ map; дальше — его значение.
      field = codec.messages[field.message!]?.fields[1]
      current = field?.message
      indexable = false
      continue
    }
    if (indexable && /^\d+$/u.test(segment)) {
      indexable = false
      continue
    }
    const known = current === undefined ? undefined : knownType(current)
    if (known === "json") return undefined
    if (known !== undefined) return `pointer ${pointer} goes past ${current}: its JSON is one value`
    if (current === undefined)
      return `pointer ${pointer} goes past a ${field?.type ?? "scalar"} field ${field?.name ?? ""}`.trim()
    const next: ProtobufField | undefined = codec.messages[current]?.fields.find(
      (candidate) => candidate.name === segment,
    )
    if (next === undefined)
      return `${current} has no field ${segment}: pointers use the field names of the .proto${fieldNamed(codec, current, segment) === undefined ? "" : ` (${fieldNamed(codec, current, segment)!.name})`}`
    field = next
    indexable = next.repeated === true
    current = next.type === "message" ? next.message : undefined
  }
  return field
}

const INTEGER_64 = new Set(["int64", "uint64", "sint64", "fixed64", "sfixed64"])
const INTEGER_32 = new Set(["int32", "uint32", "sint32", "fixed32", "sfixed32"])

/** Issues of a value sent as `message`: unknown fields, literals of the wrong type, two members of a oneof. */
export function valueIssues(codec: ProtobufTypes, message: string, value: unknown, path: Path): StepIssue[] {
  if (typeof value === "string" && value.startsWith("$")) return []
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return [{ path, message: `A ${message} is sent as a JSON object of its fields` }]
  const issues: StepIssue[] = []
  const oneofs = new Map<string, string>()
  for (const { name, required } of codec.messages[message]?.fields ?? [])
    if (required === true && !Object.keys(value).some((key) => key === name || key === camel(name)))
      issues.push({ path, message: `${message} needs the field ${name}: it is required` })
  for (const [name, item] of Object.entries(value)) {
    const field = fieldNamed(codec, message, name)
    if (field === undefined) {
      issues.push({ path: [...path, name], message: `${message} has no field ${name}` })
      continue
    }
    // null — «поля нет»; хранит его только google.protobuf.Value.
    if (item === null) continue
    if (field.oneof !== undefined) {
      const other = oneofs.get(field.oneof)
      if (other !== undefined)
        issues.push({
          path: [...path, name],
          message: `${name} and ${other} are both in oneof ${field.oneof}: send one`,
        })
      oneofs.set(field.oneof, name)
    }
    if (field.map === true) {
      if (typeof item === "string" && item.startsWith("$")) continue
      if (typeof item !== "object" || Array.isArray(item)) {
        issues.push({ path: [...path, name], message: `${name} is a map: a JSON object` })
        continue
      }
      const [key, element] = codec.messages[field.message!]!.fields as [ProtobufField, ProtobufField]
      for (const [own, one] of Object.entries(item)) {
        const written = key.type === "bool" ? own === "true" || own === "false" || own : own
        issues.push(
          ...literalIssues(codec, { ...key, name: `the key of ${name}` }, written, [...path, name, own]),
          ...literalIssues(codec, { ...element, name }, one, [...path, name, own]),
        )
      }
      continue
    }
    if (field.repeated === true) {
      if (!Array.isArray(item)) {
        if (!(typeof item === "string" && item.startsWith("$")))
          issues.push({ path: [...path, name], message: `${name} is repeated: a JSON array` })
        continue
      }
      item.forEach((element, index) => issues.push(...literalIssues(codec, field, element, [...path, name, index])))
    } else issues.push(...literalIssues(codec, field, item, [...path, name]))
  }
  return issues
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u

/** A literal of a well-known type: its JSON is one value, not the fields of its message. */
function knownIssues(codec: ProtobufTypes, field: ProtobufField, value: unknown, path: Path): StepIssue[] {
  const name = field.message!.slice("google.protobuf.".length)
  const wrong = (expected: string): StepIssue[] => [{ path, message: `${field.name} is ${field.message}: ${expected}` }]
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value)
  switch (name) {
    case "Timestamp":
      return typeof value === "string" && RFC3339.test(value) && !Number.isNaN(Date.parse(value))
        ? []
        : wrong('a time such as "2026-01-02T03:04:05.678Z"')
    case "Duration":
      return typeof value === "string" && /^-?\d{1,12}(?:\.\d{1,9})?s$/u.test(value)
        ? []
        : wrong('a time such as "1.5s"')
    case "FieldMask":
      return typeof value === "string" ? [] : wrong('field names in one string, "name,address.city"')
    case "Value":
      return []
    case "ListValue":
      return Array.isArray(value) ? [] : wrong("a JSON array")
    case "Struct":
      return isObject ? [] : wrong("a JSON object")
    case "Empty":
      return isObject && Object.keys(value).length === 0 ? [] : wrong("{}")
    case "Any": {
      if (!isObject) return wrong('an object with "@type"')
      const { "@type": url, ...rest } = value as Record<string, unknown>
      if (typeof url !== "string") return Object.keys(rest).length === 0 ? [] : wrong('an object with "@type"')
      if (url.startsWith("$")) return []
      const type = url.slice(url.lastIndexOf("/") + 1)
      if (knownType(type) !== undefined)
        return literalIssues(codec, { ...field, message: type }, rest["value"], [...path, "value"])
      return Object.hasOwn(codec.messages, type)
        ? valueIssues(codec, type, rest, path)
        : wrong(`the schema has no message ${type}`)
    }
    default:
      return literalIssues(
        codec,
        { name: field.name, number: 1, type: knownType(field.message!) as ProtobufField["type"] },
        value,
        path,
      )
  }
}

function literalIssues(codec: ProtobufTypes, field: ProtobufField, value: unknown, path: Path): StepIssue[] {
  if (typeof value === "string" && value.startsWith("$")) return []
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    "random" in value
  ) {
    if (!INTEGER_32.has(field.type) && !INTEGER_64.has(field.type) && field.type !== "enum")
      return [{ path, message: `${field.name} is ${field.type}: random draws an integer` }]
    const { min, max } = (value.random ?? {}) as { min?: unknown; max?: unknown }
    const outside = rangeIssue(field, min) ?? rangeIssue(field, max)
    return outside === undefined ? [] : [{ path, message: outside }]
  }
  const wrong = (expected: string): StepIssue[] => [{ path, message: `${field.name} is ${field.type}: ${expected}` }]
  const outside = rangeIssue(field, value)
  if (outside !== undefined) return [{ path, message: outside }]
  if (INTEGER_64.has(field.type) && Number.isInteger(value) && !Number.isSafeInteger(value))
    return wrong("a number above 2^53 loses digits in JSON, write it as a string")
  switch (field.type) {
    case "message":
      if (knownType(field.message!) !== undefined) return knownIssues(codec, field, value, path)
      return valueIssues(codec, field.message!, value, path)
    case "enum": {
      const values = codec.enums[field.enum!] ?? {}
      if (typeof value === "string")
        return Object.hasOwn(values, value) ? [] : wrong(`one of ${Object.keys(values).slice(0, 8).join(", ")}`)
      return Number.isInteger(value) ? [] : wrong("an enum name or number")
    }
    case "bool":
      return typeof value === "boolean" ? [] : wrong("true or false")
    case "string":
    case "bytes":
      return typeof value === "string" ? [] : wrong(field.type === "bytes" ? "base64 text" : "text")
    case "double":
    case "float":
      return typeof value === "number" || ["NaN", "Infinity", "-Infinity"].includes(String(value))
        ? []
        : wrong("a number")
    default:
      if (INTEGER_64.has(field.type))
        return Number.isInteger(value) || (typeof value === "string" && /^-?\d+$/u.test(value))
          ? []
          : wrong("an integer or its decimal string")
      return Number.isInteger(value) ? [] : wrong("an integer")
  }
}
