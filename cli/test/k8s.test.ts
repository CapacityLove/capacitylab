// `k8s` и `k8s-result` целиком, с поддельными движком и kubectl: текст объектов, отказы до печати, права файла, откуда
// берётся сводка. Настоящие apiserver, планировщик и движок — oracle/k8s движка.
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import {
  chmodSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  existsSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseAllDocuments } from "yaml"
import { initLoadFolder } from "../init.js"

const entry = new URL("../enterprise-cli.ts", import.meta.url).pathname
const sample = new URL("../../generator/engine/internal/summary/testdata/summary2-sample.json", import.meta.url)
  .pathname
const VALUE = "s3cr3t-value"
let dir = ""

const script = (name: string, text: string) => {
  writeFileSync(join(dir, name), `#!/bin/bash\n${text}`)
  chmodSync(join(dir, name), 0o755)
}

function cli(args: readonly string[], options: Readonly<{ stdout?: number; env?: Record<string, string> }> = {}) {
  const done = Bun.spawnSync(["bun", entry, ...args], {
    cwd: dir,
    env: { PATH: `${dir}:${process.env["PATH"]}`, CAPACITYLAB_ENGINE_BIN: join(dir, "engine"), ...options.env },
    stdout: options.stdout ?? "pipe",
    stderr: "pipe",
  })
  return { code: done.exitCode, stdout: done.stdout?.toString() ?? "", stderr: done.stderr.toString() }
}

type Row = Record<string, any>
const objects = (text: string): Row[] => parseAllDocuments(text).map((doc) => doc.toJS())
const pick = (rows: Row[], kind: string, end = "") =>
  rows.find((row) => row["kind"] === kind && row["metadata"].name.endsWith(end))!
