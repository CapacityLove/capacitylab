import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Result } from "effect"
import protobufDescriptor from "protobufjs/ext/descriptor.js"
import { rangeIssue } from "../protobuf-ranges.js"
import { type ProtobufField, protobufTypes, readProtoSchema } from "../protobuf-schema.js"

/** Первый файл — тот, что назван. */
const schemaOf = (files: Readonly<Record<string, string | Uint8Array>>) =>
  readProtoSchema(Object.keys(files)[0]!, (path) => {
    const file = files[path]
    return typeof file === "string" ? new TextEncoder().encode(file) : file
  })

const dir = `${import.meta.dir}/../../generator/engine/testdata/protobuf`

test("описание схемы стенда совпадает с testdata/protobuf/table.v1.codec.json, по которому тестируется движок", () => {
  const names = ["table.v1.ClientMessage", "table.v1.ServerMessage"]
  const codec = protobufTypes(
    Result.getOrThrow(schemaOf({ "data/m.proto": readFileSync(`${dir}/table.v1.proto`) })).root,
    names,
  )
  if (Result.isFailure(codec)) throw new Error(codec.failure)
  expect({ send: names[0], receive: names[1], ...codec.success }).toEqual(
    JSON.parse(readFileSync(`${dir}/table.v1.codec.json`, "utf8")),
  )
  // Только достижимое: Vote из ClientMessage, PhaseChange из ServerMessage.
  expect(codec.success.messages["table.v1.Vote"]?.fields[0]).toEqual({
    name: "candidate_seat",
    number: 1,
    type: "int32",
  })
  expect(codec.success.enums["table.v1.GamePhase"]?.["GAME_PHASE_SPEAKING"]).toBe(2)
})

const typesOf = (source: string, name = "t.M") =>
  Result.flatMap(schemaOf({ "data/m.proto": source }), ({ root }) => protobufTypes(root, [name]))
const refused = (source: string, name?: string): string => {
  const types = typesOf(source, name)
  return Result.isFailure(types) ? types.failure : ""
}
const types = (source: string) => {
  const found = typesOf(source)
  if (Result.isFailure(found)) throw new Error(found.failure)
  return found.success
}

test("check отказывает с именем поля: группа, расширение, editions, неизвестное сообщение", () => {
  expect(refused('syntax = "proto2"; package t; message M { optional group G = 1 { optional int32 a = 1; } }')).toBe(
    "t.M.g: groups are not supported",
  )
  expect(
    refused(
      'syntax = "proto2"; package t; message M { extensions 100 to 200; } extend M { optional int32 more = 100; }',
    ),
  ).toContain("extensions are not supported")
  expect(refused('edition = "2023"; package t; message M { int32 a = 1; }')).toContain("editions are not supported")
  expect(refused('syntax = "proto3"; package t; message M { int32 a = 1; }', "t.N")).toContain("t.N is not a message")
})

test("proto3 optional — поле с присутствием, член oneof — с именем oneof", () => {
  expect(
    types(
      'syntax = "proto3"; package t; message M { optional int32 a = 1; oneof x { string b = 2; int64 c = 3; } repeated int32 d = 4; }',
    ).messages["t.M"]?.fields,
  ).toEqual([
    { name: "a", number: 1, type: "int32", optional: true },
    { name: "b", number: 2, type: "string", oneof: "x" },
    { name: "c", number: 3, type: "int64", oneof: "x" },
    { name: "d", number: 4, type: "int32", repeated: true, packed: true },
  ])
})

test("proto2: обязательное поле, присутствие и упаковка — свои; map — повторяемая пара", () => {
  expect(
    types(
      'syntax = "proto2"; package t; enum E { A = 1; } message M { required int32 a = 1; optional string b = 2; repeated int32 c = 3; map<string, E> by_name = 4; }',
    ),
  ).toEqual({
    messages: {
      "t.M": {
        fields: [
          { name: "a", number: 1, type: "int32", required: true },
          { name: "b", number: 2, type: "string", optional: true },
          { name: "c", number: 3, type: "int32", repeated: true },
          { name: "by_name", number: 4, type: "message", repeated: true, message: "t.M.ByNameEntry", map: true },
        ],
      },
      "t.M.ByNameEntry": {
        fields: [
          { name: "key", number: 1, type: "string" },
          { name: "value", number: 2, type: "enum", enum: "t.E" },
        ],
      },
    },
    enums: { "t.E": { A: 1 } },
  })
})

