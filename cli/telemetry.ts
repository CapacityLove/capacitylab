/**
 * Live OTLP export of a run to the client's own receiver (https://capacitylab.dev/docs/otel.md): written with the
 * scenario as `x-capacitylab-load.telemetry`, or taken from the standard OTEL_EXPORTER_OTLP_* variables with `--otel`.
 * Header values are secrets: the plan carries only their secret slots, the values travel with the run's secrets.
 */
import { readFileSync } from "node:fs"
import { Result, Schema } from "effect"
import { accountSecretNameSchema } from "../shared/program/secrets.js"
import { httpHeaderNameSchema, isHttpHeaderName } from "../shared/program/http-header-name.js"
import { formatDomainValidationIssues } from "../shared/program/immutable-schema.js"
import {
  isOwnAttribute,
  OTLP_ATTRIBUTES_MAX,
  OTLP_HEADERS_MAX,
  OTLP_INTERVAL_MAX_S,
  OTLP_MAX_LOSS_S,
  OTLP_SLOWER_MS,
  OTLP_RECEIVERS_MAX,
  receiversRefusal,
  OtlpMetricPrefix,
  OtlpReceiverName,
  OtlpServiceName,
  OtlpTemporality,
  TELEMETRY_DEFAULTS,
  TelemetryMetrics,
  type LoadPlan,
  type PlanTelemetry,
} from "../shared/load-plan.js"
import { awsNameSchema } from "../shared/program/http-settings.js"
import { durationMs, parseUnitSeconds } from "./duration.js"

export const OTEL_DOC = "https://capacitylab.dev/docs/otel.md"

/** The export a run asks for: the endpoint, its headers by secret name, and the two trace shares. */
export type TelemetrySpec = Readonly<{
  endpoint: string
  headers: ReadonlyArray<Readonly<{ name: string; secret: string }>>
  exportRatio: number
  propagateSampled: number
  /** Names of the secrets with the PEM of the receiver's own root and of the pair shown to it. */
  tls?: Readonly<{ ca?: string; cert?: string; key?: string }>
  allowPrivateAddress?: boolean
  /** Every send is signed for AWS; the keys are names of secrets. */
  auth?: Readonly<{ region: string; service: string; accessKey: string; secretKey: string; sessionToken?: string }>
  /** Where the events of the run go; `token` is the name of a secret. */
  events?: "otlp" | "off" | Readonly<{ grafana: Readonly<{ url: string; token: string }> }>
  /** Its name in the summary, when there are several receivers. */
  name?: string
  /** The receivers after this one. */
  more?: ReadonlyArray<TelemetrySpec>
  /** An iteration with a slower request goes whole, ms. */
  slowerThanMs?: PlanTelemetry["traces"]["slowerThanMs"]
  /** `false`: no spans at all. */
  traces?: false
  temporality?: "delta" | "cumulative"
  intervalSeconds?: number
}> &
  Readonly<
    Pick<
      PlanTelemetry,
      "serviceName" | "attributes" | "metricPrefix" | "partAttribute" | "metrics" | "required" | "maxLossSeconds"
    >
  >

const share = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

const secretName = Schema.optionalKey(Schema.Struct({ secret: accountSecretNameSchema }))

const limit = Schema.optionalKey(Schema.String)

const TelemetryBlock = Schema.Struct({
  name: Schema.optionalKey(OtlpReceiverName),
  otlp: Schema.Struct({
    endpoint: Schema.String,
    headers: Schema.optionalKey(
      Schema.Record(httpHeaderNameSchema, Schema.Struct({ secret: accountSecretNameSchema })),
    ),
    temporality: Schema.optionalKey(OtlpTemporality),
    interval: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
    tls: Schema.optionalKey(Schema.Struct({ ca: secretName, cert: secretName, key: secretName })),
    allowPrivateAddress: Schema.optionalKey(Schema.Boolean),
    auth: Schema.optionalKey(
      Schema.Struct({
        type: Schema.Literal("aws-sigv4"),
        region: awsNameSchema,
        service: awsNameSchema,
        accessKeyId: Schema.Struct({ secret: accountSecretNameSchema }),
        secretAccessKey: Schema.Struct({ secret: accountSecretNameSchema }),
        sessionToken: secretName,
      }),
    ),
  }),
  traces: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      exportRatio: Schema.optionalKey(share),
      propagateSampled: Schema.optionalKey(share),
      slowerThan: Schema.optionalKey(Schema.Struct({ total: limit, ttfb: limit, connect: limit, tls: limit })),
    }),
  ),
  serviceName: Schema.optionalKey(OtlpServiceName),
  attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  metricPrefix: Schema.optionalKey(OtlpMetricPrefix),
  partAttribute: Schema.optionalKey(Schema.Boolean),
  metrics: Schema.optionalKey(TelemetryMetrics),
  required: Schema.optionalKey(Schema.Boolean),
  maxLoss: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  events: Schema.optionalKey(
    Schema.Union([
      Schema.Literals(["otlp", "off", false]),
      Schema.Struct({
        grafana: Schema.Struct({ url: Schema.String, token: Schema.Struct({ secret: accountSecretNameSchema }) }),
      }),
    ]),
  ),
})

