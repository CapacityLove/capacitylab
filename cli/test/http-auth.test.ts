// Вход шага (`auth` в x-capacitylab-load): уровни, слоты секретов и отказы `check`.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { formatLoadFolderRefusal, readLoadFolder } from "../folder.js"
import { signingWarnings } from "../signing.js"
import { compileExecutionSpec } from "../spec.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Parts = Readonly<{
  sources?: string
  workflow?: string
  first?: string
  last?: string
  secrets?: string
  load?: string
}>
/** Источники shop и pay, workflow из шагов cart (shop) и charge (pay). */
function folder({
  sources = "{}",
  workflow = "",
  first = "",
  last = "",
  secrets = "[API_PASSWORD]",
  load = "",
}: Parts) {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-auth-"))
  dirs.push(dir)
  const step = (id: string, source: string, extra: string) =>
    `{stepId: ${id}, operationPath: "{$sourceDescriptions.${source}.url}#/paths/~1${id}/get", successCriteria: [{condition: "$statusCode == 200"}]${extra}}`
  writeFileSync(
    join(dir, "README.md"),
    `---\ncapacitylab: "load-folder/1"\napplication: "shop.example.com"\narazzo: "shop.arazzo.yaml"\nopenapi: {kind: "none"}\nsecrets: ${secrets}\n---\nx\n`,
  )
  writeFileSync(
    join(dir, "shop.arazzo.yaml"),
    `arazzo: "1.1.0"
info: {title: shop, version: "1"}
sourceDescriptions:
  - {name: shop, url: ./a.yaml, type: openapi}
  - {name: pay, url: ./b.yaml, type: openapi}
workflows:
  - workflowId: buy
    summary: buy
${workflow}
    steps:
      - ${step("cart", "shop", first)}
      - ${step("charge", "pay", last)}
x-capacitylab-load:
  schema: capacitylab.workload-arazzo/1
  model: {kind: open, nominalRate: 2}
  mix: {buy: 1}
  objective: {kind: none}
  units: {buy: {one: order, many: orders}}
  secrets: ${secrets}
  sources: ${sources}
  correlation: {loadRunIdHeader: x-capacitylab-load-run-id, profile: capacitylab_target_telemetry, traceContext: w3c}
${load}
`,
  )
  return readLoadFolder(dir)
}
const targets = { shop: "https://shop.example.com", pay: "https://pay.example.com" }
function outcome(parts: Parts) {
  const read = folder(parts)
  if (Result.isFailure(read)) return formatLoadFolderRefusal(read.failure)
  const spec = compileExecutionSpec(read.success, { targets, rps: 2, durationSeconds: 60 })
  return Result.isFailure(spec) ? String(spec.failure) : spec.success.plan
}
const planOf = (parts: Parts) => {
  const plan = outcome(parts)
  if (typeof plan === "string") throw new Error(plan)
  return plan
}
const refusal = (parts: Parts) => {
  const out = outcome(parts)
  return typeof out === "string" ? out : "accepted"
}
const basic = "{type: basic, username: loadbot, password: {secret: API_PASSWORD}}"

