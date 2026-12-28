// Клиент gRPC команд CLI против настоящего сервера `node:http2`; полная сверка с protoc — `oracle/proto/ready.py` движка.
import { expect, test } from "bun:test"
import { Result } from "effect"
import { metadataOf } from "../commands/grpc.js"
import { statusOf } from "../grpc-client.js"
import { descriptorSet } from "../grpc-reflection.js"

test("grpc: код берётся из трейлеров, из заголовков без тела или по статусу HTTP", () => {
  expect(statusOf({ ":status": "200" }, { "grpc-status": "16", "grpc-message": "no%20token" })).toEqual({
    code: "UNAUTHENTICATED",
    message: "no token",
  })
  expect(statusOf({ ":status": "200", "grpc-status": "12" }, {})).toEqual({ code: "UNIMPLEMENTED", message: "" })
  expect(statusOf({ ":status": "503" }, {}).code).toBe("UNAVAILABLE")
})

test("grpc: значение секрета берётся из окружения и названо скрываемым; пустого и чужого имени нет", () => {
  const got = Result.getOrThrow(
    metadataOf(["Authorization=@TOKEN", "x-tenant=7", "x-tenant=8"], undefined, { TOKEN: "Bearer abc" }),
  )
  expect(got).toEqual({
    metadata: { authorization: ["Bearer abc"], "x-tenant": ["7", "8"] },
    hidden: ["Bearer abc"],
  })
  const refused = (raw: string) => Result.isFailure(metadataOf([raw], undefined, {}))
  expect(["authorization=@TOKEN", "authorization", "grpc-timeout=1S"].filter(refused)).toHaveLength(3)
})

test("grpc: в наборе зависимость стоит раньше того, кому нужна", () => {
  const file = (text: string, needs: readonly string[] = []) => ({ bytes: new TextEncoder().encode(text), needs })
  const set = descriptorSet(
    new Map([
      ["a", file("A", ["c", "b"])],
      ["b", file("B", ["c"])],
      ["c", file("C")],
    ]),
  )
  expect([...set]).toEqual([10, 1, 67, 10, 1, 66, 10, 1, 65])
})
