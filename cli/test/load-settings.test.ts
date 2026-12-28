// Каркас настроек `x-capacitylab-load` (cli/arazzo/load-settings.ts): уровни, ошибки с местом и путь значения в план.
import { dnsCloudRefusal } from "../../shared/program/network-settings.js"
import { proxyCloudRefusal } from "../../shared/program/proxy.js"
import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result, Schema } from "effect"
import { LOAD_SETTINGS, loadSetting, resolveLoadSettings, type LoadSetting } from "../arazzo/load-settings.js"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { familyWarnings } from "../network.js"
import { compileExecutionSpec, planRefusals } from "../spec.js"
import { mergeHosts, resolveRule } from "../../shared/program/network-settings.js"
import { REQUIREMENTS, type Requirement } from "../../shared/requirements.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const table of [LOAD_SETTINGS, REQUIREMENTS] as Record<string, unknown>[])
    for (const key of Object.keys(table)) if (key.startsWith("probe")) delete table[key]
})

const step = (id: string, source: string, extra = "") =>
  `{stepId: ${id}, operationPath: "{$sourceDescriptions.${source}.url}#/paths/~1${id}/get", successCriteria: [{condition: "$statusCode == 200"}]${extra}}`

/** Два источника, один workflow из двух шагов; `document`, `workflow` и `last` — вставки в свои блоки. */
function folder(
  parts: {
    document?: string
    workflow?: string
    last?: string
    source?: string
    files?: Record<string, string>
    secrets?: string
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-settings-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: [${parts.secrets ?? ""}]\n---\nx\n`,
  )
  for (const [name, text] of Object.entries(parts.files ?? {})) {
    mkdirSync(join(dir, "certs"), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions:
  - {name: shop, url: ./a.yaml, type: openapi${parts.source ?? ""}}
  - {name: pay, url: ./b.yaml, type: openapi}
workflows:
  - workflowId: buy
    summary: buy
${parts.workflow ?? ""}
    steps:
      - ${step("cart", "shop")}
      - ${step("charge", "pay", parts.last)}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
${parts.document ?? ""}
`,
  )
  return readLoadFolder(dir)
}
const refusal = (parts: Parameters<typeof folder>[0]) => {
  const read = folder(parts)
  return Result.isFailure(read) ? formatLoadFolderRefusal(read.failure) : "accepted"
}
const targets = { shop: "https://shop.example.com", pay: "https://pay.example.com" }
const planOf = (parts: Parameters<typeof folder>[0]) =>
  Result.getOrThrow(compileExecutionSpec(Result.getOrThrow(folder(parts)), { targets, rps: 2, durationSeconds: 60 }))
    .plan

describe("незнакомое не теряется молча", () => {
  test("ключ у шага, workflow, цели и документа — ошибка с местом", () => {
    expect(refusal({ last: ", x-capacitylab-load: {redirect: {max: 5}}" })).toContain(
      "/shop.arazzo.yaml/workflows/0/steps/1/x-capacitylab-load/redirect: Unknown setting `redirect`",
    )
    expect(refusal({ workflow: "    x-capacitylab-load: {redirect: off}" })).toContain(
      "/workflows/0/x-capacitylab-load/redirect: Unknown setting",
    )
    expect(refusal({ document: "  sources: {pay: {redirect: off}}" })).toContain(
      "/x-capacitylab-load/sources/pay/redirect: Unknown setting",
    )
    expect(refusal({ document: "  redirect: off" })).toContain("/x-capacitylab-load/redirect")
  })

  test("ключ документа не на своём месте, чужая цель, блок у sourceDescription и не объект", () => {
    expect(refusal({ last: ", x-capacitylab-load: {region: fra}" })).toContain(
      "steps/1/x-capacitylab-load/region: `region` belongs to the document's own x-capacitylab-load block",
    )
    expect(refusal({ document: "  sources: {bank: {}}" })).toContain("`bank` is no sourceDescription")
    expect(refusal({ source: ", x-capacitylab-load: {}" })).toContain("x-capacitylab-load.sources.<name>")
    expect(refusal({ workflow: "    x-capacitylab-load: off" })).toContain("Expected an object of settings")
  })

  test("пустые блоки ничего не меняют в плане", () => {
    const { loadPlanDigest: _a, ...plain } = planOf({})
    const { loadPlanDigest: _b, ...empty } = planOf({
      last: ", x-capacitylab-load: {}",
      workflow: "    x-capacitylab-load: {}",
    })
    expect(JSON.stringify(empty)).toBe(JSON.stringify(plain))
    expect(plain).not.toHaveProperty("requires")
  })
})

