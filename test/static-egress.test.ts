// Постоянные адреса до запуска (5.20): список ключа, предел на адрес выхода и суточная сверка с поддельным Fly.
import { env } from "cloudflare:workers"
import { ManagedRuntime } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { flyEgressOf, FlyLauncher } from "../src/fly"
import { checkStaticEgress, staticEgressOf } from "../src/static-egress"
import { balanceOf, call, fakeLauncher, issueKey, spec, startRun } from "./helpers"

const two = { ipv4: ["192.0.2.1", "192.0.2.2"], ipv6: ["2001:db8::1", "2001:db8::2"] }
const withIps = (ips: Record<string, unknown>, regions = "fra") =>
  ({ ...env, STATIC_EGRESS_REGIONS: regions, STATIC_EGRESS_IPS: JSON.stringify(ips) }) as unknown as typeof env

describe("адреса ключа со static_egress", () => {
  it("GET /me называет адреса и предел; ключ без static_egress списка не видит", async () => {
    const fake = fakeLauncher()
    const own = await issueKey(fake, { static_egress: true })
    const plain = await issueKey(fake, { label: "plain" })
    const mine = (await call(fake, "GET", "/me", { token: own.key })).body
    expect(mine.static_egress).toBe(true)
    expect(mine.static_egress_addresses).toEqual([
      {
        region: "fra",
        ipv4: ["203.0.113.65"],
        ipv6: ["2001:db8::65"],
        max_connections: 1000,
      },
    ])
    expect((await call(fake, "GET", "/me", { token: plain.key })).body).not.toHaveProperty("static_egress_addresses")
  })

  it("3 200 соединений при двух адресах — 422 без списания; 2 000 проходят", async () => {
    const fake = fakeLauncher()
    const { key, key_id } = await issueKey(fake, { static_egress: true, credits: 100 })
    const start = (idem: string, maxVUs: number) =>
      call(fake, "POST", "/runs", {
        token: key,
        body: spec({ maxVUs }),
        headers: { "idempotency-key": idem },
        env: withIps({ fra: two }),
      })
    const refused = await start("over", 3200)
    expect([refused.status, refused.body.error.code]).toEqual([422, "static_egress_capacity"])
    expect(refused.body.error).toMatchObject({ max_connections: 2000, connections_needed: 3200 })
    expect(refused.body.error.message).toContain("needs up to 3200 connections")
    expect(refused.body.error.message).toContain("the 2 static addresses of fra carry 2000")
    expect(await balanceOf(key_id)).toBe(100)
    expect(fake.state.started).toHaveLength(0)
    expect((await start("fits", 2000)).status).toBe(202)
  })

  it("один адрес держит 1 000: настройка по умолчанию", async () => {
    const fake = fakeLauncher()
    const { key } = await issueKey(fake, { static_egress: true, credits: 100 })
    const refused = await startRun(fake, key, "one", spec({ maxVUs: 1001 }))
    expect(refused.body.error.message).toContain("the static address of fra carries 1000")
  })

  it("предел — по семейству, где адресов меньше; регион без записанных адресов не показан", () => {
    const rows = staticEgressOf(
      withIps({ fra: { ...two, ipv6: ["2001:db8::1"] }, ams: { ipv4: two.ipv4, ipv6: [] } }, "fra,ams,iad"),
    )
    expect(rows.map(({ region, max_connections }) => [region, max_connections])).toEqual([
      ["fra", 1000],
      ["ams", 2000],
    ])
  })
})

describe("суточная сверка с Fly", () => {
  afterEach(() => vi.restoreAllMocks())
  const six = Date.UTC(2026, 11, 26, 6, 0, 20)
  const address = (ip: string, more: object = {}) => ({ ip, region: "fra", egress: true, ...more })
  /** Ответ Fly на список адресов приложения; `asked` — путь и токен запросов. */
  const check = async (ips: ReadonlyArray<object>, now = six, status = 200) => {
    const asked: string[] = []
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      asked.push(`${new URL(request.url).pathname} ${request.headers.get("authorization")}`)
      return Response.json({ ips }, { status })
    }) as typeof fetch
    const fly = {
      FLY_API_BASE: "https://fly.test",
      FLY_APP: "gen",
      FLY_IMAGE: "registry.fly.io/gen:v1",
      FLY_API_TOKEN: "t",
      FLY_STATIC_APP: "gen-static",
      FLY_STATIC_API_TOKEN: "s",
    }
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const runtime = ManagedRuntime.make(FlyLauncher.layer(fly, fetcher))
    const differs = await checkStaticEgress(withIps({ fra: two }), flyEgressOf(runtime), now)
    return { differs, asked, events: log.mock.calls.map(([line]) => JSON.parse(String(line))) }
  }

  it("совпало — тишина: запись IPv6 и входящие адреса приложения не важны", async () => {
    const same = await check([
      ...two.ipv4.map((ip) => address(ip)),
      address("2001:0db8:0:0:0:0:0:1"),
      address("2001:DB8::2"),
      address("198.51.100.9", { egress: false }),
    ])
    expect(same).toEqual({ differs: 0, asked: ["/v1/apps/gen-static/ip_assignments Bearer s"], events: [] })
  })

  it("адрес пропал и появился новый — одна запись оператору", async () => {
    const { differs, events } = await check([
      address("192.0.2.1"),
      address("192.0.2.7"),
      ...two.ipv6.map((ip) => address(ip)),
    ])
    expect(differs).toBe(2)
    expect(events).toEqual([{ event: "static_egress_differs", gone: ["fra 192.0.2.2"], unlisted: ["fra 192.0.2.7"] }])
  })

  it("в остальные минуты суток Fly не спрашивают; отказ Fly — ошибка шага, а не «адреса пропали»", async () => {
    expect((await check([], six + 60_000)).asked).toEqual([])
    await expect(check([], six, 401)).rejects.toThrow()
  })
})