test("импорты ищутся от data/proto/, известные файлы — с собой; цикл и пропажа — цепочкой", () => {
  const cart =
    'syntax = "proto3"; package shop; import "shop/money.proto"; import "google/protobuf/timestamp.proto"; import "google/api/x.proto"; message M { Money price = 1; google.protobuf.Timestamp at = 2; }'
  const money = 'syntax = "proto3"; package shop; message Money { int64 units = 1; }'
  const options =
    'syntax = "proto3"; package google.api; import "google/protobuf/descriptor.proto"; extend google.protobuf.MethodOptions { string http = 72295728; }'
  const files = {
    "data/proto/shop/cart.proto": cart,
    "data/proto/shop/money.proto": money,
    "data/proto/google/api/x.proto": options,
  }
  const found = Result.getOrThrow(schemaOf(files))
  expect(found.files).toEqual(Object.keys(files))
  expect(Object.keys(Result.getOrThrow(protobufTypes(found.root, ["shop.M"])).messages)).toEqual([
    "shop.M",
    "shop.Money",
  ])
  const missing = schemaOf({ "data/proto/shop/cart.proto": cart })
  expect(missing).toEqual(
    Result.fail(
      "there is no file data/proto/shop/money.proto: data/proto/shop/cart.proto → data/proto/shop/money.proto",
    ),
  )
  const loop = 'syntax = "proto3"; import "shop/cart.proto";'
  expect(schemaOf({ "data/proto/shop/cart.proto": cart, "data/proto/shop/money.proto": loop })).toEqual(
    Result.fail("import cycle: data/proto/shop/cart.proto → data/proto/shop/money.proto → data/proto/shop/cart.proto"),
  )
})

test("набор описаний даёт те же типы, что исходник", () => {
  const source =
    'syntax = "proto3"; package t; import "google/protobuf/struct.proto"; message M { optional int32 a_b = 1; map<int32, M> m = 2; repeated sint64 s = 3; google.protobuf.Struct o = 4; }'
  const { root } = Result.getOrThrow(schemaOf({ "data/m.proto": source }))
  const set = protobufDescriptor.FileDescriptorSet.encode(root.toDescriptor("proto3")).finish()
  const read = readProtoSchema("data/m.binpb", () => set)
  expect(protobufTypes(Result.getOrThrow(read).root, ["t.M"])).toEqual(Result.succeed(types(source)))
  expect(readProtoSchema("data/m.binpb", () => new TextEncoder().encode("text"))).toMatchObject({ _tag: "Failure" })
})

// Случаи границ — те же, по которым тестируется кодек движка: `frame` дал `protoc --encode`, нет его — отказ.
const RANGES: ReadonlyArray<readonly [type: ProtobufField["type"], from: string, to: string]> = [
  ["int32", "-2147483648", "2147483647"],
  ["sint32", "-2147483648", "2147483647"],
  ["sfixed32", "-2147483648", "2147483647"],
  ["enum", "-2147483648", "2147483647"],
  ["uint32", "0", "4294967295"],
  ["fixed32", "0", "4294967295"],
  ["int64", "-9223372036854775808", "9223372036854775807"],
  ["sint64", "-9223372036854775808", "9223372036854775807"],
  ["sfixed64", "-9223372036854775808", "9223372036854775807"],
  ["uint64", "0", "18446744073709551615"],
  ["fixed64", "0", "18446744073709551615"],
]
test("границы числовых полей: крайние проходят, следующие за ними — отказ", () => {
  for (const [type, from, to] of RANGES) {
    const field = { name: "qty", number: 1, type }
    for (const value of [from, to]) expect(rangeIssue(field, value)).toBeUndefined()
    for (const value of [BigInt(from) - 1n, BigInt(to) + 1n])
      expect(rangeIssue(field, String(value))).toBe(`field qty takes ${type}, ${value} is out of range`)
  }
  const float = { name: "f", number: 1, type: "float" as const }
  expect(rangeIssue(float, 1e300)).toBe("field f takes float, 1e+300 is out of range")
  expect(rangeIssue(float, 3.4e38)).toBeUndefined()
  expect(rangeIssue({ ...float, type: "double" }, 1e300)).toBeUndefined()
})
