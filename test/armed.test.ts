// Старт по команде (`cli.armed-start`): заявка, ожидание, `POST /runs/:id/start`, истечение срока и остановка — через API
// и настоящий координатор; машины изображает тест.
import { env } from "cloudflare:workers"
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test"
import { afterEach, expect, it, vi } from "vitest"
import { coordinatorPorts, coordinatorStub } from "../src/coordinator"
import type { Meta } from "../src/coordinator/state"
import {
  call,
  type Fake,
  fakeLauncher,
  issueKey,
  mainAccessKeyId,
  OPERATOR,
  runRow,
  spec,
  summary,
  wireBodyOf,
} from "./helpers"

const BLOOD = "registry.fly.io/capacitylab-gen:blood-0.4.0"
const ON = { ...env, BLOOD_IMAGE: BLOOD } as unknown as Env

const ports = { ...coordinatorPorts }
afterEach(() => void Object.assign(coordinatorPorts, ports))

const launch = async (fake: Fake, more: Record<string, unknown> = {}, engine = "blood") => {
  const issued = await issueKey(fake)
  const id = await mainAccessKeyId(issued.key_id)
  await call(fake, "POST", `/admin/access-keys/${id}/engine`, { token: OPERATOR, body: { engine }, env: ON })
  const { region: _r, ...body } = wireBodyOf(spec({ duration_s: 60 })) as Record<string, unknown>
  const run = await call(fake, "POST", "/runs", {
    token: issued.key,
    body: { ...body, region: "fra", armed: { max_wait_s: 120 }, ...more },
    headers: { "idempotency-key": crypto.randomUUID() },
    env: ON,
  })
  return { key: issued.key, run }
}

/** Машины забрали задание, сверили часы, ведущая сделала setup. */
const getReady = async (fake: Fake, id: string) => {
  const tokens = fake.state.started.map(({ runToken }) => runToken)
  const jobs = []
  for (const token of tokens) jobs.push((await call(fake, "GET", `/runs/${id}/job`, { token })).body)
  const bucket = async (token: string, body: unknown): Promise<any[]> => {
    const { body: answer } = await call(fake, "POST", `/runs/${id}/bucket`, { token, body })
    return Array.isArray(answer) ? answer : []
  }
  for (const token of tokens)
    for (let i = 0; i < 2; i++) await bucket(token, { type: "sync", client_send_ms: Date.now() })
  return {
    tokens,
    bucket,
    jobs,
    ready: () => bucket(tokens[0]!, { type: "setup_done", ok: true, outputs: {}, summary }),
  }
}
/** Объект держит состояние в памяти: правку хранилища он видит после перезапуска. */
const edit = async <T>(id: string, key: string, change: (value: T) => T) => {
  const stub = coordinatorStub(ON, id) as unknown as DurableObjectStub
  await evictDurableObject(stub)
  await runInDurableObject(stub, (_, state) => {
    state.storage.kv.put(key, change(state.storage.kv.get<T>(key)!))
  })
  await evictDurableObject(stub)
}
const alarm = (id: string) => runDurableObjectAlarm(coordinatorStub(ON, id) as unknown as DurableObjectStub)

it("машины готовы и ждут; команда назначает один момент, повтор отвечает им же; ожидание входит в цену", async () => {
  const fake = fakeLauncher()
  const { key, run } = await launch(fake)
  expect(run.status, JSON.stringify(run.body)).toBe(202)
  // Минута нагрузки и две ожидания.
  expect(run.body.price).toBe(3)
  const { id } = run.body
  const start = () => call(fake, "POST", `/runs/${id}/start`, { token: key })
  const early = await start()
  expect([early.status, early.body.error.code]).toEqual([409, "not_armed"])
  const { tokens, bucket, jobs, ready } = await getReady(fake, id)
  expect(jobs[0]).toMatchObject({ coordinator: true, plan: { start: { mode: "command", max_wait_s: 120 } } })
  expect(jobs[0].plan.requires).toContain("cli.armed-start")
  await ready()
  const waiting = (await call(fake, "GET", `/runs/${id}`, { token: key })).body
  expect(waiting.status).toBe("armed")
  expect(Date.parse(waiting.armed_until) - Date.now()).toBeGreaterThan(110_000)
  const before = Date.now()
  const first = await start()
  expect(first.status, JSON.stringify(first.body)).toBe(200)
  const at = Date.parse(first.body.starts_at)
  expect(at - before).toBeGreaterThanOrEqual(2_000)
  expect(at - before).toBeLessThan(3_000)
  expect((await start()).body).toEqual(first.body)
  await vi.waitFor(
    async () => {
      const commands = await bucket(tokens[0]!, { type: "poll" })
      expect(commands).toContainEqual(expect.objectContaining({ type: "start", t0_ms: at }))
    },
    { timeout: 4_000, interval: 50 },
  )
  expect(await runRow(id)).toMatchObject({ status: "running", t0Ms: at })
  expect((await start()).body).toEqual(first.body)
})

