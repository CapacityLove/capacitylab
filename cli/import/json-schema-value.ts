/** Схема → значение: сначала то, что написано в описании, и только потом выдуманное по типу и формату. */
import { listOf, isFields, numberOf, textOf } from "./limits.js"
import { generated, jsonTree, literal, Template, type JsonTree } from "./model.js"
import type { Located, References } from "./refs.js"

const DEPTH_MAX = 8
const ITEMS_MAX = 20
const TEXT = "text"
const TEXT_MAX = 1024
const NUMBER_MAX = 1000

/** `invented` — в описании значения не было. */
export type SchemaValue = Readonly<{ value: JsonTree; invented: boolean }>
export type SchemaNotes = {
  /** Поля, где `pattern` не выполнен. */
  patterns: string[]
  /** Двоичные поля: байтов в описании нет. */
  binary: string[]
}

export class SchemaValues {
  constructor(
    private readonly references: References,
    private readonly notes: SchemaNotes,
  ) {}

  /** undefined — значения нет: рекурсия или глубина на обязательном поле. */
  of(schema: Located, name = "", depth = 0, path: readonly string[] = []): SchemaValue | undefined {
    const found = this.references.follow(schema)
    if (depth > DEPTH_MAX || path.includes(found.at)) return undefined
    const inside = [...path, found.at]
    const merged = this.merged(found, inside)
    if (merged === undefined) return undefined
    const { fields } = merged
    const written = [
      fields["example"],
      ...listOf(fields["examples"]),
      fields["default"],
      fields["const"],
      listOf(fields["enum"])[0],
    ].find((value) => value !== undefined)
    if (written !== undefined) return { value: jsonTree(written), invented: false }
    for (const key of ["oneOf", "anyOf"]) {
      const variants = listOf(fields[key])
      if (variants.length === 0) continue
      const base = merged.located(key)
      // Первый вариант; пустой `null` в 3.1 — не вариант, а «может не быть».
      const index = Math.max(
        0,
        variants.findIndex((variant) => !(isFields(variant) && variant["type"] === "null")),
      )
      return this.of(this.references.child(base, index), name, depth, inside)
    }
    const types = Array.isArray(fields["type"]) ? fields["type"].filter((type) => type !== "null") : [fields["type"]]
    const type =
      textOf(types[0]) ??
      (fields["properties"] === undefined ? (fields["items"] === undefined ? "string" : "array") : "object")
    switch (type) {
      case "object":
        return this.object(merged, depth, inside)
      case "array":
        return this.array(merged, name, depth, inside)
      case "integer":
      case "number":
        return { value: this.number(fields, type), invented: true }
      case "boolean":
        return { value: true, invented: true }
      case "null":
        return { value: null, invented: true }
      default:
        return { value: this.text(fields, name), invented: true }
    }
  }

  /** `allOf` — одно слияние: поля и обязательность складываются, прочее берётся у последнего. */
  private merged(schema: Located, path: readonly string[]): Merged | undefined {
    const own = isFields(schema.value) ? schema.value : {}
    const parts = listOf(own["allOf"])
    if (parts.length === 0) return new Merged(own, new Map(), schema, this.references)
    const fields: Record<string, unknown> = {}
    const properties = new Map<string, Located>()
    const required = new Set<unknown>()
    const from = new Map<string, Located>()
    const take = (part: Merged) => {
      for (const [key, value] of Object.entries(part.fields)) {
        if (key === "required") for (const name of listOf(value)) required.add(name)
        if (key === "allOf") continue
        fields[key] = value
        from.set(key, part.located(key))
      }
      for (const [name, property] of part.properties()) properties.set(name, property)
    }
    for (const index of parts.keys()) {
      const found = this.references.follow(this.references.child(schema, "allOf", index))
      if (path.includes(found.at)) return undefined
      const part = this.merged(found, [...path, found.at])
      if (part === undefined) return undefined
      take(part)
    }
    take(new Merged(own, new Map(), schema, this.references))
    // Пример одной части — не пример целого.
    for (const key of ["example", "examples", "default"])
      if (own[key] === undefined && parts.length > 1) delete fields[key]
    if (properties.size > 0) fields["type"] ??= "object"
    return new Merged({ ...fields, required: [...required] }, properties, schema, this.references, from)
  }

  private object(schema: Merged, depth: number, path: readonly string[]): SchemaValue | undefined {
    const required = new Set(listOf(schema.fields["required"]))
    const out: Record<string, JsonTree> = {}
    let invented = false
    const properties = schema.properties()
    for (const [name, property] of properties) {
      const found = this.references.follow(property)
      const inner = isFields(found.value) ? found.value : {}
      if (inner["readOnly"] === true) continue
      const isRequired = required.has(name)
      if (!isRequired && inner["example"] === undefined && listOf(inner["examples"]).length === 0) continue
      const value = this.of(property, name, depth + 1, path)
      if (value === undefined) {
        if (!isRequired) continue
        return undefined
      }
      invented ||= value.invented
      out[name] = value.value
    }
    for (const name of required)
      if (typeof name === "string" && !properties.has(name)) {
        out[name] = new Template(literal(TEXT))
        invented = true
      }
    return { value: out, invented }
  }

