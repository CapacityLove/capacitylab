// Runs from this machine, with no account and no call to CapacityLab: compiles LOAD/, runs the plan with the engine
// (`capacitylab-engine run --plan --summary`), compares against a --baseline summary.json, evaluates --gate and renders
// HTML and Markdown. Both programs carry these commands: `capacitylab-load local …` and the image
// `capacitylab-load-enterprise …` (enterprise/Dockerfile).
import { samplesEstimate, samplesSetting } from "./raw-samples.js"
import { secretDataOf, secretDataSlots } from "./secret-data.js"
import { LOCAL_SECRET_ROWS_BYTES } from "../shared/program/secret-table.js"
import { PASSED } from "./exit-codes.js"
import { didYouMean } from "../shared/analysis/suggest.js"
import { readSavedRun, summaryFileOf } from "./saved-run.js"
import { liveFlags, livePlanOf, withLive } from "./live-view.js"
import { openLivePage } from "./live-server.js"
import {
  liveFailuresOf,
  liveProgressOf,
  type LiveStage,
  mergeLiveStages,
  progressSnapshotOf,
} from "../shared/analysis/progress.js"
import { Clock, Effect, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { requirementsOf } from "../shared/requirements.js"
import { CompileSpecError, LoadFolderError, LocalRunError, UsageError } from "./errors.js"
import { formatLoadFolderRefusal, readLoadFolder, refusalIssues } from "./folder.js"
import { runEnding } from "../shared/analysis/ending.js"
import { evaluateGate, printWarned, renderMarkdown, STOPPED_BY_SIGNAL } from "./gate.js"
import { initLoadFolder } from "./init.js"
import { once } from "node:events"
import { appendFileSync, fchmodSync, fstatSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs"
import { branchArgs, branchLines } from "./debug-branches.js"
import { debugOutputFlags, debugOutputsOf, endingWith, writeDebugOutputs } from "./debug-outputs.js"
import { debugView, failureCauses, journalLine } from "./debug-view.js"
import { describeCeiling, measureCeiling } from "./ceiling.js"
import { type LocalRunOptions, localRunId, offlineBaseline, runLoadLocally } from "./local-runner.js"
import { parseHosts, runOverSsh, sshCommands } from "./ssh-launcher.js"
import { targetPlaces } from "../shared/target-urls.js"
import { aboutRun, addData, endWith, judged, printEnvelope, warning } from "./output.js"
import { renderRunHtmlReport } from "./report.js"
import { jsonText, writeResultFile } from "./result-file.js"
import { printResult } from "./commands/print.js"
import { coordinatorKey, k8sNextSteps, k8sResult, k8sValues, k8sValuesYaml, k8sYaml, writeAside } from "./k8s.js"
import { randomBytes } from "node:crypto"
import { gitEdits } from "./git-edits.js"
import { buildOf, clientInfoOf, settingsOf, withoutSecrets } from "./passport.js"
import { printAdvice, strictFlag } from "./lint/print.js"
import {
  buildCompileOptions,
  compileFlags,
  type CompileFlags,
  dataFlag,
  debugFile,
  debugFileOf,
  gateRequested,
  setupArgs,
  setupFlags,
  stopGraceFlag,
  effectiveGate,
  existingFile,
  gateFlags,
  optional,
  printGate,
  profileOf,
  repeated,
  secretSources,
  secretDataFlag,
  secretsFile,
  text,
  toggle,
  usage,
  verdictFlags,
  viewFlags,
  viewOf,
} from "./run-options.js"
import { formatSampleWarnings, sampleWarningsForCompiled } from "./samples.js"
import { describeSearch, searchStages } from "./search.js"
import { resolveSecretsEffect } from "./secrets.js"
import { metricsOfRun, resolveServerMetrics } from "./server-metrics.js"
import type { CloudRunState } from "./cloud-runner.js"
import { compileExecutionSpec, estimateTargets, searchStopConditions, type CompiledExecutionSpec } from "./spec.js"
import { basename, resolve } from "node:path"
import { prepareFolder } from "./prepare-command.js"
import { MAX_PARTS } from "../shared/run-limits.js"
import { checkWithEngine, type EngineMachines } from "./engine-process.js"
import { parseTags } from "./tags.js"
import { describeTelemetry, telemetryFromEnv } from "./telemetry.js"
import { folderInputs } from "./variables.js"
import { confirmEnvironment, withEnvironment } from "./environments.js"
import { selectWorkflows } from "./select-workflows.js"
import { cliEnv, optionalText } from "./env.js"
import { localEngine } from "./local-engine.js"

const loadDir = Argument.String("LOAD-dir").pipe(Argument.withDescription("The LOAD/ folder"))

const readFolder = Effect.fnUntraced(function* (dir: string, flags?: CompileFlags, tables: readonly string[] = []) {
  const inputs = flags === undefined ? undefined : yield* usage(folderInputs(flags, tables))
  const read = readLoadFolder(dir, inputs)
  // Программ этот CLI не запускает, а карту сайта читает сам.
  const asked = Result.isFailure(read) && read.failure.code === "commands_not_allowed" ? read.failure : undefined
  const parsed =
    asked === undefined || asked.commands.some(({ sitemap }) => sitemap === undefined)
      ? read
      : readLoadFolder(dir, {
          ...inputs!,
          prepared: yield* prepareFolder(resolve(dir), asked.commands, asked.secrets, { allow: false, ask: false }),
        })
  if (Result.isFailure(parsed))
    return yield* new LoadFolderError({
      message: formatLoadFolderRefusal(parsed.failure),
      issues: refusalIssues(parsed.failure),
    })
  return parsed.success
})

const init = Command.make(
  "init",
  {
    dir: loadDir,
    app: text("app", "<name>", "Application label written into LOAD/README.md"),
    force: toggle("force", "Overwrite existing README.md / scenario.arazzo.yaml"),
  },
  Effect.fnUntraced(function* ({ dir, app, force }) {
    const res = initLoadFolder(dir, { application: app, force })
    if (Result.isFailure(res)) {
      console.error(res.failure)
      return yield* endWith({ reason: "usage", legacy: 1 })
    }
    console.log(`Created ${res.success.dir}`)
  }),
).pipe(Command.withDescription("Create a minimal runnable LOAD/ starter folder"))

const check = Command.make(
  "check",
  {
    dir: loadDir,
    strict: strictFlag,
    compile: compileFlags,
    data: dataFlag,
    engine: toggle(
      "engine",
      "Also build the plan with the engine and say what it needs on this machine: files, ports, memory. No load, no connections",
    ),
  },
  Effect.fnUntraced(function* ({ dir, engine, compile, data, strict }) {
    const folder = yield* readFolder(dir, compile, data)
    console.log(`OK  ${folder.arazzoPath} (${folder.workload.businessOperations.length} workflows)`)
    addData({ workflows: folder.workload.businessOperations.map(({ id, steps }) => ({ id, steps: steps.length })) })
    yield* printAdvice(folder, strict)
    if (!engine) return
    const engineBin = yield* localEngine
    const profile = profileOf(compile, compile.profile ? folder.profiles?.[compile.profile] : undefined)
    const compiled = compileExecutionSpec(folder, yield* usage(buildCompileOptions(compile, profile)))
    if (Result.isFailure(compiled)) return yield* new CompileSpecError({ message: compiled.failure })
    const seen = checkWithEngine(engineBin, compiled.success.plan)
    if (typeof seen === "string") return yield* new CompileSpecError({ message: seen })
    console.log(
      `OK  engine: up to ${seen.plan.peakRps} it/s, up to ${seen.plan.connections} connections (${seen.plan.connections_basis})`,
    )
    for (const warning of seen.warnings) console.log(`warning: ${warning}`)
  }),
).pipe(Command.withDescription("Validate a LOAD/ folder"))

/** A new file for the engine's log: each line with the time it came. A disk that fails later costs the log, not the run. */
const logFile = (path: string) =>
  Effect.try({
    try: () => writeFileSync(path, "", { mode: 0o600, flag: "wx" }),
    catch: (cause) => new UsageError({ message: `--log ${path}: ${cause instanceof Error ? cause.message : cause}` }),
  }).pipe(
    Effect.map(() => {
      let failed = false
      return (chunk: string) => {
        if (failed) return
        const at = new Date().toISOString()
        try {
          appendFileSync(path, chunk.trimEnd().replace(/^/gmu, `${at} `) + "\n")
        } catch (cause) {
          failed = true
          console.error(`  warning: ${warning("log_not_written", `${path}: ${String(cause)}; the run goes on`)}`)
        }
      }
    }),
  )

/** Causes of failures a finished run prints; the file has all of them. */
const MAX_CAUSES = 10

/** `run --machines`: several of the operator's machines share the run, this one coordinates. */
const machineFlags = {
  machines: optional(
    Flag.Int("machines").pipe(
      Flag.withMetavar("<n>"),
      Flag.withDescription("Split the run between n of your machines; this one only coordinates (needs --listen)"),
    ),
  ),
  listen: text("listen", "<addr:port>", "Where the machines come: a private address, or 127.0.0.1 behind ssh -R"),
  codeFile: text("code-file", "<path>", "Where to write the code of the run that every machine needs (mode 0600)"),
  weights: text("weights", "<a,b,c>", "Shares of the machines (default: equal)"),
  hosts: existingFile(
    "hosts",
    "<path>",
    "Split the run between the machines of this file through ssh: a line is [user@]host, weight, secrets file there. The engine is copied to them",
  ),
  dryRun: toggle("dry-run", "(--hosts) Print the ssh commands and start nothing"),
  clean: toggle("clean", "(--hosts) Delete the engine from the machines after the run too"),
  joinTimeout: text("join-timeout", "<d>", "How long to wait for the machines (default 180s)"),
  sendSecrets: toggle(
    "send-secrets",
    "Send the secret values to the machines; by default every machine brings its own",
  ),
}

const machinesOf = (
  flags: Readonly<{
    machines: number | undefined
    listen: string | undefined
    codeFile: string | undefined
    weights: string | undefined
    joinTimeout: string | undefined
    sendSecrets: boolean
    hosts: string | undefined
  }>,
  runId: string,
  certificates: Readonly<{ caCert: string | undefined; clientCert: string | undefined }>,
): Result.Result<EngineMachines | undefined, string> => {
  const { machines: parts, listen, codeFile, weights, joinTimeout, sendSecrets } = flags
  if (flags.hosts !== undefined)
    return parts === undefined && listen === undefined && codeFile === undefined && weights === undefined
      ? certificates.caCert === undefined && certificates.clientCert === undefined
        ? Result.succeed(undefined)
        : Result.fail("With --hosts the certificates of the target are not sent: start `join` by hand (--machines).")
      : Result.fail(
          "--hosts names the machines and their weights: drop --machines, --listen, --code-file and --weights.",
        )
  if (parts === undefined)
    return listen === undefined && codeFile === undefined && weights === undefined && !sendSecrets
      ? Result.succeed(undefined)
      : Result.fail("--listen, --code-file, --weights and --send-secrets go with --machines.")
  if (parts < 1 || parts > MAX_PARTS) return Result.fail(`--machines must be from 1 to ${MAX_PARTS}.`)
  if (listen === undefined) return Result.fail("--machines needs --listen ADDR:PORT, where the machines come.")
  if (certificates.caCert !== undefined || certificates.clientCert !== undefined)
    return Result.fail("With --machines the certificates of the target belong to `join` on every machine.")
  return Result.succeed({
    parts,
    listen,
    codeFile: codeFile ?? `capacitylab-${runId}.code`,
    ...(weights === undefined ? {} : { weights }),
    ...(joinTimeout === undefined ? {} : { joinTimeout }),
    sendSecrets,
  })
}

/** What the secrets file of a machine needs: the engine asks for the slots, the operator knows the names. */
const slotLines = ({ secretSlots }: CompiledExecutionSpec): string[] =>
  Object.entries(secretSlots).map(([name, slot]) => `  its secrets file (JSON) needs "${slot}": the value of ${name}`)

/** What to do on the other machines. */
const machineLines = (machines: EngineMachines, compiled: CompiledExecutionSpec): string[] => {
  const { secretSlots: slots, dataPaths = {} } = compiled
  return [
    `Copy ${machines.codeFile} to each of ${machines.parts} machines and run there:`,
    `  capacitylab-engine join ${machines.listen} --code-file ${basename(machines.codeFile)} --allow-target HOST[:PORT]${machines.sendSecrets || Object.keys(slots).length === 0 ? "" : " --secrets FILE"}${Object.keys(dataPaths).length === 0 ? "" : " --data-dir DIR"}`,
    ...Object.entries(dataPaths).map(([name, path]) => `  its DIR needs ${path} under the name ${name}`),
    ...(machines.sendSecrets ? [] : slotLines(compiled)),
  ]
}

const run = Command.make(
  "run",
  {
    dir: loadDir,
    yes: toggle("yes", "Load an environment with `confirm: true` without asking"),
    compile: compileFlags,
    data: dataFlag,
    debugFile,
    debugOutputs: debugOutputFlags,
    branch: repeated(
      "branch",
      "<step=branch>",
      "(--debug) Take this branch of a `choose`, or yes/no of a `probability` (repeatable), whatever its weight",
    ),
    allBranches: toggle(
      "all-branches",
      "(--debug) Make as many passes as it takes to go through every branch, 64 at most a workflow",
    ),
    setup: setupFlags,
    stopGrace: stopGraceFlag,
    gate: gateFlags,
    secretsFile,
    secretSources,
    secretData: secretDataFlag,
    caCert: existingFile("ca-cert", "<path>", "Corporate root CA PEM bundle, trusted on top of the system roots"),
    clientCert: existingFile("client-cert", "<path>", "mTLS client certificate PEM (requires --client-key)"),
    clientKey: existingFile("client-key", "<path>", "mTLS client private key PEM (requires --client-cert)"),
    sourceAddresses: text(
      "source-addresses",
      "<list>",
      "Local addresses the connections leave from, in turn: addresses, networks (10.0.0.0/28), interface names or `auto`, comma-separated. For a target that limits one client address, and for more ports",
    ),
    tlsKeylog: text(
      "tls-keylog",
      "<path>",
      "Append the TLS keys of the connections to the targets to this file, for Wireshark (default: $SSLKEYLOGFILE). With a packet capture it decrypts the traffic: delete it when done",
    ),
    profileSelf: text(
      "profile-self",
      "<path.jsonl>",
      "Write where the time of the engine's threads goes, a line a second per thread: for a generator that is itself short of CPU",
    ),
    noProxy: toggle(
      "no-proxy",
      "Do not use the proxy of the environment (HTTP_PROXY, HTTPS_PROXY, NO_PROXY); `proxy` in LOAD/ still works",
    ),
    summary: text("summary", "<path.json>", "Write summary JSON (can be reused as --baseline later)"),
    failures: text(
      "failures",
      "<path.jsonl>",
      "The failed requests of steps with `capture`, readable by you alone (default: <summary>.failures.jsonl, or capacitylab-failures-<run>.jsonl)",
    ),
    captures: text(
      "captures",
      "<folder>",
      "Where to write the files of `captures` (default: <summary>.<name>.<format>, or capacitylab-<run>.<name>.<format>)",
    ),
    detail: text(
      "detail",
      "<path.jsonl.gz>",
      "Also write every second of every step to this file (up to 64 MiB); with `detail: true` in the LOAD/ folder it goes beside the summary",
    ),
    samples: text(
      "samples",
      "<path.jsonl.zst>",
      "Also write every request to this file, a row each: .jsonl or .csv, then .gz or .zst",
    ),
    samplesOnly: text("samples-only", "<errors|>500ms>", "Only the failed or the slow requests"),
    samplesSteps: text("samples-steps", "<a,b>", "Only the requests of these steps"),
    samplesShare: text("samples-share", "<0.1>", "Only this share of the iterations, each whole"),
    samplesMax: text("samples-max", "<2GiB>", "Most bytes of the files of raw requests (1GiB)"),
    overwrite: toggle("overwrite", "Replace the files of --samples from another run"),
    log: text(
      "log",
      "<path.log>",
      "Also write the engine's log lines, with their time, to this file, readable by you alone",
    ),
    verdict: verdictFlags,
    view: viewFlags,
    live: liveFlags,
    page: optional(
      Flag.Int("live").pipe(
        Flag.withOptionalValue("0"),
        Flag.withMetavar("<port>"),
        Flag.withDescription(
          "Show the run in the browser while it goes, then its report: a page on 127.0.0.1 only, on a free port or on =PORT. Nothing can be changed from it",
        ),
      ),
    ),
    pageKeep: toggle("live-keep", "(--live) Keep the page with the report open until Ctrl+C"),
    report: text("report", "<path.html>", "Write a standalone HTML report locally"),
    markdown: text("markdown", "<path.md>", "Write a Markdown summary (for MR/PR or ticket)"),
    baseline: text("baseline", "<summary.json>", "Compare locally against a previous summary JSON file"),
    machineFlags,
    allowParallel: toggle("allow-parallel", "Run next to another run on this machine; both reports are marked"),
    tag: repeated("tag", "<t>", "Tag this run in the local report (repeatable)"),
    otel: toggle(
      "otel",
      "Export the run live to your OTLP receiver from OTEL_EXPORTER_OTLP_ENDPOINT (https) and OTEL_EXPORTER_OTLP_HEADERS (passed to the engine like secrets); replaces x-capacitylab-load.telemetry. --ca-cert is trusted for the receiver too",
    ),
  },
  Effect.fnUntraced(function* (given) {
    if (given.gate.failOnSlo) printEnvelope()
    judged({})
    const env = yield* cliEnv
    const engineBin = yield* localEngine
    const keylogPath = given.tlsKeylog ?? (yield* Effect.orDie(optionalText("SSLKEYLOGFILE")))
    const whole = yield* readFolder(given.dir, given.compile, given.data)
    // `before` и `after` исполняет только обычный CLI: молча пропустить их нельзя.
    if (whole.commands.some(({ sitemap }) => sitemap === undefined))
      return yield* new UsageError({
        code: "commands_not_allowed",
        message: "commands_not_allowed: this CLI does not start the `before` and `after` programs of a profile",
      })
    const flags = { ...given, compile: withEnvironment(whole, given.compile) }
    const profileName = flags.compile.profile
    const profile = profileOf(flags.compile, profileName ? whole.profiles?.[profileName] : undefined)
    if (profileName && !profile)
      return yield* new UsageError({
        message: `Unknown profile "${profileName}"${didYouMean(profileName, Object.keys(whole.profiles ?? {}))}.`,
      })
    const runId = localRunId()
    const log = flags.log === undefined ? undefined : yield* logFile(flags.log)
    const journalPath = yield* usage(debugFileOf(flags.compile, flags.debugFile, runId))
    const debugOutputs = yield* usage(debugOutputsOf(flags.debugOutputs, flags.compile.debug))
    const preparation = yield* usage(setupArgs(flags.setup))
    if (flags.setup.onlyTeardown && gateRequested(flags.gate))
      return yield* new UsageError({ message: "--only-teardown measures nothing: drop the gate flags" })
    const { folder, options: built } = yield* usage(
      selectWorkflows(
        whole,
        yield* usage(buildCompileOptions(flags.compile, profile)),
        flags.compile.workflow,
        flags.compile,
      ),
    )
    const gate = flags.setup.onlyTeardown ? undefined : yield* usage(effectiveGate(flags.gate, profile))
    const view = viewOf(flags.view, profile)
    // --otel: the receiver and its headers from the standard OTel variables; the header values travel like secrets.
    const otel = flags.otel ? yield* usage(telemetryFromEnv(env, folder.telemetry)) : undefined
    const samples = yield* usage(samplesSetting(folder.samples, flags))
    const compileOpts = {
      ...built,
      ...(otel === undefined ? {} : { telemetry: otel.telemetry }),
      ...(flags.detail === undefined ? {} : { detail: true }),
      ...(samples === undefined ? {} : { samples }),
    }

    const compiledRes = compileExecutionSpec(folder, compileOpts)
    if (Result.isFailure(compiledRes)) {
      return yield* new CompileSpecError({ message: compiledRes.failure })
    }
    const compiled = compiledRes.success
    const branches = yield* usage(
      branchArgs(
        { branch: flags.branch, allBranches: flags.allBranches, debug: flags.compile.debug !== undefined },
        compiled.plan,
      ),
    )
    yield* confirmEnvironment(folder, compiled.plan, flags.yes)
    const captures = requirementsOf(compiled.plan).has("debug.failed-samples")
    if (flags.failures !== undefined && !captures)
      return yield* new UsageError({ message: "--failures needs a step with `capture` in the LOAD/ folder." })
    const failuresPath = captures
      ? (flags.failures ??
        (flags.summary === undefined ? `capacitylab-failures-${runId}.jsonl` : `${flags.summary}.failures.jsonl`))
      : undefined
    if (flags.captures !== undefined) {
      if (compiled.plan.captures === undefined)
        return yield* new UsageError({ message: "--captures needs `captures` in the LOAD/ folder." })
      mkdirSync(flags.captures, { recursive: true })
    }
    const capturesTo =
      compiled.plan.captures === undefined
        ? undefined
        : flags.captures === undefined
          ? resolve(`${flags.summary ?? `capacitylab-${runId}`}.`)
          : `${resolve(flags.captures)}/`
    const detailPath =
      compiled.plan.detail === true
        ? (flags.detail ?? `${flags.summary ?? `capacitylab-${runId}`}.detail.jsonl.gz`)
        : undefined
    const samplesPath =
      compiled.plan.samples === undefined
        ? undefined
        : (flags.samples ??
          `${flags.summary ?? `capacitylab-${runId}`}.samples.${compiled.plan.samples.format ?? "jsonl"}.zst`)
    if (samplesPath !== undefined) {
      const estimate = samplesEstimate(compiled.plan, samplesPath)
      if (estimate !== undefined) console.error(`Raw requests: ${estimate.text} in ${samplesPath}`)
    }
    if (!compiled.smoke) {
      const sampleWarnings = sampleWarningsForCompiled(compiled, folder)
      if (sampleWarnings.length > 0) console.error(formatSampleWarnings(sampleWarnings))
    }

    const machines = yield* usage(machinesOf(flags.machineFlags, runId, flags))
    const { hosts, sendSecrets, clean, dryRun } = flags.machineFlags
    if (hosts === undefined && (clean || dryRun))
      return yield* new UsageError({ message: "--clean and --dry-run go with --hosts." })
    if ((machines !== undefined || hosts !== undefined) && (detailPath !== undefined || samplesPath !== undefined))
      return yield* new UsageError({
        message: "`detail` and `samples` write files on this machine: they do not go with a run on several machines",
      })
    const nodes = hosts === undefined ? undefined : yield* usage(parseHosts(readFileSync(hosts, "utf8")))
    if (nodes !== undefined && !sendSecrets) for (const line of slotLines(compiled)) console.error(line)
    if (nodes !== undefined && dryRun) {
      for (const line of sshCommands(nodes)) console.log(line)
      return
    }
    const resolved = (machines === undefined && nodes === undefined) || sendSecrets
    if (machines !== undefined) for (const line of machineLines(machines, compiled)) console.error(line)

    if (!resolved && compiled.plan.secretData !== undefined)
      return yield* new UsageError({
        message: "A secret table goes to other machines only with --send-secrets: they cannot read --secret-data",
      })
    const secretRows = yield* secretDataOf(compiled.plan, flags.secretData, LOCAL_SECRET_ROWS_BYTES)
    const slotSecrets = !resolved
      ? {}
      : yield* resolveSecretsEffect(
          compiled,
          flags.secretsFile,
          otel === undefined ? process.env : { ...process.env, ...otel.secrets },
          flags.secretSources,
          otel?.secrets,
        )
    const secrets = { ...slotSecrets, ...secretDataSlots(compiled.plan, secretRows) }

    const metricsSource =
      folder.serverMetrics === undefined
        ? undefined
        : yield* resolveServerMetrics(folder.serverMetrics, flags.secretsFile, process.env, flags.secretSources)

    const tags = yield* usage(parseTags([...(profile?.tags ?? []), ...flags.tag]))
    // The baseline before the engine: a missing, broken or older file must not cost a measured run.
    const baselineRes =
      flags.baseline === undefined ? undefined : offlineBaseline(flags.baseline, compiled, folder.digest, tags)
    if (baselineRes !== undefined && Result.isFailure(baselineRes))
      return yield* new CompileSpecError({ message: baselineRes.failure })
    const previous = baselineRes?.success
    if (compileOpts.search !== undefined)
      console.error(
        `Capacity search: ${describeSearch(compileOpts.search)}; at most ${searchStages(compileOpts.search)} stages, up to ${compiled.totalDurationSeconds}s`,
      )
    if (compiled.plan.telemetry !== undefined)
      console.error(`Telemetry: ${describeTelemetry(compiled.plan.telemetry, compiled.plan.telemetryMore)}`)

    if (flags.pageKeep && flags.page === undefined)
      return yield* new UsageError({ message: "--live-keep goes with --live." })
    // Страница — удобство: не открылась, прогон идёт без неё.
    const page =
      flags.page === undefined
        ? undefined
        : yield* Effect.promise(() =>
            openLivePage(`Run ${runId}`, flags.page).catch(() => {
              console.error(`Warning: port ${flags.page} is taken, the run goes without --live`)
              return undefined
            }),
          )
    if (page !== undefined) console.error(`Live: ${page.url}`)

    // Запуск и отчёт не прерываются: SIGTERM/SIGINT получает движок (local-runner), он останавливает нагрузку
    // и пишет сводку, а CLI дописывает отчёт и выходит с кодом 130. Прерывание fiber здесь бросило бы движок.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        let stages: LiveStage[] = []
        const result = yield* withLive(flags.live, livePlanOf(compiled.plan, profileName), (live) =>
          Effect.tryPromise({
            try: () => {
              const options: LocalRunOptions = {
                compiled,
                runId,
                ...(journalPath === undefined ? {} : { journalPath }),
                setupArgs: [...preparation, ...branches],
                ...(failuresPath === undefined ? {} : { failuresPath }),
                ...(capturesTo === undefined ? {} : { capturesTo }),
                ...(detailPath === undefined ? {} : { detailPath }),
                ...(samplesPath === undefined ? {} : { samplesPath }),
                overwrite: flags.overwrite,
                secrets: secrets,
                digest: folder.digest,
                tags,
                ...(previous === undefined ? {} : { previous }),
                caCertPath: flags.caCert,
                clientCertPath: flags.clientCert,
                clientKeyPath: flags.clientKey,
                ...(keylogPath === undefined ? {} : { keylogPath }),
                ...(flags.profileSelf === undefined ? {} : { profilePath: flags.profileSelf }),
                ...(flags.sourceAddresses === undefined ? {} : { sourceAddresses: flags.sourceAddresses }),
                engineBin,
                ...(machines === undefined ? {} : { machines }),
                ...(flags.stopGrace === undefined ? {} : { stopGraceS: flags.stopGrace }),
                allowParallel: flags.allowParallel,
                noProxy: flags.noProxy,
                ...(flags.live.quiet && log === undefined
                  ? {}
                  : {
                      onOutput: (chunk: string) => {
                        log?.(chunk)
                        if (!flags.live.quiet) console.error(chunk.trimEnd())
                      },
                    }),
                onProgress: (p) => {
                  page?.progress(p)
                  const snapshot = progressSnapshotOf(p)
                  stages = mergeLiveStages(stages, p.stages) ?? stages
                  live.update({
                    status: p.stopping === true ? "stopping" : "running",
                    live: liveProgressOf(snapshot),
                    stages,
                    failures: liveFailuresOf(snapshot),
                    ...(snapshot.queue_buildup === undefined
                      ? {}
                      : { signals: { queue_buildup: snapshot.queue_buildup } }),
                  })
                },
              }
              if (nodes === undefined) return runLoadLocally(options)
              return runOverSsh(
                {
                  nodes,
                  runId,
                  engineBin: Bun.which(engineBin) ?? engineBin,
                  targets: targetPlaces(compiled.plan),
                  needsSecrets: Object.keys(compiled.secretSlots).length > 0,
                  sendSecrets,
                  ...(flags.machineFlags.joinTimeout === undefined
                    ? {}
                    : { joinTimeout: flags.machineFlags.joinTimeout }),
                  dataPaths: compiled.dataPaths ?? {},
                  partsDir: `${flags.summary ?? `capacitylab-${runId}`}.parts`,
                  clean,
                  say: (line) => console.error(line),
                },
                (coordinator) => runLoadLocally({ ...options, ...coordinator }),
                options.onOutput ?? (() => {}),
              )
            },
            // No certificate, a half mTLS pair, an engine that does not start: a refusal with its reason, exit 1.
            catch: (cause) => new LocalRunError({ message: cause instanceof Error ? cause.message : String(cause) }),
          }),
        )

        const client = clientInfoOf({
          argv: process.argv.slice(2),
          folder,
          secrets: Object.keys(compiled.secretSlots),
          settings: settingsOf({
            flags: flags.compile,
            profile,
            options: compileOpts,
            compiled,
            folder,
            region: undefined,
            regions: undefined,
            regionFlag: false,
          }),
          ci: buildOf(process.env, flags.dir, gitEdits),
        })
        const metrics =
          metricsSource === undefined || result.run.summary === null
            ? undefined
            : yield* metricsOfRun(metricsSource, result.run.summary, result.stopped)
        const run: CloudRunState = {
          ...result.run,
          client: withoutSecrets(client, Object.values(secrets)),
          ...(metrics === undefined ? {} : { server_metrics: metrics }),
        }
        aboutRun(run.id)
        let compared = { differs: false }
        if (journalPath !== undefined && existsSync(journalPath)) {
          const journal = readFileSync(journalPath, "utf8")
          for (const line of debugView(journal)) console.log(line)
          console.log(journalLine(journalPath, journal))
          if (flags.allBranches && run.summary !== null)
            for (const line of branchLines(compiled.plan, run.summary, journal)) console.log(line)
          compared = writeDebugOutputs(debugOutputs, journal)
        }
        if (failuresPath !== undefined && existsSync(failuresPath)) {
          const causes = failureCauses(readFileSync(failuresPath, "utf8"))
          for (const line of causes.slice(0, MAX_CAUSES)) console.log(line)
          if (causes.length > MAX_CAUSES) console.log(`… ${causes.length - MAX_CAUSES} more causes`)
          if (causes.length > 0) console.log(`Failed requests: ${failuresPath}`)
        }
        if (flags.summary && run.summary !== null) {
          const summaryJson = yield* jsonText(summaryFileOf(run))
          yield* writeResultFile(flags.summary, `${summaryJson}\n`)
        }
        const html =
          flags.report === undefined && page === undefined ? undefined : renderRunHtmlReport(run, { local: true, view })
        const reportWritten =
          flags.report !== undefined && html !== undefined ? yield* writeResultFile(flags.report, html) : false
        if (html !== undefined) page?.finish(html)
        const slo = searchStopConditions(folder.workload)
        const sloConditions = gate?.sloOnly === true && Result.isSuccess(slo) ? slo.success.conditions : undefined
        if (run.summary) {
          console.log(`Done (offline ${run.id})`)
          printResult(run, { mode: flags.view.summaryMode, view, slo: sloConditions })
        } else if (run.error) {
          console.error(`Run failed: ${run.error}`)
        }
        const { stopped } = result
        if (stopped) console.error(STOPPED_BY_SIGNAL)

        const conditions = run.target?.stop_conditions?.conditions ?? sloConditions
        const gateResult =
          gate !== undefined && run.summary !== null
            ? evaluateGate(run.summary, gate, conditions, run.target?.apdex)
            : undefined
        printWarned(run.summary, conditions, env.GITHUB_ACTIONS === "true")
        if (gateResult) printGate(gateResult)
        judged({
          runId: run.id,
          summary: run.summary,
          startedAt: run.created_at,
          view,
          source: run.target?.stop_conditions === undefined ? "slo" : "stop",
          ...(conditions === undefined ? {} : { conditions }),
          ...(gate === undefined || gate.sloOnly === true ? {} : { errorLimit: false }),
          ...(gateResult === undefined ? {} : { gate: gateResult.rules }),
        })
        if (flags.markdown)
          yield* writeResultFile(
            flags.markdown,
            renderMarkdown(run, gateResult, gate, stopped, view),
            `Markdown summary written to ${flags.markdown}`,
          )
        if (reportWritten) console.error(`HTML report written to ${flags.report}`)
        if (page !== undefined && flags.pageKeep && !stopped) {
          console.error(`The report is at ${page.url} until Ctrl+C`)
          yield* Effect.promise(() => Promise.race([once(process, "SIGINT"), once(process, "SIGTERM")]))
        }

        // Одна уборка: запросов нет по замыслу, судит её собственный исход.
        if (flags.setup.onlyTeardown && !stopped && run.summary !== null && run.summary.generator_abort === undefined) {
          const failed = [run.summary.teardown, ...(run.summary.teardowns ?? [])].some((row) => row?.ok === false)
          return yield* endWith(failed ? { reason: "setup_failed" } : PASSED)
        }
        return yield* endWith(stopped ? { reason: "interrupted" } : endingWith(runEnding(run, gateResult), compared))
      }).pipe(Effect.ensuring(Effect.promise(async () => page?.close()))),
    )
  }),
).pipe(Command.withDescription("Compile a LOAD/ folder and run it with the CapacityLab engine, inside this network"))