describe("auth.basic", () => {
  test("источник раздаёт вход своим шагам, `none` снимает, секрет едет слотом", () => {
    const plan = planOf({ sources: `{shop: {auth: ${basic}}}` })
    const steps = plan.workflows[0]!.program.steps
    expect(steps[0]!.http?.auth as unknown).toEqual({
      type: "basic",
      username: "loadbot",
      password: { secret: "CAPACITYLAB_SECRET_0" },
    })
    expect(steps[1]!.http).toBeUndefined()
    expect(plan.requires as readonly string[] | undefined).toEqual(["auth.basic"])
    expect(plan.requiredSecretEnv).toEqual(["CAPACITYLAB_SECRET_0"])
    const off = planOf({
      workflow: `    x-capacitylab-load: {auth: ${basic}}`,
      first: ", x-capacitylab-load: {auth: none}",
    })
    expect(off.workflows[0]!.program.steps.map((step) => step.http?.auth?.type as string | undefined)).toEqual([
      undefined,
      "basic",
    ])
  })

  test("структурный workflow: слот стоит и в узле", () => {
    const plan = planOf({ first: `, x-capacitylab-load: {auth: ${basic}, onError: continue}` })
    expect(JSON.stringify(plan.workflows[0]!.program.program)).toContain('"password":{"secret":"CAPACITYLAB_SECRET_0"}')
    expect(JSON.stringify(plan)).not.toContain("API_PASSWORD")
  })

  test("пароль из секретного входа", () => {
    const load = "  inputs: {buy: {pw: {kind: secret, name: API_PASSWORD}}}"
    const plan = planOf({
      load,
      workflow: "    inputs: {type: object, properties: {pw: {type: string}}}",
      first: ", x-capacitylab-load: {auth: {type: basic, username: loadbot, password: $inputs.pw}}",
    })
    expect(plan.workflows[0]!.program.inputs).toHaveProperty("pw")
  })

  test("отказы называют место и не печатают пароль", () => {
    const literal = refusal({
      secrets: "[]",
      first: ", x-capacitylab-load: {auth: {type: basic, username: a, password: hunter2x}}",
    })
    expect(literal).toContain("/workflows/0/steps/0/x-capacitylab-load/auth")
    expect(literal).toContain("{secret: NAME}")
    expect(literal).not.toContain("hunter2x")
    expect(refusal({ first: `, x-capacitylab-load: {auth: ${basic.replace("loadbot", '"a:b"')}}` })).toContain("colon")
    expect(refusal({ first: `, x-capacitylab-load: {auth: ${basic.replace("}}", "}, realm: x}")}}` })).toContain(
      "/x-capacitylab-load/auth/realm",
    )
    expect(refusal({ secrets: "[]", first: ", x-capacitylab-load: {auth: {type: kerberos}}" })).toContain(
      "steps/0/x-capacitylab-load/auth",
    )
    expect(refusal({ load: `  auth: ${basic}` })).toContain(
      "`auth` is not a setting of the document: write it on sources.<name>, a workflow, a step",
    )
    expect(refusal({ secrets: "[]", first: `, x-capacitylab-load: {auth: ${basic}}` })).toContain("API_PASSWORD")
    expect(refusal({ first: `, x-capacitylab-load: {auth: ${basic.replace("loadbot", "$inputs.nobody")}}` })).toContain(
      "$inputs.nobody",
    )
    const twice = refusal({
      load: "  inputs: {buy: {t: {kind: uuid}}}",
      workflow: "    inputs: {type: object, properties: {t: {type: string}}}",
      first: `, parameters: [{name: Authorization, in: header, value: $inputs.t}], x-capacitylab-load: {auth: ${basic}}`,
    })
    expect(twice).toContain("writes the Authorization header")
  })
})

describe("auth.jwt", () => {
  const jwt = (more: string) => `, x-capacitylab-load: {auth: {type: jwt, key: {secret: API_PASSWORD}, ${more}}}`

  test("срок переводится в миллисекунды, выражения в claims остаются", () => {
    const plan = planOf({
      load: "  inputs: {buy: {u: {kind: uuid}}}",
      workflow: "    inputs: {type: object, properties: {u: {type: string}}}",
      first: jwt("alg: ES256, kid: k1, claims: {iss: load, sub: $inputs.u}, ttl: 2m, reuse: expiry"),
    })
    expect(plan.workflows[0]!.program.steps[0]!.http?.auth as unknown).toEqual({
      type: "jwt",
      alg: "ES256",
      key: { secret: "CAPACITYLAB_SECRET_0" },
      kid: "k1",
      claims: { iss: "load", sub: "$inputs.u" },
      reuse: "expiry",
      ttlMs: 120_000,
    })
    expect(plan.requires as readonly string[] | undefined).toEqual(["auth.jwt"])
  })

  test("отказы", () => {
    for (const alg of ["none", "None", "RS512"])
      expect(refusal({ first: jwt(`alg: ${alg}`) })).toContain("steps/0/x-capacitylab-load/auth")
    expect(refusal({ first: jwt("alg: HS256, ttl: 5s") })).toContain("from 10s to 24h")
    expect(refusal({ first: jwt("alg: ES256, keyEncoding: hex") })).toContain("keyEncoding")
    expect(refusal({ first: jwt("alg: HS256, claims: {a: $inputs.nobody}") })).toContain("$inputs.nobody")
  })

  test("частая подпись RSA — предупреждение", () => {
    const plan = (more: string) => {
      const base = planOf({ first: jwt(more) })
      return [
        {
          ...base,
          workflows: base.workflows.map((w) => ({ ...w, phases: w.phases.map((p) => ({ ...p, rateMilli: 300_000 })) })),
        },
      ] as never
    }
    expect(signingWarnings(plan("alg: RS256"))[0]).toContain("300 RSA tokens a second")
    expect(signingWarnings(plan("alg: RS256, reuse: expiry"))).toEqual([])
    expect(signingWarnings(plan("alg: ES256"))).toEqual([])
  })
})

