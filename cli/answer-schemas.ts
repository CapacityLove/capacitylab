// Схемы ответов для проверки `json_schema`: файл `./schemas/order.json` папки или ответы операции из OpenAPI.
// В план каждая едет самостоятельной: ссылки ведут в её же `$defs`, примечания убраны.
import { Predicate, Result, Schema } from "effect"
import { re2Refusal } from "../shared/program/engine-regex.js"
import { inputConstraints, isSchemaNote } from "./contracts/workflow-input-schema.js"
import { pointerToken } from "../shared/program/ids.js"

const MAX_SCHEMAS = 128
const MAX_SCHEMA_BYTES = 256 * 1024
const MAX_ISSUES = 32

type Fields = Readonly<Record<string, unknown>>
const isFields = (value: unknown): value is Fields => Predicate.isObject(value) && !Array.isArray(value)
const own = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined

/** Документ со схемами: `name` — как его написали, `oas` — ключевые слова OpenAPI (3.0 и 3.1). */
type Source = Readonly<{ name: string; document: unknown; oas?: "3.0" | "3.1" }>
export type AnswerSchemaSources = Readonly<{ files: ReadonlyMap<string, Source>; openapi: Source | undefined }>
export type PlanResponse = Readonly<{ status: string; contentType?: string; schema?: string }>
export type SchemaIssue = Readonly<{ in: string; pointer: string; message: string }>

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const NESTED = Schema.Array(Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Schema.Json)])).check(
  Schema.isMinLength(1),
)
const { $defs: _defs, ...shared } = inputConstraints
/** Слова, которые движок проверяет в ответе (`src/schema/answer.blood`). */
const accepts = new Map(
  Object.entries({
    ...shared,
    prefixItems: NESTED,
    allOf: NESTED,
    anyOf: NESTED,
    oneOf: NESTED,
    not: Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Schema.Json)]),
    patternProperties: shared.properties,
    minProperties: Count,
    maxProperties: Count,
    uniqueItems: Schema.Boolean,
  }).map(([keyword, schema]) => [keyword, Schema.is(schema as Schema.Schema<unknown>)]),
)
export const answerSchemaKeywords: readonly string[] = [...accepts.keys()]
/** Слова OpenAPI без проверки; `nullable` и `writeOnly` учтены отдельно. */
const OAS_NOTES = new Set(["nullable", "discriminator", "xml", "externalDocs"])
const DIALECT = /^https?:\/\/json-schema\.org\/draft(?:\/2020-12|\/2019-09|-07|-06)\/schema#?$/u

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}
const at = (document: unknown, pointer: string): unknown =>
  pointer
    .split("/")
    .slice(1)
    .reduce((value, token) => own(value, token.replaceAll("~1", "/").replaceAll("~0", "~")), document)

/** Собирает таблицу `schemas` плана; `issues` — с местом в файле схемы. */
export class AnswerSchemas {
  readonly issues: SchemaIssue[] = []
  /** Встреченные слова, которые ничего не проверяют. */
  readonly notes = new Set<string>()
  private readonly table = new Map<string, unknown>()
  private readonly names = new Map<string, string>()

  constructor(private readonly sources: AnswerSchemaSources) {}

  get empty(): boolean {
    return this.table.size === 0
  }
  toPlan(): Fields {
    return Object.fromEntries(this.table)
  }
  /** Общие пределы таблицы; `undefined` — в порядке. */
  limit(): string | undefined {
    const bytes = Buffer.byteLength(JSON.stringify(this.toPlan()), "utf8")
    if (this.table.size > MAX_SCHEMAS) return `${this.table.size} response schemas, at most ${MAX_SCHEMAS}`
    return bytes > MAX_SCHEMA_BYTES
      ? `Response schemas take ${Math.ceil(bytes / 1024)} KiB with what they refer to, at most ${MAX_SCHEMA_BYTES / 1024} KiB: check fewer operations or write a smaller schema`
      : undefined
  }

  /** Имя схемы файла в плане. */
  file(path: string): Result.Result<string, string> {
    const source = this.sources.files.get(path)
    return source === undefined
      ? Result.fail(`\`${path}\` is no .json or .yaml file of the folder, such as ./schemas/order.json`)
      : Result.succeed(this.put(path.slice(2), source, ""))
  }