const ceiling = Command.make(
  "ceiling",
  {
    dir: loadDir,
    compile: compileFlags,
    threads: optional(
      Flag.Int("threads").pipe(
        Flag.withMetavar("<n>"),
        Flag.withDescription("Threads of the engine (default: the cores it may use)"),
      ),
    ),
  },
  Effect.fnUntraced(function* ({ dir, compile: given, threads }) {
    const whole = yield* readFolder(dir, given)
    const flags = withEnvironment(whole, given)
    const profile = profileOf(flags, flags.profile ? whole.profiles?.[flags.profile] : undefined)
    if (flags.profile && !profile) return yield* new UsageError({ message: `Unknown profile "${flags.profile}".` })
    // The load goes to this computer whatever the scenario names: any address stands for its targets.
    const target = Object.entries(estimateTargets(whole)).map(([name, url]) => `${name}=${url}`)
    const { folder, options } = yield* usage(
      selectWorkflows(whole, yield* usage(buildCompileOptions({ ...flags, target }, profile)), flags.workflow, flags),
    )
    const compiled = compileExecutionSpec(folder, options)
    if (Result.isFailure(compiled)) return yield* new CompileSpecError({ message: compiled.failure })
    const engineBin = yield* localEngine
    const result = yield* Effect.tryPromise({
      try: () =>
        measureCeiling({
          plan: compiled.success.plan,
          engineBin,
          ...(threads === undefined ? {} : { threads }),
          ...(given.target.length === 1 ? { target: given.target[0]! } : {}),
          onOutput: (chunk) => console.error(chunk.trimEnd()),
        }),
      catch: (cause) => new LocalRunError({ message: cause instanceof Error ? cause.message : String(cause) }),
    })
    addData({ ceiling: result })
    console.log(describeCeiling(result))
  }),
).pipe(
  Command.withDescription(
    "Measure how much of this scenario the engine makes on this computer, against its own sink: an upper bound before a run",
  ),
)