const decodeBlock = Schema.decodeUnknownResult(TelemetryBlock, { onExcessProperty: "error" })

const HELP = `telemetry is {otlp: {endpoint: "https://otlp.example.com", headers: {api-key: {secret: OTLP_API_KEY}}}, traces: {exportRatio: 0.01, propagateSampled: 1}}: an https endpoint, at most ${OTLP_HEADERS_MAX} headers whose values are secrets, shares from 0 to 1; ${OTEL_DOC}`

/** An OTLP/HTTP base endpoint: https, a host, no credentials, query or fragment. */
export function otlpEndpointRefusal(raw: string): string | undefined {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return `the OTLP endpoint "${raw}" is not a URL`
  }
  if (url.protocol !== "https:") return `the OTLP endpoint must use https:// (got "${raw}")`
  // A bare "?" or "#" leaves url.search and url.hash empty: check the raw string.
  if (url.username || url.password || /[?#]/.test(raw))
    return "the OTLP endpoint cannot carry credentials, a query or a fragment: put credentials in headers"
  return undefined
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8")

/** Resource attributes the export takes from the user; `where` names the field or the variable. */
function attributesRefusal(attributes: Readonly<Record<string, string>>, where: string): string | undefined {
  const entries = Object.entries(attributes)
  if (entries.length > OTLP_ATTRIBUTES_MAX) return `${where} has more than ${OTLP_ATTRIBUTES_MAX} attributes`
  for (const [name, value] of entries) {
    if (name === "service.name") return `${where}.service.name: write it as serviceName`
    if (isOwnAttribute(name)) return `${where}.${name}: the export writes this attribute itself`
    if (name === "" || bytes(name) > 64) return `${where}: the name of an attribute is 1 to 64 bytes long`
    if (bytes(value) > 256) return `${where}.${name}: a value is at most 256 bytes long`
  }
  return undefined
}

function intervalOf(raw: string | number): Result.Result<number, string> {
  const seconds = parseUnitSeconds(raw)
  if (Result.isFailure(seconds)) return Result.fail(`telemetry.otlp.interval: ${seconds.failure}`)
  return seconds.success <= OTLP_INTERVAL_MAX_S
    ? seconds
    : Result.fail(`telemetry.otlp.interval is 1s to ${OTLP_INTERVAL_MAX_S}s, got ${raw}`)
}

function slowerThanOf(raw: Readonly<Record<string, string>>): Result.Result<Record<string, number>, string> {
  const { minimum, maximum } = OTLP_SLOWER_MS
  const limits = Object.entries(raw).map(([part, text]) => [part, durationMs(text)] as const)
  if (limits.length === 0)
    return Result.fail(`telemetry.traces.slowerThan needs total, ttfb, connect or tls; ${OTEL_DOC}`)
  const bad = limits.find(([, ms]) => ms === undefined || ms < minimum || ms > maximum)
  if (bad !== undefined)
    return Result.fail(
      `telemetry.traces.slowerThan.${bad[0]} is a duration of ${minimum}ms to ${maximum / 1000}s, got ${raw[bad[0]]}`,
    )
  return Result.succeed(Object.fromEntries(limits.map(([part, ms]) => [part, ms!])))
}

function maxLossOf(raw: string | number, required: boolean): Result.Result<number, string> {
  if (!required) return Result.fail(`telemetry.maxLoss needs required: true; ${OTEL_DOC}`)
  const seconds = parseUnitSeconds(raw)
  if (Result.isFailure(seconds)) return Result.fail(`telemetry.maxLoss: ${seconds.failure}`)
  const { minimum, maximum } = OTLP_MAX_LOSS_S
  return seconds.success >= minimum && seconds.success <= maximum
    ? seconds
    : Result.fail(`telemetry.maxLoss is ${minimum}s to ${maximum}s, got ${raw}`)
}

/** `x-capacitylab-load.telemetry`: one receiver, or a list of named ones. */
export function parseTelemetry(raw: unknown): Result.Result<TelemetrySpec, string> {
  if (!Array.isArray(raw)) return parseReceiver(raw)
  if (raw.length === 0 || raw.length > OTLP_RECEIVERS_MAX)
    return Result.fail(`telemetry lists 1 to ${OTLP_RECEIVERS_MAX} receivers, got ${raw.length}; ${OTEL_DOC}`)
  const parsed = Result.all(raw.map(parseReceiver))
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const [first, ...more] = parsed.success
  if (more.length === 0) return Result.succeed(first!)
  const spec = { ...first!, more }
  const { telemetry, telemetryMore } = planReceiversOf(spec, (secret) => secret)
  const refused = receiversRefusal([telemetry, ...telemetryMore!])
  return refused === undefined ? Result.succeed(spec) : Result.fail(`${refused}; ${OTEL_DOC}`)
}

function parseReceiver(raw: unknown): Result.Result<TelemetrySpec, string> {
  const decoded = decodeBlock(raw)
  if (Result.isFailure(decoded)) {
    const issue = formatDomainValidationIssues(decoded.failure.issue)[0]
    const path = ["telemetry", ...(issue?.path ?? [])].map(String).join(".")
    return Result.fail(`${issue === undefined ? "" : `${path}: ${issue.message}; `}${HELP}`)
  }
  const {
    name,
    otlp,
    traces,
    attributes,
    serviceName,
    metricPrefix,
    partAttribute,
    metrics,
    required,
    maxLoss,
    events,
  } = decoded.success
  const refused = otlpEndpointRefusal(otlp.endpoint)
  if (refused !== undefined) return Result.fail(`${refused}; ${OTEL_DOC}`)
  if (typeof events === "object") {
    const bad = otlpEndpointRefusal(events.grafana.url)
    if (bad !== undefined)
      return Result.fail(
        `telemetry.events.grafana.url: ${bad.replace("the OTLP endpoint", "the address")}; ${OTEL_DOC}`,
      )
  }
  const headers = Object.entries(otlp.headers ?? {}).map(([name, value]) => ({ name, secret: value.secret }))
  if (headers.length > OTLP_HEADERS_MAX) return Result.fail(HELP)
  if (otlp.auth !== undefined && headers.some(({ name }) => name.toLowerCase() === "authorization"))
    return Result.fail(`telemetry.otlp.auth writes the authorization header, and headers has it too; ${OTEL_DOC}`)
  const { ca, cert, key } = otlp.tls ?? {}
  if ((cert === undefined) !== (key === undefined))
    return Result.fail(`telemetry.otlp.tls: cert and key go together; ${OTEL_DOC}`)
  const tls = {
    ...(ca === undefined ? {} : { ca: ca.secret }),
    ...(cert === undefined ? {} : { cert: cert.secret }),
    ...(key === undefined ? {} : { key: key.secret }),
  }
  const attributesRefused = attributesRefusal(attributes ?? {}, "telemetry.attributes")
  if (attributesRefused !== undefined) return Result.fail(`${attributesRefused}; ${OTEL_DOC}`)
  const interval = otlp.interval === undefined ? undefined : intervalOf(otlp.interval)
  if (interval !== undefined && Result.isFailure(interval)) return Result.fail(interval.failure)
  const loss = maxLoss === undefined ? undefined : maxLossOf(maxLoss, required === true)
  if (loss !== undefined && Result.isFailure(loss)) return Result.fail(loss.failure)
  const slower = traces?.slowerThan === undefined ? undefined : slowerThanOf(traces.slowerThan)
  if (slower !== undefined && Result.isFailure(slower)) return Result.fail(slower.failure)
  if (slower !== undefined && traces?.enabled === false)
    return Result.fail(`telemetry.traces.slowerThan needs traces that are not off; ${OTEL_DOC}`)
  if (traces?.enabled === false && metrics?.enabled === false)
    return Result.fail(`telemetry.metrics and telemetry.traces are both off: drop telemetry instead; ${OTEL_DOC}`)
  return Result.succeed({
    ...(name === undefined ? {} : { name }),
    endpoint: otlp.endpoint,
    headers,
    exportRatio: traces?.exportRatio ?? TELEMETRY_DEFAULTS.exportRatio,
    propagateSampled: traces?.propagateSampled ?? TELEMETRY_DEFAULTS.propagateSampled,
    ...(slower === undefined ? {} : { slowerThanMs: slower.success }),
    ...(traces?.enabled === false ? { traces: false as const } : {}),
    ...(otlp.temporality === undefined ? {} : { temporality: otlp.temporality }),
    ...(interval === undefined ? {} : { intervalSeconds: interval.success }),
    ...(Object.keys(tls).length === 0 ? {} : { tls }),
    ...(otlp.allowPrivateAddress === undefined ? {} : { allowPrivateAddress: otlp.allowPrivateAddress }),
    ...(otlp.auth === undefined
      ? {}
      : {
          auth: {
            region: otlp.auth.region,
            service: otlp.auth.service,
            accessKey: otlp.auth.accessKeyId.secret,
            secretKey: otlp.auth.secretAccessKey.secret,
            ...(otlp.auth.sessionToken === undefined ? {} : { sessionToken: otlp.auth.sessionToken.secret }),
          },
        }),
    ...(serviceName === undefined ? {} : { serviceName }),
    ...(attributes === undefined ? {} : { attributes }),
    ...(metricPrefix === undefined ? {} : { metricPrefix }),
    ...(partAttribute === undefined ? {} : { partAttribute }),
    ...(metrics === undefined ? {} : { metrics }),
    ...(required === undefined ? {} : { required }),
    ...(loss === undefined ? {} : { maxLossSeconds: loss.success }),
    ...(events === undefined
      ? {}
      : {
          events:
            typeof events === "object"
              ? { grafana: { url: events.grafana.url, token: events.grafana.token.secret } }
              : events || "off",
        }),
  })
}

const awsSecretsOf = (auth: TelemetrySpec["auth"]): string[] =>
  auth === undefined
    ? []
    : [auth.accessKey, auth.secretKey, ...(auth.sessionToken === undefined ? [] : [auth.sessionToken])]

/** Names of the secrets the export needs: values of the headers and the PEM of its TLS. */
export const telemetrySecretsOf = (telemetry: TelemetrySpec | undefined): string[] => [
  ...(telemetry?.headers ?? []).map(({ secret }) => secret),
  ...Object.values(telemetry?.tls ?? {}),
  ...awsSecretsOf(telemetry?.auth),
  ...(typeof telemetry?.events === "object" ? [telemetry.events.grafana.token] : []),
  ...(telemetry?.more ?? []).flatMap(telemetrySecretsOf),
]

/** The export fields of the plan: the receiver and those after it. */
export function planReceiversOf(
  { more = [], ...first }: TelemetrySpec,
  slotOf: (secret: string) => string,
): Pick<LoadPlan, "telemetryMore"> & { telemetry: PlanTelemetry } {
  return {
    telemetry: planTelemetryOf(first, slotOf),
    ...(more.length === 0 ? {} : { telemetryMore: more.map((one) => planTelemetryOf(one, slotOf)) }),
  }
}

/** The plan's `telemetry`: `slotOf` names the slot a secret travels in. */
export function planTelemetryOf(spec: TelemetrySpec, slotOf: (secret: string) => string): PlanTelemetry {
  const { endpoint, headers, exportRatio, propagateSampled, traces, temporality, intervalSeconds, tls, ...rest } = spec
  const { allowPrivateAddress, auth, more: _more, events, slowerThanMs, ...own } = rest
  return {
    otlp: {
      endpoint,
      headers: headers.map(({ name, secret }) => ({ name, env: slotOf(secret) })),
      ...(temporality === undefined ? {} : { temporality }),
      ...(intervalSeconds === undefined ? {} : { intervalSeconds }),
      ...(tls === undefined
        ? {}
        : { tls: Object.fromEntries(Object.entries(tls).map(([part, secret]) => [part, slotOf(secret)])) }),
      ...(allowPrivateAddress === undefined ? {} : { allowPrivateAddress }),
      ...(auth === undefined
        ? {}
        : {
            auth: {
              kind: "aws_sigv4" as const,
              region: auth.region,
              service: auth.service,
              accessKey: slotOf(auth.accessKey),
              secretKey: slotOf(auth.secretKey),
              ...(auth.sessionToken === undefined ? {} : { sessionToken: slotOf(auth.sessionToken) }),
            },
          }),
    },
    traces: {
      exportRatio,
      propagateSampled,
      ...(traces === undefined ? {} : { enabled: traces }),
      ...(slowerThanMs === undefined ? {} : { slowerThanMs }),
    },
    ...own,
    ...(events === undefined
      ? {}
      : {
          events:
            typeof events === "object"
              ? { grafana: { url: events.grafana.url, token: slotOf(events.grafana.token) } }
              : events,
        }),
  }
}

/** `name=value,...` of the OTel variables: names and values are percent-encoded. */
function pairsOf(raw: string): Array<readonly [name: string, value: string] | undefined> {
  return raw
    .split(",")
    .filter((item) => item.trim() !== "")
    .map((item) => {
      const eq = item.indexOf("=")
      if (eq <= 0) return undefined
      try {
        return [decodeURIComponent(item.slice(0, eq)).trim(), decodeURIComponent(item.slice(eq + 1)).trim()]
      } catch {
        return undefined
      }
    })
}

/** What the environment says of the metrics: it is stronger than the document, the attributes join by name. */
function settingsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  document: TelemetrySpec | undefined,
): Result.Result<Partial<TelemetrySpec>, string> {
  const preference = env["OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE"]?.trim().toLowerCase()
  if (preference && preference !== "delta" && preference !== "cumulative")
    return Result.fail(
      `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE is delta or cumulative (got "${preference}")${preference === "lowmemory" ? ": for lowmemory take delta, or cumulative for Prometheus" : ""}`,
    )
  const every = env["OTEL_METRIC_EXPORT_INTERVAL"]?.trim()
  const seconds = every ? Math.ceil(Number(every) / 1000) : undefined
  if (seconds !== undefined && !(seconds >= 1 && seconds <= OTLP_INTERVAL_MAX_S))
    return Result.fail(`OTEL_METRIC_EXPORT_INTERVAL is milliseconds, up to ${OTLP_INTERVAL_MAX_S}000 (got "${every}")`)
  const pairs = pairsOf(env["OTEL_RESOURCE_ATTRIBUTES"] ?? "")
  if (pairs.includes(undefined))
    return Result.fail("OTEL_RESOURCE_ATTRIBUTES is name=value pairs separated by commas (values percent-encoded)")
  const { "service.name": service, ...named } = Object.fromEntries(pairs.filter((pair) => pair !== undefined))
  const attributes = { ...document?.attributes, ...named }
  const refused = attributesRefusal(attributes, "OTEL_RESOURCE_ATTRIBUTES")
  if (refused !== undefined) return Result.fail(refused)
  const serviceName = env["OTEL_SERVICE_NAME"]?.trim() || service
  if (serviceName !== undefined && bytes(serviceName) > 256)
    return Result.fail("OTEL_SERVICE_NAME is at most 256 bytes long")
  return Result.succeed({
    ...(preference === "delta" || preference === "cumulative" ? { temporality: preference } : {}),
    ...(seconds === undefined ? {} : { intervalSeconds: seconds }),
    ...(serviceName ? { serviceName } : {}),
    ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
  })
}

const ENV_TLS = {
  ca: "OTEL_EXPORTER_OTLP_CERTIFICATE",
  cert: "OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE",
  key: "OTEL_EXPORTER_OTLP_CLIENT_KEY",
} as const

/** The files of the TLS variables: their text travels as secrets under the names of the variables. */
function tlsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Result.Result<Pick<TelemetrySpec, "tls"> & { secrets: Record<string, string> }, string> {
  const named = Object.entries(ENV_TLS).filter(([, name]) => env[name]?.trim())
  if (named.some(([part]) => part === "cert") !== named.some(([part]) => part === "key"))
    return Result.fail(`${ENV_TLS.cert} and ${ENV_TLS.key} go together`)
  const secrets: Record<string, string> = {}
  for (const [part, name] of named) {
    let text = ""
    try {
      text = readFileSync(env[name]!.trim(), "utf8")
    } catch {
      return Result.fail(`${name}: cannot read the file ${env[name]}`)
    }
    if (!(part === "key" ? /-----BEGIN [A-Z ]*PRIVATE KEY-----/u : /-----BEGIN CERTIFICATE-----/u).test(text))
      return Result.fail(`${name}: ${env[name]} holds no PEM ${part === "key" ? "private key" : "certificate"}`)
    secrets[name] = text
  }
  return Result.succeed({ secrets, ...(named.length === 0 ? {} : { tls: Object.fromEntries(named) }) })
}

/** The secret name a header from OTEL_EXPORTER_OTLP_HEADERS travels under: never written anywhere. */
const envHeaderSecret = (index: number) => `OTEL_EXPORTER_OTLP_HEADER_${index}`

/**
 * `--otel`: OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS (`name=value,...`, values percent-encoded) of
 * the environment, and the variables of the metrics (settingsFromEnv). The rest stays that of the document, else the
 * defaults. `secrets` are the header values and the PEM
 * under their secret names: the run resolves them like any other secret.
 */
export function telemetryFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  document?: TelemetrySpec,
): Result.Result<Readonly<{ telemetry: TelemetrySpec; secrets: Readonly<Record<string, string>> }>, string> {
  const endpoint = env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim()
  if (!endpoint)
    return Result.fail(`--otel needs OTEL_EXPORTER_OTLP_ENDPOINT, e.g. https://otlp.example.com; ${OTEL_DOC}`)
  const refused = otlpEndpointRefusal(endpoint)
  if (refused !== undefined) return Result.fail(`OTEL_EXPORTER_OTLP_ENDPOINT: ${refused}`)
  const headers: Array<{ name: string; secret: string }> = []
  const secrets: Record<string, string> = {}
  for (const item of (env["OTEL_EXPORTER_OTLP_HEADERS"] ?? "").split(",")) {
    if (item.trim() === "") continue
    const eq = item.indexOf("=")
    let name = ""
    let value = ""
    try {
      name = decodeURIComponent(item.slice(0, Math.max(eq, 0))).trim()
      value = decodeURIComponent(item.slice(eq + 1)).trim()
    } catch {
      name = ""
    }
    // The value is a secret: the refusal names the header, never the value.
    if (eq <= 0 || !isHttpHeaderName(name) || value === "")
      return Result.fail(
        `OTEL_EXPORTER_OTLP_HEADERS is name=value pairs separated by commas (values percent-encoded); entry ${headers.length + 1} is not one`,
      )
    const secret = envHeaderSecret(headers.length)
    headers.push({ name, secret })
    secrets[secret] = value
  }
  if (headers.length > OTLP_HEADERS_MAX)
    return Result.fail(`OTEL_EXPORTER_OTLP_HEADERS has more than ${OTLP_HEADERS_MAX} headers`)
  const files = tlsFromEnv(env)
  if (Result.isFailure(files)) return Result.fail(files.failure)
  // Another receiver: the certificates and the AWS keys of the document's one are not for it.
  const { tls: _tls, auth: _auth, ...rest } = document ?? {}
  const { secrets: pem, ...tls } = files.success
  return Result.map(settingsFromEnv(env, document), (settings) => ({
    telemetry: { ...TELEMETRY_DEFAULTS, ...rest, ...settings, endpoint, headers, ...tls },
    secrets: { ...secrets, ...pem },
  }))
}

