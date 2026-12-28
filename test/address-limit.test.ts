import { env } from "cloudflare:workers"
import { expect, it } from "vitest"
import { call, fakeLauncher } from "./helpers"

/** Счётчики, как у Cloudflare: у каждого ключа свой. */
function counting(limits: { readonly api: number; readonly runs: number; readonly address: number }) {
  const counts = new Map<string, number>()
  const limiter = (name: string, max: number) => ({
    limit: async ({ key }: { key: string }) => {
      const count = (counts.get(`${name}:${key}`) ?? 0) + 1
      counts.set(`${name}:${key}`, count)
      return { success: count <= max }
    },
  })
  return {
    ...env,
    API_LIMIT: limiter("api", limits.api),
    RUNS_LIMIT: limiter("runs", limits.runs),
    ADDRESS_LIMIT: limiter("address", limits.address),
  } as typeof env
}

it("новый выдуманный ключ в каждом запросе не обходит предел адреса", async () => {
  const fake = fakeLauncher()
  const limited = counting({ api: 300, runs: 20, address: 3 })
  const ask = async (n: number, ip: string) =>
    (
      await call(fake, "GET", "/me", {
        token: `cl_made_up_${n}`,
        headers: { "cf-connecting-ip": ip },
        env: limited,
      })
    ).status
  const statuses: number[] = []
  for (let n = 0; n < 5; n++) statuses.push(await ask(n, "203.0.113.8"))
  expect(statuses).toEqual([401, 401, 401, 429, 429])
  expect(await ask(9, "203.0.113.9")).toBe(401)
})

it("кабинет считается по адресу: ни токен в заголовке, ни лишний слэш не дают нового счётчика", async () => {
  const fake = fakeLauncher()
  const limited = counting({ api: 300, runs: 2, address: 3000 })
  const statuses: number[] = []
  for (const [n, path] of [
    "/account/settings/topup",
    "//account/settings/topup",
    "/account/settings/topup/",
    "/account//settings/topup",
  ].entries())
    statuses.push(
      (
        await call(fake, "POST", path, {
          token: `cl_made_up_${n}`,
          headers: { "cf-connecting-ip": "203.0.113.8" },
          env: limited,
        })
      ).status,
    )
  expect(statuses.slice(0, 2)).not.toContain(429)
  expect(statuses.slice(2)).toEqual([429, 429])
})