const print = (...more: string[]) =>
  cli([
    ...["k8s", "LOAD", "--image", "registry.corp/loadgen:2.4.0", "--parts", "5"],
    ...(more.includes("--target") ? [] : ["--target", "https://10.0.0.5:8443"]),
    ...["--rps", "10", "--duration", "60s", ...more],
  ])

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cl-k8s-"))
  initLoadFolder(join(dir, "LOAD"), { application: "internal.corp" })
  script(
    "engine",
    `if [ "$1" = coordinate-key ]; then printf 'THE-KEY' > "$3"; printf 'THE-CODE\\n' > "$5"; exit 0; fi
if [ "$1" = fetch-result ]; then
  [ -e broken ] && { rm broken; echo "fetch-result: connection reset" >&2; exit 1; }
  [ "$(cat)" = THE-CODE ] || { echo "fetch-result: bad_code" >&2; exit 1; }
  n=$(cat asked 2>/dev/null || echo 0); echo $((n + 1)) > asked
  [ -e over ] || { touch over; exit 3; }
  cp "${sample}" "$6"; exit 0
fi
exit 9`,
  )
  script(
    "kubectl",
    `echo "$*" >> kubectl.log; [ "$1" = -n ] && shift 2
case "$1 $2" in
"get job") [ -e ended ] && echo '{"status":{"conditions":[{"type":"Complete","status":"True"}]}}' || echo '{"status":{"active":1}}'; exit 0 ;;
esac
case "$1" in
get) [ "$3" = loadgen-0123456789 ] && echo '{"data":{"code":"VEhFLUNPREUK"}}' || { echo 'Error from server (NotFound): secrets not found' >&2; exit 1; } ;;
port-forward) [ -e gone ] && exit 1
  [ -e pulled ] || { touch pulled; echo 'error: unable to forward port because pod is not running. Current status=Pending' >&2; exit 1; }; echo "Forwarding from 127.0.0.1:40123 -> 7443"; exec sleep 60 ;;
logs) [ -e silent ] && { echo 'container "loadgen" is waiting to start: ContainerCreating' >&2; exit 1; }
  [ -e nolog ] && { echo 'run: plan: bad'; exit 0; }; echo progress; tr -d '\\n' < "${sample}"; echo; echo '{"schema":"capacitylab.offline-result/1"}' ;;
esac`,
  )
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("k8s", () => {
  it("prints a run whose pods start once, stand apart and hold only what they need", () => {
    const out = print("--namespace", "perf", "--node-selector", "pool=load", "--cpu", "4")
    expect(out.stderr).not.toContain("Error")
    expect(out.code).toBe(0)
    const rows = objects(out.stdout)
    expect(rows.map((row) => row["kind"])).toEqual([
      "Secret",
      "ConfigMap",
      "Service",
      "NetworkPolicy",
      "NetworkPolicy",
      "Job",
      "Job",
    ])
    expect(rows.every((row) => row["metadata"].namespace === "perf")).toBe(true)
    const part = pick(rows, "Job", "-part")["spec"]
    const main = pick(rows, "Job", "-coordinator")["spec"]
    // 60 с плана + 10 мин сбора + 5 мин; координатор держит сводку ещё 10 мин.
    expect([part.activeDeadlineSeconds, main.activeDeadlineSeconds]).toEqual([960, 1560])
    expect([part.completions, part.parallelism, part.completionMode, part.backoffLimitPerIndex]).toEqual([
      5,
      5,
      "Indexed",
      0,
    ])
    expect(main.backoffLimit).toBe(0)
    for (const { template } of [part, main]) {
      expect(template.metadata.annotations["sidecar.istio.io/inject"]).toBe("false")
      expect(template.spec.restartPolicy).toBe("Never")
      const [box] = template.spec.containers
      expect(box.resources.requests).toEqual(box.resources.limits)
      expect(box.securityContext.readOnlyRootFilesystem).toBe(true)
    }
    expect(part.template.spec.nodeSelector).toEqual({ pool: "load" })
    expect(part.template.spec.containers[0].resources.limits).toEqual({ cpu: "4", memory: "2Gi" })
    const [apart] = part.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution
    expect(apart.topologyKey).toBe("kubernetes.io/hostname")
    // Часть видит код, но не ключ координатора.
    const keyOf = (spec: Row) => spec["template"].spec.volumes.find((row: Row) => row["name"] === "key").secret.items
    expect([keyOf(part), keyOf(main)]).toEqual([
      [{ key: "code", path: "code" }],
      [{ key: "identity", path: "identity" }],
    ])
    const policy = pick(rows, "NetworkPolicy", "-part")["spec"]
    expect(policy.egress[2].to).toEqual([{ ipBlock: { cidr: "10.0.0.5/32" } }])
    expect(JSON.parse(pick(rows, "ConfigMap")["data"]["file-0"]).schema).toBe("capacitylab.load-plan/1")
  }, 30_000)

  it("a target with a name: the policy does not pretend to limit it", () => {
    const out = print("--target", "https://shop.corp", "--allow-same-node", "--keep-sidecar")
    const rows = objects(out.stdout)
    expect(pick(rows, "NetworkPolicy", "-part")["spec"].policyTypes).toEqual(["Ingress"])
    const { template } = pick(rows, "Job", "-part")["spec"]
    expect(Object.keys(template.spec.affinity.podAntiAffinity)).toEqual([
      "preferredDuringSchedulingIgnoredDuringExecution",
    ])
    expect(template.metadata.annotations).toBeUndefined()
    expect(rows[0]!["metadata"].namespace).toBeUndefined()
    for (const words of ["--allow-same-node", "--keep-sidecar", "does not limit"]) expect(out.stderr).toContain(words)
  }, 30_000)

  it("written to a file, the text with the key is for its owner only", () => {
    const path = join(dir, "run.yaml")
    writeFileSync(path, "", { mode: 0o644 })
    const file = openSync(path, "w")
    const out = cli(
      [
        "k8s",
        "LOAD",
        "--target",
        "https://10.0.0.5:8443",
        "--image",
        "i",
        "--parts",
        "1",
        "--rps",
        "1",
        "--duration",
        "10s",
      ],
      { stdout: file },
    )
    closeSync(file)
    expect(out.code).toBe(0)
    expect(readFileSync(path, "utf8")).toContain("THE-KEY")
    expect(statSync(path).mode & 0o777).toBe(0o600)
  }, 30_000)

  it("secrets of the target: a name of a Secret, never a value", () => {
    const readme = join(dir, "LOAD/README.md")
    const scenario = join(dir, "LOAD/scenario.arazzo.yaml")
    const [was, had] = [readFileSync(readme, "utf8"), readFileSync(scenario, "utf8")]
    try {
      writeFileSync(readme, was.replace("secrets: []", "secrets: [API_TOKEN]"))
      const env = { API_TOKEN: VALUE }
      const args = [
        "k8s",
        "LOAD",
        "--target",
        "https://10.0.0.5:8443",
        "--image",
        "i",
        "--parts",
        "2",
        "--rps",
        "1",
        "--duration",
        "10s",
      ]
      const refused = cli(args, { env })
      expect(refused.code).toBe(2)
      expect(refused.stdout).toBe("")
      expect(refused.stderr).toContain("API_TOKEN")
      const out = cli([...args, "--secret", "shop-keys"], { env })
      expect(out.code).toBe(0)
      expect(out.stdout + out.stderr).not.toContain(VALUE)
      const spec = pick(objects(out.stdout), "Job", "-part")["spec"].template.spec
      const { secret } = spec.volumes.find((row: Row) => row["name"] === "secrets")
      expect([secret.secretName, secret.items[0].key]).toEqual(["shop-keys", "API_TOKEN"])
      expect(spec.containers[0].args).toContain("--secrets-dir")
      const main = pick(objects(out.stdout), "Job", "-coordinator")["spec"].template.spec
      expect(JSON.stringify(main)).not.toContain("shop-keys")
    } finally {
      writeFileSync(readme, was)
      writeFileSync(scenario, had)
    }
  }, 30_000)

  it("a plan over 900 KiB: a refusal before anything is printed, and a folder for the volume", () => {
    const scenario = join(dir, "LOAD/scenario.arazzo.yaml")
    const had = readFileSync(scenario, "utf8")
    // Данные отдельным файлом: 2 МиБ строк едут с планом.
    const readme = join(dir, "LOAD/README.md")
    const was = readFileSync(readme, "utf8")
    try {
      const rows = Array.from({ length: 40_000 }, (_, i) => `${i},${"x".repeat(50)}`).join("\n")
      Bun.spawnSync(["mkdir", "-p", join(dir, "LOAD/data")])
      writeFileSync(join(dir, "LOAD/data/users.csv"), `id,name\n${rows}\n`)
      writeFileSync(
        readme,
        was.replace("secrets: []", "secrets: []\ndata: {users: {path: data/users.csv, external: true}}"),
      )
      const refused = print()
      expect([refused.code, refused.stdout]).toEqual([2, ""])
      expect(refused.stderr).toContain("--plan-volume")
      const out = print("--plan-volume", "plans")
      expect(out.code).toBe(0)
      expect(out.stderr).toContain("ReadOnlyMany")
      const found = objects(out.stdout)
      expect(found.some((row) => row["kind"] === "ConfigMap")).toBe(false)
      const { name } = found[0]!["metadata"]
      expect(existsSync(join(dir, name, "plan.json"))).toBe(true)
      const [mount] = pick(found, "Job", "-coordinator")["spec"].template.spec.containers[0].volumeMounts
      expect(mount.subPath).toBe(name)
    } finally {
      writeFileSync(readme, was)
      writeFileSync(scenario, had)
      rmSync(join(dir, "LOAD/data"), { recursive: true, force: true })
    }
  }, 30_000)

  it("bad flags are named", () => {
    for (const [flags, word] of [
      [["--namespace", "Perf"], "--namespace"],
      [["--cpu", "two"], "--cpu"],
      [["--node-selector", "pool"], "--node-selector"],
      [["--join-timeout", "2h"], "--join-timeout"],
    ] as const) {
      const out = print(...flags)
      expect([out.code, out.stdout]).toEqual([2, ""])
      expect(out.stderr).toContain(word)
    }
  }, 60_000)
})

