import { expect, test } from "bun:test"
import { Effect } from "effect"
import { getCloudRun, type FetchLike } from "../cloud-runner.js"
import { CLI_VERSION, compareVersions, updateNotice } from "../version.js"

test("compareVersions orders x.y.z and ignores other forms", () => {
  expect(compareVersions("0.2.0", "0.10.0")).toBeLessThan(0)
  expect(compareVersions("1.0.0", "0.9.9")).toBeGreaterThan(0)
  expect(compareVersions("0.2.0", "0.2.0")).toBe(0)
  expect(compareVersions("dev", "0.2.0")).toBeUndefined()
})

test("every API call names this CLI's version; a newer latest in the answer asks to update", async () => {
  let sent = null as string | null
  const reply =
    (latest: string): FetchLike =>
    async (_input, init) => {
      sent = new Headers(init?.headers).get("x-capacitylab-cli")
      return Response.json(
        { id: "run-1", status: "running", price: 1, summary: null, error: null, status_url: "", report_url: "" },
        { headers: { "x-capacitylab-cli-latest": latest } },
      )
    }
  const ref = { runId: "run-1", apiUrl: "https://api.test", apiKey: "cl_key" }

  await Effect.runPromise(getCloudRun({ ...ref, fetchImpl: reply(CLI_VERSION) }))
  expect(sent).toBe(CLI_VERSION)
  expect(updateNotice()).toBeUndefined()

  await Effect.runPromise(getCloudRun({ ...ref, fetchImpl: reply("99.0.0") }))
  expect(updateNotice()).toContain(`capacitylab-load ${CLI_VERSION} -> 99.0.0`)
  expect(updateNotice()).toContain(
    "Run: curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh",
  )
})
