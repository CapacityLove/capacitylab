import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result, Schema } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { initLoadFolder } from "../init.js"
import { compileExecutionSpec } from "../spec.js"
import { resolveSecrets } from "../secrets.js"
import { sessionTokenWarnings } from "../signing.js"
import {
  describeTelemetry,
  parseTelemetry,
  planReceiversOf,
  planTelemetryOf,
  telemetryFromEnv,
  telemetrySecretsOf,
} from "../telemetry.js"
import { LoadPlan, PlanTelemetry } from "../../shared/load-plan.js"
import { flawReason } from "../../shared/analysis/ending.js"
import { requirementsOf, withRunTags } from "../../shared/requirements.js"
import { adviceOf } from "../lint/index.js"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const TELEMETRY = `  telemetry:
    otlp:
      endpoint: https://otlp.example.com
      headers:
        api-key: {secret: OTLP_API_KEY}
    traces: {exportRatio: 0.05}
`

/** The starter folder with `block` added to x-capacitylab-load before its run profiles. */
function folderWith(block: string) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-otel-"))
  dirs.push(dir)
  initLoadFolder(dir, { application: "staging.example.com" })
  const path = join(dir, "scenario.arazzo.yaml")
  const text = readFileSync(path, "utf8")
  writeFileSync(path, text.replace("  runs:", `${block}  runs:`), "utf8")
  return readLoadFolder(dir)
}

const target = { target: "https://staging.example.com" }