describe("k8s-result", () => {
  const take = () => cli(["k8s-result", "0123456789", "--namespace", "perf", "--summary", "taken.json"])

  it("the image is still pulled, then the connection breaks: the Job goes on, so does the waiting", () => {
    writeFileSync(join(dir, "silent"), "")
    writeFileSync(join(dir, "broken"), "")
    const out = take()
    rmSync(join(dir, "silent"))
    expect(out.stderr).toContain("waiting to start: ContainerCreating")
    expect(out.stderr).toContain("fetch-result: connection reset")
    expect(out.stderr).toContain("not over yet")
    expect(out.stderr).not.toContain("left no summary")
    expect(out.stdout).toContain("4200 reqs")
    for (const name of ["asked", "over", "taken.json"]) rmSync(join(dir, name))
  }, 60_000)

  it("waits for the end of the run, takes the summary from the coordinator, then from its log", () => {
    const first = take()
    expect(first.stderr).toContain("not over yet")
    expect(first.stdout).toContain("4200 reqs")
    expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe("2")
    expect(JSON.parse(readFileSync(join(dir, "taken.json"), "utf8")).schema).toBe("capacitylab.summary/2")
    expect(readFileSync(join(dir, "kubectl.log"), "utf8")).toContain(
      "-n perf port-forward service/loadgen-0123456789 :7443",
    )
    writeFileSync(join(dir, "gone"), "")
    rmSync(join(dir, "taken.json"))
    expect(take().stdout).toContain("4200 reqs")
    expect(existsSync(join(dir, "taken.json"))).toBe(true)
  }, 60_000)

  it("no such run, a run without a summary", () => {
    writeFileSync(join(dir, "gone"), "")
    writeFileSync(join(dir, "nolog"), "")
    writeFileSync(join(dir, "ended"), "")
    const none = take()
    expect(none.code).not.toBe(0)
    expect(none.stderr).toContain("run: plan: bad")
    expect(cli(["k8s-result", "ffffffffff"]).stderr).toContain("There is no run ffffffffff")
    expect(cli(["k8s-result", "../x"]).code).toBe(2)
  }, 60_000)

  it("the engine in Go: a refusal that names the reason, not a list of its commands", () => {
    for (const name of ["gone", "ended"]) rmSync(join(dir, name), { force: true })
    writeFileSync(join(dir, "nolog"), "")
    script(
      "go-engine",
      `echo "usage: capacitylab-engine run [--plan FILE --summary FILE] | version | check" >&2; exit 2`,
    )
    const env = { CAPACITYLAB_ENGINE_BIN: join(dir, "go-engine") }
    const printed = cli(
      [
        "k8s",
        "LOAD",
        "--target",
        "https://10.0.0.5:8443",
        "--image",
        "i",
        "--parts",
        "1",
        "--rps",
        "1",
        "--duration",
        "10s",
      ],
      { env },
    )
    const taken = cli(["k8s-result", "0123456789", "--summary", "go.json"], { env })
    for (const out of [printed, taken]) {
      expect(out.code).not.toBe(0)
      expect(out.stdout).toBe("")
      expect(out.stderr).toContain("only the engine in Blood")
      expect(out.stderr).not.toContain("usage:")
    }
  }, 60_000)
})