const size = Schema.Union([Schema.Literal("off"), Schema.Struct({ max: Schema.Int })])
const table: Readonly<Record<string, LoadSetting>> = {
  hops: loadSetting({
    levels: { document: size, source: size, workflow: size, step: size },
    plan: { step: (value) => (value === "off" ? {} : { http: { hops: value.max } }) },
  }),
  charset: loadSetting({ levels: { step: Schema.String }, plan: { step: (charset) => ({ http: { charset } }) } }),
  pool: loadSetting({
    levels: { document: size, source: size },
    plan: {
      run: (value) => ({ pool: value }),
      target: (value) => ({ pool: value }),
    },
  }),
  tls: loadSetting({ levels: { document: size, source: size }, plan: { target: (value) => ({ tls: value }) } }),
}
const resolved = (load: object, workflow: object, ...steps: object[]) =>
  resolveLoadSettings(
    {
      sourceDescriptions: [{ name: "shop" }, { name: "pay" }],
      workflows: [{ workflowId: "buy", "x-capacitylab-load": workflow, steps }],
      "x-capacitylab-load": load,
    },
    table,
  )

describe("уровни", () => {
  test("ближний уровень заменяет ключ целиком, off выключает, поля одного объекта складываются", () => {
    const load = { hops: { max: 1 }, sources: { pay: { hops: { max: 2 } } } }
    const at = (workflow: object, step: object, source: string) => resolved(load, workflow, step).step(0, 0, source)
    expect(at({}, {}, "shop")).toEqual({ http: { hops: 1 } })
    expect(at({}, {}, "pay")).toEqual({ http: { hops: 2 } })
    expect(at({ hops: { max: 3 } }, {}, "pay")).toEqual({ http: { hops: 3 } })
    const block = { "x-capacitylab-load": { hops: { max: 4 }, charset: "koi8-r" } }
    expect(at({ hops: { max: 3 } }, block, "pay")).toEqual({ http: { hops: 4, charset: "koi8-r" } })
    expect(at({}, { "x-capacitylab-load": { hops: "off" } }, "pay")).toEqual({})
  })

  test("настройка прогона — в корень, её вид у цели — только из sources; настройка цели берёт и документ", () => {
    const { plan, issues, document } = resolved(
      { pool: { max: 1 }, tls: { max: 9 }, sources: { pay: { pool: { max: 2 } } }, mix: {} },
      {},
    )
    expect(issues).toEqual([])
    expect(plan.run).toEqual({ pool: { max: 1 } })
    expect(plan.targets).toEqual({ shop: { tls: { max: 9 } }, pay: { pool: { max: 2 }, tls: { max: 9 } } })
    expect(document["x-capacitylab-load"]).toEqual({ mix: {} })
  })

  test("недопустимый уровень, неверное значение и вызов workflow — ошибка с местом", () => {
    const found = resolved(
      { hops: { max: "x" } },
      { charset: "utf-8" },
      {
        workflowId: "other",
        "x-capacitylab-load": { hops: "off" },
      },
    ).issues
    expect(found.map(({ pointer }) => pointer)).toEqual([
      "/x-capacitylab-load/hops/max",
      "/workflows/0/x-capacitylab-load/charset",
      "/workflows/0/steps/0/x-capacitylab-load/hops",
    ])
    expect(found[1]!.message).toContain("write it on a step")
    expect(found[2]!.message).toContain("calls a workflow")
  })
})

