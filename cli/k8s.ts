// `k8s` and `k8s-result` of the Enterprise CLI (5.15): a run split between pods of the operator's own cluster. `k8s`
// only prints the objects, `kubectl` of the operator applies them. The Helm chart (enterprise/chart) builds the same
// objects from the same values. Never import this file from cli/cli.ts.
import { spawn, spawnSync } from "node:child_process"
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isIP } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { Option, Result, Schema } from "effect"
import { stringify } from "yaml"
import { MAX_PARTS } from "../shared/run-limits.js"
import { SUMMARY_SCHEMA } from "../shared/analysis/summary.js"
import { readySeconds } from "../shared/program/ready.js"
import { targetPlaces } from "../shared/target-urls.js"
import { lineSplitter } from "./engine-process.js"
import type { CompiledExecutionSpec } from "./spec.js"

/** An object of Kubernetes holds 1 MiB with its names and labels. */
export const CONFIG_MAX_BYTES = 900 * 1024
/** `kubectl apply` keeps a copy of the object in an annotation, and annotations hold 256 KiB. */
export const APPLY_MAX_BYTES = 250 * 1024
const PORT = 7443
/** The coordinator keeps the summary for so long after the run. */
const HOLD_S = 600
/** Over the length of the plan and the wait for the parts: the images, the last answers. */
const SLACK_S = 300
const USER = 65_532

export type K8sFlags = Readonly<{
  parts: number
  image: string
  namespace: string | undefined
  cpu: string
  memory: string
  nodeSelector: readonly string[]
  secret: string | undefined
  joinTimeout: string
  planVolume: string | undefined
  allowSameNode: boolean
  keepSidecar: boolean
  /** The text of `--ca-cert`. */
  caCert: string | undefined
}>

type K8sFile = Readonly<{ name: string; text?: string; base64?: string }>

/** What the objects are made of; the values of the Helm chart have the same names. */
export type K8sValues = Readonly<{
  runId: string
  namespace: string
  image: string
  parts: number
  cpu: string
  memory: string
  nodeSelector: Readonly<Record<string, string>>
  allowSameNode: boolean
  keepSidecar: boolean
  joinTimeout: string
  partSeconds: number
  coordinatorSeconds: number
  /** The key of the coordinator and the code of the parts, from `coordinate-key`. */
  identity: string
  code: string
  /** Name of a claim that already holds the files; empty — they are in the ConfigMap. */
  planVolume: string
  files: readonly K8sFile[]
  hasData: boolean
  hasCaCert: boolean
  /** The operator's Secret with the values of the targets; empty — the plan needs none. */
  secret: string
  secretItems: ReadonlyArray<Readonly<{ key: string; path: string }>>
  allowTargets: readonly string[]
  /** Where the parts may connect; empty — the policy cannot say it, a target has a name. */
  egress: ReadonlyArray<Readonly<{ cidr: string; port: number }>>
}>

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u
const QUANTITY = /^\d+(?:\.\d+)?(?:m|[KMGT]i?)?$/u

const seconds = (text: string): number | undefined => {
  const [, count, unit] = /^(\d+)([smh])$/u.exec(text) ?? []
  return count === undefined ? undefined : Number(count) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1)
}

/** The addresses of the targets, if a policy can name all the places the parts connect to. */
function egressOf({ plan }: CompiledExecutionSpec): K8sValues["egress"] {
  // A receiver, a proxy, a helper or a name server of the plan is one more place, usually with a name.
  if ([plan.telemetry, plan.telemetryMore, plan.proxies, plan.proxy, plan.helpers, plan.dns, plan.hosts].some(Boolean))
    return []
  const rows = targetPlaces(plan).map((place) => {
    const cut = place.lastIndexOf(":")
    const ip = place.slice(0, cut).replace(/^\[|\]$/gu, "")
    const version = isIP(ip)
    const port = Number(place.slice(cut + 1))
    return version === 0 || !(port > 0) ? undefined : { cidr: `${ip}/${version === 4 ? 32 : 128}`, port }
  })
  const known = rows.filter((row) => row !== undefined)
  return known.length === rows.length ? known : []
}

/** A file of the run before it is read: a table may take a gigabyte. */
type Source = Readonly<{ name: string; text: string } | { name: string; from: string }>

const sourcesOf = (compiled: CompiledExecutionSpec, caCert: string | undefined): readonly Source[] => [
  { name: "plan.json", text: JSON.stringify(compiled.plan) },
  ...(caCert === undefined ? [] : [{ name: "ca.pem", text: caCert }]),
  ...Object.entries(compiled.dataPaths ?? {}).map(([name, from]) => ({ name: `data/${name}`, from })),
]

