// Таблица учётных записей: строки идут рядом с секретами и стираются с заданием.
import { expect, it } from "@effect/vitest"
import { eq } from "drizzle-orm"
import { runs } from "../src/db"
import { call, db, fakeLauncher, issueKey, planOfFixture, spec, startRun } from "./helpers"

const ROWS = [
  ["ann", "canary-password-1"],
  ["bob", "canary-password-2"],
]
const body = (secret_data?: unknown) => {
  const made = spec({ requiredSecretEnv: ["CAPACITYLAB_DATA_0"] })
  return {
    ...made,
    spec: {
      ...planOfFixture(made.spec),
      secretData: { accounts: { env: "CAPACITYLAB_DATA_0", columns: ["login", "password"] } },
    },
    ...(secret_data === undefined ? {} : { secret_data }),
  }
}

it("строки доходят до машины слотом задания и нигде больше не лежат", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const run = await startRun(fake, key, "table", body({ accounts: ROWS }))
  expect(run.status, JSON.stringify(run.body)).toBe(202)
  expect(JSON.stringify(run.body)).not.toContain("canary")
  const seen = await call(fake, "GET", `/runs/${run.body.id}`, { token: key })
  expect(JSON.stringify(seen.body)).not.toContain("canary")
  const job = await call(fake, "GET", `/runs/${run.body.id}/job`, { token: fake.state.started[0]!.runToken })
  expect(JSON.parse(job.body.secrets.CAPACITYLAB_DATA_0)).toEqual(ROWS)
  expect(JSON.stringify(job.body.plan)).not.toContain("canary")
  const [row] = await db.select().from(runs).where(eq(runs.id, run.body.id))
  expect(row!.jobPayload).toBeNull()
  expect(JSON.stringify(row)).not.toContain("canary")
  await db.update(runs).set({ status: "stopped" }).where(eq(runs.id, run.body.id))
})

it("нет строк, чужая таблица и не та ширина — отказ без значений", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  for (const [index, given, why] of [
    [0, undefined, "were not passed"],
    [1, { accounts: ROWS, other: ROWS }, 'no secret table "other"'],
    [2, { accounts: [["canary-password-1"]] }, "does not have 2 values"],
  ] as const) {
    const refused = await startRun(fake, key, `bad-${index}`, body(given))
    expect(refused.status, JSON.stringify(refused.body)).toBe(400)
    expect(JSON.stringify(refused.body)).toContain(why.replaceAll('"', '\\"'))
    expect(JSON.stringify(refused.body)).not.toContain("canary")
  }
})
