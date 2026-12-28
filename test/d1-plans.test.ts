// Запросы cron и агента по всем ключам идут каждую минуту (опрос агента — раз в 2 с): они не должны читать всю
// историю прогонов и весь журнал. План спрашивается у D1 для того самого текста, который шлёт код.
import { env } from "cloudflare:workers"
import { expect, it } from "vitest"
import { agentPoll, agentRegionTaken, wakeAgentVms } from "../src/agent"
import { reconcileCredits } from "../src/credits-reconcile"
import { checkRuns } from "../src/run-check"
import { advancePrograms } from "../src/program"
import { reconcile, releaseMachines } from "../src/runs"
import { dbOf } from "../src/db"
import { purgeAccounts } from "../src/api/key-actions"
import { fakeLauncher } from "./helpers"

/** Планы запросов, которые `work` отправил в D1, без повторов. */
async function plansOf(work: (d1: D1Database) => Promise<unknown>): Promise<string[]> {
  const sent = new Set<string>()
  const d1 = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (text: string) => {
          sent.add(text)
          return target.prepare(text)
        }
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  await work(d1)
  const plans: string[] = []
  for (const text of sent) {
    const params = Array.from({ length: text.split("?").length - 1 }, () => 1)
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${text}`)
      .bind(...params)
      .all<{ detail: string }>()
    plans.push(...results.map((row) => row.detail))
  }
  return plans
}

const now = Date.now()
const fake = fakeLauncher()
const AGENT = { agent_id: "a", region: "mow", free: 1, running: ["r"], finished: ["f"] }
const withDb = (d1: D1Database): Env => ({ ...env, DB: d1 })

it.each<[string, (d1: D1Database) => Promise<unknown>]>([
  ["reconcile", (d1) => reconcile(withDb(d1), fake.launcher, fake.credits, now)],
  ["reconcileCredits", (d1) => reconcileCredits(d1, fake.credits, now)],
  ["releaseMachines", (d1) => releaseMachines(withDb(d1), fake.launcher, fake.credits, now)],
  ["purgeAccounts", (d1) => purgeAccounts(withDb(d1), fake.credits, now)],
  ["advancePrograms", (d1) => advancePrograms(withDb(d1), fake.credits, now)],
  ["agentPoll", (d1) => agentPoll(d1, AGENT, now, { tag: "v1", sha256: "x" })],
  ["agentRegionTaken", (d1) => agentRegionTaken(dbOf(d1), ["mow"])],
  ["wakeAgentVms", (d1) => wakeAgentVms(d1, async () => "started")],
  ["checkRuns", (d1) => checkRuns(d1, fake.credits)],
])("%s не читает таблицы целиком", async (_name, work) => {
  const plans = await plansOf(work)
  expect(plans.length).toBeGreaterThan(0)
  // `checkRuns` идёт страницами по id: SCAN … USING INDEX с LIMIT.
  expect(plans.filter((detail) => /^SCAN (runs|busy|ledger|agent_jobs)$/.test(detail))).toEqual([])
})