const namespaceFlag = text("namespace", "<name>", "Namespace of the run (default: the one of your kubectl context)")

const k8s = Command.make(
  "k8s",
  {
    dir: loadDir,
    yes: toggle("yes", "Load an environment with `confirm: true` without asking"),
    compile: compileFlags,
    data: dataFlag,
    parts: Flag.Int("parts").pipe(
      Flag.withMetavar("<n>"),
      Flag.withDescription("Pods that share the load, a node each"),
    ),
    image: Flag.String("image").pipe(
      Flag.withMetavar("<ref>"),
      Flag.withDescription("The engine's image in your registry, registry.corp/loadgen:2.4.0"),
    ),
    namespace: namespaceFlag,
    cpu: Flag.String("cpu").pipe(
      Flag.withMetavar("<n>"),
      Flag.withDefault("2"),
      Flag.withDescription("Processors of a part, both request and limit (default 2)"),
    ),
    memory: Flag.String("memory").pipe(
      Flag.withMetavar("<size>"),
      Flag.withDefault("2Gi"),
      Flag.withDescription("Memory of a part, both request and limit (default 2Gi)"),
    ),
    nodeSelector: repeated("node-selector", "<label=value>", "Only nodes with this label (repeatable)"),
    secret: text(
      "secret",
      "<name>",
      "A Secret of the namespace with the secrets of the scenario under their names. The parts mount it; no value is printed",
    ),
    joinTimeout: Flag.String("join-timeout").pipe(
      Flag.withMetavar("<d>"),
      Flag.withDefault("10m"),
      Flag.withDescription("How long the coordinator waits for all parts (default 10m, up to 30m)"),
    ),
    planVolume: text(
      "plan-volume",
      "<pvc>",
      "A claim (ReadOnlyMany or ReadWriteMany: the pods stand on different nodes) that holds the plan, for one over 900 KiB: this command writes a folder to copy there",
    ),
    caCert: existingFile(
      "ca-cert",
      "<path>",
      "Corporate root CA PEM bundle the parts trust on top of the system roots",
    ),
    allowSameNode: toggle("allow-same-node", "Let parts share a node when nodes are short; the summary warns of it"),
    keepSidecar: toggle("keep-sidecar", "Leave the Istio sidecar on, for targets open to the mesh only"),
    values: toggle("values", "Print the values of the Helm chart (enterprise/chart) instead of the objects"),
  },
  Effect.fnUntraced(function* (flags) {
    const whole = yield* readFolder(flags.dir, flags.compile, flags.data)
    const given = withEnvironment(whole, flags.compile)
    const profile = profileOf(given, given.profile ? whole.profiles?.[given.profile] : undefined)
    if (given.profile && !profile) return yield* new UsageError({ message: `Unknown profile "${given.profile}".` })
    const { folder, options } = yield* usage(
      selectWorkflows(whole, yield* usage(buildCompileOptions(given, profile)), given.workflow, given),
    )
    const compiled = compileExecutionSpec(folder, options)
    if (Result.isFailure(compiled)) return yield* new CompileSpecError({ message: compiled.failure })
    yield* confirmEnvironment(folder, compiled.success.plan, flags.yes)
    const engineBin = yield* localEngine
    const caCert = flags.caCert === undefined ? undefined : readFileSync(flags.caCert, "utf8")
    const runId = randomBytes(5).toString("hex")
    const made = (key: Readonly<{ identity: string; code: string }>) =>
      usage(k8sValues(compiled.success, { ...flags, caCert }, { runId, ...key }))
    // Отказ дешевле ключа и должен прийти раньше его.
    yield* made({ identity: "", code: "" })
    const key = yield* Effect.try({
      try: () => coordinatorKey(engineBin),
      catch: (cause) => new LocalRunError({ message: cause instanceof Error ? cause.message : String(cause) }),
    })
    const { values, aside, bytes } = yield* made(key)
    const folderAside = yield* Effect.try({
      try: () => (aside.length === 0 ? undefined : writeAside(runId, aside)),
      catch: (cause) => new LocalRunError({ message: cause instanceof Error ? cause.message : String(cause) }),
    })
    // `> run.yaml`: в тексте ключ прогона, файл закрывается до записи.
    if (fstatSync(1).isFile()) fchmodSync(1, 0o600)
    for (const line of k8sNextSteps(values, bytes, folderAside)) console.error(line)
    addData({ run_id: runId })
    console.log((flags.values ? k8sValuesYaml(values) : k8sYaml(values)).trimEnd())
  }),
).pipe(
  Command.withDescription(
    "Print a run split between pods of your Kubernetes cluster, for `kubectl apply -f`. The text holds the key of the run: keep it out of git",
  ),
)

