import { env } from "cloudflare:workers"
import { expect, it } from "vitest"
import { call, fakeLauncher, issueKey, OPERATOR, spec, startRun, summary } from "./helpers"

// #279: запросы генератора и /admin с негодным токеном считаются по IP; годный токен счётчик не трогает.

function limitedEnv(limit: number) {
  const counted: string[] = []
  const API_LIMIT = {
    limit: async ({ key }: { key: string }) => ({ success: counted.push(key) <= limit }),
  }
  return { counted, env: { ...env, API_LIMIT } as typeof env }
}
const from = (ip: string) => ({ "cf-connecting-ip": ip })

it("негодный токен: прежний отказ, сверх предела с этого IP — 429; годные с того же IP проходят", async () => {
  const fake = fakeLauncher()
  const { key } = await issueKey(fake)
  const run = await startRun(fake, key, "rejected-tokens", spec())
  const { runId, runToken } = fake.state.started[0]!
  expect(run.status).toBe(202)

  const at = `/runs/${runId}`
  const refusals: Array<[string, string, string | undefined, number, string, unknown?]> = [
    ["GET", "/admin/keys", undefined, 401, "operator_only"],
    ["GET", "/admin/keys", "wrong", 401, "operator_only"],
    ["GET", `${at}/job`, undefined, 401, "run_token_required"],
    ["GET", `${at}/job`, "wrong", 410, "job_unavailable"],
    ["PUT", `${at}/progress`, "wrong", 409, "progress_not_expected", { elapsed_s: 1 }],
    ["PUT", `${at}/result`, "wrong", 409, "result_not_expected", summary],
    ["POST", `${at}/bucket`, "wrong", 401, "invalid_token", { type: "poll" }],
  ]
  const open = limitedEnv(refusals.length)
  const send = async ([method, path, token, , , body]: (typeof refusals)[number], ip = "203.0.113.7") => {
    const res = await call(fake, method, path, {
      ...(token === undefined ? {} : { token }),
      ...(body === undefined ? {} : { body }),
      headers: from(ip),
      env: open.env,
    })
    return [res.status, res.body.error?.code]
  }
  for (const refusal of refusals) expect(await send(refusal), refusal[1]).toEqual([refusal[3], refusal[4]])
  expect(open.counted).toEqual(refusals.map(() => "rejected:203.0.113.7"))
  for (const refusal of refusals) expect(await send(refusal), refusal[1]).toEqual([429, "rate_limited"])

  // Предел исчерпан, но машина прогона и оператор с того же адреса работают, и счётчик их не видит.
  const before = open.counted.length
  const good = { headers: from("203.0.113.7"), env: open.env }
  expect((await call(fake, "GET", `${at}/job`, { ...good, token: runToken })).status).toBe(200)
  for (let i = 1; i <= 3; i++) {
    const sent = await call(fake, "PUT", `${at}/progress`, { ...good, token: runToken, body: { elapsed_s: i } })
    expect(sent.status).toBe(200)
  }
  expect((await call(fake, "GET", "/admin/keys", { ...good, token: OPERATOR })).status).toBe(200)
  expect((await call(fake, "PUT", `${at}/result`, { ...good, token: runToken, body: summary })).status).toBe(200)
  // Опоздавшая машина закрытого прогона — отказ, но токен у неё верный: не считается.
  const late = await call(fake, "PUT", `${at}/progress`, { ...good, token: runToken, body: { elapsed_s: 9 } })
  expect([late.status, late.body.error.code]).toEqual([409, "progress_not_expected"])
  expect(open.counted).toHaveLength(before)
})
