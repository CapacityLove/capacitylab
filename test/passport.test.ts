// Паспорт прогона (0.19) и пустая часть (0.3) на границе API.
import { describe, expect, it } from "vitest"
import { call, fakeLauncher, issueKey, OPERATOR, spec, startRun } from "./helpers"

const client = (command: string) => ({
  cli_version: "3.4.0",
  command,
  settings: [{ name: "rps", value: "20", source: "flag" }],
  ci: { provider: "github", url: "https://github.com/acme/shop/actions/runs/1", commit: "4be1c02", branch: "main" },
})

describe("паспорт прогона", () => {
  it("владелец видит команду и сборку, оператор — нет; повтор с другим паспортом — тот же прогон", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const started = await startRun(fake, key, "passport-1", { ...spec(), client: client("run --rps 20") })
    expect(started.status).toBe(202)
    const run = started.body as { id: string; client: unknown }
    expect(run.client).toEqual(client("run --rps 20"))
    const again = await startRun(fake, key, "passport-1", { ...spec(), client: client("run --rps 20 --detach") })
    expect((again.body as { id: string }).id).toBe(run.id)
    const operator = await call(fake, "GET", "/admin/runs", { token: OPERATOR })
    const text = JSON.stringify(operator.body)
    expect(text).toContain(run.id)
    expect(text).not.toContain("actions/runs/1")
  })

  it("настройка с незнакомым источником или 33-я — отказ схемы", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake)
    const many = Array.from({ length: 33 }, () => ({ name: "rps", value: "1", source: "flag" }))
    for (const settings of [many, [{ name: "rps", value: "1", source: "guess" }]]) {
      const refused = await startRun(fake, key, "passport-2", { ...spec(), client: { ...client("run"), settings } })
      expect(refused.status).toBe(400)
    }
  })
})
