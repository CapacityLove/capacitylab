import { expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import { connect } from "../commands/flags.js"

// #568: a cloud command reads CAPACITYLAB_KEY and CAPACITYLAB_API_URL through Config, not from process.env.
const withEnv = (env: Record<string, string>) =>
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))

test("connect takes the key and the API from the Config provider", async () => {
  const out = await Effect.runPromise(
    connect({ apiUrl: undefined, apiKey: undefined, secretsFile: undefined }).pipe(
      withEnv({ CAPACITYLAB_KEY: "cl_from_config", CAPACITYLAB_API_URL: "https://api.example.test/" }),
    ),
  )
  expect(out).toEqual({ apiUrl: "https://api.example.test", apiKey: "cl_from_config" })
})

test("a blank variable reads as unset, and flags still come first", async () => {
  const out = await Effect.runPromise(
    connect({ apiUrl: "https://flag.example.test", apiKey: undefined, secretsFile: undefined }).pipe(
      withEnv({ CAPACITYLAB_KEY: "  ", CAPACITYLAB_API_URL: "https://api.example.test" }),
    ),
  )
  expect(out.apiUrl).toBe("https://flag.example.test")
  // No key: the blank variable is skipped, and a login file is only for the API it was issued by.
  expect(out.apiKey).toBeUndefined()
})