  private array(schema: Merged, name: string, depth: number, path: readonly string[]): SchemaValue | undefined {
    const least = Math.max(0, numberOf(schema.fields["minItems"]) ?? 0)
    if (least > ITEMS_MAX) return undefined
    const item = this.of(schema.located("items"), name, depth + 1, path)
    if (item === undefined) return least === 0 ? { value: [], invented: true } : undefined
    return { value: Array.from({ length: Math.max(1, least) }, () => item.value), invented: item.invented }
  }

  private number(fields: Readonly<Record<string, unknown>>, type: string): JsonTree {
    const step = numberOf(fields["multipleOf"])
    // 3.0: `exclusiveMinimum: true` при `minimum`; 3.1: само число.
    const above = numberOf(fields["exclusiveMinimum"])
    const below = numberOf(fields["exclusiveMaximum"])
    const minimum = numberOf(fields["minimum"])
    const maximum = numberOf(fields["maximum"])
    const low = Math.max(
      minimum === undefined ? Number.NEGATIVE_INFINITY : fields["exclusiveMinimum"] === true ? minimum + 1 : minimum,
      typeof fields["exclusiveMinimum"] === "number" ? above! + 1 : Number.NEGATIVE_INFINITY,
    )
    const high = Math.min(
      maximum === undefined ? Number.POSITIVE_INFINITY : fields["exclusiveMaximum"] === true ? maximum - 1 : maximum,
      typeof fields["exclusiveMaximum"] === "number" ? below! - 1 : Number.POSITIVE_INFINITY,
    )
    const min = Math.ceil(Number.isFinite(low) ? low : Math.min(1, high))
    const max = Math.floor(Math.min(high, Math.max(min, NUMBER_MAX)))
    if (step !== undefined && step > 0) return Math.ceil(min / step) * step
    // Между границами нет целого: `number` от 0,1 до 0,9.
    if (min > max) return type === "number" ? ((minimum ?? above ?? 0) + (maximum ?? below ?? 1)) / 2 : (minimum ?? min)
    return min === max || min < 0 ? min : new Template(generated({ kind: "random", min, max }), true)
  }

  private text(fields: Readonly<Record<string, unknown>>, name: string): JsonTree {
    if (fields["pattern"] !== undefined) this.notes.patterns.push(name)
    switch (fields["format"]) {
      case "uuid":
        return new Template(generated({ kind: "uuid" }))
      case "date":
        return new Template(generated({ kind: "date", format: "date" }))
      case "date-time":
        return new Template(generated({ kind: "date", format: "datetime" }))
      case "email":
        return new Template([
          { _tag: "Literal", text: "user-" },
          ...generated({ kind: "iteration" }),
          { _tag: "Literal", text: "@example.com" },
        ])
      case "uri":
      case "url":
        return new Template(literal("https://example.com/"))
      case "hostname":
        return new Template(literal("example.com"))
      case "ipv4":
        return new Template(literal("192.0.2.1"))
      case "ipv6":
        return new Template(literal("2001:db8::1"))
      case "time":
        return new Template(literal("12:00:00Z"))
      case "binary":
        this.notes.binary.push(name)
        break
      default:
        break
    }
    const least = Math.min(TEXT_MAX, numberOf(fields["minLength"]) ?? 0)
    const most = numberOf(fields["maxLength"]) ?? Number.POSITIVE_INFINITY
    return new Template(
      literal(
        TEXT.repeat(Math.ceil(Math.max(least, TEXT.length) / TEXT.length)).slice(
          0,
          Math.min(most, Math.max(least, TEXT.length)),
        ),
      ),
    )
  }
}

/** Схема после `allOf`: её поля и откуда каждое. */
class Merged {
  constructor(
    readonly fields: Readonly<Record<string, unknown>>,
    private readonly inherited: ReadonlyMap<string, Located>,
    private readonly schema: Located,
    private readonly references: References,
    private readonly from: ReadonlyMap<string, Located> = new Map(),
  ) {}

  located(key: string): Located {
    return this.from.get(key) ?? this.references.child(this.schema, key)
  }

  properties(): ReadonlyMap<string, Located> {
    const own = isFields(this.schema.value) ? this.schema.value["properties"] : undefined
    return new Map([
      ...this.inherited,
      ...Object.keys(isFields(own) ? own : {}).map(
        (name) => [name, this.references.child(this.schema, "properties", name)] as const,
      ),
    ])
  }
}