const sizeOf = (files: readonly Source[]) =>
  files.reduce((sum, file) => sum + ("text" in file ? Buffer.byteLength(file.text) : statSync(file.from).size), 0)

function inConfig(file: Source): K8sFile {
  if ("text" in file) return file
  const bytes = readFileSync(file.from)
  const text = bytes.toString("utf8")
  return Buffer.from(text, "utf8").equals(bytes)
    ? { name: file.name, text }
    : { name: file.name, base64: bytes.toString("base64") }
}

const rolesSeconds = ({ plan }: CompiledExecutionSpec) =>
  [...(plan.setups ?? []), ...(plan.teardowns ?? [])].reduce((sum, row) => sum + row.timeoutSeconds, 0)

/** The values of a run and the files the operator must put on the volume himself, or why it cannot be printed. */
export function k8sValues(
  compiled: CompiledExecutionSpec,
  flags: K8sFlags,
  key: Readonly<{ runId: string; identity: string; code: string }>,
): Result.Result<Readonly<{ values: K8sValues; aside: readonly Source[]; bytes: number }>, string> {
  const { parts, namespace, joinTimeout, planVolume, secret } = flags
  if (parts < 1 || parts > MAX_PARTS) return Result.fail(`--parts must be from 1 to ${MAX_PARTS}.`)
  if (flags.image === "" || /\s/u.test(flags.image))
    return Result.fail("--image is the engine's image in your registry.")
  for (const [flag, name] of [
    ["--namespace", namespace],
    ["--plan-volume", planVolume],
  ] as const)
    if (name !== undefined && !DNS_LABEL.test(name)) return Result.fail(`${flag}: "${name}" is not a Kubernetes name.`)
  if (secret !== undefined && !/^[a-z0-9][a-z0-9.-]{0,252}$/u.test(secret))
    return Result.fail(`--secret: "${secret}" is not a Kubernetes name.`)
  for (const [flag, value] of [
    ["--cpu", flags.cpu],
    ["--memory", flags.memory],
  ] as const)
    if (!QUANTITY.test(value)) return Result.fail(`${flag}: "${value}" is not a quantity such as 2, 500m or 2Gi.`)
  const wait = seconds(joinTimeout)
  if (wait === undefined || wait < 1 || wait > 1800)
    return Result.fail("--join-timeout must be a duration such as 90s or 10m, up to 30m.")
  const selector = flags.nodeSelector.map((pair) => /^([^=\s]+)=([\w.-]*)$/u.exec(pair)?.slice(1))
  if (!selector.every((pair) => pair !== undefined))
    return Result.fail("--node-selector is <label>=<value>, for example pool=load.")

  const { plan, secretSlots, dataPaths = {} } = compiled
  if (plan.debug !== undefined) return Result.fail("A debug run is one pass on one machine: use `run --debug`.")
  if (plan.secretData !== undefined)
    return Result.fail(
      "A secret table does not go to the cluster: use a data file without secrets, or `run --machines`.",
    )
  const needed = Object.keys(secretSlots)
  if (needed.length > 0 && secret === undefined)
    return Result.fail(
      `The scenario needs secrets: name with --secret a Secret of the namespace that has the keys ${needed.join(", ")}. Their values are not printed.`,
    )
  const files = sourcesOf(compiled, flags.caCert)
  const bytes = sizeOf(files)
  if (bytes > CONFIG_MAX_BYTES && planVolume === undefined)
    return Result.fail(
      `The plan with its data takes ${Math.ceil(bytes / 1024)} KiB, and a ConfigMap holds at most ${CONFIG_MAX_BYTES / 1024} KiB (1 MiB for an object of Kubernetes). Put it on a volume: --plan-volume <PVC>.`,
    )
  const length = Math.ceil(compiled.totalDurationSeconds) + rolesSeconds(compiled) + readySeconds(plan) + wait + SLACK_S
  return Result.succeed({
    bytes,
    aside: planVolume === undefined ? [] : files,
    values: {
      ...key,
      namespace: namespace ?? "",
      image: flags.image,
      parts,
      cpu: flags.cpu,
      memory: flags.memory,
      nodeSelector: Object.fromEntries(selector),
      allowSameNode: flags.allowSameNode,
      keepSidecar: flags.keepSidecar,
      joinTimeout,
      partSeconds: length,
      coordinatorSeconds: length + HOLD_S,
      planVolume: planVolume ?? "",
      files: planVolume === undefined ? files.map(inConfig) : [],
      hasData: Object.keys(dataPaths).length > 0,
      hasCaCert: flags.caCert !== undefined,
      secret: needed.length === 0 ? "" : secret!,
      secretItems: needed.map((name) => ({ key: name, path: secretSlots[name]! })),
      allowTargets: targetPlaces(plan),
      egress: egressOf(compiled),
    },
  })
}

