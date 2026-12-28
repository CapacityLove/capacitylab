import { env } from "cloudflare:workers"
import { Result, Schema } from "effect"
import { afterEach, describe, expect, it } from "vitest"
import { admitPlan, machineQuote } from "../shared/admission"
import { LoadPlan } from "../shared/load-plan"
import { USER_OPTIONS } from "../shared/program/user-care"
import { limitHostOf, loadedHostsOf } from "../src/target-limits"
import { keyEngines, runs, targetLimits } from "../src/db"
import {
  balanceOf,
  call,
  db,
  fakeLauncher,
  mainAccessKeyId,
  OPERATOR,
  runRow,
  spec,
  wireBodyOf,
  type Fake,
} from "./helpers"

// Прогон на нескольких машинах одного региона: в настройках сервиса MAX_REQUEST_RATE
// 3000 и BLOOD_IMAGE пуст, возможность выключена.
const BLOOD = "registry.fly.io/capacitylab-gen:blood-0.4.0"
const envWith = (more: Record<string, string>) => ({ ...env, BLOOD_IMAGE: BLOOD, ...more }) as unknown as typeof env
const OFF = envWith({})
const ON = envWith({ MAX_REQUEST_RATE: "45000" })
const HOST = "shop.example.com"
const PROOF_URL = `https://${HOST}/.well-known/capacitylab-verify.txt`
const DAY = 86_400_000

type Body = { spec: Record<string, any> } & Record<string, unknown>
const STOP = {
  windowSeconds: 10,
  conditions: [{ label: "errors", bounds: [], errorRatio: 0.05 }],
}
const load = (rps: number, more: Record<string, unknown> = {}, plan: Record<string, unknown> = {}) => {
  const body = wireBodyOf(spec({ rps, maxVUs: 1000, duration_s: 30 })) as Body
  return { ...body, ...more, spec: { ...body.spec, stopConditions: STOP, ...plan } }
}

const start = (fake: Fake, key: string, body: unknown, on = ON) =>
  call(fake, "POST", "/runs", {
    token: key,
    body,
    headers: { "idempotency-key": crypto.randomUUID() },
    env: on,
  })

const bloodKey = async (fake: Fake, more: Record<string, unknown> = {}) => {
  const issued = await call(fake, "POST", "/admin/keys", {
    token: OPERATOR,
    env: ON,
    body: {
      label: "peak",
      hosts: [HOST],
      max_rps: 100_000,
      max_duration_s: 3600,
      credits: 1000,
      max_concurrent_runs: 10,
      ...more,
    },
  })
  expect(issued.status, JSON.stringify(issued.body)).toBeLessThan(300)
  const id = await mainAccessKeyId(issued.body.key_id)
  const set = await call(fake, "POST", `/admin/access-keys/${id}/engine`, {
    token: OPERATOR,
    body: { engine: "blood" },
    env: ON,
  })
  expect(set.status).toBe(200)
  // Владелец публикует строку каждого ключа в одном файле.
  fake.state.web.files.set(
    PROOF_URL,
    `${fake.state.web.files.get(PROOF_URL) ?? ""}capacitylab-verify=${issued.body.key_id}\n`,
  )
  return { id: issued.body.key_id as string, key: issued.body.key as string }
}

const agree = (fake: Fake, id: string, rate: number, days = 30) =>
  call(fake, "POST", `/admin/keys/${id}/target-limits`, {
    token: OPERATOR,
    env: ON,
    body: { host: HOST, max_request_rate: rate, expires_at: new Date(Date.now() + days * DAY).toISOString() },
  })

const planOf = (rps: number, change: (plan: any) => void = () => {}): LoadPlan => {
  const plan = structuredClone(load(rps).spec) as any
  // Обязательное поле программы, которое в запросе подставляет тестовый помощник.
  for (const { program } of plan.workflows) program.inputs ??= {}
  change(plan)
  return plan
}
const admitted = (plan: LoadPlan, options: Parameters<typeof admitPlan>[1] = { engine: "blood" }) =>
  admitPlan(Schema.decodeUnknownSync(LoadPlan)(plan), options)
const codeOf = (result: ReturnType<typeof admitPlan>) =>
  Result.isFailure(result) ? result.failure.code : (result.success.machines?.count ?? 1)

