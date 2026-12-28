// Описания инструментов чужого сервера MCP: их пишет `mcp describe`, а читает шаг `mcp`.
import { Predicate, Result, Schema } from "effect"

export const MCP_SESSIONLESS = "2026-07-28"
export const MCP_VERSIONS = [MCP_SESSIONLESS, "2025-11-25", "2025-06-18", "2025-03-26"] as const

const fields = (value: unknown): Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value) ? (value as Readonly<Record<string, unknown>>) : {}

const toolSchema = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.optionalKey(Schema.String),
  inputSchema: Schema.Record(Schema.String, Schema.Json),
})
export type McpTool = typeof toolSchema.Type
export const mcpToolsFileSchema = Schema.Struct({
  version: Schema.Literals(MCP_VERSIONS),
  tools: Schema.Array(toolSchema),
})
const decodeFile = Schema.decodeUnknownResult(Schema.fromJsonString(mcpToolsFileSchema))
export const readMcpTools = (text: string) => decodeFile(text)
export const mcpToolsText = (file: typeof mcpToolsFileSchema.Type) => `${JSON.stringify(file, null, 2)}\n`

/** Ключи JSON Schema, под которыми лежат другие схемы: метка заголовка там клиенту недоступна. */
const INNER = new Set(
  "items contains unevaluatedItems additionalProperties propertyNames unevaluatedProperties not if then else contentSchema allOf anyOf oneOf prefixItems patternProperties dependentSchemas $defs definitions".split(
    " ",
  ),
)
const HEADER = "x-mcp-header"
const token = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u

const marked = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(marked)
    : Predicate.isObject(value) && (Object.hasOwn(value, HEADER) || Object.values(value).some(marked))

/** Имя заголовка → место параметра в `arguments`, или почему пометка неверна. */
export function headerParams(inputSchema: unknown): Result.Result<Readonly<Record<string, string>>, string> {
  const found = new Map<string, string>()
  const walk = (value: unknown, at: string): string | undefined => {
    const schema = fields(value)
    const name = schema[HEADER]
    if (name !== undefined) {
      if (at === "") return "the mark is on the whole schema and not on a parameter"
      if (typeof name !== "string" || !token.test(name)) return `${at}: ${JSON.stringify(name)} is no header name`
      if (!["string", "integer", "boolean"].includes(String(schema["type"])))
        return `${at}: only a string, integer or boolean parameter goes into a header`
      if ([...found.keys()].some((other) => other.toLowerCase() === name.toLowerCase()))
        return `${at}: the header ${name} is named twice`
      found.set(name, at)
    }
    for (const [key, inner] of Object.entries(schema))
      if (INNER.has(key) && marked(inner)) return `${at === "" ? key : `${at}/${key}`}: a mark a client cannot reach`
    for (const [key, inner] of Object.entries(fields(schema["properties"]))) {
      const issue = walk(inner, `${at}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`)
      if (issue !== undefined) return issue
    }
    return undefined
  }
  const issue = walk(inputSchema, "")
  return issue === undefined ? Result.succeed(Object.fromEntries(found)) : Result.fail(issue)
}

const isComputed = (value: unknown) => typeof value === "string" && (/^\$[a-z]/iu.test(value) || value.includes("{$"))
const typeOf = (value: unknown) =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : typeof value === "number"
        ? Number.isInteger(value)
          ? "integer"
          : "number"
        : typeof value

/** Первое расхождение аргументов со схемой инструмента. Значение выражения известно только в прогоне: его не судят. */
export function argumentIssue(
  value: unknown,
  inputSchema: unknown,
  at: readonly string[] = [],
): Readonly<{ at: readonly string[]; message: string }> | undefined {
  if (isComputed(value)) return undefined
  const schema = fields(inputSchema)
  const types = [schema["type"] ?? []].flat() as readonly unknown[]
  const own = typeOf(value)
  if (types.length > 0 && !types.includes(own) && !(own === "integer" && types.includes("number")))
    return { at, message: `The tool takes ${types.join(" or ")} here, not ${own}` }
  const { enum: choices } = schema
  if (Array.isArray(choices) && !choices.some((one) => JSON.stringify(one) === JSON.stringify(value)))
    return { at, message: `The tool takes one of ${choices.map((one) => JSON.stringify(one)).join(", ")}` }
  if (Array.isArray(value)) {
    if (!Predicate.isObject(schema["items"])) return undefined
    for (const [index, item] of value.entries()) {
      const issue = argumentIssue(item, schema["items"], [...at, String(index)])
      if (issue !== undefined) return issue
    }
    return undefined
  }
  if (!Predicate.isObject(value)) return undefined
  const known = fields(schema["properties"])
  const required = Array.isArray(schema["required"]) ? (schema["required"] as readonly unknown[]) : []
  const missing = required.find((name) => !Object.hasOwn(value, String(name)))
  if (missing !== undefined) return { at, message: `The tool needs the argument \`${String(missing)}\`` }
  for (const [name, item] of Object.entries(value)) {
    if (Object.hasOwn(known, name)) {
      const issue = argumentIssue(item, known[name], [...at, name])
      if (issue !== undefined) return issue
    } else if (schema["additionalProperties"] === false)
      return { at: [...at, name], message: `The tool has no argument \`${name}\`: ${Object.keys(known).join(", ")}` }
  }
  return undefined
}
