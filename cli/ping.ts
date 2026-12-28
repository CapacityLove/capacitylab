// `ping` (6.28): one request of the engine from this machine, with its phases. The scenario of an address is the one
// `quick` writes; a step of a folder goes alone, as the cloud run would send it.
import { connect as tlsConnect } from "node:tls"
import { parse, stringify } from "yaml"
import { Option, Predicate, Result, Schema } from "effect"
import type { LoadPlan } from "../shared/load-plan.js"
import { allNodes } from "../shared/workflow-nodes.js"
import { detailText } from "../shared/analysis/checks.js"
import { journalEntries, journalText } from "./debug-view.js"
import type { FolderFiles } from "./import/emit.js"
import { didYouMean } from "./variables.js"

export const PING_PASSWORD = "PING_PASSWORD"
const SELECTED = "selected"
export const EXPECT_MAX = 10

/** `--select` as an output of the step: a JSON Pointer, a JSONPath or a CSS selector. */
export function selectorOf(raw: string): Result.Result<unknown, string> {
  const css = raw.startsWith("css:") ? raw.slice(4).trim() : ""
  if (css !== "") return Result.succeed({ context: "$response.body", selector: css, type: "css" })
  if (raw.startsWith("/")) return Result.succeed(`$response.body#${raw}`)
  if (raw.startsWith("$.") || raw.startsWith("$["))
    return Result.succeed({ context: "$response.body", selector: raw, type: "jsonpath" })
  return Result.fail(
    "--select takes a JSON Pointer (/items/0/id), a JSONPath ($.items[0].id) or a CSS selector (css:h1)",
  )
}

type Asked = Readonly<{ expect: readonly string[]; select?: unknown; basic?: string; http1?: boolean }>
type Tree = Record<string, unknown>
const child = (node: unknown, key: string | number): unknown =>
  Predicate.isObjectOrArray(node) ? (node as Readonly<Record<string | number, unknown>>)[key] : undefined

/** The folder of `quick` with the checks, the output and the sign-in of the command line. */
export function askedFolder(files: FolderFiles, asked: Asked): FolderFiles {
  const [readmePath, scenarioPath] = ["README.md", "scenario.arazzo.yaml"]
  const document = parse(String(files[scenarioPath])) as Tree
  const step = child(child(child(child(document, "workflows"), 0), "steps"), 0) as Tree
  if (asked.expect.length > 0) {
    // A step is judged by its status first: a condition about the body alone expects 200.
    const status = asked.expect.some((condition) => condition.trimStart().startsWith("$statusCode"))
    step["successCriteria"] = [...(status ? [] : ["$statusCode == 200"]), ...asked.expect].map((condition) => ({
      condition,
    }))
  }
  if (asked.select !== undefined) step["outputs"] = { [SELECTED]: asked.select }
  const load = document["x-capacitylab-load"] as Tree
  const settings = {
    ...(asked.http1 === true ? { httpVersion: "1.1" } : {}),
    ...(asked.basic === undefined
      ? {}
      : { auth: { type: "basic", username: asked.basic, password: { secret: PING_PASSWORD } } }),
  }
  if (Object.keys(settings).length > 0)
    load["sources"] = { [String(child(child(child(document, "sourceDescriptions"), 0), "name"))]: settings }
  if (asked.basic === undefined) return { ...files, [scenarioPath]: stringify(document) }
  const listed = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
  load["secrets"] = [...listed(load["secrets"]), PING_PASSWORD]
  const [, front = "", prose = ""] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(String(files[readmePath])) ?? []
  const manifest = parse(front) as Tree
  return {
    ...files,
    [scenarioPath]: stringify(document),
    [readmePath]: `---\n${stringify({ ...manifest, secrets: [...listed(manifest["secrets"]), PING_PASSWORD] })}---\n${prose}`,
  }
}

const NEEDS = /\$steps\.([\w-]+)\.outputs\.([\w-]+)/gu