afterEach(async () => {
  await db.delete(keyEngines)
  await db.delete(targetLimits)
  await db.update(runs).set({ status: "done" })
})

describe("размер машины", () => {
  it("названный больше нужного — берётся и платится, меньше — отказ до списания, и у региона тоже", async () => {
    const fake = fakeLauncher()
    const { id, key } = await bloodKey(fake)
    const before = await balanceOf(id)
    for (const body of [
      load(1000, { machine_size: 1 }),
      load(1800, { machine_size: 1, region: undefined, regions: { fra: 50, iad: 50 } }),
    ]) {
      const small = await start(fake, key, body)
      expect([small.status, small.body.error?.code]).toEqual([422, "machine_too_small"])
      expect(small.body.error.machine_size_needed).toBe(2)
    }
    expect(fake.state.started).toHaveLength(0)
    expect(await balanceOf(id)).toBe(before)
    const large = await start(fake, key, load(20, { machine_size: 4 }))
    expect(large.status, JSON.stringify(large.body)).toBe(202)
    expect(fake.state.started[0]!.guest).toEqual({ cpu_kind: "performance", cpus: 4, memory_mb: 8192 })
    expect(large.body.price).toBe(4)
  })
})

describe("сколько машин нужно", () => {
  it("наименьшее число, которому нагрузка по силам; Go остаётся на одной", () => {
    expect([1000, 3000, 5628, 5629, 15_000, 45_000].map((rps) => codeOf(admitted(planOf(rps))))).toEqual([
      1, 1, 1, 2, 3, 8,
    ])
    expect(codeOf(admitted(planOf(3000), {}))).toBe(1)
    expect(codeOf(admitted(planOf(3001), {}))).toBe("engine_rate_over_limit")
    expect(codeOf(admitted(planOf(100), { machines: 2 }))).toBe("machines_unsupported")
  })

  it("больше восьми не бывает: отказ называет частоту, которая помещается", () => {
    const refused = admitted(planOf(60_000))
    expect(codeOf(refused)).toBe("machines_over_limit")
    const { max_rate } = (Result.isFailure(refused) ? refused.failure.details : {}) as { max_rate: number }
    expect(max_rate).toBeGreaterThan(44_990)
    expect(codeOf(admitted(planOf(max_rate)))).toBe(8)
    expect(codeOf(admitted(planOf(max_rate + 20)))).toBe("machines_over_limit")
  })

  it("предел машин — у ключа: отказ говорит, как его поднять, а выше потолка сервиса не поднимается", () => {
    // Одному workflow схема даёт не больше 100 000 в секунду: четыре вместе не помещаются и на пятидесяти машинах.
    const crowd = planOf(100_000, (plan) => {
      plan.workflows = [1, 2, 3, 4].map((n) => ({ ...plan.workflows[0], id: `w${n}` }))
    })
    const messageOf = (options: Parameters<typeof admitPlan>[1]) => {
      const result = admitted(crowd, options)
      return Result.isFailure(result) ? result.failure.message : ""
    }
    expect(codeOf(admitted(planOf(60_000), { engine: "blood", maxMachines: 50 }))).toBe(11)
    expect(messageOf({ engine: "blood" })).toContain("this key allows 8 in one run")
    expect(messageOf({ engine: "blood" })).toContain('capacitylab-load feedback "raise max_machines to N: why"')
    expect(messageOf({ engine: "blood", maxMachines: 50 })).toContain("one run takes at most 50")
    expect(messageOf({ engine: "blood", maxMachines: 50 })).not.toContain("feedback")
    // Названное число тоже не выше предела ключа.
    expect(codeOf(admitted(planOf(100), { engine: "blood", machines: 9 }))).toBe("machines_over_limit")
    expect(codeOf(admitted(planOf(100), { engine: "blood", machines: 9, maxMachines: 9 }))).toBe(9)
  })

  it("память пользователей делится между машинами, таблицы — нет: отказ называет таблицы, а не частоту", () => {
    const cached = planOf(100, (plan) => {
      Object.assign(plan.workflows[0], {
        cache: "browser",
        user: { keep: ["cache"] },
        userOptions: { ...USER_OPTIONS, pool: 1500 },
      })
    })
    const split = admitted(cached)
    expect(Result.isFailure(split) ? split.failure : split.success.machines).toMatchObject({ limitedBy: "memory" })
    const table = { bytes: 1000, unpackedBytes: 7 * 2 ** 30, sha256: "0".repeat(64), format: "csv", rows: 1 }
    // Больше, чем пускает схема: отказ памяти стоит и сам по себе.
    const plan = Schema.decodeUnknownSync(LoadPlan)(planOf(100))
    const tables = { ...plan, dataFiles: { t: { ...table, columns: ["id"] } } } as unknown as LoadPlan
    expect(codeOf(admitPlan(tables, { engine: "blood" }))).toBe("data_over_limit")
  })

  it("просят больше — цена растёт; просят меньше нужного — отказ с нужным числом", () => {
    const quoteOf = (rps: number, machines?: number) => {
      const result = admitted(planOf(rps), { engine: "blood", machines })
      return Result.isFailure(result) ? result.failure : machineQuote(result.success)
    }
    expect(quoteOf(1000)).toMatchObject({ machines: 1, cpus: 2, price: 2 })
    expect(quoteOf(1000, 4)).toMatchObject({ machines: 4, cpus: 1, price: 4, limitedBy: "asked" })
    expect(quoteOf(45_000)).toMatchObject({ machines: 8, cpus: 4, limitedBy: "requests" })
    expect(quoteOf(45_000, 4)).toMatchObject({ code: "machine_too_small", details: { machines_needed: 8 } })
  })

  it("закрытая модель, одна итерация, регионы и статический адрес — на одной машине", () => {
    const closed = (wireBodyOf(spec({ closed: { users: 10, maxRateMilli: 5000 } })) as Body).spec as unknown as LoadPlan
    const smoke = (wireBodyOf(spec({ smoke: true })) as Body).spec as unknown as LoadPlan
    const two = { engine: "blood", machines: 2 } as const
    expect(codeOf(admitted(closed, two))).toBe("machines_unsupported")
    expect(codeOf(admitted(smoke, two))).toBe("machines_unsupported")
    const first = planOf(100)
    const next = { ...first.workflows[0]!, id: "next", after: { workflow: first.workflows[0]!.id, maxWaitSeconds: 5 } }
    const chained = { ...first, workflows: [...first.workflows, next] } as LoadPlan
    expect(codeOf(admitted(chained, two))).toBe("machines_unsupported")
    expect(codeOf(admitted(planOf(100), { ...two, staticEgress: true }))).toBe("machines_unsupported")
    expect(codeOf(admitted(planOf(6000), { engine: "blood", regions: true }))).toBe("engine_rate_over_limit")
  })
})