it("никто не дал команду: teardown, исход not_run с причиной armed_expired, списано только ожидание", async () => {
  const fake = fakeLauncher()
  const { key, run } = await launch(fake)
  const { id, price } = run.body
  const { tokens, bucket, ready } = await getReady(fake, id)
  await ready()
  await edit<Meta>(id, "meta", (meta) => ({ ...meta, armedAt: meta.armedAt! - 120_000 }))
  await alarm(id)
  const commands = await bucket(tokens[0]!, { type: "poll" })
  expect(commands.map(({ type }) => type)).toEqual(["run_teardown"])
  const late = await call(fake, "POST", `/runs/${id}/start`, { token: key })
  expect([late.status, late.body.error.code]).toEqual([409, "armed_expired"])
  await bucket(tokens[0]!, { type: "teardown_done", summary })
  const closed = (await call(fake, "GET", `/runs/${id}`, { token: key })).body
  expect(closed).toMatchObject({ status: "failed", error: "armed_expired", outcome: "not_run", refunded: price - 1 })
  expect((await call(fake, "GET", `/runs/${id}/verdict`, { token: key })).body).toMatchObject({
    outcome: "not_run",
    reason: "armed_expired",
    exit_code: 1,
  })
  const again = await call(fake, "POST", `/runs/${id}/start`, { token: key })
  expect([again.status, again.body.error.code]).toEqual([409, "armed_expired"])
})

it("остановка в ожидании: teardown, потом stopped без нагрузки", async () => {
  const fake = fakeLauncher()
  const { key, run } = await launch(fake, { region: undefined, regions: { fra: 1, iad: 1 } })
  expect(run.status, JSON.stringify(run.body)).toBe(202)
  const { id } = run.body
  const { tokens, bucket, ready } = await getReady(fake, id)
  await ready()
  expect((await call(fake, "POST", `/runs/${id}/stop`, { token: key })).body.status).toBe("stopping")
  expect((await bucket(tokens[0]!, { type: "poll" })).map(({ type }) => type)).toEqual(["run_teardown"])
  await bucket(tokens[0]!, { type: "teardown_done", summary })
  const closed = (await call(fake, "GET", `/runs/${id}`, { token: key })).body
  expect([closed.status, closed.error, closed.summary]).toEqual(["stopped", null, null])
})

it("машина замолчала в ожидании: прогон отменён до нагрузки и бесплатен", async () => {
  const fake = fakeLauncher()
  const { key, run } = await launch(fake, { region: undefined, regions: { fra: 1, iad: 1 } })
  const { id, price } = run.body
  const { tokens, bucket, ready } = await getReady(fake, id)
  await ready()
  await edit<any>(id, "part/1", (part) => ({ ...part, lastSeen: part.lastSeen - 11_000 }))
  await alarm(id)
  expect((await bucket(tokens[0]!, { type: "poll" })).map(({ type }) => type)).toEqual(["run_teardown"])
  await bucket(tokens[0]!, { type: "teardown_done", summary })
  const closed = (await call(fake, "GET", `/runs/${id}`, { token: key })).body
  expect(closed).toMatchObject({
    status: "failed",
    error: "generator_did_not_start: lost while waiting: iad",
    refunded: price,
  })
})

it("окно испытаний проверяет команда старта: закрыто — отказ, а прогон ждёт дальше", async () => {
  const fake = fakeLauncher()
  const { key, run } = await launch(fake)
  const { id } = run.body
  const { ready } = await getReady(fake, id)
  await ready()
  const host = new URL(run.body.target.origin).hostname
  // Минута в сутки, и не сейчас.
  const hour = (new Date().getUTCHours() + 12) % 24
  const at = (minute: number) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
  const set = await call(fake, "PUT", `/me/windows/${host}`, {
    token: key,
    body: { tz: "UTC", windows: [{ days: "mon-sun", from: at(0), to: at(30) }] },
  })
  expect(set.status, JSON.stringify(set.body)).toBe(200)
  const refused = await call(fake, "POST", `/runs/${id}/start`, { token: key })
  expect([refused.status, refused.body.error.code]).toEqual([403, "outside_test_window"])
  expect((await call(fake, "GET", `/runs/${id}`, { token: key })).body.status).toBe("armed")
  await call(fake, "DELETE", `/me/windows/${host}`, { token: key })
  expect((await call(fake, "POST", `/runs/${id}/start`, { token: key })).status).toBe(200)
})

it("отказы: движок Go не умеет ждать, прогон без armed не ждёт, срок от 30 до 600 с", async () => {
  const fake = fakeLauncher()
  const go = await launch(fake, {}, "go")
  expect([go.run.status, go.run.body.error.code]).toEqual([422, "unsupported_capability"])
  const plain = await launch(fake, { armed: undefined })
  expect(plain.run.status).toBe(202)
  const start = await call(fake, "POST", `/runs/${plain.run.body.id}/start`, { token: plain.key })
  expect([start.status, start.body.error.code]).toEqual([409, "not_armed"])
  for (const max_wait_s of [29, 601])
    expect((await launch(fakeLauncher(), { armed: { max_wait_s } })).run.status).toBe(400)
})