describe("auth.hash-functions", () => {
  const parts = (value: string) => ({
    load: "  inputs: {buy: {k: {kind: secret, name: API_PASSWORD}, id: {kind: uuid}}}",
    workflow: "    inputs: {type: object, properties: {k: {type: string}, id: {type: string}}}",
    first: `, parameters: [{name: sig, in: query, value: "${value}"}]`,
  })

  test("подпись секретным ключом годится в адрес, сам ключ и его хеш — нет", () => {
    const plan = planOf(parts("$fn.hex($fn.hmac('sha256', $inputs.k, $inputs.id))"))
    expect(plan.requires as readonly string[] | undefined).toEqual(["auth.hash-functions", "data.fn-encoding"])
    expect(refusal(parts("$fn.hex($fn.sha256($inputs.k))"))).toContain("never in the path or the query")
    expect(refusal(parts("$fn.default($inputs.k, $fn.hex($fn.hmac('sha256', $inputs.k, 'x')))"))).toContain("never in")
    expect(refusal(parts("$fn.hex($fn.hmac('sha3', $inputs.k, 'x'))"))).toContain("'sha256', 'sha1', 'sha512' or 'md5'")
  })

  test("ключ прямо в сценарии — предупреждение", () => {
    expect(signingWarnings([planOf(parts("$fn.hex($fn.hmac('md5', 'key', $inputs.id))"))])[0]).toContain("kind: secret")
    expect(signingWarnings([planOf(parts("$fn.hex($fn.hmac('md5', $inputs.k, $inputs.id))"))])).toEqual([])
  })
})

describe("auth.request-signing", () => {
  const sign = (more = "", message = "{$request.method}|{$sign.unix}", into = "[{header: X-Signature}]") =>
    `{algorithm: hmac-sha256, key: {secret: API_PASSWORD}, message: "${message}", encoding: hex, into: ${into}${more}}`
  const on = (value: string, more = "") => ({ first: `, x-capacitylab-load: {sign: ${value}${more}}` })

  test("источник раздаёт подпись своим шагам, `none` снимает, секрет едет слотом", () => {
    const plan = planOf({ sources: `{shop: {sign: ${sign()}}}` })
    const [cart, charge] = plan.workflows[0]!.program.steps
    expect(cart!.http?.sign as unknown).toMatchObject({
      key: { secret: "CAPACITYLAB_SECRET_0" },
      into: [{ header: "X-Signature" }],
    })
    expect(charge!.http).toBeUndefined()
    expect(plan.requires as readonly string[] | undefined).toEqual(["auth.request-signing"])
    expect(JSON.stringify(plan)).not.toContain("API_PASSWORD")
  })

  test("отказы: чужие имена, цикл, заголовок после подписи, секрет в адресе", () => {
    expect(refusal(on(sign("", "{$request.cookies}")))).toContain("does not know $request.cookies")
    expect(refusal(on(sign("", "{$fn.sha256($request.body)}")))).toContain("outside of $fn calls")
    expect(refusal(on(sign("", "{$inputs.nobody}")))).toContain("$inputs.nobody")
    expect(refusal(on(sign("", "{$sign.signature}")))).toContain("its own signature")
    expect(refusal(on(sign("", "{$request.header.x-signature}")))).toContain("after the signature")
    expect(refusal(on(sign("", "x", "[{header: Host}]")))).toContain("name another one")
    expect(refusal(on(sign("", "x", "[{body: /signature}]")))).toContain("only into a JSON body")
    expect(refusal(on(sign().replace("{secret: API_PASSWORD}", "abc")))).toContain("steps/0/x-capacitylab-load/sign")
  })
})