test("запись в таблицах доводит настройку от LOAD/ до плана, requires и отказа check", () => {
  // Поля плана берутся настоящие: схема плана незнакомых не пускает.
  Object.assign(LOAD_SETTINGS, {
    probeStep: loadSetting({
      levels: { source: Schema.Int },
      plan: { step: (value) => ({ timeoutMilliseconds: value }) },
    }),
    probeWorkflow: loadSetting({
      levels: { document: Schema.Literals(["shared", "per-iteration"]) },
      plan: { workflow: (connections) => ({ connections }) },
    }),
    probeRun: loadSetting({
      levels: { document: Schema.Literal(true) },
      plan: { run: () => ({ insecureSkipTLSVerify: true }) },
    }),
  })
  Object.assign(REQUIREMENTS, {
    "probe.timeout": { step: (step) => step.timeoutMilliseconds === 1234 },
    "probe.insecure": { plan: (plan) => plan.insecureSkipTLSVerify === true },
  } satisfies Record<string, Requirement>)
  const parts = { document: "  probeWorkflow: per-iteration\n  probeRun: true\n  sources: {pay: {probeStep: 1234}}" }
  const plan = planOf(parts)
  expect(plan.workflows[0]!.program.steps.map((step) => step.timeoutMilliseconds)).toEqual([undefined, 1234])
  expect(plan.workflows[0]!.connections).toBe("per-iteration")
  expect(plan.insecureSkipTLSVerify).toBe(true)
  expect(plan.requires).toEqual(["probe.insecure", "probe.timeout"])
  expect(planRefusals(Result.getOrThrow(folder(parts)))).toEqual([
    "unsupported_capability: The engine does not support what this scenario uses: probe.insecure, probe.timeout (step charge)",
  ])
})

test("connections: повтор после обрыва выключается в плане и требует движка, который это умеет", () => {
  const plan = planOf({ document: "  connections: {staleRetry: off}" })
  expect(plan.pool).toEqual({ staleRetry: "off" })
  expect(plan.requires).toEqual(["http.stale-retry"])
  const on = planOf({ document: "  connections: {staleRetry: on}" })
  expect([on.pool, on.requires]).toEqual([undefined, undefined])
  expect(refusal({ document: "  connections: off" })).toContain("/x-capacitylab-load/connections")
  expect(refusal({ last: ", x-capacitylab-load: {connections: {staleRetry: off}}" })).toContain(
    "write it on the document",
  )
})

test("dns: срок ответа и прогрев — свои возможности, с соединением на итерацию прогрев не нужен", () => {
  const plan = planOf({ document: "  dns: {ttl: 10s, warmup: {connections: 50}}" })
  expect(plan.dns).toEqual({ ttlMs: 10_000, warmup: { connections: 50 } })
  expect(plan.requires).toEqual(["robustness.dns-warmup", "tls-net.dns-cache"])
  expect(planOf({ document: "  dns: {ttl: 0}" }).dns).toEqual({ ttlMs: 0 })
  expect(planOf({ document: "  dns: {ttl: inf}" }).dns).toEqual({ ttlMs: "inf" })
  for (const dns of ["{ttl: 500ms}", "{ttl: record}", "{}", "{warmup: {connections: 2000}}"])
    expect(refusal({ document: `  dns: ${dns}` })).toContain("/x-capacitylab-load/dns")
})

test("dns.servers: адреса числом, до четырёх; срок записи — только с ними", () => {
  const plan = planOf({ document: '  dns: {ttl: record, servers: [10.0.0.53, "[fd00::53]:5353"]}' })
  expect(plan.dns).toEqual({ ttlMs: "record", servers: ["10.0.0.53", "[fd00::53]:5353"] })
  expect(plan.requires).toEqual(["tls-net.dns-cache", "tls-net.dns-servers"])
  expect(dnsCloudRefusal(plan)).toContain("only on your own machine")
  for (const servers of ["[]", "[ns.corp]", "[10.0.0.1, 10.0.0.2, 10.0.0.3, 10.0.0.4, 10.0.0.5]", '["10.0.0.1:0"]'])
    expect(refusal({ document: `  dns: {servers: ${servers}}` })).toContain("/x-capacitylab-load/dns/servers")
})

test("connections.http2: окна и потоки доходят до плана, обычное в него не пишется", () => {
  const plan = planOf({
    document: "  connections: {http2: {streamWindow: 65535, maxConcurrentStreams: 10, prior: true}}",
  })
  expect(plan.pool).toEqual({ http2: { streamWindow: 65_535, maxConcurrentStreams: 10, prior: true } })
  expect(plan.requires).toEqual(["http.h2-tuning"])
  const plain = planOf({ document: "  connections: {http2: {prior: false}}" })
  expect([plain.pool, plain.requires]).toEqual([undefined, undefined])
  for (const [http2, why] of [
    ["{streamWindow: 65534}", "65535"],
    ["{connectionWindow: 2147483648}", "2147483647"],
    ["{maxConcurrentStreams: 0}", "1..1000"],
    ["{frame: 1}", "frame"],
  ] as const)
    expect(refusal({ document: `  connections: {http2: ${http2}}` })).toContain(why)
})