export const k8sName = (runId: string) => `loadgen-${runId}`
/** A key of a ConfigMap has no slash. */
const keyOf = (index: number) => `file-${index}`

/** The objects of a run, in the order they are applied. */
export function k8sObjects(v: K8sValues) {
  const name = k8sName(v.runId)
  const run = { "app.kubernetes.io/name": "loadgen", "capacitylab.dev/run": v.runId }
  const roleOf = (role: "coordinator" | "part") => ({ ...run, "capacitylab.dev/role": role })
  const meta = (labels: Readonly<Record<string, string>>, called = name) => ({
    name: called,
    ...(v.namespace === "" ? {} : { namespace: v.namespace }),
    labels,
  })
  const spread = (role: "part", weight?: number) => {
    const term = { labelSelector: { matchLabels: roleOf(role) }, topologyKey: "kubernetes.io/hostname" }
    return weight === undefined
      ? { requiredDuringSchedulingIgnoredDuringExecution: [term] }
      : { preferredDuringSchedulingIgnoredDuringExecution: [{ weight, podAffinityTerm: term }] }
  }
  const job = (
    role: "coordinator" | "part",
    is: Readonly<{
      size: Readonly<{ cpu: string; memory: string }>
      deadline: number
      apart: ReturnType<typeof spread>
      spec: Readonly<Record<string, unknown>>
      args: readonly string[]
      volumes: ReadonlyArray<
        Readonly<{ mount: Readonly<Record<string, unknown>>; volume: Readonly<Record<string, unknown>> }>
      >
    }>,
  ) => {
    const sidecar = v.keepSidecar ? {} : { "sidecar.istio.io/inject": "false" }
    return {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: meta(roleOf(role), `${name}-${role}`),
      spec: {
        ...is.spec,
        activeDeadlineSeconds: is.deadline,
        ttlSecondsAfterFinished: 86_400,
        template: {
          // Istio reads the label, before 1.10 — the annotation.
          metadata: { labels: { ...roleOf(role), ...sidecar }, ...(v.keepSidecar ? {} : { annotations: sidecar }) },
          spec: {
            restartPolicy: "Never",
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            terminationGracePeriodSeconds: 120,
            ...(Object.keys(v.nodeSelector).length === 0 ? {} : { nodeSelector: v.nodeSelector }),
            affinity: { podAntiAffinity: is.apart },
            securityContext: {
              runAsNonRoot: true,
              runAsUser: USER,
              runAsGroup: USER,
              fsGroup: USER,
              seccompProfile: { type: "RuntimeDefault" },
            },
            containers: [
              {
                name: "loadgen",
                image: v.image,
                args: is.args,
                resources: { requests: is.size, limits: is.size },
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"] },
                },
                ...(role === "coordinator" ? { ports: [{ name: "parts", containerPort: PORT }] } : {}),
                volumeMounts: [...is.volumes.map(({ mount }) => mount), { name: "tmp", mountPath: "/tmp" }],
              },
            ],
            volumes: [...is.volumes.map(({ volume }) => volume), { name: "tmp", emptyDir: { sizeLimit: "256Mi" } }],
          },
        },
      },
    }
  }
  const config = {
    mount: { name: "config", mountPath: "/config", readOnly: true, ...(v.planVolume === "" ? {} : { subPath: name }) },
    volume:
      v.planVolume === ""
        ? { name: "config", configMap: { name, items: v.files.map((file, i) => ({ key: keyOf(i), path: file.name })) } }
        : { name: "config", persistentVolumeClaim: { claimName: v.planVolume, readOnly: true } },
  }
  /** One key of the Secret: a part never sees the coordinator's. */
  const keyFile = (key: "identity" | "code") => ({
    mount: { name: "key", mountPath: "/key", readOnly: true },
    volume: { name: "key", secret: { secretName: name, defaultMode: 0o440, items: [{ key, path: key }] } },
  })
  const secrets = {
    mount: { name: "secrets", mountPath: "/secrets", readOnly: true },
    volume: { name: "secrets", secret: { secretName: v.secret, defaultMode: 0o440, items: v.secretItems } },
  }
  const texts = v.files.flatMap(({ text }, i) => (text === undefined ? [] : [[keyOf(i), text] as const]))
  const binary = v.files.flatMap(({ base64 }, i) => (base64 === undefined ? [] : [[keyOf(i), base64] as const]))
  const partPods = { podSelector: { matchLabels: roleOf("part") } }
  const coordinatorPods = { podSelector: { matchLabels: roleOf("coordinator") } }
  const door = { protocol: "TCP", port: PORT }
  return [
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: meta(run),
      type: "Opaque",
      stringData: { code: v.code, identity: v.identity },
    },
    ...(v.planVolume === ""
      ? [
          {
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: meta(run),
            data: Object.fromEntries(texts),
            ...(binary.length === 0 ? {} : { binaryData: Object.fromEntries(binary) }),
          },
        ]
      : []),
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: meta(run),
      spec: {
        clusterIP: "None",
        publishNotReadyAddresses: true,
        selector: roleOf("coordinator"),
        ports: [{ name: "parts", port: PORT, targetPort: PORT }],
      },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(run, `${name}-coordinator`),
      spec: { ...coordinatorPods, policyTypes: ["Ingress"], ingress: [{ from: [partPods], ports: [door] }] },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: meta(run, `${name}-part`),
      spec:
        v.egress.length === 0
          ? { ...partPods, policyTypes: ["Ingress"] }
          : {
              ...partPods,
              policyTypes: ["Ingress", "Egress"],
              egress: [
                { to: [coordinatorPods], ports: [door] },
                {
                  ports: [
                    { protocol: "UDP", port: 53 },
                    { protocol: "TCP", port: 53 },
                  ],
                },
                // Without a protocol a port is TCP: QUIC and media need UDP.
                ...v.egress.map(({ cidr, port }) => ({
                  to: [{ ipBlock: { cidr } }],
                  ports: [
                    { protocol: "TCP", port },
                    { protocol: "UDP", port },
                  ],
                })),
              ],
            },
    },
    job("coordinator", {
      size: { cpu: "500m", memory: "512Mi" },
      deadline: v.coordinatorSeconds,
      apart: spread("part", 100),
      spec: { backoffLimit: 0 },
      args: [
        ...["coordinate", "--plan", "/config/plan.json", "--summary", "/tmp/summary.json", "--run-id", v.runId],
        ...["--parts", String(v.parts), "--listen", `0.0.0.0:${PORT}`, "--identity", "/key/identity"],
        ...["--code-file", "/tmp/code", "--join-timeout", v.joinTimeout, "--hold-result", `${HOLD_S}s`],
      ],
      volumes: [config, keyFile("identity")],
    }),
    job("part", {
      size: { cpu: v.cpu, memory: v.memory },
      deadline: v.partSeconds,
      apart: spread("part", v.allowSameNode ? 100 : undefined),
      // A lost part ends its index and is not started again; the other parts go on, whether the run stops is up to the
      // coordinator. With `backoffLimit: 0` the Job would kill them all.
      spec: { completionMode: "Indexed", completions: v.parts, parallelism: v.parts, backoffLimitPerIndex: 0 },
      args: [
        ...["join", `${name}:${PORT}`, "--code-file", "/key/code", "--join-timeout", v.joinTimeout],
        ...["--summary", "/tmp/part.json"],
        ...v.allowTargets.flatMap((place) => ["--allow-target", place]),
        ...(v.secret === "" ? [] : ["--secrets-dir", "/secrets"]),
        ...(v.hasData ? ["--data-dir", "/config/data"] : []),
        ...(v.hasCaCert ? ["--ca-cert", "/config/ca.pem"] : []),
      ],
      volumes: [...(v.hasData || v.hasCaCert ? [config] : []), keyFile("code"), ...(v.secret === "" ? [] : [secrets])],
    }),
  ]
}

