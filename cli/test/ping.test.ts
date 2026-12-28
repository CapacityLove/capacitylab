// 6.28 cli.ping: ответ журнала словами, один шаг папки и чего он не может.
import { expect, test } from "bun:test"
import { Result } from "effect"
import { parse } from "yaml"
import { importResult } from "../import/limits.js"
import { quickFolder } from "../import/quick.js"
import { askedFolder, checksOf, onlyStep, PING_PASSWORD, pingLines, pingOf, selectorOf } from "../ping.js"
import { flowPlan, request } from "./flow-folder.js"

const wire = {
  type: "request",
  iter: 1,
  step: "home",
  method: "GET",
  url: "https://shop.example.com/",
  status: 200,
  timing: { wait: 0, dns: 12.04, connect: 18, tls: 21, ttfb: 64, download: 2, total: 117.1 },
  conn: { reused: false, protocol: "h2", remote: "104.18.2.3:443", tls: "1.3", cert_until_s: 1_804_809_600 },
  received: {
    headers: [
      ["Content-Encoding", "gzip"],
      ["cf-cache-status", "HIT"],
    ],
    body: { bytes: 6100, text: "{}" },
  },
  bytes_in: 1800,
  outcome: "ok",
}
const journal = (...records: readonly object[]) => records.map((record) => JSON.stringify(record)).join("\n")

test("фазы складываются в общее время, кэш и сертификат названы", () => {
  const answered = pingOf(journal(wire))!
  const { phases } = answered.ping
  expect(Object.values(phases).reduce((sum, ms) => sum + ms, 0)).toBeCloseTo(117.1, 5)
  expect(pingLines(answered, { body: false, checked: false }).slice(0, 2)).toEqual([
    "200 · h2 · 1.8 KB (gzip, 6.1 KB) · cf-cache-status: HIT",
    "DNS 12 · TCP 18 · TLS 21 · wait 64.1 · body 2 ms · 104.18.2.3:443 · TLS 1.3, certificate until 2027-03-12",
  ])
})

test("нет ответа — причина словами, без тела и без проверок", () => {
  const error = { kind: "certificate", detail: "tls: Error.Cert { fault: CertError.UnknownIssuer, depth: 0 }" }
  const { status: _status, received: _received, ...silent } = wire
  const answered = pingOf(journal({ ...silent, outcome: "failed", error }))!
  expect(answered.ping.status).toBeUndefined()
  expect(pingLines(answered, { body: true, checked: true })[0]).toBe("no answer: certificate: unknown issuer")
  expect(pingOf("")).toBeUndefined()
})

test("проверки: до упавшей прошли, после неё не шли", () => {
  const expected = ["$statusCode == 200", "$response.body#/ok == true", "$response.body#/a == 1"]
  const at = (reason: string) => {
    const answered = pingOf(journal(wire))!
    return checksOf(expected, { ...answered, failed: true, ping: { ...answered.ping, reason } }).map(
      ({ outcome }) => outcome,
    )
  }
  expect(at("$response.body#/ok == true; got false (boolean)")).toEqual(["passed", "failed", "not_run"])
  expect(at("status — expected 200, got 500")).toEqual(["failed", "not_run", "not_run"])
  expect(checksOf(expected, pingOf(journal(wire))!).every(({ outcome }) => outcome === "passed")).toBe(true)
})

test("адрес становится папкой: локальный — можно, пароль — только имя", () => {
  const quick = { url: "http://localhost:3000/a", headers: [], expectStatus: 200, rps: 1, durationSeconds: 1 }
  expect(Result.isFailure(importResult(() => quickFolder(quick)))).toBe(true)
  const files = askedFolder(quickFolder({ ...quick, local: true }).files, {
    expect: ["$response.body#/ok == true"],
    basic: "ann",
  })
  const scenario = String(files["scenario.arazzo.yaml"])
  expect(scenario).toContain("$statusCode == 200")
  expect(scenario).toContain(PING_PASSWORD)
  expect(String(files["README.md"])).toContain(PING_PASSWORD)
  expect(selectorOf("css:article h1")).toEqual(
    Result.succeed({ context: "$response.body", selector: "article h1", type: "css" }),
  )
  expect(Result.isFailure(selectorOf("css: "))).toBe(true)
  expect(Result.isFailure(selectorOf("items"))).toBe(true)
})

test("--http1: версия источника, вход рядом с ней не теряется", () => {
  const quick = { url: "https://shop.example.com/a", headers: [], expectStatus: 200, rps: 1, durationSeconds: 1 }
  const files = quickFolder(quick).files
  const sources = (asked: Partial<Parameters<typeof askedFolder>[1]>) =>
    Object.values(
      parse(String(askedFolder(files, { expect: [], ...asked })["scenario.arazzo.yaml"]))["x-capacitylab-load"]
        .sources ?? {},
    )
  expect(sources({ http1: true })).toEqual([{ httpVersion: "1.1" }])
  expect(sources({ http1: true, basic: "ann" })).toEqual([
    { httpVersion: "1.1", auth: { type: "basic", username: "ann", password: { secret: PING_PASSWORD } } },
  ])
  expect(sources({})).toEqual([])
})

test("--step: один шаг без setup; шаг с чужими значениями не идёт один", () => {
  const plan = flowPlan({
    steps: [
      { ...request("login"), outputs: { token: "$response.body#/token" } },
      {
        ...request("orders"),
        parameters: [{ name: "Authorization", in: "header", value: "Bearer {$steps.login.outputs.token}" }],
      },
    ],
  })
  const id = plan.workflows[0]!.id
  const alone = Result.getOrThrow(onlyStep(plan, `${id}/login`))
  expect(alone.workflows.flatMap(({ program }) => program.steps.map(({ stepId }) => String(stepId)))).toEqual(["login"])
  const bound = onlyStep(plan, `${id}/orders`)
  expect(Result.isFailure(bound) && bound.failure).toContain("login.token")
  const typo = onlyStep(plan, `${id}/logn`)
  expect(Result.isFailure(typo) && typo.failure).toContain("did you mean")
})
