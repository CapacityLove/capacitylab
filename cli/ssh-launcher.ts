// `run --hosts`: the operator's own machines over the system `ssh`. It copies the engine to every machine, keeps the
// coordinator on 127.0.0.1 and gives each machine a way to it through `ssh -R`. The remote commands below never change:
// every value goes through stdin, so `ps` on a machine shows neither the code of the run nor a secret.
import { type ChildProcess, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { MAX_PARTS } from "../shared/run-limits.js"
import { type EngineMachines, lineSplitter } from "./engine-process.js"

export type SshNode = Readonly<{
  host: string
  weight: number
  /** A file on that machine. */
  secrets?: string
}>

/** A machine that does not answer for so long is not taken. */
const ANSWER_MS = 15_000
const COPY_MS = 300_000
/** `END` waits for the engine at most 25 s. */
const END_MS = 40_000
const HOST = /^(?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9_][\w.:-]*$/u

/** The hosts file: `[user@]host [weight] [secrets file on that machine]` a line. */
export function parseHosts(text: string): Result.Result<readonly SshNode[], string> {
  const nodes: SshNode[] = []
  const machines = new Set<string>()
  for (const [i, raw] of text.split("\n").entries()) {
    const [host, weight = "1", secrets, ...rest] = raw.replace(/#.*/u, "").trim().split(/\s+/u)
    if (!host) continue
    const bad = (why: string) => Result.fail(`--hosts, line ${i + 1}: ${why}`)
    // `ssh` would read a name with a leading "-" as its own flag.
    if (!HOST.test(host)) return bad(`"${host}" is not a machine for ssh: write host or user@host`)
    if (!/^\d+$/u.test(weight) || Number(weight) < 1 || Number(weight) > 100)
      return bad(`the weight of ${host} must be a whole number from 1 to 100, not "${weight}"`)
    if (secrets !== undefined && !secrets.startsWith("/"))
      return bad(`the secrets file of ${host} must be a full path on that machine`)
    if (rest.length > 0) return bad("a line is: host, weight, secrets file")
    const machine = host.slice(host.indexOf("@") + 1).toLowerCase()
    if (machines.has(machine)) return bad(`${machine} is listed twice: one machine is one part`)
    machines.add(machine)
    nodes.push({ host, weight: Number(weight), ...(secrets === undefined ? {} : { secrets }) })
  }
  if (nodes.length === 0) return Result.fail("--hosts: the file names no machine")
  return nodes.length > MAX_PARTS
    ? Result.fail(`--hosts names ${nodes.length} machines, at most ${MAX_PARTS} share a run`)
    : Result.succeed(nodes)
}

// One line each, without a single quote or "!": the login shell on that side may be any.
// `:?` stops the shell on an empty value, before it could delete or write somewhere else.
const CACHE = "d=${HOME:?}/.cache/capacitylab"
const PROBE = "command -v sha256sum >/dev/null && s=yes || s=no; echo capacitylab-node $(uname -s) $(uname -m) $s"
/** stdin: where, the sum, then the bytes, sent only after `need`. */
const PUT = [
  "umask 077",
  CACHE,
  'read -r at; read -r sum; f=${d:?}/${at:?}; mkdir -p "${f%/*}" || exit 1',
  'same() { set -- $(sha256sum < "$1"); [ "$1" = "$sum" ]; }',
  'if [ -f "$f" ] && same "$f"; then echo capacitylab-have; exit 0; fi',
  "echo capacitylab-need",
  'if cat > "$f.$$" && same "$f.$$" && chmod 700 "$f.$$" && mv -f "$f.$$" "$f"; then echo capacitylab-have; exit 0; fi',
  'rm -f "${f:?}.$$"; echo "the file did not arrive whole" >&2; exit 1',
].join("; ")
/** stdin: the engine's sum, the run, the port of the tunnel, the name, the secrets file, targets, an empty line, the code. */
const JOIN = [
  "umask 077",
  CACHE,
  "read -r sum; read -r run; read -r port; read -r name; read -r secrets",
  'w=${d:?}/run-${run:?}; mkdir -p "$w/data" || exit 1; set --',
  'while read -r t && [ -n "$t" ]; do set -- "$@" --allow-target "$t"; done',
  'if [ -n "$secrets" ]; then set -- "$@" --secrets "$secrets"; fi',
  'echo $$ > "$w/pid"',
  'exec "$d/$sum/capacitylab-engine" join "127.0.0.1:$port" --code-file - --name "$name" --data-dir "$w/data" --summary "$w/part.json" "$@" >&2',
].join("; ")
/** stdin: the run, the sum to delete or an empty line. A machine that lost the tunnel is still finishing: it is waited for. */
const END = [
  CACHE,
  'read -r run; read -r sum; w=${d:?}/run-${run:?}; p=$(cat "$w/pid" 2>/dev/null); i=0',
  'runs() { case "$(readlink "/proc/$p/exe" 2>/dev/null)" in */capacitylab/*/capacitylab-engine*) return 0;; esac; return 1; }',
  'while [ -n "$p" ] && runs && [ $i -lt 25 ]; do i=$((i+1)); [ $i -eq 20 ] && kill "$p"; sleep 1; done',
  'if [ -n "$p" ] && runs; then kill -9 "$p"; fi',
  'echo capacitylab-summary; if [ -f "$w/part.json" ]; then cat "$w/part.json"; fi',
  'rm -rf "${d:?}/run-${run:?}"',
  'if [ -n "$sum" ]; then rm -rf "${d:?}/${sum:?}"; rmdir "$d" 2>/dev/null; fi; exit 0',
].join("; ")

function sshArgs(host: string, script: string, port?: string): string[] {
  const tunnel =
    port === undefined
      ? []
      : [
          // A connection of its own: a shared one would keep the tunnel after this process is gone.
          ...["-o", "ControlPath=none", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=5"],
          // The number of the port comes as an INFO line.
          ...["-o", "LogLevel=INFO", "-R", `127.0.0.1:0:127.0.0.1:${port}`],
        ]
  const own = ["-T", "-o", "BatchMode=yes", "-o", `ConnectTimeout=${ANSWER_MS / 1000}`]
  return [...own, ...tunnel, "--", host, `/bin/sh -c '${script}'`]
}

const quoted = (arg: string) => (/^[\w@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)

/** `--dry-run`: what would be started here, in order. */
export const sshCommands = (nodes: readonly SshNode[]): string[] =>
  nodes.flatMap(({ host }) =>
    [sshArgs(host, PROBE), sshArgs(host, PUT), sshArgs(host, JOIN, "PORT"), sshArgs(host, END)].map((args) =>
      ["ssh", ...args].map(quoted).join(" "),
    ),
  )

type Said = Readonly<{ code: number; out: string; err: string }>
type Session = Readonly<{
  child: ChildProcess
  send: (data: string | Uint8Array, last?: boolean) => void
  done: Promise<Said>
}>

function openSession(
  args: readonly string[],
  on: Readonly<{ line?: (l: string) => void; error?: (l: string) => void; limitMs?: number }> = {},
): Session {
  // Its own process group: Ctrl+C is for the coordinator, which stops the machines through these tunnels.
  const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], detached: true })
  const [out, err]: [string[], string[]] = [[], []]
  child.stdout.setEncoding("utf8").on("data", (text: string) => out.push(text))
  if (on.line) child.stdout.on("data", lineSplitter(on.line))
  child.stderr.setEncoding("utf8").on("data", (text: string) => err.push(text))
  if (on.error) child.stderr.on("data", lineSplitter(on.error))
  // The other side may leave before it has read everything: its exit code tells why.
  child.stdin.on("error", () => {})
  const done = Promise.withResolvers<Said>()
  let late = false
  const timer =
    on.limitMs === undefined
      ? undefined
      : setTimeout(() => {
          late = true
          child.kill("SIGKILL")
        }, on.limitMs)
  child.on("error", (cause) => {
    clearTimeout(timer)
    done.resolve({ code: 1, out: "", err: `cannot start ssh: ${cause.message}` })
  })
  child.on("close", (code) => {
    clearTimeout(timer)
    const why = late ? `no answer in ${on.limitMs! / 1000} s` : err.join("").trim()
    done.resolve({ code: code ?? 1, out: out.join(""), err: why })
  })
  return {
    child,
    done: done.promise,
    send: (data, last = false) => {
      child.stdin.write(data)
      if (last) child.stdin.end()
    },
  }
}

const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? ""
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** Machine types as `uname -m` names them, by the header of an ELF file. */
const ELF: Readonly<Record<number, string>> = { 62: "x86_64", 183: "aarch64" }

/** The engine for this type of machine: the one this CLI runs, or its neighbour `<engine>-<uname -m>`. */
function engineFor(engineBin: string, machine: string): Uint8Array | undefined {
  for (const path of [engineBin, `${engineBin}-${machine}`]) {
    if (!existsSync(path)) continue
    const bytes = readFileSync(path)
    if (bytes.toString("latin1", 0, 4) === "\x7fELF" && ELF[bytes.readUInt16LE(18)] === machine) return bytes
  }
  return undefined
}

export type SshRun = Readonly<{
  nodes: readonly SshNode[]
  runId: string
  /** A path, not a name to look up. */
  engineBin: string
  /** HOST:PORT the load goes to: a machine with secrets sends them nowhere else. */
  targets: readonly string[]
  needsSecrets: boolean
  sendSecrets: boolean
  joinTimeout?: string
  dataPaths: Readonly<Record<string, string>>
  /** Where the logs and the summaries of the machines go. */
  partsDir: string
  /** Delete the engine from the machines too. */
  clean: boolean
  say: (line: string) => void
}>

/** What the coordinator's process gets: `onOutput` reads its log for the port and for who has come. */
export type SshCoordinator = Readonly<{
  machines: EngineMachines
  signal: AbortSignal
  onOutput: (chunk: string) => void
}>

const notStarted = (why: string) => new Error(`The run has not started, no request was sent:\n${why}`)

/** Copies the engine, starts the coordinator with `coordinate`, brings every machine to it, collects what they left. */
export async function runOverSsh<A>(
  run: SshRun,
  coordinate: (coordinator: SshCoordinator) => Promise<A>,
  onOutput: (chunk: string) => void,
): Promise<A> {
  const { nodes, runId } = run
  const open = new Set<Session>()
  const session = (...of: Parameters<typeof openSession>) => {
    const started = openSession(...of)
    open.add(started)
    void started.done.then(() => open.delete(started))
    return started
  }
  const closeAll = () => {
    for (const { child } of open) child.kill("SIGTERM")
  }
  let interrupted = false
  const onSignal = () => {
    interrupted = true
    closeAll()
  }

  /** Every machine at once; the refusal names all that are no good, not the first. */
  const everywhere = async <B>(what: (node: SshNode, i: number) => Promise<Result.Result<B, string>>) => {
    const got = await Promise.all(nodes.map(what))
    if (interrupted) throw notStarted("  it was stopped")
    const bad = got.flatMap((r, i) => (Result.isFailure(r) ? [`  ${nodes[i]!.host}: ${r.failure}`] : []))
    if (bad.length > 0) throw notStarted(bad.join("\n"))
    return got.map((r) => Result.getOrThrow(r))
  }
  const put = async (host: string, at: string, bytes: Uint8Array): Promise<Result.Result<string, string>> => {
    const sum = sha256(bytes)
    const copy: Session = session(sshArgs(host, PUT), {
      limitMs: COPY_MS,
      line: (line) => {
        if (line === "capacitylab-need") copy.send(bytes, true)
      },
    })
    copy.send(`${at}\n${sum}\n`)
    const { code, err } = await copy.done
    return code === 0 ? Result.succeed(sum) : Result.fail(lastLine(err) || `the copy ended with code ${code}`)
  }
  const probe = () =>
    everywhere(async ({ host }) => {
      const { out, err } = await session(sshArgs(host, PROBE), { limitMs: ANSWER_MS }).done
      const [, system, machine, sums] = /^capacitylab-node (\S+) (\S+) (\S+)$/mu.exec(out) ?? []
      if (system === undefined || machine === undefined) return Result.fail(lastLine(err) || "no answer")
      if (sums !== "yes") return Result.fail("there is no sha256sum on it")
      const engine = system === "Linux" ? engineFor(run.engineBin, machine) : undefined
      return engine === undefined
        ? Result.fail(`no engine for ${system} ${machine} next to ${run.engineBin}`)
        : Result.succeed(engine)
    })
  /** Sums of the engines, one a machine. */
  const copyAll = (engines: readonly Uint8Array[]) =>
    everywhere(async ({ host }, i) => {
      for (const [name, path] of Object.entries(run.dataPaths)) {
        const table = await put(host, `run-${runId}/data/${name}`, readFileSync(path))
        if (Result.isFailure(table)) return Result.fail(`${name}: ${table.failure}`)
      }
      return put(host, `${sha256(engines[i]!)}/capacitylab-engine`, engines[i]!)
    })

  const own = mkdtempSync(join(tmpdir(), "capacitylab-ssh-"))
  const codeFile = join(own, "code")
  const stop = new AbortController()
  let failure: string | undefined
  /** Known once something may lie on the machines. */
  let engines: readonly Uint8Array[] | undefined
  const fileOf = (i: number, kind: string) =>
    join(run.partsDir, `${i + 1}-${nodes[i]!.host.replaceAll(/[^\w.@-]/gu, "_")}.${kind}`)

  /** Opens every tunnel, then lets the machines in; `taken[i]` tells that the coordinator has given part `i`. */
  const bring = async (port: string, sums: readonly string[], taken: ReadonlyArray<Promise<void>>) => {
    const tunnels = nodes.map(({ host }, i) => {
      const remote = Promise.withResolvers<string>()
      const log = fileOf(i, "log")
      writeFileSync(log, "", { mode: 0o600 })
      const tunnel = session(sshArgs(host, JOIN, port), {
        error: (line) => {
          appendFileSync(log, `${line}\n`)
          const given = /^Allocated port (\d+) for remote forward/u.exec(line)?.[1]
          if (given !== undefined) remote.resolve(given)
        },
      })
      const gone = tunnel.done.then(({ code, err }): never => {
        throw new Error(`${host}: ${lastLine(err) || `ssh ended with code ${code}`}`)
      })
      // After the start a lost machine is the coordinator's business.
      gone.catch(() => {})
      return { tunnel, given: remote.promise, gone }
    })
    const code = readFileSync(codeFile, "utf8")
    const anyGone = Promise.race(tunnels.map(({ gone }) => gone))
    anyGone.catch(() => {})
    // In turn: the part's number and with it the weight go to whoever comes first.
    for (const [i, { tunnel, given }] of tunnels.entries()) {
      const { host, secrets } = nodes[i]!
      const limited = run.needsSecrets || secrets !== undefined ? run.targets : []
      const values = [
        sums[i]!,
        runId,
        await Promise.race([given, anyGone]),
        host.slice(-64),
        secrets ?? "",
        ...limited,
        "",
      ]
      tunnel.send(`${values.join("\n")}\n${code}`, true)
      await Promise.race([taken[i]!, anyGone])
    }
  }

  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)
  process.on("exit", closeAll)
  try {
    mkdirSync(run.partsDir, { recursive: true, mode: 0o700 })
    run.say(`Checking ${nodes.length} machines and copying the engine: ${nodes.map(({ host }) => host).join(", ")}`)
    engines = await probe()
    const sums = await copyAll(engines)
    const taken = nodes.map(() => Promise.withResolvers<void>())
    const read = lineSplitter((line) => {
      // Nobody has to carry the code by hand here.
      if (!line.startsWith("coordinator: the code is in ")) onOutput(`${line}\n`)
      const part = / joined as part (\d+),/u.exec(line)?.[1]
      if (part !== undefined) taken[Number(part) - 1]?.resolve()
      const port = /^coordinator: listening on 127\.0\.0\.1:(\d+)/u.exec(line)?.[1]
      if (port === undefined) return
      const came = taken.map(({ promise }) => promise)
      bring(port, sums, came).catch((cause: Error) => {
        failure = cause.message
        stop.abort()
      })
    })
    // From here the signals are the coordinator's.
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    const result = await coordinate({
      machines: {
        parts: nodes.length,
        listen: "127.0.0.1:0",
        codeFile,
        weights: nodes.map(({ weight }) => weight).join(","),
        ...(run.joinTimeout === undefined ? {} : { joinTimeout: run.joinTimeout }),
        sendSecrets: run.sendSecrets,
      },
      signal: stop.signal,
      onOutput: read,
    })
    if (failure !== undefined) throw notStarted(`  ${failure}`)
    return result
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    if (engines !== undefined) {
      await Promise.all(
        nodes.map(async ({ host }, i) => {
          const last = session(sshArgs(host, END), { limitMs: END_MS })
          last.send(`${runId}\n${run.clean ? sha256(engines![i]!) : ""}\n`, true)
          const { code, out, err } = await last.done
          const summary = out.split("capacitylab-summary\n")[1] ?? ""
          if (summary !== "") writeFileSync(fileOf(i, "json"), summary, { mode: 0o600 })
          if (code !== 0) run.say(`warning: ${host} was not cleaned up: ${lastLine(err)}`)
        }),
      )
      run.say(`Logs and summaries of the machines: ${run.partsDir}`)
    }
    closeAll()
    process.off("exit", closeAll)
    rmSync(own, { recursive: true, force: true })
  }
}