const HEAD = "# Holds the key of the run: keep it out of git and delete it after the run.\n"
// Long lines are not folded: the text is compared and grepped. No aliases: they are easy to break by hand.
const YAML = { lineWidth: 0, aliasDuplicateObjects: false } as const

export const k8sYaml = (values: K8sValues) =>
  HEAD +
  k8sObjects(values)
    .map((object) => stringify(object, YAML))
    .join("---\n")
export const k8sValuesYaml = (values: K8sValues) => HEAD + stringify(values, YAML)

/** Why the engine cannot serve a run in a cluster: it answered with the list of its commands. Undefined — it can. */
const tooOld = (engineBin: string, stderr: string) =>
  stderr.startsWith("usage: capacitylab-engine run")
    ? `The engine ${engineBin} cannot split a run between pods: it is the one in Go, and only the engine in Blood can. The image capacitylab-enterprise still has the one in Go. Name the file of the other in CAPACITYLAB_ENGINE_BIN.`
    : undefined

/** The key of the coordinator and the code of the parts, made by the engine. */
export function coordinatorKey(engineBin: string): Readonly<{ identity: string; code: string }> {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-key-"))
  try {
    const [identity, code] = [join(dir, "identity"), join(dir, "code")]
    const made = spawnSync(engineBin, ["coordinate-key", "--identity", identity, "--code-file", code], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin", HOME: dir, TMPDIR: dir },
    })
    if (made.error !== undefined) throw new Error(`Failed to start the engine (${engineBin}): ${made.error.message}`)
    if (made.status !== 0)
      throw new Error(
        tooOld(engineBin, made.stderr) ?? `The engine made no key: ${made.stderr.trim().split("\n")[0] ?? ""}`,
      )
    return { identity: readFileSync(identity, "utf8"), code: readFileSync(code, "utf8") }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The files for `--plan-volume`, in a new folder with the name the pods look for. */
export function writeAside(runId: string, files: readonly Source[]): string {
  const dir = k8sName(runId)
  mkdirSync(dir, { mode: 0o755 })
  if (files.some(({ name }) => name.startsWith("data/"))) mkdirSync(join(dir, "data"), { mode: 0o755 })
  for (const file of files)
    if ("text" in file) writeFileSync(join(dir, file.name), file.text, { flag: "wx", mode: 0o644 })
    else copyFileSync(file.from, join(dir, file.name), constants.COPYFILE_EXCL)
  return dir
}

const inNamespace = (namespace: string | undefined) => (namespace ? ["-n", namespace] : [])

/** What to do with the text, for a person. */
export function k8sNextSteps(values: K8sValues, bytes: number, aside: string | undefined): string[] {
  const where = values.namespace === "" ? "" : ` -n ${values.namespace}`
  return [
    ...(aside === undefined
      ? []
      : [
          `Copy the folder ${aside} to the root of the volume ${values.planVolume} first: the pods read the plan there. The pods stand on different nodes, so the volume must be ReadOnlyMany or ReadWriteMany.`,
        ]),
    ...(values.allowSameNode
      ? ["warning: --allow-same-node: parts on one node share its processor; the summary will say how many did."]
      : []),
    ...(values.keepSidecar
      ? [
          "warning: --keep-sidecar: the latencies will include the mesh, and a sidecar that does not exit keeps the Job unfinished.",
        ]
      : []),
    ...(values.egress.length === 0
      ? ["The NetworkPolicy does not limit where the parts connect: it knows addresses only, and the plan has names."]
      : []),
    `Run ${values.runId}. Start it: kubectl apply${aside === undefined && bytes > APPLY_MAX_BYTES ? " --server-side" : ""} -f <this text>`,
    `The result: capacitylab-load-enterprise k8s-result ${values.runId}${values.namespace === "" ? "" : ` --namespace ${values.namespace}`} --summary summary.json`,
    `Afterwards: kubectl delete${where} job,service,configmap,secret,networkpolicy -l capacitylab.dev/run=${values.runId}`,
  ]
}

const SecretOfRun = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ code: Schema.String }) }))
const Marked = Schema.fromJsonString(Schema.Struct({ schema: Schema.Literal(SUMMARY_SCHEMA) }))
const isSummary = (line: string) => Option.isSome(Schema.decodeUnknownOption(Marked)(line))
/** Exit code of `fetch-result` while the run goes on. */
const NOT_FINISHED = 3
const ANSWER_MS = 30_000
const JobState = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Struct({
      conditions: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.String, status: Schema.String }))),
    }),
  }),
)
/** Answers of the API that waiting does not change: the Job was deleted, or it may not be read. */
const FINAL_REFUSAL = /NotFound|Forbidden|Unauthorized/u

