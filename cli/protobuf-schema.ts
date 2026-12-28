// Схемы protobuf папки LOAD/: `.proto` с импортами или готовый набор описаний (protoc, buf). Разбирает protobufjs, в план
// идут только сообщения и enum, достижимые из названных шагом. Чистые функции: байты файлов даёт вызывающий.
import { Result } from "effect"
import protobuf from "protobufjs"
import descriptor from "protobufjs/ext/descriptor.js"
import api from "protobufjs/google/protobuf/api.json" with { type: "json" }
import type from "protobufjs/google/protobuf/type.json" with { type: "json" }
import { nearestNames } from "../shared/analysis/suggest.js"
import { protobufField } from "../shared/program/program.js"

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] }
export type ProtobufField = Mutable<typeof protobufField.Type>
export type ProtobufTypes = {
  messages: Record<string, { fields: ProtobufField[] }>
  enums: Record<string, Record<string, number>>
}
export type ProtobufCodec = ProtobufTypes & { send: string; receive: string }

/** Schemas of a folder: the plan carries the types of all its steps at most this large, JSON. */
export const MAX_PLAN_SCHEMA_BYTES = 1 << 20
export const protoFileBounds = { files: 128, totalBytes: 4 * 1024 * 1024 } as const
/** Folder of `.proto` files an `import` is looked up from. */
export const PROTO_DIRECTORY = "data/proto/"

/** A schema file of `data`: `.proto` or a set of descriptors. */
export const isSchemaPath = (path: string) => /\.(?:proto|binpb|desc|protoset)$/u.test(path)

/** Types the engine knows by the full name: JSON of theirs is not an object of fields. */
const KNOWN = {
  Timestamp: "string",
  Duration: "string",
  FieldMask: "string",
  Struct: "json",
  Value: "json",
  ListValue: "json",
  Any: "json",
  Empty: "json",
  DoubleValue: "double",
  FloatValue: "float",
  Int64Value: "int64",
  UInt64Value: "uint64",
  Int32Value: "int32",
  UInt32Value: "uint32",
  BoolValue: "bool",
  StringValue: "string",
  BytesValue: "bytes",
} as const
const KNOWN_PREFIX = "google.protobuf."
/** How a well-known type is written in JSON: a scalar type, `json` (any shape), or nothing — an ordinary message. */
export function knownType(name: string): ProtobufField["type"] | "json" | undefined {
  const own = name.startsWith(KNOWN_PREFIX) ? name.slice(KNOWN_PREFIX.length) : ""
  return Object.hasOwn(KNOWN, own) ? KNOWN[own as keyof typeof KNOWN] : undefined
}

/** Имена скаляров `.proto` — те же, что в описании; прочее имя типа сюда не доходит неразрешённым. */
const isScalar = (type: string): type is ProtobufField["type"] =>
  !["message", "enum"].includes(type) && protobufField.fields.type.literals.includes(type as ProtobufField["type"])

const full = (object: protobuf.ReflectionObject): string => object.fullName.replace(/^\./u, "")
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

export type ProtoSchema = Readonly<{
  root: protobuf.Root
  /** Files read, the named one first: they are a part of the scenario. */
  files: readonly string[]
}>

/**
 * Reads the schema `path` names. `read` gives the bytes of a file of the folder; an `import` is looked up from
 * `data/proto/`, and the well-known files come with the CLI, as with protoc.
 */
export function readProtoSchema(
  path: string,
  read: (path: string) => Uint8Array | undefined,
): Result.Result<ProtoSchema, string> {
  if (!path.endsWith(".proto")) return readDescriptorSet(path, read)
  const root = new protobuf.Root()
  const files: string[] = []
  const done = new Set<string>()
  const load = (file: string, chain: readonly string[]): string | undefined => {
    if (chain.includes(file)) return `import cycle: ${[...chain, file].join(" → ")}`
    if (done.has(file)) return undefined
    done.add(file)
    const bytes = read(file)
    if (bytes === undefined) return `there is no file ${file}: ${[...chain, file].join(" → ")}`
    files.push(file)
    const source = new TextDecoder().decode(bytes)
    if (/^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*edition\s*=/u.test(source))
      return `${file}: editions are not supported, write syntax = "proto2" or "proto3"`
    let imports: readonly string[]
    try {
      const parsed = protobuf.parse(source, root, { keepCase: true })
      imports = [...(parsed.imports ?? []), ...(parsed.weakImports ?? [])]
    } catch (error) {
      return `${file} does not parse: ${reason(error)}`
    }
    for (const name of imports) {
      const known = builtin(name)
      if (known !== undefined) {
        const space = root.define("google.protobuf")
        for (const [type, own] of Object.entries(known)) if (space.get(type) === null) space.addJSON({ [type]: own })
        continue
      }
      const failure = load(`${PROTO_DIRECTORY}${name}`, [...chain, file])
      if (failure !== undefined) return failure
    }
    return undefined
  }
  const failure = load(path, [])
  if (failure !== undefined) return Result.fail(failure)
  try {
    root.resolveAll()
  } catch (error) {
    return Result.fail(`${path} names an unknown type: ${reason(error)}`)
  }
  return Result.succeed({ root, files })
}

