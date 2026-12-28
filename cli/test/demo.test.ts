// 6.25: учебный магазин говорит, хватало ли ему процессора.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { noisyDemo } from "../demo.js"

test("шумный стенд виден; молчащий и незнакомый ответ — не шум", async () => {
  const asked: string[] = []
  const said = (body: string) =>
    (async (url: string | URL | Request) => {
      asked.push(String(url))
      return new Response(body)
    }) as unknown as typeof fetch
  expect(await Effect.runPromise(noisyDemo("run 1", said('{"noisy":true,"runs":2}')))).toBe(true)
  expect(await Effect.runPromise(noisyDemo("r", said('{"noisy":false}')))).toBe(false)
  expect(await Effect.runPromise(noisyDemo("r", said("<html>")))).toBe(false)
  const down = (async () => Promise.reject(new Error("down"))) as unknown as typeof fetch
  expect(await Effect.runPromise(noisyDemo("r", down))).toBe(false)
  expect(asked[0]).toBe("https://demo.capacitylab.dev/status?run=run%201")
})