const k8sResultCommand = Command.make(
  "k8s-result",
  {
    runId: Argument.String("run-id").pipe(Argument.withDescription("The run `k8s` named")),
    namespace: namespaceFlag,
    summary: text("summary", "<path.json>", "Write summary JSON (can be reused as --baseline later)"),
    view: viewFlags,
  },
  Effect.fnUntraced(function* ({ runId, namespace, summary, view }) {
    if (!/^[0-9a-f]{10}$/u.test(runId))
      return yield* new UsageError({ message: `"${runId}" is not a run of \`k8s\`: it is 10 hexadecimal digits.` })
    const engineBin = yield* localEngine
    const text = yield* Effect.tryPromise({
      try: () => k8sResult({ runId, namespace, engineBin, say: (line) => console.error(line) }),
      catch: (cause) => new LocalRunError({ message: cause instanceof Error ? cause.message : String(cause) }),
    })
    const { run } = yield* usage(readSavedRun(text, runId, yield* Clock.currentTimeMillis))
    aboutRun(runId)
    if (summary !== undefined) yield* writeResultFile(summary, `${text.trimEnd()}\n`)
    printResult(run, { mode: view.summaryMode, view: viewOf(view, undefined) })
    judged({ runId, summary: run.summary, startedAt: run.created_at, view: viewOf(view, undefined), source: "stop" })
    return yield* endWith(runEnding(run, undefined))
  }),
).pipe(Command.withDescription("Wait for a run of `k8s` and take its summary from the cluster, through your kubectl"))

export const localInit = init
/** What `capacitylab-load local` offers. */
export const localCommands = [check, run] as const
/** What only the CLI of a closed network offers: the ceiling of this machine and a run split between pods. */
export const splitCommands = [ceiling, k8s, k8sResultCommand] as const
