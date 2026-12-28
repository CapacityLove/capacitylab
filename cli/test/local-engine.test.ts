// Where a local run finds no engine it says so and names the cloud.
import { expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { localEngine } from "../local-engine.js"

test("no engine for this system: the refusal names the cloud", async () => {
  const was = { platform: process.platform, path: process.env["PATH"], bin: process.env["CAPACITYLAB_ENGINE_BIN"] }
  Object.defineProperty(process, "platform", { value: "darwin" })
  process.env["PATH"] = ""
  delete process.env["CAPACITYLAB_ENGINE_BIN"]
  try {
    const found = await Effect.runPromise(Effect.result(localEngine))
    expect(Result.isFailure(found) && found.failure.message).toContain("capacitylab-load login")
  } finally {
    Object.defineProperty(process, "platform", { value: was.platform })
    process.env["PATH"] = was.path
    if (was.bin !== undefined) process.env["CAPACITYLAB_ENGINE_BIN"] = was.bin
  }
})