describe("выключатель MAX_REQUEST_RATE", () => {
  it("3000: выше прогон не идёт, а малый прогон ничего нового не требует", async () => {
    const fake = fakeLauncher()
    const { key } = await bloodKey(fake)
    const over = await start(fake, key, load(3001), OFF)
    expect([over.status, over.body.error.code]).toEqual([422, "engine_rate_over_limit"])
    const it2000 = await start(fake, key, load(2000), OFF)
    expect(it2000.body.error.code).toBe("rps_over_limit")
    expect(fake.state.started).toEqual([])
    const usual = await start(fake, key, load(1000, {}, { stopConditions: undefined }), OFF)
    expect(usual.status, JSON.stringify(usual.body)).toBe(202)
    expect(usual.body.price).toBe(2)
    expect(fake.state.started).toHaveLength(1)
  })

  it("машин можно попросить и без него: четыре равные части одного региона", async () => {
    const fake = fakeLauncher()
    const { key } = await bloodKey(fake)
    const unsaid = await start(fake, key, load(1000, { machines: 4 }), OFF)
    expect([unsaid.status, unsaid.body.error.code]).toEqual([422, "consent_required"])
    expect(unsaid.body.error).toMatchObject({ machines: 4, price: 4 })
    const run = await start(fake, key, load(1000, { machines: 4, max_price_credits: 4 }), OFF)
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(run.body.price).toBe(4)
    expect(fake.state.started).toHaveLength(4)
  })
})