describe("telemetry", () => {
  test("a required export carries its limit of loss", () => {
    const of = (more: object) => parseTelemetry({ otlp: { endpoint: "https://otlp.example.com" }, ...more })
    const plan = (more: object) => planTelemetryOf(Result.getOrThrow(of(more)), () => "")
    expect(plan({ required: true, maxLoss: "2m" })).toMatchObject({ required: true, maxLossSeconds: 120 })
    expect(describeTelemetry(plan({ required: true }))).toContain("required: the run stops after 30 s without it")
    for (const bad of [{ maxLoss: "30s" }, { required: true, maxLoss: "4s" }, { required: true, maxLoss: "11m" }])
      expect(Result.isFailure(of(bad))).toBe(true)
    const legal = Schema.decodeUnknownResult(PlanTelemetry)
    expect(Result.isFailure(legal({ ...plan({}), maxLossSeconds: 30 }))).toBe(true)
    expect(Result.isSuccess(legal(plan({ required: true, maxLoss: "30s" })))).toBe(true)
  })

  test("the receiver's certificates travel as secrets, and the environment names their files", () => {
    const pem = (what: string) => `-----BEGIN ${what}-----\nAAAA\n-----END ${what}-----\n`
    const tls = (more: string) => `  telemetry:
    otlp: {endpoint: "https://otel.corp:4318", tls: {ca: {secret: OTEL_CA}${more}}, allowPrivateAddress: true}
`
    const folder = Result.getOrThrow(folderWith(tls(", cert: {secret: OTEL_CERT}, key: {secret: OTEL_KEY}")))
    const { plan, secretSlots } = Result.getOrThrow(compileExecutionSpec(folder, { ...target, engine: "blood" }))
    expect(plan.telemetry?.otlp).toMatchObject({
      tls: { ca: secretSlots["OTEL_CA"], cert: secretSlots["OTEL_CERT"], key: secretSlots["OTEL_KEY"] },
      allowPrivateAddress: true,
    })
    expect(plan.requires).toContain("output.otlp-tls")
    expect(Result.isFailure(folderWith(tls(", cert: {secret: OTEL_CERT}")))).toBe(true)

    const dir = mkdtempSync(join(tmpdir(), "capacitylab-otel-tls-"))
    dirs.push(dir)
    const file = (name: string, text: string) => {
      writeFileSync(join(dir, name), text)
      return join(dir, name)
    }
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.corp:4318",
      OTEL_EXPORTER_OTLP_CERTIFICATE: file("ca.pem", pem("CERTIFICATE")),
      OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE: file("cert.pem", pem("CERTIFICATE")),
      OTEL_EXPORTER_OTLP_CLIENT_KEY: file("key.pem", pem("PRIVATE KEY")),
    }
    const { telemetry, secrets } = Result.getOrThrow(telemetryFromEnv(env))
    expect(secrets[telemetry.tls!.key!]).toBe(pem("PRIVATE KEY"))
    const { OTEL_EXPORTER_OTLP_CLIENT_KEY: _key, ...half } = env
    expect(Result.isFailure(telemetryFromEnv(half))).toBe(true)
    expect(Result.isFailure(telemetryFromEnv({ ...env, OTEL_EXPORTER_OTLP_CERTIFICATE: file("x", "x") }))).toBe(true)
  })

  test("an AWS signature: the keys travel as secrets, and a session token shorter than the run is told of", () => {
    const aws = (more = "", headers = "") => `  telemetry:
    otlp:
      endpoint: https://xray.eu-central-1.amazonaws.com
${headers}      auth: {type: aws-sigv4, region: eu-central-1, service: xray, accessKeyId: {secret: AWS_ID}, secretAccessKey: {secret: AWS_KEY}${more}}
`
    const folder = Result.getOrThrow(folderWith(aws(", sessionToken: {secret: AWS_TOKEN}")))
    const { plan, secretSlots } = Result.getOrThrow(compileExecutionSpec(folder, { ...target, engine: "blood" }))
    expect(plan.telemetry?.otlp.auth).toEqual({
      kind: "aws_sigv4",
      region: "eu-central-1",
      service: "xray",
      accessKey: secretSlots["AWS_ID"]!,
      secretKey: secretSlots["AWS_KEY"]!,
      sessionToken: secretSlots["AWS_TOKEN"]!,
    })
    expect(plan.requires).toContain("output.aws-sigv4")
    expect(plan.requiredSecretEnv).toContain(secretSlots["AWS_TOKEN"]!)
    expect(sessionTokenWarnings([plan])).toEqual([])
    const long = plan.workflows.map((flow) => ({
      ...flow,
      phases: flow.phases.map((phase) => ({ ...phase, durationSeconds: 4000 })),
    }))
    expect(sessionTokenWarnings([{ ...plan, workflows: long }])[0]).toContain("the token is not renewed")
    expect(Result.isFailure(folderWith(aws("", "      headers: {Authorization: {secret: X}}\n")))).toBe(true)
    const { telemetry } = Result.getOrThrow(
      telemetryFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.com" }, folder.telemetry),
    )
    expect(telemetry.auth).toBeUndefined()
  })

  test("a list of named receivers: the first is `telemetry`, the rest `telemetryMore`", () => {
    const one = (name: string, more: object = {}, otlp: object = {}) => ({
      name,
      otlp: { endpoint: `https://${name}.example.com`, ...otlp },
      ...more,
    })
    const spec = Result.getOrThrow(
      parseTelemetry([
        one("prom", { traces: { enabled: false } }, { headers: { "api-key": { secret: "A" } } }),
        one(
          "tempo",
          { metrics: { enabled: false } },
          { headers: { token: { secret: "B" } }, tls: { ca: { secret: "C" } } },
        ),
      ]),
    )
    expect(telemetrySecretsOf(spec)).toEqual(["A", "B", "C"])
    const { telemetry, telemetryMore } = planReceiversOf(spec, (secret) => secret)
    expect([telemetry.name, telemetryMore!.map(({ name }) => name)]).toEqual(["prom", ["tempo"]])
    expect(describeTelemetry(telemetry, telemetryMore)).toContain("2 receivers take 2 times the memory and CPU")

    const refused = (list: unknown) => {
      const read = parseTelemetry(list)
      return Result.isFailure(read) ? read.failure : "accepted"
    }
    const heads = (name: string) =>
      one(name, {}, { headers: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`h${i}`, { secret: "S" }])) })
    expect(refused(["a", "b", "c", "d"].map((name) => one(name)))).toContain("1 to 3 receivers, got 4")
    expect(refused([one("a"), one("a")])).toContain("one name")
    expect(refused([one("a"), { otlp: { endpoint: "https://b.example.com" } }])).toContain("needs a name")
    expect(refused([one("a"), one("b", { traces: { propagateSampled: 0.5 } })])).toContain("propagateSampled")
    expect(refused([one("a"), one("b", {}, { endpoint: "https://a.example.com" })])).toContain("same signals")
    expect(refused([heads("a"), heads("b")])).toContain("more than 16 headers")

    // --otel replaces the first one only.
    const env = Result.getOrThrow(telemetryFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://new.example.com" }, spec))
    expect([env.telemetry.endpoint, env.telemetry.name, env.telemetry.more![0]!.endpoint]).toEqual([
      "https://new.example.com",
      "prom",
      "https://tempo.example.com",
    ])
  })

  test("events of the run: the log of the receiver, nowhere, or Grafana", () => {
    const of = (events: unknown) => parseTelemetry({ otlp: { endpoint: "https://otlp.example.com" }, events })
    const plan = (events: unknown) => planTelemetryOf(Result.getOrThrow(of(events)), (secret) => `slot of ${secret}`)
    expect([plan("otlp").events, plan("off").events, plan(false).events]).toEqual(["otlp", "off", "off"])
    const grafana = { url: "https://grafana.corp/g", token: { secret: "GRAFANA_TOKEN" } }
    expect(plan({ grafana }).events).toEqual({ grafana: { url: grafana.url, token: "slot of GRAFANA_TOKEN" } })
    expect(telemetrySecretsOf(Result.getOrThrow(of({ grafana })))).toEqual(["GRAFANA_TOKEN"])
    for (const bad of [
      "maybe",
      true,
      { grafana: { ...grafana, url: "http://grafana.corp" } },
      { grafana: { url: grafana.url } },
    ])
      expect(Result.isFailure(of(bad))).toBe(true)
  })

  test("limits of slow traces reach the plan in milliseconds", () => {
    const of = (slowerThan: unknown, more = {}) =>
      parseTelemetry({ otlp: { endpoint: "https://otlp.example.com" }, traces: { slowerThan, ...more } })
    const plan = planTelemetryOf(Result.getOrThrow(of({ total: "2s", connect: "200ms" })), String)
    expect(plan.traces).toEqual({
      exportRatio: 0.01,
      propagateSampled: 1,
      slowerThanMs: { total: 2000, connect: 200 },
    })
    expect(describeTelemetry(plan)).toContain("plus iterations that failed or passed total 2000 ms, connect 200 ms")
    for (const bad of [{}, { total: "0ms" }, { total: "601s" }, { total: "2" }, { total: 2 }, { blocked: "1s" }])
      expect(Result.isFailure(of(bad))).toBe(true)
    expect(Result.isFailure(of({ total: "2s" }, { enabled: false }))).toBe(true)
  })

  test("a run without its required receiver has no result, not a broken generator", () => {
    const abort = (reason: string) =>
      flawReason({ generator_abort: { exit_code: 1, reason } } as unknown as Parameters<typeof flawReason>[0])
    expect(abort("export_unavailable: OTLP receiver x: metrics refused (HTTP 401)")).toBe("no_result")
    expect(abort("export_lost: metrics: no successful export for 30 s: x")).toBe("no_result")
    expect(abort("max_seconds reached")).toBe("generator_failed")
  })

  test("parses x-capacitylab-load.telemetry with the default shares", () => {
    const parsed = Result.getOrThrow(
      parseTelemetry({
        otlp: { endpoint: "https://otlp.example.com", headers: { "api-key": { secret: "OTLP_KEY" } } },
      }),
    )
    expect(parsed).toEqual({
      endpoint: "https://otlp.example.com",
      headers: [{ name: "api-key", secret: "OTLP_KEY" }],
      exportRatio: 0.01,
      propagateSampled: 1,
    })
    for (const bad of [
      { otlp: { endpoint: "http://otlp.example.com" } },
      { otlp: { endpoint: "https://user:pw@otlp.example.com" } },
      { otlp: { endpoint: "https://otlp.example.com/?" } },
      { otlp: { endpoint: "https://otlp.example.com/#" } },
      { otlp: { endpoint: "https://otlp.example.com/?k=v" } },
      { otlp: { endpoint: "https://otlp.example.com", headers: { "api-key": "plain-text-value" } } },
      { otlp: { endpoint: "https://otlp.example.com" }, traces: { exportRatio: 2 } },
      { otlp: { endpoint: "https://otlp.example.com", extra: true } },
    ]) {
      expect(Result.isFailure(parseTelemetry(bad))).toBe(true)
    }
  })

  test("compiles the document's telemetry into the plan: headers name secret slots, values travel as secrets", () => {
    const folder = folderWith(TELEMETRY)
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const { plan, secretSlots } = Result.getOrThrow(compileExecutionSpec(folder.success, target))
    const slot = secretSlots["OTLP_API_KEY"]!
    expect(plan.telemetry).toEqual({
      otlp: { endpoint: "https://otlp.example.com", headers: [{ name: "api-key", env: slot }] },
      traces: { exportRatio: 0.05, propagateSampled: 1 },
    })
    expect(plan.requiredSecretEnv).toContain(slot)
    expect(JSON.stringify(plan)).not.toContain("secret-value")
    expect(Result.isSuccess(Schema.decodeUnknownResult(LoadPlan)(plan))).toBe(true)
    expect(Result.getOrThrow(resolveSecrets(secretSlots, undefined, { OTLP_API_KEY: "secret-value" }))).toEqual({
      [slot]: "secret-value",
    })
    expect(Result.isFailure(resolveSecrets(secretSlots, undefined, {}))).toBe(true)
    expect(describeTelemetry(plan.telemetry!)).toContain("OTLP to otlp.example.com, request spans 5%")
  })

  test("telemetry says how a run is made: the scenario digest does not change", () => {
    const plain = folderWith("")
    const withTelemetry = folderWith(TELEMETRY)
    if (Result.isFailure(plain) || Result.isFailure(withTelemetry)) throw new Error("folder")
    expect(withTelemetry.success.digest).toBe(plain.success.digest)
    expect(Result.getOrThrow(compileExecutionSpec(plain.success, target)).plan.telemetry).toBeUndefined()
  })

  test("check refuses a bad telemetry block with its pointer", () => {
    const folder = folderWith("  telemetry:\n    otlp: {endpoint: http://otlp.example.com}\n")
    expect(Result.isFailure(folder)).toBe(true)
    if (Result.isFailure(folder))
      expect(formatLoadFolderRefusal(folder.failure)).toContain(
        "x-capacitylab-load/telemetry: the OTLP endpoint must use https://",
      )
  })

  test("--otel takes the standard variables; header values become secrets and replace the document's", () => {
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.com/otlp",
      OTEL_EXPORTER_OTLP_HEADERS: "api-key=a%2Cb, x-team = core",
    }
    const { telemetry, secrets } = Result.getOrThrow(telemetryFromEnv(env))
    expect(telemetry).toEqual({
      endpoint: "https://otlp.example.com/otlp",
      headers: [
        { name: "api-key", secret: "OTEL_EXPORTER_OTLP_HEADER_0" },
        { name: "x-team", secret: "OTEL_EXPORTER_OTLP_HEADER_1" },
      ],
      exportRatio: 0.01,
      propagateSampled: 1,
    })
    expect(secrets).toEqual({ OTEL_EXPORTER_OTLP_HEADER_0: "a,b", OTEL_EXPORTER_OTLP_HEADER_1: "core" })

    const folder = folderWith(TELEMETRY)
    if (Result.isFailure(folder)) throw new Error("folder")
    // The document's shares stay; its endpoint, headers and their secret do not.
    const fromEnv = Result.getOrThrow(telemetryFromEnv(env, folder.success.telemetry))
    expect(fromEnv.telemetry.exportRatio).toBe(0.05)
    const { plan, secretSlots } = Result.getOrThrow(
      compileExecutionSpec(folder.success, { ...target, telemetry: fromEnv.telemetry }),
    )
    expect(secretSlots["OTLP_API_KEY"]).toBeUndefined()
    expect(plan.telemetry?.otlp.headers.map((header) => header.name)).toEqual(["api-key", "x-team"])
    const slots = Result.getOrThrow(resolveSecrets(secretSlots, undefined, { ...fromEnv.secrets }))
    expect(Object.values(slots).sort()).toEqual(["a,b", "core"])

    expect(Result.isFailure(telemetryFromEnv({}))).toBe(true)
    expect(Result.isFailure(telemetryFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.example.com" }))).toBe(true)
    const bad = telemetryFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.com",
      OTEL_EXPORTER_OTLP_HEADERS: "no-equals-sign-secret",
    })
    expect(Result.isFailure(bad)).toBe(true)
    if (Result.isFailure(bad)) expect(bad.failure).not.toContain("no-equals-sign-secret")
  })

  const otlp = { endpoint: "https://otlp.example.com" }

  test("temporality, interval, attributes and the selection reach the plan with their capabilities", () => {
    const folder = folderWith(`  telemetry:
    otlp: {endpoint: https://otlp.example.com, temporality: cumulative, interval: 15s}
    serviceName: shop-load
    attributes: {team: checkout}
    metricPrefix: shop.
    partAttribute: true
    metrics: {include: [http.client.request.duration], exclude: ["*.intended_duration"], detail: totals}
    traces: {enabled: false}
`)
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const { plan } = Result.getOrThrow(compileExecutionSpec(folder.success, target))
    expect(plan.telemetry).toEqual({
      otlp: { ...otlp, headers: [], temporality: "cumulative", intervalSeconds: 15 },
      traces: { exportRatio: 0.01, propagateSampled: 1, enabled: false },
      serviceName: "shop-load",
      attributes: { team: "checkout" },
      metricPrefix: "shop.",
      partAttribute: true,
      metrics: { include: ["http.client.request.duration"], exclude: ["*.intended_duration"], detail: "totals" },
    })
    expect(requirementsOf(plan).has("distributed.part-identity")).toBe(true)
    expect([...requirementsOf(plan).keys()].filter((id) => id.startsWith("output."))).toEqual([
      "output.otlp-attributes",
      "output.otlp-cumulative",
      "output.otlp-filter",
      "output.otlp-interval",
    ])
    expect(Result.isSuccess(Schema.decodeUnknownResult(LoadPlan)(plan))).toBe(true)
    const tagged = withRunTags(plan, ["branch=main", "branch=main"], ["output.otlp-attributes"])
    expect(tagged.telemetry?.tags).toEqual(["branch=main"])
    expect(withRunTags(plan, ["branch=main"], [])).toBe(plan)
  })

  test("refusals name the field", () => {
    const why = (raw: unknown) => {
      const parsed = parseTelemetry(raw)
      return Result.isFailure(parsed) ? parsed.failure : "accepted"
    }
    expect(why({ otlp: { ...otlp, interval: "90s" } })).toContain("telemetry.otlp.interval")
    expect(why({ otlp: { ...otlp, interval: 15 } })).toContain("no unit")
    expect(why({ otlp: { ...otlp, interval: "0s" } })).toContain("telemetry.otlp.interval")
    expect(why({ otlp, metrics: { excluded: ["x"] } })).toContain("telemetry.metrics.excluded")
    expect(why({ otlp, metrics: { exclude: ["a*b"] } })).toContain("only at its start or its end")
    expect(why({ otlp, attributes: { "service.name": "x" } })).toContain("serviceName")
    expect(why({ otlp, attributes: { "capacitylab.x": "x" } })).toContain("telemetry.attributes.capacitylab.x")
    expect(why({ otlp, metrics: { enabled: false }, traces: { enabled: false } })).toContain("both off")
  })

  test("the OTel variables of the metrics are stronger than the document, attributes join by name", () => {
    const document = Result.getOrThrow(
      parseTelemetry({ otlp: { ...otlp, interval: "30s" }, serviceName: "doc", attributes: { team: "a", area: "b" } }),
    )
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: otlp.endpoint,
      OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "Cumulative",
      OTEL_METRIC_EXPORT_INTERVAL: "14001",
      OTEL_RESOURCE_ATTRIBUTES: "team=c%20d,service.name=from-attributes",
    }
    expect(Result.getOrThrow(telemetryFromEnv(env, document)).telemetry).toMatchObject({
      temporality: "cumulative",
      intervalSeconds: 15,
      serviceName: "from-attributes",
      attributes: { team: "c d", area: "b" },
    })
    const lowmemory = telemetryFromEnv({ ...env, OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "lowmemory" })
    expect(Result.isFailure(lowmemory) && lowmemory.failure).toContain("cumulative for Prometheus")
  })

  test("check advises on a rule that fits nothing", () => {
    const folder = folderWith(`  telemetry:
    otlp: {endpoint: https://otlp.example.com}
    metrics: {exclude: ["dns.*", custom.nothing], steps: {exclude: [no-such-step]}}
`)
    if (Result.isFailure(folder)) throw new Error(formatLoadFolderRefusal(folder.failure))
    const found = adviceOf(folder.success).filter(({ code }) => code === "telemetry_rule_unused")
    expect(found.map(({ place }) => place)).toEqual(["telemetry.metrics.exclude", "telemetry.metrics.steps.exclude"])
  })
})