  /** Описанные ответы операции: статус, тип и имя схемы. */
  operation(method: string, path: string): Result.Result<readonly PlanResponse[], string> {
    const source = this.sources.openapi
    if (source === undefined)
      return Result.fail("`schema: openapi` needs `openapi: {kind: path, path: <file>}` in the README.md manifest")
    const label = `${method.toUpperCase()} ${path}`
    const place = `/paths/${pointerToken(path)}/${method.toLowerCase()}/responses`
    const responses = at(source.document, place)
    if (!isFields(responses)) return Result.fail(`${label} has no responses in ${source.name}`)
    const cases = Object.entries(responses).flatMap(([status, written]): PlanResponse[] => {
      if (!/^(?:[1-5]\d\d|[1-5]XX|default)$/iu.test(status)) return []
      const code = status === "default" ? status : status.toUpperCase()
      const [response, where] = this.follow(source, written, `${place}/${status}`)
      const content = own(response, "content")
      const media = isFields(content) ? Object.entries(content) : []
      if (media.length === 0) return [{ status: code }]
      return media.map(([type, body]) => {
        const contentType = (type.split(";")[0] ?? type).trim().toLowerCase()
        const json = /^(?:\*\/\*|application\/(?:\*|json|[^;]+\+json))$/u.test(contentType)
        const schema = own(body, "schema")
        if (!json || schema === undefined) return { status: code, contentType }
        const pointer = `${where}/content/${pointerToken(type)}/schema`
        return { status: code, contentType, schema: this.put(`${label} ${status}`, source, pointer) }
      })
    })
    return cases.some(({ schema }) => schema !== undefined)
      ? Result.succeed(cases)
      : Result.fail(`${label} describes no JSON response body in ${source.name}`)
  }

  private follow(source: Source, value: unknown, where: string): readonly [unknown, string] {
    const ref = own(value, "$ref")
    if (typeof ref !== "string") return [value, where]
    const pointer = this.local(source, ref, where)
    return pointer === undefined ? [undefined, where] : [at(source.document, pointer), pointer]
  }

  /** Одинаковые схемы — одна запись; у разных с одним именем к имени идёт номер. */
  private put(name: string, source: Source, pointer: string): string {
    const known = this.names.get(`${source.name}#${pointer}`)
    if (known !== undefined) return known
    const schema = this.standalone(source, pointer)
    const text = JSON.stringify(schema)
    const same = [...this.table].find(([, other]) => JSON.stringify(other) === text)?.[0]
    let free = name
    for (let n = 2; same === undefined && this.table.has(free); n++) free = `${name} (${n})`
    if (same === undefined) this.table.set(free, schema)
    this.names.set(`${source.name}#${pointer}`, same ?? free)
    return same ?? free
  }

  private refuse(source: Source, pointer: string, message: string): undefined {
    if (this.issues.length < MAX_ISSUES && !this.issues.some((known) => known.pointer === pointer))
      this.issues.push({ in: source.name, pointer, message })
    return undefined
  }

  /** Указатель, на который ведёт `$ref` внутри того же документа. */
  private local(source: Source, ref: string, where: string): string | undefined {
    if (ref !== "#" && !ref.startsWith("#/"))
      return this.refuse(source, `${where}/$ref`, `$ref ${JSON.stringify(ref)} leaves the file: only #/... is read`)
    const pointer = decode(ref.slice(1))
    return at(source.document, pointer) === undefined
      ? this.refuse(source, `${where}/$ref`, `$ref ${JSON.stringify(ref)} leads nowhere`)
      : pointer
  }

  private standalone(source: Source, root: string): unknown {
    const defs = new Map<string, Readonly<{ name: string; value: unknown }>>()
    const define = (pointer: string): string => {
      const known = defs.get(pointer)
      if (known !== undefined) return known.name
      const base = (pointer.split("/").at(-1) ?? "").replaceAll(/[^\w.-]/gu, "_") || "root"
      const taken = new Set([...defs.values()].map(({ name }) => name))
      let name = base
      for (let n = 2; taken.has(name); n++) name = `${base}_${n}`
      defs.set(pointer, { name, value: true })
      defs.set(pointer, { name, value: this.convert(source, at(source.document, pointer), pointer, define) })
      return name
    }
    const own = this.convert(source, at(source.document, root), root, define)
    if (defs.size === 0) return own
    const $defs = Object.fromEntries([...defs.values()].map(({ name, value }) => [name, value]))
    return isFields(own) ? { ...own, $defs } : own
  }

  private convert(source: Source, schema: unknown, pointer: string, define: (pointer: string) => string): unknown {
    if (typeof schema === "boolean") return schema
    if (!isFields(schema)) return this.refuse(source, pointer, "A schema is an object or a boolean") ?? true
    const nested = (value: unknown, where: string) => this.convert(source, value, where, define)
    const ref = schema["$ref"]
    const out: Record<string, unknown> = {}
    for (const [keyword, written] of Object.entries(schema)) {
      const where = `${pointer}/${pointerToken(keyword)}`
      // Рядом с `$ref` в OpenAPI 3.0 ничего не действует.
      if (ref !== undefined && source.oas === "3.0" && keyword !== "$ref") continue
      if (keyword === "$defs" || keyword === "definitions") continue
      if (keyword === "$schema") {
        if (!DIALECT.test(String(written)))
          this.refuse(source, where, "Only the dialects of json-schema.org from draft-06 to 2020-12 are read")
        continue
      }
      if (keyword === "$id" && pointer === "") continue
      const bound = keyword === "exclusiveMinimum" ? "minimum" : keyword === "exclusiveMaximum" ? "maximum" : undefined
      if (source.oas === "3.0" && bound !== undefined && typeof written === "boolean") {
        if (written && typeof schema[bound] === "number") out[keyword] = schema[bound]
        continue
      }
      const accepted = accepts.get(keyword)
      if (accepted === undefined) {
        if (isSchemaNote(keyword) || keyword === "example" || (source.oas !== undefined && OAS_NOTES.has(keyword))) {
          if (!["title", "description", "$comment", "nullable"].includes(keyword) && !keyword.startsWith("x-"))
            this.notes.add(keyword)
        } else
          this.refuse(
            source,
            where,
            `The generator does not check ${JSON.stringify(keyword)}; a response schema may use: ${answerSchemaKeywords.join(", ")}`,
          )
        continue
      }
      if (!accepted(written)) {
        this.refuse(source, where, `Invalid value of ${JSON.stringify(keyword)}`)
        continue
      }
      out[keyword] = this.keyword(source, keyword, written, where, nested, define)
    }
    return this.openApi(source, schema, out)
  }

