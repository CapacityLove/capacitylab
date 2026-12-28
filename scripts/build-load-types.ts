// Типы полей LOAD/ для sdk/load — из той же схемы, что видит редактор: landing/site/schemas/load-folder/1/arazzo.json.
//   bun scripts/build-load-types.ts          (после `bun run site:schemas`)
import { join } from "node:path"
import { format } from "node:util"

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Node = { [key: string]: any }

const ROOT = join(import.meta.dir, "..")
const pascal = (name: string) => `${name[0]!.toUpperCase()}${name.slice(1)}`
const keyed = (name: string) => (/^[A-Za-z_$][\w$]*$/u.test(name) ? name : JSON.stringify(name))
const literal = (value: Json) => JSON.stringify(value)

function typeOf(node: Node | boolean): string {
  if (typeof node === "boolean") return node ? "unknown" : "never"
  if (node.$ref !== undefined) return pascal(node.$ref.replace("#/$defs/", ""))
  if (node.const !== undefined) return literal(node.const)
  if (node.enum !== undefined) return node.enum.map(literal).join(" | ")
  const union = node.anyOf ?? node.oneOf
  if (union !== undefined) return [...new Set((union as Node[]).map(typeOf))].join(" | ")
  if (Array.isArray(node.type)) return node.type.map((type: string) => typeOf({ ...node, type })).join(" | ")
  switch (node.type) {
    case "string":
      return "string"
    case "number":
    case "integer":
      return "number"
    case "boolean":
      return "boolean"
    case "null":
      return "null"
    case "array":
      return `readonly (${node.items === undefined ? "unknown" : typeOf(node.items)})[]`
    case "object":
      return objectOf(node)
    default:
      return node.properties === undefined ? "unknown" : objectOf(node)
  }
}

function objectOf({ properties = {}, required = [], additionalProperties, patternProperties = {} }: Node): string {
  const own = Object.entries(properties as Record<string, Node>).map(([name, node]) => {
    const doc = node.description === undefined ? "" : `/** ${node.description.replaceAll("*/", "* /")} */\n`
    return `${doc}readonly ${keyed(name)}${required.includes(name) ? "" : "?"}: ${typeOf(node)}`
  })
  const open = [
    ...(typeof additionalProperties === "object" ? [typeOf(additionalProperties)] : []),
    // `x-…` чужих инструментов в коде не пишут.
    ...Object.entries(patternProperties as Record<string, Node>).flatMap(([pattern, node]) =>
      pattern.startsWith("^x-") ? [] : [typeOf(node)],
    ),
  ]
  const record = open.length === 0 ? undefined : `{ readonly [name: string]: ${[...new Set(open)].join(" | ")} }`
  if (own.length === 0)
    return record ?? (additionalProperties === false ? "{}" : "{ readonly [name: string]: unknown }")
  return `${record === undefined ? "" : `${record} & `}{\n${own.join("\n")}\n}`
}

export function loadTypes(schema: Node): string {
  const defs = Object.entries(schema.$defs as Record<string, Node>)
    .map(([name, node]) => `type ${pascal(name)} = ${typeOf(node)}`)
    .join("\n")
  return format(
    "// Порождено scripts/build-load-types.ts из landing/site/schemas/load-folder/1/arazzo.json: руками не править.\n%s\n%s\n%s\n",
    defs,
    `export type StepDocument = ${typeOf({ $ref: "#/$defs/step" })}`,
    `export type LoadBlock = ${typeOf(schema.properties["x-capacitylab-load"])}`,
  )
}

if (import.meta.main) {
  const schema = await Bun.file(join(ROOT, "landing/site/schemas/load-folder/1/arazzo.json")).json()
  const path = join(ROOT, "sdk/load/schema.d.ts")
  await Bun.write(path, loadTypes(schema))
  Bun.spawnSync(["bunx", "biome", "format", "--write", path], { cwd: ROOT })
}