/** The plan with this step alone: `workflow/step`. A step that reads what earlier steps found cannot go alone. */
export function onlyStep(plan: LoadPlan, name: string): Result.Result<LoadPlan, string> {
  const roles = [plan.setup, plan.teardown].flatMap((role) => (role === undefined ? [] : [role.program]))
  const programs = [...plan.workflows.map(({ program }) => program), ...roles]
  const steps = programs.flatMap((program) =>
    [
      ...program.steps,
      ...Object.values(program.program?.workflows ?? {}).flatMap((workflow) =>
        allNodes(workflow.steps).flatMap((node) =>
          "request" in node ? [node.request as (typeof program.steps)[number]] : [],
        ),
      ),
    ].map((step) => ({ name: `${program.id}/${step.stepId}`, program, step })),
  )
  const found = steps.find((one) => one.name === name)
  if (found === undefined)
    return Result.fail(
      `No step "${name}"${didYouMean(
        name,
        steps.map((one) => one.name),
      )}`,
    )
  const operation = plan.operations.find(({ id }) => id === found.step.operationId)
  const needs = [
    ...new Set(
      [...JSON.stringify([found.step, operation]).matchAll(NEEDS)].map(([, step, output]) => `${step}.${output}`),
    ),
  ]
  if (needs.length > 0)
    return Result.fail(
      `${name} sends values of earlier steps (${needs.join(", ")}), so it cannot go alone: capacitylab-load check <LOAD-dir> --live runs the whole workflow`,
    )
  const { program: _program, ...program } = found.program
  const { setup: _setup, teardown: _teardown, ...rest } = plan
  const workflow = plan.workflows[0]!
  return Result.succeed({
    ...rest,
    workflows: [{ ...workflow, id: found.program.id, program: { ...program, steps: [found.step] } }],
  })
}

const Num = Schema.Finite
const Text = Schema.String
const optional = Schema.optionalKey
const Wire = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("request"),
    timing: Schema.Struct({ dns: Num, connect: Num, tls: Num, download: Num, total: Num }),
    conn: optional(
      Schema.Struct({ protocol: Text, remote: optional(Text), tls: optional(Text), cert_until_s: optional(Num) }),
    ),
    received: optional(
      Schema.Struct({
        headers: Schema.Array(Schema.Tuple([Text, Text])),
        body: optional(Schema.Struct({ bytes: Num, text: optional(Text) })),
      }),
    ),
    bytes_in: optional(Num),
  }),
)
const decodeWire = Schema.decodeUnknownOption(Wire)

const Check = Schema.Struct({ name: Text, outcome: Schema.Literals(["passed", "failed", "skipped", "not_run"]) })
export const Ping = Schema.Struct({
  status: optional(Num),
  protocol: optional(Text),
  remote_address: optional(Text),
  phases: Schema.Struct({ dns_ms: Num, tcp_ms: Num, tls_ms: Num, wait_ms: Num, body_ms: Num }),
  bytes: Num,
  decoded_bytes: Num,
  encoding: optional(Text),
  /** What a cache on the way says about this answer. */
  cache: optional(Text),
  location: optional(Text),
  tls: optional(Schema.Struct({ version: Text, expires_at: optional(Text) })),
  selected: optional(Schema.Json),
  checks: Schema.Array(Check),
  /** Why there is no answer, or why the step failed. */
  reason: optional(Text),
})
export type Ping = typeof Ping.Type
export type Answered = Readonly<{
  ping: Ping
  body: string | undefined
  failed: boolean
}>

/** `tls: Error.Cert { fault: CertError.UnknownIssuer, … }` → `certificate: unknown issuer`. */
const spoken = (detail: string): string => {
  const fault = /CertError\.([A-Za-z]+)/u.exec(detail)?.[1]
  return fault === undefined ? detail : `certificate: ${fault.replaceAll(/(?<=[a-z])(?=[A-Z])/gu, " ").toLowerCase()}`
}

/** The conditions of the command line after the pass: the engine stops at the first that fails. */
export function checksOf(expect: readonly string[], { failed, ping }: Answered): Ping["checks"] {
  const at = failed ? expect.findIndex((condition) => ping.reason?.startsWith(condition)) : expect.length
  return expect.map((name, index) => ({
    name,
    // A wrong status is told in words of its own and comes first.
    outcome: index < at ? "passed" : index === Math.max(at, 0) ? "failed" : "not_run",
  }))
}

const CACHE_HEADERS = ["cf-cache-status", "x-vercel-cache", "x-cache", "cache-status", "x-cache-status", "age"]
const tenth = (ms: number) => Math.round(ms * 10) / 10