type Nested = Record<string, protobuf.AnyNestedObject>

/** The types of a file every protoc carries: `google/protobuf/…`. */
function builtin(file: string): Nested | undefined {
  if (file === "google/protobuf/descriptor.proto") return (descriptor as unknown as protobuf.Namespace).toJSON().nested
  const json = {
    "google/protobuf/api.proto": api,
    "google/protobuf/type.proto": type,
    "google/protobuf/source_context.proto": type,
  }[file]
  const root = (json ?? protobuf.common.get(file)) as {
    nested: { google: { nested: { protobuf: { nested: Nested } } } }
  }
  return root?.nested.google.nested.protobuf.nested
}

function readDescriptorSet(path: string, read: (path: string) => Uint8Array | undefined) {
  const bytes = read(path)
  if (bytes === undefined) return Result.fail(`there is no file ${path}`)
  try {
    const set = descriptor.FileDescriptorSet.decode(bytes) as unknown as {
      file?: readonly { name?: string; syntax?: string; dependency?: readonly string[] }[]
    }
    const listed = set.file ?? []
    if (listed.length === 0) return Result.fail(`${path} describes no files`)
    const names = new Set(listed.map(({ name }) => name))
    const missing = listed.flatMap(({ dependency }) => dependency ?? []).find((name) => !names.has(name))
    if (missing !== undefined)
      return Result.fail(`${path} does not describe ${missing}: build it with protoc --include_imports or buf build`)
    if (listed.some(({ syntax }) => syntax === "editions"))
      return Result.fail(`${path}: editions are not supported, write syntax = "proto2" or "proto3"`)
    return Result.succeed({ root: protobuf.Root.fromDescriptor(bytes, { keepCase: true }), files: [path] })
  } catch (error) {
    return Result.fail(`${path} is not a set of protobuf descriptors: ${reason(error)}`)
  }
}

/** The messages a schema declares, without those of google.protobuf. */
function schemaMessages(root: protobuf.Root): protobuf.Type[] {
  const found: protobuf.Type[] = []
  const walk = (namespace: protobuf.NamespaceBase) => {
    for (const nested of namespace.nestedArray) {
      if (full(nested) === "google.protobuf") continue
      if (nested instanceof protobuf.Type) found.push(nested)
      if (nested instanceof protobuf.Namespace || nested instanceof protobuf.Type) walk(nested)
    }
  }
  walk(root)
  return found
}

/** The message `name`, or why there is none. */
export function messageOf(root: protobuf.Root, name: string): Result.Result<protobuf.Type, string> {
  try {
    return Result.succeed(root.lookupType(name))
  } catch {
    const names = schemaMessages(root).slice(0, 8).map(full)
    return Result.fail(`${name} is not a message of the schema (${names.join(", ")})`)
  }
}

/** A method of a service: how it streams and the messages it takes and gives. */
export function serviceMethod(
  root: protobuf.Root,
  service: string,
  method: string,
): Result.Result<{ kind: "unary" | "server" | "client" | "bidi"; request: string; response: string }, string> {
  const found = root.lookup(service, protobuf.Service)
  if (!(found instanceof protobuf.Service) || full(found) !== service) {
    const names = schemaServices(root)
    return Result.fail(`${service} is not a service of the schema (${names.slice(0, 8).join(", ") || "it has none"})`)
  }
  const own = Object.hasOwn(found.methods, method) ? found.methods[method] : undefined
  if (own === undefined) {
    const names = Object.keys(found.methods)
    return Result.fail(
      `${service} has no method ${method}; it has ${[...new Set([...nearestNames(method, names), ...names])].slice(0, 8).join(", ")}`,
    )
  }
  own.resolve()
  const kind =
    own.requestStream === true
      ? own.responseStream === true
        ? "bidi"
        : "client"
      : own.responseStream === true
        ? "server"
        : "unary"
  return Result.succeed({ kind, request: full(own.resolvedRequestType!), response: full(own.resolvedResponseType!) })
}