describe("предохранители: отказ без машины и без списания", () => {
  const refusal = async (body: unknown, prepare: (fake: Fake, id: string) => Promise<unknown> = async () => {}) => {
    const fake = fakeLauncher()
    const { id, key } = await bloodKey(fake)
    await prepare(fake, id)
    const run = await start(fake, key, body)
    expect(fake.state.started).toEqual([])
    expect(await balanceOf(id)).toBe(1000)
    return [run.status, run.body.error?.code]
  }

  it("нет предела, истечёт до конца прогона, ниже нагрузки", async () => {
    const body = load(3001, { max_price_credits: 1000 })
    expect(await refusal(body)).toEqual([422, "target_limit_exceeded"])
    expect(await refusal(load(2000, { max_price_credits: 1000 }))).toEqual([422, "target_limit_exceeded"])
    expect(await refusal(body, (fake, id) => agree(fake, id, 45_000, 1 / 24 / 60))).toEqual([
      422,
      "target_limit_exceeded",
    ])
    expect(await refusal(body, (fake, id) => agree(fake, id, 3000))).toEqual([422, "target_limit_exceeded"])
  })

  it("предел стережёт имя: другой порт — тот же хост", async () => {
    const body = load(5000, { max_price_credits: 1000 }, { targets: { api: `https://${HOST}:8443` } })
    expect(loadedHostsOf(body.spec as never)).toEqual([HOST])
    expect(loadedHostsOf({ targets: { a: `https://${HOST}`, b: `https://${HOST}:8443` } } as never)).toEqual([HOST])
    expect(limitHostOf(`${HOST}:8443`)).toBe(HOST)
  })

  it("владение не подтверждено, хотя хост в списке ключа", async () => {
    const body = load(5000, { max_price_credits: 1000 })
    expect(
      await refusal(body, async (fake, id) => {
        await agree(fake, id, 45_000)
        fake.state.web.files.delete(PROOF_URL)
      }),
    ).toEqual([403, "target_proof_required"])
  })

  it("нет остановки по ошибкам: предупреждение и errors: 100% не считаются", async () => {
    const prepare = (fake: Fake, id: string) => agree(fake, id, 45_000)
    const stop = (change: object) => ({
      stopConditions: { ...STOP, conditions: [{ ...STOP.conditions[0], ...change }] },
    })
    for (const plan of [
      { stopConditions: undefined },
      stop({ severity: "warn" }),
      stop({ errorRatio: 1 }),
      stop({ workflows: ["browse"] }),
    ])
      expect(await refusal(load(5000, { max_price_credits: 1000 }, plan), prepare)).toEqual([422, "stop_required"])
  })

  it("нет согласия на цену, цена выше согласия, машин больше восьми", async () => {
    const prepare = (fake: Fake, id: string) => agree(fake, id, 100_000)
    expect(await refusal(load(15_000), prepare)).toEqual([422, "consent_required"])
    expect(await refusal(load(15_000, { max_price_credits: 11 }), prepare)).toEqual([422, "price_over_max"])
    expect(await refusal(load(45_100, { max_price_credits: 1000 }), prepare)).toEqual([422, "machines_over_limit"])
    expect(await refusal(load(15_000, { machines: 2, max_price_credits: 1000 }), prepare)).toEqual([
      422,
      "machine_too_small",
    ])
  })

  it("ключу подняли max_machines: прогон идёт на двенадцати машинах", async () => {
    const fake = fakeLauncher()
    const { id, key } = await bloodKey(fake)
    await agree(fake, id, 100_000)
    const body = load(60_000, { machines: 12, max_price_credits: 1000 })
    const env = envWith({ MAX_REQUEST_RATE: "100000" })
    expect((await start(fake, key, body, env)).body.error?.code).toBe("machines_over_limit")
    const raised = await call(fake, "POST", `/admin/keys/${id}/limits`, {
      token: OPERATOR,
      body: { max_machines: 50 },
      env,
    })
    expect(raised.body.max_machines).toBe(50)
    const started = await start(fake, key, body, env)
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    expect(fake.state.started).toHaveLength(12)
  })

  it("machines вместе с regions — ошибка запроса", async () => {
    const { region: _region, ...body } = load(100, { machines: 2 }) as Record<string, unknown>
    expect(await refusal({ ...body, regions: { fra: 50, iad: 50 } })).toEqual([400, "invalid_request"])
  })
})