  private keyword(
    source: Source,
    keyword: string,
    written: unknown,
    where: string,
    nested: (value: unknown, where: string) => unknown,
    define: (pointer: string) => string,
  ): unknown {
    const pattern = (text: string, place: string) => {
      const reason = re2Refusal(text)
      if (reason !== undefined)
        this.refuse(
          source,
          place,
          `Pattern ${JSON.stringify(text)} is not RE2, which the generator requires: ${reason}`,
        )
    }
    switch (keyword) {
      case "$ref": {
        const target = this.local(source, String(written), where.slice(0, -"/$ref".length))
        if (target === undefined) return "#"
        if (this.loops(source, target))
          this.refuse(source, where, "Schema reference cycle does not descend into the answer")
        return `#/$defs/${define(target)}`
      }
      case "pattern":
        pattern(String(written), where)
        return written
      case "items":
      case "additionalProperties":
      case "not":
        return nested(written, where)
      case "prefixItems":
      case "allOf":
      case "anyOf":
      case "oneOf":
        return (written as readonly unknown[]).map((item, index) => nested(item, `${where}/${index}`))
      case "properties":
      case "patternProperties":
        return Object.fromEntries(
          Object.entries(written as Fields).map(([name, item]) => {
            const place = `${where}/${pointerToken(name)}`
            if (keyword === "patternProperties") pattern(name, place)
            return [name, nested(item, place)]
          }),
        )
      default:
        return written
    }
  }

  /** Цепочка из одних `$ref`, которая возвращается к себе. */
  private loops(source: Source, start: string): boolean {
    const seen = new Set<string>()
    let pointer = start
    while (!seen.has(pointer)) {
      seen.add(pointer)
      const ref = own(at(source.document, pointer), "$ref")
      if (typeof ref !== "string" || !ref.startsWith("#")) return false
      pointer = decode(ref.slice(1))
    }
    return true
  }

  /** Слова OpenAPI, которые меняют смысл: `nullable` допускает `null`, `writeOnly` в ответе не обязательно. */
  private openApi(source: Source, schema: Fields, out: Record<string, unknown>): unknown {
    if (source.oas === undefined || schema["$ref"] !== undefined) return out
    const { required, properties } = out
    if (Array.isArray(required) && isFields(schema["properties"])) {
      const written = schema["properties"]
      const left = required.filter((name) => own(own(written, String(name)), "writeOnly") !== true)
      if (left.length === 0) delete out["required"]
      else out["required"] = left
      out["properties"] = properties
    }
    if (schema["nullable"] !== true) return out
    if (typeof out["type"] !== "string") return { anyOf: [{ type: "null" }, out] }
    if (Array.isArray(out["enum"]) && !out["enum"].includes(null)) out["enum"] = [...out["enum"], null]
    return { ...out, type: [out["type"], "null"] }
  }
}

/** Файлы схем, на которые ссылаются проверки документа, и нужен ли OpenAPI. */
export function schemaReferences(document: unknown): Readonly<{ files: readonly string[]; openapi: boolean }> {
  const found = new Set<string>()
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(walk)
    if (!Predicate.isObject(value)) return
    const { kind, schema } = value as Fields
    if (kind === "json_schema" && typeof schema === "string") found.add(schema)
    Object.values(value).forEach(walk)
  }
  walk(document)
  return { files: [...found].filter((name) => SCHEMA_FILE.test(name)), openapi: found.has("openapi") }
}
export const SCHEMA_FILE = /^\.\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:json|ya?ml)$/u

/** Описание API версии 3.x. */
export function openApiSource(name: string, document: unknown): Result.Result<Source, string> {
  const version = own(document, "openapi")
  const [, minor] = /^3\.(\d+)(?:\.|$)/u.exec(String(version)) ?? []
  return minor === undefined
    ? Result.fail("Response schemas are read from OpenAPI 3.x")
    : Result.succeed({ name, document, oas: minor === "0" ? "3.0" : "3.1" })
}