test("tls: версии, шифры, группы и возобновление доходят до плана", () => {
  const plan = planOf({
    document: "  tls: {min: '1.3', ciphers: [TLS_AES_128_GCM_SHA256], groups: browser, resume: true}",
  })
  expect(plan.tls).toEqual({
    min: "1.3",
    ciphers: ["TLS_AES_128_GCM_SHA256"],
    groups: ["X25519MLKEM768", "X25519", "P-256", "P-384"],
    resume: true,
  })
  expect(plan.requires).toEqual(["tls-net.key-groups", "tls-net.session-resumption", "tls-net.tls-versions"])
  const plain = planOf({ document: "  tls: {resume: false}" })
  expect([plain.tls, plain.requires]).toEqual([undefined, undefined])
  const named = planOf({ document: "  tls: {serverName: shop.test, resume: true}" })
  expect(named.tls).toEqual({ resume: true })
  expect(Object.values(named.targetOptions ?? {})[0]).toEqual({ tls: { serverName: "shop.test" } })
  for (const [tls, why] of [
    ["{min: '1.3', max: '1.2'}", "above"],
    ["{ciphers: [TLS_AES_128_GCM_SHA256]}", "no cipher of TLS 1.2"],
    ["{max: '1.2', groups: [X25519MLKEM768]}", "only in TLS 1.3"],
    ["{groups: [X25519, X25519]}", "twice"],
    ["{groups: [X448]}", "X25519MLKEM768"],
  ] as const)
    expect(refusal({ document: `  tls: ${tls}` })).toContain(why)
  expect(refusal({ last: ", x-capacitylab-load: {tls: {resume: true}}" })).toContain("tls")
})

test("connections: режим, сброс и PROXY доходят до плана с документа и с workflow", () => {
  const plan = planOf({
    document:
      "  preview: [tls-net.proxy-protocol]\n  connections: {mode: per-request, close: reset, proxyProtocol: {version: 2, source: 203.0.113.7}}",
  })
  expect(plan.workflows[0]!.connections).toBe("per-request")
  expect(plan.workflows[0]!.sockets).toEqual({
    close: "reset",
    proxyProtocol: { version: 2, source: "203.0.113.7" },
  })
  expect(plan.requires).toEqual([
    "cli.preview-features",
    "http.connection-per-request",
    "tls-net.proxy-protocol",
    "tls-net.socket-options",
  ])
  const same = planOf({ document: "  connections: {mode: shared, close: fin}" })
  expect([same.workflows[0]!.connections, same.workflows[0]!.sockets, same.requires]).toEqual([
    undefined,
    undefined,
    undefined,
  ])
  const limited = planOf({ document: "  connections: {maxPerHost: browser}" })
  expect([limited.workflows[0]!.sockets, limited.requires]).toEqual([{ maxPerHost: 6 }, ["http.per-host-limit"]])
  expect(refusal({ document: "  connections: {maxPerHost: 257}" })).toContain("maxPerHost")
  expect(refusal({ document: "  connections: {proxyProtocol: {version: 3, source: 10.0.0.1}}" })).toContain("version")
  expect(refusal({ document: "  connections: {proxyProtocol: {version: 1, source: balancer.test}}" })).toContain(
    "`source` is an IP address or a whole input",
  )
  const read = Result.getOrThrow(
    folder({ document: "  connections: {proxyProtocol: {version: 1, source: $inputs.nobody}}" }),
  )
  expect(String(Result.merge(compileExecutionSpec(read, { targets, rps: 2, durationSeconds: 60 })))).toContain(
    "has no such input",
  )
})

test("dns: правило выбора адреса попадает в план и требует движка, который это умеет", () => {
  const plan = planOf({ document: "  dns: {select: roundRobin}" })
  expect(plan.dns).toEqual({ select: "roundRobin" })
  expect(plan.requires).toEqual(["tls-net.dns-spread"])
  expect(refusal({ document: "  dns: {select: nearest}" })).toContain("/x-capacitylab-load/dns")
})