describe("прогон выше обычного потолка", () => {
  it("45 000 запросов/с: восемь машин, цена — как в предпросмотре и у check без сети", async () => {
    const fake = fakeLauncher()
    const { id, key } = await bloodKey(fake)
    expect((await agree(fake, id, 45_000)).status).toBe(200)
    const body = load(45_000)
    const preview = await call(fake, "POST", "/plans/preview", { token: key, body, env: ON })
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    expect(preview.body).toMatchObject({
      machines: 8,
      machine_cpus: 4,
      credits_per_minute: 32,
      request_rate: 45_000,
      limited_by: "requests",
      target_limits: [{ host: HOST, max_request_rate: 45_000 }],
    })
    const offline = Result.getOrThrow(admitted(planOf(45_000)))
    expect(machineQuote(offline)).toMatchObject({ machines: 8, cpus: 4, price: preview.body.price })
    const run = await start(fake, key, { ...body, max_price_credits: preview.body.price })
    expect(run.status, JSON.stringify(run.body)).toBe(202)
    expect(run.body.price).toBe(preview.body.price)
    expect(fake.state.started).toHaveLength(8)
    expect(await balanceOf(id)).toBe(1000 - preview.body.price)
    const me = await call(fake, "GET", "/me", { token: key, env: ON })
    expect(me.body.target_limits).toMatchObject([{ host: HOST, max_request_rate: 45_000 }])
  })

  it("предел хоста делят прогоны всех ключей: из двух одновременных по 25 000 проходит один", async () => {
    const fake = fakeLauncher()
    const [one, two] = [await bloodKey(fake), await bloodKey(fake)]
    await agree(fake, one.id, 45_000)
    await agree(fake, two.id, 45_000)
    const body = load(25_000, { max_price_credits: 1000, allow_overlap: true })
    const both = await Promise.all([start(fake, one.key, body), start(fake, two.key, body)])
    expect(both.map(({ status }) => status).sort()).toEqual([202, 409])
    const refused = both.find(({ status }) => status === 409)!
    expect(refused.body.error).toMatchObject({ code: "target_rate_busy", host: HOST, max_request_rate: 45_000 })
    // Тот же ключ и allow_overlap предел не обходят.
    const again = await start(fake, both[0]!.status === 202 ? one.key : two.key, body)
    expect(again.body.error.code).toBe("target_rate_busy")
  })

  it("оператор останавливает всё на хосте одной командой", async () => {
    const fake = fakeLauncher()
    const [one, two] = [await bloodKey(fake), await bloodKey(fake)]
    const ids = await Promise.all(
      [one, two].map(async ({ key }) => (await start(fake, key, load(100))).body.id as string),
    )
    const stopped = await call(fake, "POST", "/admin/hosts/stop", { token: OPERATOR, env: ON, body: { host: HOST } })
    expect(stopped.status).toBe(200)
    expect([...stopped.body.stopped_runs].sort()).toEqual([...ids].sort())
    for (const id of ids) expect((await runRow(id))!.status).toBe("stopped")
    expect(
      (await call(fake, "POST", "/admin/hosts/stop", { token: one.key, env: ON, body: { host: HOST } })).status,
    ).toBe(401)
  })

  it("срок предела — до 90 дней; предел убирается", async () => {
    const fake = fakeLauncher()
    const { id, key } = await bloodKey(fake)
    expect((await agree(fake, id, 45_000, 91)).status).toBe(400)
    expect((await agree(fake, id, 45_000, -1)).status).toBe(400)
    await agree(fake, id, 45_000)
    const removed = await call(fake, "POST", `/admin/keys/${id}/target-limits/remove`, {
      token: OPERATOR,
      env: ON,
      body: { host: HOST },
    })
    expect(removed.body).toEqual({ key_id: id, host: HOST, removed: true })
    expect((await start(fake, key, load(5000, { max_price_credits: 1000 }))).body.error.code).toBe(
      "target_limit_exceeded",
    )
  })

  it("расписание отказывает сразу, а не ночью", async () => {
    const fake = fakeLauncher()
    const { id, key } = await bloodKey(fake)
    const at = { start_at: new Date(Date.now() + 120_000).toISOString() }
    expect((await start(fake, key, load(15_000, at))).body.error.code).toBe("target_limit_exceeded")
    await agree(fake, id, 45_000)
    expect((await start(fake, key, load(15_000, at))).body.error.code).toBe("consent_required")
    const set = await start(fake, key, load(15_000, { ...at, max_price_credits: 100 }))
    expect(set.status, JSON.stringify(set.body)).toBeLessThan(300)
  })
})