/** The first request of the journal; undefined when the engine sent none. */
export function pingOf(journal: string): Answered | undefined {
  const entries = journalEntries(journal)
  const request = entries.find((entry) => entry.type === "request")
  const wire = journal
    .split("\n")
    .map((line) => decodeWire(line))
    .find(Option.isSome)?.value
  if (request === undefined || wire === undefined) return undefined
  const end = entries.find((entry) => entry.type === "step_end")
  const header = (name: string) => wire.received?.headers.find(([key]) => key.toLowerCase() === name)?.[1]
  const { dns, connect, tls, download, total } = wire.timing
  const phases = { dns_ms: tenth(dns), tcp_ms: tenth(connect), tls_ms: tenth(tls), body_ms: tenth(download) }
  // What the other phases leave of the total, so they add up to it.
  const wait_ms = tenth(tenth(total) - phases.dns_ms - phases.tcp_ms - phases.tls_ms - phases.body_ms)
  const decoded = wire.received?.body?.bytes ?? 0
  const cache = CACHE_HEADERS.find((name) => header(name) !== undefined)
  const encoding = header("content-encoding")
  const location = header("location")
  const until = wire.conn?.cert_until_s
  const failure = end?.failure ?? request.checks?.find((check) => check.failure !== undefined)?.failure
  const selected = end?.outputs?.[SELECTED]
  const reason =
    request.error !== undefined
      ? spoken(request.error.detail)
      : failure !== undefined
        ? detailText(failure)
        : (request.reason ?? end?.reason)
  return {
    failed: (end?.outcome ?? request.outcome) === "failed",
    body: wire.received?.body?.text,
    ping: {
      ...(request.status === undefined ? {} : { status: request.status }),
      ...(wire.conn === undefined ? {} : { protocol: wire.conn.protocol }),
      ...(wire.conn?.remote === undefined ? {} : { remote_address: wire.conn.remote }),
      phases: { ...phases, wait_ms },
      bytes: wire.bytes_in ?? 0,
      decoded_bytes: decoded,
      ...(encoding === undefined ? {} : { encoding }),
      ...(cache === undefined ? {} : { cache: `${cache}: ${journalText(header(cache)!)}` }),
      ...(location === undefined ? {} : { location: journalText(location) }),
      ...(wire.conn?.tls === undefined
        ? {}
        : {
            tls: {
              version: wire.conn.tls,
              ...(until === undefined ? {} : { expires_at: new Date(until * 1000).toISOString() }),
            },
          }),
      ...(selected === undefined ? {} : { selected }),
      checks: (request.checks ?? []).map(({ name, outcome }) => ({ name, outcome })),
      ...(reason === undefined ? {} : { reason: journalText(reason) }),
    },
  }
}

const size = (bytes: number) => (bytes < 1000 ? `${bytes} B` : `${tenth(bytes / 1000)} KB`)

export function pingLines({ ping, body }: Answered, show: Readonly<{ body: boolean; checked: boolean }>): string[] {
  const { status, phases, tls, reason } = ping
  const sizes =
    ping.encoding === undefined
      ? size(ping.decoded_bytes)
      : `${size(ping.bytes)} (${ping.encoding}, ${size(ping.decoded_bytes)})`
  return [
    status === undefined
      ? `no answer: ${reason ?? "the connection gave nothing"}`
      : [String(status), ping.protocol, sizes, ping.cache].filter((part) => part !== undefined).join(" · "),
    [
      `DNS ${phases.dns_ms} · TCP ${phases.tcp_ms} · TLS ${phases.tls_ms} · wait ${phases.wait_ms} · body ${phases.body_ms} ms`,
      ping.remote_address,
      tls === undefined
        ? undefined
        : `TLS ${tls.version}${tls.expires_at === undefined ? "" : `, certificate until ${tls.expires_at.slice(0, 10)}`}`,
    ]
      .filter((part) => part !== undefined)
      .join(" · "),
    ...(ping.location === undefined ? [] : [`Location: ${ping.location} (not followed)`]),
    ...(ping.selected === undefined ? [] : [`selected: ${journalText(JSON.stringify(ping.selected))}`]),
    ...(show.checked
      ? ping.checks
          .filter(({ outcome }) => outcome !== "failed")
          .map(({ name, outcome }) => `${outcome.replace("_", " ")}: ${journalText(name)}`)
      : []),
    ...(show.checked && status !== undefined && reason !== undefined ? [`failed: ${reason}`] : []),
    ...(show.body && body !== undefined ? ["", body] : []),
    "the request went from this machine, not from a region of the generator",
  ]
}

/** The certificate a server shows, by a handshake alone: the engine stops before it can tell its dates. */
export function certificateDates(target: URL, timeoutMs = 5000): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>()
  const host = target.hostname.replace(/^\[|\]$/gu, "")
  const socket = tlsConnect({
    host,
    port: Number(target.port || 443),
    rejectUnauthorized: false,
    ...(/^[\d.]+$|:/u.test(host) ? {} : { servername: host }),
  })
  const done = (answer: string | undefined) => {
    socket.destroy()
    resolve(answer)
  }
  socket.setTimeout(timeoutMs, () => done(undefined))
  socket.on("error", () => done(undefined))
  socket.on("secureConnect", () => {
    const { valid_from: from, valid_to: to, subject } = socket.getPeerCertificate()
    const day = (raw: string) => (Number.isNaN(Date.parse(raw)) ? raw : new Date(raw).toISOString().slice(0, 10))
    done(
      from && to
        ? `the certificate of ${String(subject?.CN ?? "no name")} is valid ${day(from)} to ${day(to)}`
        : undefined,
    )
  })
  return promise
}