describe("auth.aws-sigv4", () => {
  const aws = (more = "", secret = "{secret: API_PASSWORD}") =>
    `{type: aws-sigv4, service: execute-api, region: eu-central-1, accessKeyId: AKIDEXAMPLE, secretAccessKey: ${secret}${more}}`
  const on = (value: string, more = "") => ({ first: `, x-capacitylab-load: {auth: ${value}${more}}` })

  test("срок ссылки — в секундах, ключ — слот", () => {
    const plan = planOf(on(aws(", presign: 7d")))
    expect(plan.workflows[0]!.program.steps[0]!.http?.auth as unknown).toEqual({
      type: "aws-sigv4",
      service: "execute-api",
      region: "eu-central-1",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: { secret: "CAPACITYLAB_SECRET_0" },
      presignSeconds: 604_800,
    })
    expect(plan.requires as readonly string[] | undefined).toEqual(["auth.aws-sigv4"])
  })

  test("отказы: литерал, вместе с sign, срок, тело без подписи по http", () => {
    const literal = refusal({ secrets: "[]", ...on(aws("", "hunter2x")) })
    expect(literal).toContain("AWS profiles")
    expect(literal).not.toContain("hunter2x")
    const sign = "{algorithm: hmac-sha1, key: {secret: API_PASSWORD}, message: x, encoding: hex, into: [{header: X-S}]}"
    expect(refusal(on(aws(), `, sign: ${sign}`))).toContain("keep one")
    for (const time of ["8d", "500ms", "0s"]) expect(refusal(on(aws(`, presign: ${time}`)))).toContain("1s to 7d")
    expect(refusal(on(aws(", payload: unsigned")))).toBe("accepted")
  })
})

describe("auth.digest", () => {
  test("те же поля, что у Basic; WebSocket не умеет", () => {
    const written = "{type: digest, username: admin, password: {secret: API_PASSWORD}}"
    const plan = planOf({ first: `, x-capacitylab-load: {auth: ${written}}` })
    expect(plan.requires as readonly string[] | undefined).toEqual(["auth.digest"])
    expect(
      refusal({ first: ", x-capacitylab-load: {auth: {type: digest, username: admin, password: word}}" }),
    ).toContain("a literal credential does not belong")
  })
})

describe("auth.oauth2-token", () => {
  const written = (more: string) =>
    `, x-capacitylab-load: {auth: {type: oauth2, clientId: load, tokenUrl: "https://login.example.com/token", ${more}}}`
  const client = "grant: client_credentials, clientSecret: {secret: API_PASSWORD}"
  const load = "  allowHosts: [login.example.com]"

  test("срок утверждения — в мс, секреты — слоты, потоки названы заранее", () => {
    const plan = planOf({
      load,
      first: written(
        "grant: client_credentials, clientAuth: jwt, assertion: {alg: ES256, key: {secret: API_PASSWORD}, ttl: 1m}",
      ),
    })
    expect(plan.workflows[0]?.program.steps[0]?.http?.auth).toMatchObject({
      type: "oauth2",
      assertion: { alg: "ES256", key: { secret: "CAPACITYLAB_SECRET_0" }, ttlMs: 60_000 },
    })
    expect(plan.requires as readonly string[] | undefined).toEqual(["auth.oauth2-token", "http.redirect-safety"])
    expect(signingWarnings([plan])[0]).toContain("one token per load thread")
  })

  test("чужой хост, чужие и недостающие поля, общий токен из входа итерации", () => {
    expect(refusal({ first: written(client) })).toContain("neither a target nor in `allowHosts`")
    expect(refusal({ load, first: written("grant: password, clientSecret: {secret: API_PASSWORD}") })).toContain(
      "needs `username`",
    )
    expect(refusal({ load, first: written(`${client}, username: a`) })).toContain("does not belong to grant")
    expect(refusal({ load, first: written("grant: client_credentials") })).toContain("needs `clientSecret`")
    expect(refusal({ load, first: written("grant: client_credentials, clientSecret: $inputs.k") })).toContain(
      "share: user",
    )
  })
})