test("hosts, tls и host: подмены адреса, имя TLS и виртуальный хост доходят до плана", () => {
  const plan = planOf({
    document: [
      "  hosts: {Shop.example.com: 203.0.113.7, '*.shop.example.com': ['203.0.113.8:8443', '[2001:db8::1]:443'], pay.example.com:443: canary.example.com}",
      "  allowHosts: [tenant.example.com]",
      "  sources: {pay: {tls: {serverName: false}}}",
    ].join("\n"),
    last: ", x-capacitylab-load: {host: tenant.example.com}",
  })
  expect(plan.hosts).toEqual([
    { match: "shop.example.com", to: [{ address: "203.0.113.7" }] },
    {
      match: "*.shop.example.com",
      to: [
        { address: "203.0.113.8", port: 8443 },
        { address: "2001:db8::1", port: 443 },
      ],
    },
    { match: "pay.example.com:443", to: [{ name: "canary.example.com" }] },
  ])
  expect(plan.targetOptions).toEqual({ pay: { tls: { serverName: false } } })
  expect(plan.workflows[0]!.program.steps.at(-1)!.http).toEqual({ host: "tenant.example.com" })
  expect(plan.requires).toEqual(["http.host-header", "http.redirect-safety", "tls-net.host-aliases", "tls-net.sni"])
  for (const hosts of ["{}", "{a.example.com: []}", "{'a.*': 1.2.3.4}", "{a.example.com: [b.example.com, 1.2.3.4]}"])
    expect(refusal({ document: `  hosts: ${hosts}` })).toMatch(/hosts/)
  expect(refusal({ document: "  tls: {serverName: 'https://a'}" })).toContain("/x-capacitylab-load/tls")
  expect(() => planOf({ last: ", x-capacitylab-load: {host: alien.example.com}" })).toThrow()
})

test("proxy: общий, у источника свой или никакого; пароль — только секретом", () => {
  const document = [
    "  proxy: {urls: ['http://p1.corp:3128', 'http://p2.corp:3128'], bypass: ['10.0.0.0/8'], auth: {username: load, password: {secret: PROXY_WORD}}}",
    "  sources: {pay: {proxy: none}, shop: {proxy: {url: {data: people.proxy}}}}",
    "  secrets: [PROXY_WORD]",
  ].join("\n")
  const plan = planOf({ document })
  expect(plan.proxies).toEqual([
    {
      id: "run",
      urls: ["http://p1.corp:3128", "http://p2.corp:3128"],
      bypass: ["10.0.0.0/8"],
      auth: { username: "load", password: { secret: "PROXY_WORD" } },
    },
    { id: "source:shop", url: { table: "people", column: "proxy" } },
  ])
  expect([plan.proxy, plan.targetOptions]).toEqual(["run", { pay: { proxy: "none" }, shop: { proxy: "source:shop" } }])
  expect(plan.requires).toEqual(["tls-net.http-proxy", "tls-net.proxy-auth", "tls-net.proxy-rotation"])
  expect(proxyCloudRefusal(plan)).toContain("only on your own machine")
  for (const [proxy, why] of [
    ["{url: 'http://u:p@h:1'}", "the login goes to `auth`"],
    ["{url: 'ftp://h:1'}", "write http://host:port"],
    ["{url: 'http://h:1', urls: ['http://h:2']}", "either `url` or `urls`"],
    ["{url: 'socks5://h:1', headers: {X-A: b}}", "SOCKS has no headers"],
    ["{url: 'http://h:1', headers: {Proxy-Authorization: b}}", "/proxy/headers/Proxy-Authorization"],
    ["{url: 'http://h:1', auth: {username: u, password: open}}", "/proxy/auth/password"],
    ["{url: 'http://h:1', bypass: ['10.0.0.0/33']}", "a network ends with /0 to /32"],
    ["{url: 'http://h:1', bypass: ['shop.corp/api']}", "a network ends with /0 to /32"],
  ])
    expect(refusal({ document: `  proxy: ${proxy}` })).toContain(why!)
  expect(() => planOf({ document: "  proxy: {url: 'https://h:1'}" })).toThrow(/TLS inside TLS/)
})