/** `kubectl port-forward` to the coordinator, open while `use` works. Undefined — there is no pod to reach. */
async function throughForward<A>(
  kubectl: (...args: string[]) => string[],
  runId: string,
  use: (at: string) => Promise<A>,
) {
  const child = spawn("kubectl", kubectl("port-forward", `service/${k8sName(runId)}`, `:${PORT}`), {
    stdio: ["ignore", "pipe", "ignore"],
  })
  const stop = () => child.kill("SIGKILL")
  process.on("exit", stop)
  const opened = Promise.withResolvers<string | undefined>()
  const timer = setTimeout(() => opened.resolve(undefined), ANSWER_MS)
  child.on("error", () => opened.resolve(undefined))
  child.on("close", () => opened.resolve(undefined))
  child.stdout.setEncoding("utf8")
  child.stdout.on(
    "data",
    lineSplitter((line) => {
      const at = /^Forwarding from (127\.0\.0\.1:\d+)/u.exec(line)?.[1]
      if (at !== undefined) opened.resolve(at)
    }),
  )
  try {
    const at = await opened.promise
    return at === undefined ? undefined : await use(at)
  } finally {
    clearTimeout(timer)
    process.off("exit", stop)
    stop()
  }
}

/** The summary of a run in the cluster: from the coordinator while it waits, then from its log. Waits for the end of the run. */
export async function k8sResult(
  options: Readonly<{ runId: string; namespace: string | undefined; engineBin: string; say: (line: string) => void }>,
): Promise<string> {
  const { runId, namespace, engineBin, say } = options
  const args = (...rest: string[]) => [...inNamespace(namespace), ...rest]
  const kubectl = (...rest: string[]) => {
    const done = spawnSync("kubectl", args(...rest), { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    if (done.error !== undefined) throw new Error(`Failed to start kubectl: ${done.error.message}`)
    return done
  }
  const secret = kubectl("get", "secret", k8sName(runId), "-o", "json")
  const found = Schema.decodeUnknownOption(SecretOfRun)(secret.stdout)
  if (secret.status !== 0 || Option.isNone(found))
    throw new Error(
      `There is no run ${runId}${namespace ? ` in ${namespace}` : ""}: ${secret.stderr.trim().split("\n")[0] || "its Secret has no code"}`,
    )
  const code = Buffer.from(found.value.data.code, "base64").toString("utf8")
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-k8s-"))
  try {
    const path = join(dir, "summary.json")
    const take = (at: string) => {
      const engine = Promise.withResolvers<Readonly<{ status: number | null; why: string }>>()
      const child = spawn(engineBin, ["fetch-result", at, "--code-file", "-", "--summary", path], {
        stdio: ["pipe", "ignore", "pipe"],
      })
      let why = ""
      child.on("error", (error) =>
        engine.reject(new Error(`Failed to start the engine (${engineBin}): ${error.message}`)),
      )
      child.on("close", (status) => engine.resolve({ status, why: why.trim() }))
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (text: string) => {
        why = (why + text).slice(-8000)
      })
      child.stdin.on("error", () => {})
      child.stdin.end(code)
      return engine.promise
    }
    let told = ""
    const wait = async (line: string) => {
      if (line !== told) say(line)
      told = line
      await sleep(5000)
    }
    const job = `${k8sName(runId)}-coordinator`
    while (true) {
      const got = await throughForward(args, runId, take)
      if (got?.status === 0) return readFileSync(path, "utf8")
      if (got?.status === NOT_FINISHED) {
        await wait("The run is not over yet, waiting (Ctrl+C stops the waiting, not the run).")
        continue
      }
      // No answer: the pod has not started, the connection broke, or the coordinator is gone. It prints the summary before
      // it exits, so the state is asked before the log: a Job that ends in between is not taken for one without a summary.
      const state = kubectl("get", "job", job, "-o", "json")
      const log = kubectl("logs", `job/${job}`)
      const line = log.stdout.split("\n").findLast(isSummary)
      if (line !== undefined) return line
      const old = got === undefined ? undefined : tooOld(engineBin, got.why)
      if (old !== undefined) throw new Error(old)
      const last = [log.stdout, log.stderr, got?.why ?? ""].map((text) => text.trim().split("\n").at(-1)).find(Boolean)
      const seen = Schema.decodeUnknownOption(JobState)(state.stdout)
      const over = Option.isSome(seen)
        ? seen.value.status.conditions?.some(
            ({ type, status }) => (type === "Complete" || type === "Failed") && status === "True",
          )
        : FINAL_REFUSAL.test(state.stderr)
      if (over) throw new Error(`The coordinator of ${runId} left no summary: ${last ?? "its pod does not answer"}`)
      const reason = Option.isSome(seen) ? (got?.why || log.stderr).trim().split("\n").at(-1) : state.stderr.trim()
      await wait(`The coordinator does not answer, but its Job is not over, waiting${reason ? `: ${reason}` : "."}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