/** One line for the run header. */
export function describeTelemetry(telemetry: PlanTelemetry, more: readonly PlanTelemetry[] = []): string {
  if (more.length > 0)
    return `${[telemetry, ...more].map((one) => `${one.name}: ${describeTelemetry(one)}`).join("; ")}; ${more.length + 1} receivers take ${more.length + 1} times the memory and CPU of one export`
  const pct = (share: number) => `${+(share * 100).toFixed(2)}%`
  const { otlp, traces, metrics } = telemetry
  const sums = `${otlp.temporality === "cumulative" ? "cumulative " : ""}metrics${otlp.intervalSeconds === undefined ? "" : ` every ${otlp.intervalSeconds} s`}`
  const slow =
    traces.slowerThanMs === undefined
      ? "slow and failed ones"
      : `iterations that failed or passed ${Object.entries(traces.slowerThanMs)
          .map(([part, ms]) => `${part} ${ms} ms`)
          .join(", ")}`
  return [
    `OTLP to ${new URL(otlp.endpoint).host}`,
    ...(metrics?.enabled === false ? ["no metrics"] : sums === "metrics" ? [] : [sums]),
    traces.enabled === false ? "no spans" : `request spans ${pct(traces.exportRatio)} plus ${slow}`,
    `sampled flag on ${pct(traces.propagateSampled)} of traces`,
    ...(telemetry.required === true
      ? [`required: the run stops after ${telemetry.maxLossSeconds ?? 30} s without it`]
      : []),
  ].join(", ")
}