function schemaServices(namespace: protobuf.NamespaceBase): string[] {
  return namespace.nestedArray.flatMap((nested) =>
    nested instanceof protobuf.Service
      ? [full(nested)]
      : nested instanceof protobuf.Namespace
        ? schemaServices(nested)
        : [],
  )
}

/** Службы схемы с их методами и число её сообщений: что печатает `grpc describe`. */
export function describeServices(root: protobuf.Root, names: readonly string[]) {
  return {
    services: names.map((name) => ({
      name,
      methods: Object.keys(root.lookupService(name).methods).flatMap((method) => {
        const found = serviceMethod(root, name, method)
        return Result.isSuccess(found) ? [{ name: method, kind: found.success.kind }] : []
      }),
    })),
    messages: schemaMessages(root).length,
  }
}

/** Types reachable from `names`. Refuses groups and extended messages, naming the field. */
export function protobufTypes(root: protobuf.Root, names: readonly string[]): Result.Result<ProtobufTypes, string> {
  const types: ProtobufTypes = { messages: {}, enums: {} }
  const failures: string[] = []
  let any = false
  const visit = (type: protobuf.Type) => {
    const name = full(type)
    if (types.messages[name] !== undefined) return
    if (knownType(name) !== undefined) {
      any ||= name === `${KNOWN_PREFIX}Any`
      return
    }
    const fields: ProtobufField[] = []
    types.messages[name] = { fields }
    for (const field of type.fieldsArray) {
      const at = `${name}.${field.name}`
      if (field.declaringField !== null) failures.push(`${at}: extensions are not supported`)
      else if (field.delimited) failures.push(`${at}: groups are not supported`)
      else if (field instanceof protobuf.MapField) fields.push(mapField(name, field))
      else fields.push(ownField(field))
    }
  }
  const target = (field: protobuf.FieldBase): Pick<ProtobufField, "type" | "message" | "enum"> => {
    const resolved = field.resolvedType
    if (resolved instanceof protobuf.Type) {
      visit(resolved)
      return { type: "message", message: full(resolved) }
    }
    if (resolved instanceof protobuf.Enum) {
      types.enums[full(resolved)] = { ...resolved.values }
      return { type: "enum", enum: full(resolved) }
    }
    if (isScalar(field.type)) return { type: field.type }
    failures.push(`${full(field)}: unknown type ${field.type}`)
    return { type: "bytes" }
  }
  const ownField = (field: protobuf.Field): ProtobufField => {
    const out: ProtobufField = { name: field.name, number: field.id, ...target(field) }
    if (field.repeated) out.repeated = true
    if (field.repeated && field.packed && out.type !== "message" && out.type !== "string" && out.type !== "bytes")
      out.packed = true
    if (field.required) out.required = true
    else if (field.options?.["proto3_optional"] === true) out.optional = true
    else if (field.partOf !== null) out.oneof = field.partOf.name
    else if (out.type !== "message" && field.hasPresence) out.optional = true
    return out
  }
  /** На проводе map — повторяемая пара; её сообщение названо, как у protoc. */
  const mapField = (owner: string, field: protobuf.MapField): ProtobufField => {
    const entry = `${owner}.${field.name.replace(/(?:^|_)([a-z0-9])/gu, (_, letter: string) => letter.toUpperCase())}Entry`
    types.messages[entry] = {
      fields: [
        { name: "key", number: 1, type: field.keyType as ProtobufField["type"] },
        { name: "value", number: 2, ...target(field) },
      ],
    }
    return { name: field.name, number: field.id, type: "message", repeated: true, message: entry, map: true }
  }
  for (const name of new Set(names)) {
    const type = messageOf(root, name)
    if (Result.isFailure(type)) failures.push(type.failure)
    else visit(type.success)
  }
  // Any несёт любое сообщение схемы; то, которое движок не умеет, в нём просто не названо.
  if (any && failures.length === 0)
    for (const type of schemaMessages(root)) {
      const more = Object.hasOwn(types.messages, full(type)) ? undefined : plainTypes(root, full(type))
      if (more !== undefined) mergeTypes(types, more)
    }
  return failures.length > 0 ? Result.fail(failures.join("; ")) : Result.succeed(types)
}