test("tls: файл корня входит в план, ключ — только секретом", () => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-certs-"))
  dirs.push(dir)
  const request = "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=corp -days 2"
  execFileSync("openssl", [...request.split(" "), "-keyout", join(dir, "k"), "-out", join(dir, "c")], {
    stdio: "ignore",
  })
  const pem = readFileSync(join(dir, "c"), "utf8")
  const key = readFileSync(join(dir, "k"), "utf8")
  const document = [
    "  tls: {ca: certs/ca.pem}",
    "  sources: {pay: {tls: {client: {cert: certs/ca.pem, key: {secret: PAY_KEY}, password: {secret: PAY_WORD}}}}}",
    "  secrets: [PAY_KEY, PAY_WORD]",
  ].join("\n")
  const secrets = "PAY_KEY, PAY_WORD"
  const plan = planOf({ document, secrets, files: { "certs/ca.pem": `subject=corp\n${pem}` } })
  expect(plan.targetOptions).toEqual({
    shop: { tls: { ca: [pem] } },
    pay: {
      tls: {
        client: {
          cert: pem,
          key: { secret: expect.stringMatching(/^CAPACITYLAB_SECRET_\d$/u) },
          password: { secret: expect.stringMatching(/^CAPACITYLAB_SECRET_\d$/u) },
        },
      },
    },
  })
  expect(plan.requires).toEqual(["tls-net.custom-ca", "tls-net.mtls"])
  const refused = (files: Record<string, string>, tls = "{ca: certs/ca.pem}") =>
    refusal({ document: `  tls: ${tls}`, files })
  expect(refused({})).toContain("/x-capacitylab-load/tls/ca: There is no file LOAD/certs/ca.pem")
  expect(refused({ "certs/ca.pem": pem + key })).toContain("holds a private key")
  expect(refused({ "certs/ca.pem": pem + key })).not.toContain(key.slice(40, 70))
  expect(refused({ "certs/ca.p12": "0" }, "{ca: certs/ca.p12}")).toContain("openssl pkcs12")
  expect(refused({ "certs/ca.pem": pem }, "{client: {cert: certs/ca.pem, key: certs/key.pem}}")).toContain(
    "{secret: NAME}",
  )
  expect(refused({}, "{caOnly: true}")).toContain("needs `ca`")
})

test("tls документа: имя сервера — каждой цели, версии — прогону", () => {
  const both = planOf({
    document: "  tls: {min: '1.3', serverName: a.example.com}\n  sources: {pay: {tls: {serverName: false}}}",
  })
  expect(both.tls).toEqual({ min: "1.3" })
  expect(both.targetOptions).toEqual({
    shop: { tls: { serverName: "a.example.com" } },
    pay: { tls: { serverName: false } },
  })
  expect(planOf({ document: "  tls: {serverName: false}" }).tls).toBeUndefined()
  expect(refusal({ document: "  sources: {pay: {tls: {min: '1.3'}}}" })).toContain("/sources/pay/tls")
})

test("--resolve: как у curl, сильнее файла", () => {
  expect(resolveRule("shop.example.com:443:203.0.113.7,203.0.113.8")).toEqual({
    match: "shop.example.com:443",
    to: [{ address: "203.0.113.7" }, { address: "203.0.113.8" }],
  })
  expect(resolveRule("a.example.com:80:[2001:db8::1]")).toEqual({
    match: "a.example.com:80",
    to: [{ address: "2001:db8::1" }],
  })
  for (const text of ["a.example.com:1.2.3.4", "a.example.com:0:1.2.3.4", "a.example.com:80:b.example.com"])
    expect(resolveRule(text)).toContain("--resolve takes")
  const rule = { match: "a.example.com:80", to: [{ address: "1.2.3.4" }] }
  const other = { match: "b.example.com", to: [{ address: "1.2.3.5" }] }
  expect(mergeHosts([rule], [{ ...rule, to: [{ address: "9.9.9.9" }] }, other])).toEqual([rule, other])
})

test("dns.family: семья адресов в плане; only6 без IPv6 на машине — предупреждение", () => {
  const plan = planOf({ document: "  dns: {family: only6}" })
  expect(plan.dns).toEqual({ family: "only6" })
  expect(plan.requires).toEqual(["tls-net.ip-family"])
  const at = (address: string) => ({
    eth0: [{ family: "IPv6" as const, address, internal: false, netmask: "", mac: "", cidr: null, scopeid: 0 }],
  })
  expect(familyWarnings(plan, at("fe80::1"))).toHaveLength(1)
  expect(familyWarnings(plan, at("2001:db8::1"))).toEqual([])
  expect(familyWarnings(planOf({ document: "  dns: {family: auto}" }), {})).toEqual([])
  expect(refusal({ document: "  dns: {family: v6}" })).toContain("/x-capacitylab-load/dns")
})