/** Types of a message that itself reaches no `Any`: keeps the walk over a schema finite. */
function plainTypes(root: protobuf.Root, name: string): ProtobufTypes | undefined {
  const seen = new Set<string>()
  const reachesAny = (type: protobuf.Type): boolean => {
    if (full(type) === `${KNOWN_PREFIX}Any`) return true
    if (seen.has(full(type))) return false
    seen.add(full(type))
    return type.fieldsArray.some(
      ({ resolvedType }) => resolvedType instanceof protobuf.Type && reachesAny(resolvedType),
    )
  }
  const type = messageOf(root, name)
  if (Result.isFailure(type) || reachesAny(type.success)) return undefined
  return Result.getOrUndefined(protobufTypes(root, [name]))
}

/** Adds the types of one step to those of the plan. */
function mergeTypes(into: ProtobufTypes, more: ProtobufTypes): void {
  Object.assign(into.messages, more.messages)
  Object.assign(into.enums, more.enums)
}

/** Поля, каких первые движки не знали: сессия с ними идёт только схемой плана. */
const needsNewCodec = (types: ProtobufTypes) =>
  Object.values(types.messages).some(({ fields }) =>
    fields.some(
      ({ map, required, message }) =>
        map === true || required === true || (message !== undefined && knownType(message) !== undefined),
    ),
  )

export const noSchema = (name: string) =>
  `schema names a schema of data: add ${name}: ${PROTO_DIRECTORY}<file>.proto (or data/<file>.binpb) to the README.md manifest`

/** Встроенная схема: служба готовности есть у каждого сервера gRPC, её `.proto` в папку класть незачем. */
const HEALTH_SCHEMA = "grpc.health.v1"
const healthSchema = (): ProtoSchema => {
  const { root } = protobuf.parse(
    `syntax = "proto3"; package grpc.health.v1;
message HealthCheckRequest { string service = 1; }
message HealthCheckResponse {
  enum ServingStatus { UNKNOWN = 0; SERVING = 1; NOT_SERVING = 2; SERVICE_UNKNOWN = 3; }
  ServingStatus status = 1;
}
service Health {
  rpc Check(HealthCheckRequest) returns (HealthCheckResponse);
  rpc Watch(HealthCheckRequest) returns (stream HealthCheckResponse);
}`,
    { keepCase: true },
  )
  root.resolveAll()
  return { root, files: [] }
}

/** Schemas of the folder and the types its steps use: those go into the plan once, however many steps name them. */
export class ProtoSchemas {
  readonly plan: Record<string, ProtobufTypes> = {}

  readonly files: ReadonlyMap<string, ProtoSchema>

  constructor(files: ReadonlyMap<string, ProtoSchema> = new Map()) {
    this.files = new Map([[HEALTH_SCHEMA, healthSchema()], ...files])
  }

  types(schema: string, names: readonly string[]): Result.Result<ProtobufTypes, string> {
    const file = this.files.get(schema)
    return file === undefined ? Result.fail(noSchema(schema)) : protobufTypes(file.root, names)
  }

  /** A session the first engines run too: one old-style file, `data/<file>.proto`, and nothing new in it. */
  inline(schema: string, types: ProtobufTypes): boolean {
    const files = this.files.get(schema)?.files ?? []
    return files.length === 1 && /^data\/[^/]+\.proto$/u.test(files[0]!) && !needsNewCodec(types)
  }

  /** Puts the types into the plan and returns the step's reference to them. */
  use<Reference extends Readonly<{ schema: string }>>(reference: Reference, types: ProtobufTypes): Reference {
    mergeTypes((this.plan[reference.schema] ??= { messages: {}, enums: {} }), types)
    return reference
  }
}

/** The largest messages of a schema the plan cannot carry. */
export function schemaTooLarge(schemas: Readonly<Record<string, ProtobufTypes>>): string | undefined {
  const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
  if (size(schemas) <= MAX_PLAN_SCHEMA_BYTES) return undefined
  const largest = Object.values(schemas)
    .flatMap(({ messages }) => Object.entries(messages))
    .map(([name, message]) => [name, size(message)] as const)
    .toSorted(([, left], [, right]) => right - left)
    .slice(0, 3)
    .map(([name]) => name)
  return `protobuf_schema_too_large: the steps reach more than ${MAX_PLAN_SCHEMA_BYTES / 2 ** 20} MiB of descriptions; the largest messages: ${largest.join(", ")}`
}
