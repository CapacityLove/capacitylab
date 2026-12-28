// The commands that work on a LOAD/ folder alone: init, check and compile.
import { secretDataOf, secretDataSlots } from "../secret-data.js"
import { LOCAL_SECRET_ROWS_BYTES } from "../../shared/program/secret-table.js"
import { labelWarnings } from "../contracts/step-observations.js"
import { didYouMean } from "../../shared/analysis/suggest.js"
import { creditsText } from "../price.js"
import { planDigestOf } from "../../shared/plan-digest.js"
import { staleWarning } from "../generate.js"
import { CI_RECIPES, CI_SYSTEMS, type CiSystem, writeRecipe } from "../ci.js"
import { CLI_VERSION } from "../version.js"
import { dirname, relative, resolve } from "node:path"
import { Effect, FileSystem, Option, Result, Schema } from "effect"
import { addData, endWith, jsonOutput, microsOf, warning, writeStdout } from "../output.js"
import { jsonText } from "../result-file.js"
import { Argument, Command, Flag } from "effect/cli"
import { EDITOR_IDS, editorsIn, skillFiles, writeSkill } from "../agent.js"
import {
  CODE_DOCS,
  CompileSpecError,
  FileWriteError,
  LoadFolderError,
  LocalRunError,
  SecretsError,
  UsageError,
} from "../errors.js"
import { formatLoadFolderRefusal, readLoadFolder, refusalIssues, type ParsedLoadFolder } from "../folder.js"
import { CLIENT_ENV, DEFAULT_APPLICATION, ignoreClientEnv, initLoadFolder } from "../init.js"
import {
  type CompiledExecutionSpec,
  compileExecutionSpec,
  engineRefusal,
  estimateTargets,
  planRefusals,
  profilePlans,
  sloErrorRatioRefusal,
} from "../spec.js"
import { DEFAULT_TEMPLATE, TEMPLATES } from "../templates.js"
import type { RunProfile } from "../profiles.js"
import { selectWorkflows } from "../select-workflows.js"
import { explainLines, explainValues } from "../explain.js"
import { externalLines, personalColumns, previewLines, tablePreviews } from "../data-preview.js"
import { type CommandsAllowed, commandKey, commandLines, prepareFolder } from "../prepare-command.js"
import { unusedOperations } from "../lint/openapi.js"
import { printAdvice, strictFlag } from "../lint/print.js"
import { storeWarnings } from "../contracts/stores.js"
import { formatRepeatWarnings, repeatWarnings, shortTableWarnings } from "../repeats.js"
import { conditionSampleWarnings, formatSampleWarnings, sampleWarningsForCompiled } from "../samples.js"
import { findSecrets, type SecretSource } from "../secret-sources.js"
import { resolveSecretsEffect } from "../secrets.js"
import { recentServerMetrics, resolveServerMetrics } from "../server-metrics.js"
import { serverMetricsUrlIssue } from "../../shared/analysis/server-metrics.js"
import { serverMetricsLines } from "../../shared/analysis/views/server-metrics.js"
import { debugView } from "../debug-view.js"
import { engineFile as engineFileOf } from "../engine-file.js"
import {
  isPrivateHost,
  LIVE_DEADLINE_MS,
  livePass,
  liveRefusal,
  probeEnding,
  probeLines,
  probeOf,
  stepPointers,
} from "../live-check.js"
import { cloudWarnings, familyWarnings, httpVersionWarnings, poolWarnings, proxyWarnings } from "../network.js"
import { codeWarnings, progressWarnings, sessionTokenWarnings, signingWarnings } from "../signing.js"
import { REGION_MISSING } from "../region.js"
import { folderInputs } from "../variables.js"
import { graduatedWarning } from "../preview.js"
import { confirmEnvironment, withEnvironment } from "../environments.js"
import { stopWarnings } from "../stop.js"
import {
  buildCompileOptions,
  compileFlags,
  allowCommandsFlag,
  dataFlag,
  existingFile,
  hasSchedule,
  optional,
  profileOf,
  secretDataFlag,
  secretSources,
  text,
  toggle,
  usage,
  type CompileFlags,
} from "../run-options.js"
import { literalSecretWarning } from "../literal-secrets.js"
import { unsafeIntegerWarning } from "../unsafe-integers.js"
import { CLOUD_ENGINE, ENGINES, type Engine, type EngineId } from "../../shared/requirements.js"
import { multiMachineRefusal } from "../../shared/multi-machine.js"
import { manyMachinesWarnings } from "../machines.js"
import { forecastLines, forecastOf } from "../forecast.js"
import { runLimitWarnings } from "../run-limits.js"
import type { LoadPlan, ProgramNode } from "../../shared/load-plan.js"
import { allNodes, backgroundPasses } from "../../shared/workflow-nodes.js"
import { pauseNotes } from "../pause.js"
import {
  browserCacheWarnings,
  longTimeoutWarning,
  abortWarning,
  networkWarning,
  methodWarnings,
  packingWarning,
  pageResourcesWarning,
  redirectWarning,
} from "../arazzo/http-settings.js"
import { clientRetryWarning } from "../client.js"
import { connect, connectionFlags, engineFlag, loadDir } from "./flags.js"
import { shareCloudPlan } from "../cloud-runner.js"
import { printFolderSummary, roomSearchRowsWarning } from "./print.js"

/** A LOAD/ folder read from disk, or why it is not one. */
export const readFolder = Effect.fnUntraced(function* (
  dir: string,
  flags?: Pick<CompileFlags, "var" | "vars" | "profile" | "env">,
  tables: readonly string[] = [],
  commands?: CommandsAllowed,
) {
  const inputs = flags === undefined ? undefined : yield* usage(folderInputs(flags, tables))
  const read = readLoadFolder(dir, inputs)
  const asked = Result.isSuccess(read)
    ? { commands: read.success.commands, secrets: read.success.commandSecrets }
    : read.failure.code === "commands_not_allowed"
      ? read.failure
      : undefined
  // Карту сайта CLI читает сам: разрешения на запуск программ ей не нужно.
  const allowed = commands ?? { allow: false, ask: false }
  const starts =
    asked !== undefined &&
    asked.commands.length > 0 &&
    (commands !== undefined || asked.commands.every(({ sitemap }) => sitemap !== undefined))
  const parsed = starts
    ? readLoadFolder(dir, {
        ...inputs!,
        prepared: yield* prepareFolder(resolve(dir), asked.commands, asked.secrets, allowed),
      })
    : read
  if (starts && Result.isSuccess(parsed)) {
    // Пока команды шли, папку могли переписать: в план идёт то, о чём спросили.
    if (parsed.success.commands.map(commandKey).join() !== asked.commands.map(commandKey).join())
      return yield* new UsageError({ message: "The commands of the folder changed while they ran: start again" })
    for (const { kind, name } of asked.commands) {
      const columns = kind === "data" ? personalColumns(parsed.success.parsedData[name] ?? []) : []
      if (columns.length > 0)
        console.error(
          `warnings: ${warning("personal_data", `the table ${name} has ${columns.join(", ")}: looks like data of real people, and the whole table goes to the service with the plan; print made-up values instead`)}`,
        )
    }
  }
  if (Result.isFailure(parsed))
    return yield* new LoadFolderError({
      message: formatLoadFolderRefusal(parsed.failure),
      issues: refusalIssues(parsed.failure),
    })
  return parsed.success
})

/** A LOAD/ folder compiled with the flags (compile, run and check --share). */
export const compileFolder = Effect.fnUntraced(function* (
  whole: ParsedLoadFolder,
  given: CompileFlags,
  engine: EngineId = CLOUD_ENGINE,
) {
  const flags = withEnvironment(whole, given)
  let profile: RunProfile | undefined
  if (flags.profile !== undefined) {
    profile = whole.profiles?.[flags.profile]
    if (profile === undefined) {
      const known = Object.keys(whole.profiles ?? {})
      return yield* new UsageError({
        message: `No run profile "${flags.profile}" in x-capacitylab-load.runs${didYouMean(flags.profile, known)}${known.length > 0 ? ` (profiles: ${known.join(", ")})` : " (the document declares none)"}`,
      })
    }
    profile = profileOf(flags, profile)
    if (flags.smoke) {
      return yield* new UsageError({
        message: "--smoke runs one iteration of every workflow; drop --profile (a profile is a full run).",
      })
    }
  }
  const selected = yield* usage(
    selectWorkflows(whole, yield* usage(buildCompileOptions(flags, profile)), flags.workflow, flags),
  )
  const { folder, options } = selected
  const compiledResult = compileExecutionSpec(folder, { ...options, engine })
  if (Result.isFailure(compiledResult)) {
    return yield* new CompileSpecError({ message: compiledResult.failure })
  }
  const unsupported = engineRefusal(compiledResult.success.plan, engine)
  if (unsupported !== undefined) return yield* new CompileSpecError({ message: unsupported })
  return { profile, options: { ...options, engine }, folder, partial: selected.tag, compiled: compiledResult.success }
})

/** What the run of these flags takes: printed when they name a load, always in `--json`. Any target counts the same. */
const printForecast = Effect.fnUntraced(function* (folder: ParsedLoadFolder, given: CompileFlags, engine: EngineId) {
  const asked = given.profile !== undefined || hasSchedule(given)
  if (given.smoke || given.debug !== undefined || (!asked && !jsonOutput())) return
  const { target } = withEnvironment(folder, given)
  const flags =
    target.length > 0
      ? given
      : { ...given, target: Object.entries(estimateTargets(folder)).map(([name, url]) => `${name}=${url}`) }
  const built = yield* Effect.result(compileFolder(folder, flags, engine))
  if (Result.isFailure(built)) return asked ? yield* built.failure : undefined
  const { compiled, options, folder: part } = built.success
  const forecast = forecastOf(compiled.plan, { engine, machineSize: folder.machineSize }, options.requestAverages)
  addData({ forecast })
  if (asked) for (const line of forecastLines(forecast, part.workload.mix)) console.log(line)
})

/** A full run gets the repeat and sample warnings after its options are accepted; one smoke iteration repeats nothing. */
export function printRunWarnings(folder: ParsedLoadFolder, compiled: Parameters<typeof sampleWarningsForCompiled>[0]) {
  const integers = unsafeIntegerWarning(folder)
  if (integers !== undefined) console.error(`warnings: ${warning("unsafe_integer", integers)}`)
  const preview = graduatedWarning(folder.preview)
  if (preview !== undefined) console.error(`warnings: ${warning("preview_graduated", preview)}`)
  for (const line of storeWarnings(compiled.plan, compiled.smoke)) console.error(`warnings: ${warning("stores", line)}`)
  if (compiled.smoke) return
  for (const line of stopWarnings(compiled.stopConditions, compiled.totalDurationSeconds))
    console.error(`warnings: ${warning("stop_condition", line)}`)
  const repeats = folder.lint?.cached_url === undefined ? formatRepeatWarnings(repeatWarnings(folder)) : undefined
  if (repeats !== undefined) console.error(warning("repeated_url", repeats))
  for (const line of shortTableWarnings([compiled.plan])) console.error(`warnings: ${warning("short_table", line)}`)
  for (const line of conditionSampleWarnings([compiled.plan]))
    console.error(`warnings: ${warning("stop_condition", line)}`)
  for (const line of labelWarnings([compiled.plan])) console.error(`warnings: ${warning("label_unbounded", line)}`)
  for (const line of signingWarnings([compiled.plan])) console.error(`warnings: ${warning("signing_cost", line)}`)
  for (const line of sessionTokenWarnings([compiled.plan])) console.error(`warnings: ${warning("session_token", line)}`)
  for (const line of progressWarnings([compiled.plan])) console.error(`warnings: ${warning("run_progress", line)}`)
  for (const line of familyWarnings(compiled.plan)) console.error(`warnings: ${warning("ip_family", line)}`)
  for (const line of proxyWarnings(compiled.plan)) console.error(`warnings: ${warning("proxy", line)}`)
  for (const line of poolWarnings(compiled.plan)) console.error(`warnings: ${warning("pool_limits", line)}`)
  for (const line of httpVersionWarnings(compiled.plan)) console.error(`warnings: ${warning("http_version", line)}`)
  for (const line of codeWarnings([compiled.plan])) console.error(`warnings: ${warning("shared_code", line)}`)
  const samples =
    folder.lint?.few_samples === undefined
      ? formatSampleWarnings(sampleWarningsForCompiled(compiled, folder))
      : undefined
  if (samples !== undefined) console.error(warning("small_sample", samples))
  const rows = roomSearchRowsWarning(folder, compiled.plan)
  if (rows !== undefined) console.error(`warnings: ${warning("room_rows", rows)}`)
}
/** `init --ci`: one file for the project's CI. */
const writeCi = Effect.fnUntraced(function* (system: CiSystem, dir: string) {
  const folder = relative(process.cwd(), resolve(dir)).replaceAll("\\", "/")
  if (!/^(?!\.\.)[\w./-]+$/u.test(folder))
    return yield* new UsageError({
      message: `init --ci ${system} ${dir}: name a folder inside the project, run from its root.`,
    })
  const wrote = writeRecipe(process.cwd(), system, folder, CLI_VERSION)
  if (Result.isFailure(wrote))
    return yield* new LoadFolderError({
      message: wrote.failure,
      issues: [{ code: "folder_exists", message: wrote.failure, docs: CODE_DOCS.folder_exists }],
    })
  addData({ files: [wrote.success] })
  console.log(`Wrote ${wrote.success}. Every run is charged, so turn it on yourself: ${CI_RECIPES[system].next}.`)
  console.log(
    `  It runs the profile \`release\` of ${folder}/; how the gate decides: https://capacitylab.dev/docs/ci.md`,
  )
})
export const init = Command.make(
  "init",
  {
    dir: Argument.String("LOAD-dir").pipe(
      Argument.withDescription("The LOAD/ folder"),
      Argument.optional,
      Argument.map(Option.getOrUndefined),
    ),
    template: text(
      "template",
      "<name>",
      `The scenario to start from (default: ${DEFAULT_TEMPLATE}); --list names them`,
    ),
    list: toggle("list", "List the templates"),
    app: text("app", "<name>", `Application label written into LOAD/README.md (default: ${DEFAULT_APPLICATION})`),
    force: toggle("force", "Overwrite existing README.md / scenario.arazzo.yaml"),
    agent: toggle(
      "agent",
      "Also install the skill for the project's coding agents and name it in AGENTS.md; without it these files stay as they are",
    ),
    ci: optional(
      Flag.Literals("ci", CI_SYSTEMS).pipe(
        Flag.withDescription(
          "Write only a job for this CI system that runs the folder (default: LOAD); an existing file is never changed, and you turn the job on yourself: every run is charged",
        ),
      ),
    ),
  },
  Effect.fnUntraced(function* ({ dir, template, list, app, force, agent, ci }) {
    if (ci !== undefined) return yield* writeCi(ci, dir ?? "LOAD")
    if (list) {
      addData({ templates: Object.entries(TEMPLATES).map(([name, { description }]) => ({ name, description })) })
      for (const [name, { description }] of Object.entries(TEMPLATES)) console.log(`${name.padEnd(14)}${description}`)
      return
    }
    if (dir === undefined) return yield* new UsageError({ message: "init <LOAD-dir>: name the folder, or --list." })
    if (template !== undefined && !Object.hasOwn(TEMPLATES, template))
      return yield* new UsageError({
        message: `No template "${template}"${didYouMean(template, Object.keys(TEMPLATES))} (templates: ${Object.keys(TEMPLATES).join(", ")})`,
      })
    const initialized = initLoadFolder(dir, {
      ...(app === undefined ? {} : { application: app }),
      ...(template === undefined ? {} : { template }),
      force,
    })
    if (Result.isFailure(initialized)) {
      return yield* new LoadFolderError({
        message: initialized.failure,
        issues: [{ code: "folder_exists", message: initialized.failure, docs: CODE_DOCS.folder_exists }],
      })
    }
    addData({ files: [initialized.success.readmePath, initialized.success.arazzoPath] })
    console.log(`Initialized LOAD/ folder at ${initialized.success.dir}`)
    console.log(`  - ${initialized.success.readmePath}`)
    console.log(`  - ${initialized.success.arazzoPath}`)
    // Навык — рядом с LOAD/, для редакторов проекта; без их следов — для Claude Code. Правленый руками остаётся.
    // Только по --agent: чужие AGENTS.md и папки редакторов без просьбы не меняются.
    const project = dirname(resolve(dir))
    const editors = editorsIn(project)
    for (const file of agent ? skillFiles(project, editors.length > 0 ? editors : ["claude"]) : []) {
      const kept = file.state === "fresh" || (file.state === "edited" && !force)
      const wrote = kept ? undefined : writeSkill(project, file)
      if (wrote !== undefined && Result.isFailure(wrote)) console.error(`  warning: could not write ${wrote.failure}`)
      else
        console.log(
          `  - ${file.path} (${kept ? `the agent skill, kept${file.state === "edited" ? " as edited: --force replaces it" : ""}` : "the agent skill"})`,
        )
    }
    const ignored = ignoreClientEnv(dir)
    if (ignored) console.log(`  - ${ignored} (${CLIENT_ENV} added: the file for the key and the scenario's secrets)`)
    if (agent) {
      console.log(
        "  Claude Code, kept up to date instead of the copy: claude plugin install capacitylab-load --marketplace CapacityLove/capacitylab-agent-plugin",
      )
      console.log(
        `  Other agents: capacitylab-load agent install --for ${EDITOR_IDS.filter((id) => !editors.includes(id)).join(",")}`,
      )
    } else
      console.log(
        `  For a coding agent in this project: capacitylab-load agent install${editors.length > 0 ? "" : " --for claude"}`,
      )
    console.log(`\nNext steps (an agent setting up a project follows https://capacitylab.dev/docs/onboard.md):`)
    console.log(`  1. capacitylab-load check ${dir}`)
    const target = `--target https://${app ?? DEFAULT_APPLICATION}`
    console.log(`  2. capacitylab-load local run ${dir} ${target} --smoke   (from this machine, no account)`)
    console.log(
      `  3. In CapacityLab Cloud: capacitylab-load login   (or keep CAPACITYLAB_KEY=... in ${CLIENT_ENV} and pass --secrets-file ${CLIENT_ENV})`,
    )
    console.log(`     capacitylab-load run ${dir} ${target} --smoke --cloud`)
  }),
).pipe(Command.withDescription("Create a minimal runnable LOAD/ starter folder (README.md + scenario.arazzo.yaml)"))
/** The files a compiled plan needs beside it. */
const dataFileLines = ({ dataPaths = {} }: CompiledExecutionSpec): string[] =>
  Object.entries(dataPaths).map(
    ([name, path]) => `The plan has no rows of ${name}: give the engine --data-dir with ${path} under the name ${name}`,
  )

type LiveInput = Readonly<{
  folder: ParsedLoadFolder
  flags: CompileFlags
  engineFile: string | undefined
  yes: boolean
  secretsFile: string | undefined
  secretSources: readonly SecretSource[]
  secretData: readonly string[]
  caCert: string | undefined
  /** Requests of one pass, when the command makes several. */
  requests?: number
  /** What of the plan goes (`ping --step`). */
  shape?: (plan: LoadPlan) => Result.Result<LoadPlan, string>
}>
/** Everything a single pass needs: the compiled plan, the engine and the secrets. */
export const prepareLive = Effect.fnUntraced(function* (input: LiveInput) {
  const debug = input.flags.debug ?? "headers"
  const { compiled, folder } = yield* compileFolder(input.folder, { ...input.flags, debug }, "blood").pipe(
    Effect.mapError((error) =>
      Schema.is(UsageError)(error)
        ? new UsageError({ message: error.message.replace(/^--debug runs/u, "--live runs") })
        : error,
    ),
  )
  const plan = input.shape === undefined ? compiled.plan : yield* usage(input.shape(compiled.plan))
  const refused = liveRefusal(plan)
  if (refused !== undefined) return yield* new UsageError({ message: refused })
  yield* confirmEnvironment(input.folder, compiled.plan, input.yes)
  const engine = yield* Effect.promise(() =>
    engineFileOf({
      path: input.engineFile,
      confirm: (question) => input.yes || (process.stdin.isTTY && confirm(question)),
    }),
  )
  if (Result.isFailure(engine)) return yield* new UsageError({ message: engine.failure })
  const rows = yield* secretDataOf(compiled.plan, input.secretData, LOCAL_SECRET_ROWS_BYTES)
  const slotSecrets = yield* resolveSecretsEffect(
    compiled,
    input.secretsFile,
    process.env,
    input.secretSources,
    undefined,
  )
  const secrets = { ...slotSecrets, ...secretDataSlots(compiled.plan, rows) }
  const pass = Effect.gen(function* () {
    const done = yield* Effect.tryPromise({
      try: () =>
        livePass({
          plan,
          secrets,
          dataPaths: compiled.dataPaths,
          engineBin: engine.success,
          certificates: { caCertPath: input.caCert },
          ...(input.requests === undefined ? {} : { requests: input.requests }),
        }),
      catch: (cause) => new LocalRunError({ message: cause instanceof Error ? cause.message : String(cause) }),
    })
    if (Result.isFailure(done)) return yield* new UsageError({ message: done.failure })
    return done.success
  })
  return { compiled: { ...compiled, plan }, folder, pass }
})

/** `check --live`: the pass, its table and the exit code. */
const checkLive = Effect.fnUntraced(function* (input: LiveInput & { dir: string }) {
  const { compiled, folder, pass } = yield* prepareLive(input)
  // Сигналы получает движок: он доводит teardown, а команда — таблицу.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const { journal, signalled, timedOut, error, limit } = yield* pass
      const pointers = stepPointers(input.dir, folder.manifest.arazzo)
      const probe = probeOf(compiled.plan, journal, pointers, folder.arazzoPath)
      if (input.flags.debug !== undefined) for (const line of debugView(journal)) console.log(line)
      for (const line of probeLines(probe)) console.log(line)
      if (timedOut) console.error(`The pass was stopped after ${LIVE_DEADLINE_MS / 1000} s`)
      if (limit !== undefined) console.error(limit)
      if (error !== undefined) console.error(`engine: ${error}`)
      addData({ probe })
      yield* endWith({ reason: probeEnding(probe, { signalled, timedOut, engineFailed: error !== undefined }) })
    }),
  )
})
export const check = Command.make(
  "check",
  {
    dir: loadDir,
    share: toggle(
      "share",
      "After the check, send the compiled plan (no secrets) to CapacityLab and print a link to its scenario graph and planned load; nothing runs or is charged",
    ),
    data: toggle(
      "data",
      "Also print every table of LOAD/data: rows, column types, distinct values, the first rows and how long the rows last. Columns that look like emails and phones are masked",
    ),
    showValues: toggle("show-values", "With --data: print the masked columns too"),
    strict: strictFlag,
    unused: toggle(
      "unused-operations",
      "Also print the operations of the OpenAPI description (README.md, openapi) that the load does not send",
    ),
    engine: engineFlag,
    serverMetrics: toggle(
      "server-metrics",
      "Also ask the queries of x-capacitylab-load.serverMetrics from this machine for the last 5 minutes and print what they find; needs the secrets of the source",
    ),
    secrets: toggle(
      "secrets",
      "Also look the scenario's secrets up where `run` would and name the source of each; the values are not shown",
    ),
    secretSources,
    secretData: secretDataFlag,
    live: toggle(
      "live",
      "Also run every workflow once from this machine, setup and teardown included, and print each request and check; needs --target, no key and no credits, nothing goes to CapacityLab. Exit code 3 when a step or a check fails",
    ),
    engineFile: existingFile("engine-file", "<path>", "(--live) The engine binary instead of the downloaded one"),
    yes: toggle("yes", "(--live) Download the engine and load an environment with `confirm` without asking"),
    caCert: existingFile("ca-cert", "<path>", "(--live) Root CA PEM bundle, trusted on top of the system roots"),
    compile: compileFlags,
    connection: connectionFlags,
    allowCommands: allowCommandsFlag,
  },
  Effect.fnUntraced(function* ({
    allowCommands,
    live,
    engineFile,
    yes,
    caCert,
    dir,
    share,
    data,
    showValues,
    strict,
    unused,
    engine,
    serverMetrics,
    secrets,
    secretSources,
    secretData,
    compile: flags,
    connection,
  }) {
    const commands = { allow: allowCommands, ask: false }
    if (!allowCommands) {
      const whole = readLoadFolder(dir, yield* usage(folderInputs(flags)))
      const asked = Result.isFailure(whole) && whole.failure.code === "commands_not_allowed" ? whole.failure : undefined
      const found = asked?.commands.filter(({ sitemap }) => sitemap === undefined) ?? []
      if (asked !== undefined && found.length > 0 && !live && !share) {
        // Форма проверена, строк нет: остальное скажет `--allow-commands`.
        const { application } = asked
        const tables = found.filter(({ kind }) => kind === "data").map(({ name }) => name)
        console.log(`${application}: the documents are right, but the folder starts programs and \`check\` did not`)
        for (const name of tables) console.log(`  table ${name}: unknown, a program prints it`)
        for (const line of commandLines(found)) console.log(line)
        console.log(
          `warnings: ${warning("commands_not_run", "the data and the plan are not checked: read the commands above and add --allow-commands")}`,
        )
        return addData({ issues: [], application, workflows: [], profiles: [], secrets: [], unknown_tables: tables })
      }
    }
    const folder = yield* readFolder(dir, flags, [], commands)
    // Without --env every environment is checked; with it only the named one runs.
    if (flags.env === undefined)
      yield* Effect.forEach(folder.environmentNames, (env) => readFolder(dir, { ...flags, env }, [], commands), {
        discard: true,
        concurrency: 1,
      })
    // Один проход: предупреждения о нагрузке и облачный движок к нему не относятся.
    if (live) {
      if (share) return yield* usage(Result.fail("--live sends nothing to CapacityLab: drop --share"))
      return yield* checkLive({
        dir,
        folder,
        flags,
        engineFile,
        yes,
        secretsFile: connection.secretsFile,
        secretSources,
        secretData,
        caCert,
      })
    }
    const stale = staleWarning(resolve(dir), folder.manifest.generatedFrom)
    if (stale !== undefined) console.error(`warnings: ${warning("generated_stale", stale)}`)
    printFolderSummary(folder, { search: flags.search !== undefined, engine })
    addData({
      issues: [],
      application: folder.manifest.application,
      digest: folder.digest,
      workflows: folder.workload.businessOperations.map(({ id, steps }) => ({ id, steps: steps.length })),
      profiles: Object.keys(folder.profiles ?? {}),
      secrets: folder.secretNames,
    })
    yield* printForecast(folder, flags, engine)
    const plans = profilePlans(folder, engine)
    if (data) {
      const tables = tablePreviews(folder, plans, showValues)
      const lines = [...previewLines(tables), ...externalLines(folder, plans)]
      for (const line of lines.length === 0 ? ["data: README.md names no tables"] : lines) console.log(line)
      addData({ tables })
    } else if (showValues) return yield* usage(Result.fail("--show-values goes with --data"))
    for (const line of shortTableWarnings(plans)) console.log(`warnings: ${warning("short_table", line)}`)
    for (const line of new Set(plans.flatMap((plan) => storeWarnings(plan))))
      console.log(`warnings: ${warning("stores", line)}`)
    for (const line of conditionSampleWarnings(plans)) console.log(`warnings: ${warning("stop_condition", line)}`)
    for (const line of labelWarnings(plans)) console.log(`warnings: ${warning("label_unbounded", line)}`)
    for (const line of browserCacheWarnings(plans)) console.log(`warnings: ${warning("browser_cache", line)}`)
    for (const line of signingWarnings(plans)) console.log(`warnings: ${warning("signing_cost", line)}`)
    for (const line of sessionTokenWarnings(plans)) console.log(`warnings: ${warning("session_token", line)}`)
    for (const line of progressWarnings(plans)) console.log(`warnings: ${warning("run_progress", line)}`)
    for (const line of manyMachinesWarnings(plans, { engine }))
      console.log(`warnings: ${warning("many_machines", line)}`)
    for (const line of new Set(plans.flatMap((plan) => familyWarnings(plan))))
      console.log(`warnings: ${warning("ip_family", line)}`)
    for (const line of cloudWarnings(folder.workload.operations))
      console.log(`warnings: ${warning("cloud_policy", line)}`)
    for (const line of folder.mcpWarnings) console.log(`warnings: ${warning("mcp_tools", line)}`)
    for (const line of new Set(plans.flatMap(proxyWarnings))) console.log(`warnings: ${warning("proxy", line)}`)
    // Профилей в папке может и не быть: смотрим сами настройки.
    const { run: common, targets: perTarget } = folder.settings
    if ([common, ...Object.values(perTarget)].some(({ proxy }) => proxy !== undefined && proxy !== "none"))
      console.log(
        `warnings: ${warning("proxy", "a cloud run refuses this folder (proxy_not_allowed): `proxy` works only on your own machine")}`,
      )
    if (typeof common.dns === "object" && common.dns !== null && "servers" in common.dns)
      console.log(
        `warnings: ${warning("dns_servers", "a cloud run refuses this folder (dns_servers_not_allowed): `dns.servers` works only on your own machine")}`,
      )
    for (const line of codeWarnings(plans)) console.log(`warnings: ${warning("shared_code", line)}`)
    for (const { name, bareDurations = [] } of Object.values(folder.profiles ?? {}))
      for (const field of bareDurations)
        console.log(
          `warnings: ${warning("unit_missing", `profile ${name}: ${field} has no unit and is read as seconds; write it as 30s or 1m30s`)}`,
        )
    // The folder is valid without it, but no cloud run starts: say so where the folder is checked.
    if (folder.region === undefined && folder.regions === undefined)
      console.log(
        `warnings: ${warning("region_missing", `${REGION_MISSING} (A key with static egress may leave it out: its runs go from its first static egress region.)`)}`,
      )
    for (const line of runLimitWarnings(folder)) console.log(`warnings: ${warning("run_limit", line)}`)
    for (const line of new Set([
      ...stopWarnings(folder.stop),
      ...Object.values(folder.profiles ?? {}).flatMap((profile) =>
        stopWarnings(
          profile.stop === "none" ? undefined : (profile.stop ?? folder.stop),
          profile.stages?.reduce((total, stage) => total + stage.durationSeconds, 0) ?? profile.durationSeconds,
        ),
      ),
    ]))
      console.log(`warnings: ${warning("stop_condition", line)}`)
    const integers = unsafeIntegerWarning(folder)
    if (integers !== undefined) console.log(`warnings: ${warning("unsafe_integer", integers)}`)
    const preview = graduatedWarning(folder.preview)
    if (preview !== undefined) console.log(`warnings: ${warning("preview_graduated", preview)}`)
    const literalSecret = literalSecretWarning(folder)
    if (literalSecret !== undefined) console.log(`warnings: ${warning("literal_secret", literalSecret)}`)
    const { workload } = folder
    const retryWarning = clientRetryWarning(workload.businessOperations.flatMap((business) => business.steps))
    if (retryWarning !== undefined) console.log(`warnings: ${warning("client_retry", retryWarning)}`)
    for (const text of methodWarnings(workload.operations)) console.log(`warnings: ${warning("method", text)}`)
    const packing = packingWarning(
      workload.businessOperations.flatMap((business) => business.steps),
      workload.operations,
      (name) => {
        const file = workload.data?.[name]
        return file !== undefined && "content" in file ? (file.content.length / 4) * 3 : 0
      },
    )
    if (packing !== undefined) console.log(`warnings: ${warning("request_compression", packing)}`)
    const long = longTimeoutWarning(workload.businessOperations.flatMap((business) => business.steps))
    if (long !== undefined) console.log(`warnings: ${warning("long_timeout", long)}`)
    const broken = abortWarning(workload.businessOperations.flatMap((business) => business.steps))
    const slow = networkWarning(workload.businessOperations.flatMap((business) => business.steps))
    if (slow !== undefined) console.log(`warnings: ${warning("slow_network", slow)}`)
    if (broken !== undefined) console.log(`warnings: ${warning("client_abort", broken)}`)
    const redirected = redirectWarning(workload.businessOperations.flatMap((business) => business.steps))
    if (redirected !== undefined) console.log(`warnings: ${warning("redirects", redirected)}`)
    const pages = pageResourcesWarning(workload.businessOperations.flatMap((business) => business.steps))
    if (pages !== undefined) console.log(`warnings: ${warning("page_resources", pages)}`)
    for (const note of pauseNotes(workload)) console.log(`pauses: ${note}`)
    for (const { id, program } of workload.businessOperations)
      for (const { steps } of Object.values(program?.workflows ?? {}))
        for (const { controls, ...node } of allNodes<ProgramNode>(steps)) {
          const { repetition } = controls
          const most = program!.limits.maxConcurrency
          if (repetition.kind === "foreach" && (repetition.concurrency ?? 1) > most)
            console.log(
              `warnings: ${warning("foreach_concurrency", `${id}.${"stepId" in node ? node.stepId : node.request.stepId}: concurrency ${repetition.concurrency} is above the ${most} requests one iteration sends at once (execution.limits.${id}.maxConcurrency)`)}`,
            )
        }
    for (const { id, program } of workload.businessOperations)
      for (const { steps } of Object.values(program?.workflows ?? {}))
        for (const node of allNodes<ProgramNode>(steps))
          if (node.kind === "choose")
            for (const { name, weight } of node.branches)
              if (weight === 0)
                console.log(
                  `warnings: ${warning("weight_zero", `${id}.${node.stepId}/${name} has weight 0 and never runs`)}`,
                )
    for (const { id, program } of workload.businessOperations)
      for (const node of Object.values(program?.workflows ?? {}).flatMap(({ steps }) => allNodes<ProgramNode>(steps)))
        if (node.kind === "background" && node.maxTimes === undefined)
          console.log(
            `warnings: ${id}.${node.stepId}: the background is counted as up to ${backgroundPasses(node, program!.limits.maxDurationSeconds)} passes an iteration, one per ${node.everyMs / 1000}s of maxDurationSeconds; set \`maxTimes\` or a smaller execution.limits.${id}.maxDurationSeconds if it stops sooner`,
          )
    for (const { id, program } of workload.businessOperations)
      for (const { steps } of Object.values(program?.workflows ?? {}))
        for (const { controls, ...node } of allNodes<ProgramNode>(steps)) {
          const name = `${id}.${"stepId" in node ? node.stepId : node.request.stepId}`
          if (controls.limit !== undefined)
            console.log(
              `warnings: ${name}: only the first ${controls.limit.total} iterations${controls.limit.scope === "user" ? " of a user" : ""} may run it; one that is skipped, ends or fails before it does not pass its turn on`,
            )
          if (controls.every !== undefined && controls.every.scope !== "user")
            console.log(
              `warnings: ${name}: \`atMostEvery\` is counted by each thread of each machine: up to threads × machines passes in ${controls.every.ms / 1000}s`,
            )
        }
    if (workload.model.kind === "open") {
      const eager = new Set(
        workload.businessOperations.flatMap(({ id, program }) =>
          Object.values(program?.workflows ?? {}).flatMap(({ steps }) =>
            allNodes<ProgramNode>(steps).flatMap(({ controls }) =>
              [...controls.onSuccess, ...controls.onFailure].flatMap((action) =>
                action.kind === "stop" && action.stop.after === 1 && action.stop.mode !== "user"
                  ? [`${id}.${action.name}`]
                  : [],
              ),
            ),
          ),
        ),
      )
      for (const name of eager)
        console.log(
          `warnings: ${warning("eager_stop", `${name}: one bad response ends or spoils the run; write \`after\` to wait for more`)}`,
        )
    }
    if (folder.regions !== undefined && Object.keys(folder.regions).length > 1) {
      // A full run is refused, by the service or by `run`; a smoke run goes from one region and would not show it.
      const refused = multiMachineRefusal({
        closed: workload.model.kind !== "open",
        chained: Object.values(folder.profiles ?? {}).some(({ schedules = {} }) =>
          Object.values(schedules).some(({ after }) => after !== undefined),
        ),
        closedSplits: (ENGINES[engine] as Engine).capabilities.includes("distributed.closed-many"),
      })
      if (refused !== undefined)
        console.log(`warnings: ${warning("regions_refused", `a full cloud run with regions is refused: ${refused}`)}`)
    }
    const zeroErrors = sloErrorRatioRefusal(folder.workload)
    const refusals = [...(zeroErrors === undefined ? [] : [zeroErrors]), ...planRefusals(folder, engine)]
    if (refusals.length > 0)
      return yield* new CompileSpecError({
        message: refusals.join("\n"),
        issues: refusals.map((message) => ({
          code: "plan_refused",
          message,
          file: folder.arazzoPath,
          docs: CODE_DOCS.plan_refused,
        })),
      })
    if (unused) {
      if (folder.openapi === undefined)
        return yield* usage(Result.fail("--unused-operations needs a description: openapi: {kind: path} in README.md"))
      const operations = unusedOperations(folder)
      for (const operation of operations) console.log(`unused operation: ${operation}`)
      addData({ unused_operations: operations })
    }
    if ((yield* printAdvice(folder, strict)) && strict) return
    if (secrets || connection.secretsFile !== undefined) {
      // Без `--secret-source` — там же, где их возьмёт `run`: файл, потом окружение.
      const file = connection.secretsFile
      const asRun: readonly SecretSource[] = [
        ...(file === undefined ? [] : [{ kind: "file", label: "--secrets-file", path: resolve(file) } as const]),
        { kind: "env", label: "env" },
      ]
      const found = yield* findSecrets(
        folder.secretNames,
        secretSources.length > 0 ? secretSources : asRun,
        process.env,
      )
      if (secrets)
        for (const name of folder.secretNames) console.log(`secret ${name}: ${found.get(name)?.source ?? "missing"}`)
      const short = folder.secretNames.filter((name) => Buffer.byteLength(found.get(name)?.value ?? "000000") < 6)
      if (short.length > 0)
        console.error(
          `warnings: ${warning("secret_short", `${short.join(", ")}: shorter than 6 bytes, so an answer that repeats the value is not hidden in journals and reports, only the fields named in redact and the usual ones are`)}`,
        )
      const missing = folder.secretNames.filter((name) => !found.has(name))
      if (secrets && missing.length > 0)
        return yield* new SecretsError({ message: `Missing required secrets: ${missing.join(", ")}.` })
    }
    if (serverMetrics) {
      if (folder.serverMetrics === undefined)
        return yield* usage(Result.fail("--server-metrics needs x-capacitylab-load.serverMetrics in the folder"))
      const source = yield* resolveServerMetrics(
        folder.serverMetrics,
        connection.secretsFile,
        process.env,
        secretSources,
      )
      const { metrics, axis } = yield* recentServerMetrics(source)
      for (const line of serverMetricsLines(metrics, axis)) console.log(line)
      addData({ server_metrics: metrics })
      const cloud = serverMetricsUrlIssue(source.url, { anywhere: false, isPrivate: isPrivateHost })
      if (cloud !== undefined) console.log(`warnings: ${warning("server_metrics_local", cloud)}`)
      const broken = metrics.missing.filter(({ reason }) => reason !== "empty").map(({ name }) => name)
      if (broken.length > 0)
        return yield* new UsageError({ message: `The metrics server gave no answer to ${broken.join(", ")}` })
    }
    if (!share) return
    // The preview is the plan a run would send, without its secrets: the same flags as run.
    const { compiled } = yield* compileFolder(folder, flags, engine)
    const shared = yield* shareCloudPlan({
      ...(yield* connect(connection)),
      compiled,
      ...(folder.regions !== undefined
        ? { regions: folder.regions }
        : folder.region !== undefined
          ? { region: folder.region }
          : {}),
    })
    addData({
      preview: {
        url: shared.url,
        expires_at: shared.expires_at,
        price_credits: shared.price,
        price_usd: microsOf(shared.price) / 1_000_000,
        ...(shared.plan_digest === undefined ? {} : { plan_digest: shared.plan_digest }),
      },
    })
    console.log(`Plan preview: ${shared.url}`)
    console.log(
      `  price ${creditsText(shared.price)}${shared.plan_digest === undefined ? "" : `, plan digest ${shared.plan_digest}`}`,
    )
    console.log(`  kept until ${shared.expires_at}; repeat check --share to extend it`)
    console.log("  Show this link to the user before asking them to accept the price of a run.")
  }),
).pipe(
  Command.withDescription(
    "Validate a LOAD/ folder (README.md, Arazzo, weights, CSV/JSON, binary files); no network but a `sitemap` table, no secrets. With --share, also send the compiled plan without secrets for a preview page",
  ),
)
export const compile = Command.make(
  "compile",
  {
    dir: loadDir,
    engine: engineFlag,
    compile: compileFlags,
    data: dataFlag,
    allowCommands: allowCommandsFlag,
    explain: toggle(
      "explain",
      "Print every value the run ends with, where it came from (flag, profile, document, default) and what it replaced, instead of the plan",
    ),
    out: text("out", "<path>", "Write the load plan (capacitylab.load-plan/1) to this file instead of stdout"),
  },
  Effect.fnUntraced(function* ({ dir, engine, compile: flags, data, allowCommands, explain, out }) {
    if (jsonOutput() && !explain && out === undefined)
      return yield* new UsageError({
        message: "compile --json needs --out <path>: stdout holds either the plan or the JSON line.",
      })
    const folder = yield* readFolder(dir, flags, data, { allow: allowCommands, ask: false })
    const compiledFolder = yield* compileFolder(folder, flags, engine)
    const { compiled, folder: part } = compiledFolder
    printRunWarnings(part, compiled)
    if (explain) {
      if (out !== undefined) return yield* usage(Result.fail("--explain prints values instead of the plan: drop --out"))
      const values = explainValues({ ...compiledFolder, flags })
      for (const line of explainLines(values)) console.log(line)
      return addData({ values })
    }
    const tables = Object.keys(compiled.plan.data ?? {})
    if (out && tables.length > 0)
      console.error(`warning: the plan holds the whole tables ${tables.join(", ")}: keep the file as you keep them`)
    for (const line of dataFileLines(compiled)) console.error(line)
    // The plan is what a cloud run sends and the engine runs.
    const json = `${yield* jsonText(compiled.plan)}\n`
    const digest = yield* Effect.promise(() => planDigestOf(compiled.plan))
    console.error(`Plan digest: ${digest} (run exactly this plan: run with the same flags and --expect-digest)`)
    if (out) {
      // The plan is what this command makes: a file that cannot be written fails it (exit 1) with the reason.
      const fs = yield* FileSystem.FileSystem
      yield* fs
        .writeFileString(resolve(out), json)
        .pipe(
          Effect.mapError(
            (error) =>
              new FileWriteError({ message: `Could not write the load plan to ${resolve(out)}: ${error.message}` }),
          ),
        )
      addData({
        path: resolve(out),
        digest: compiled.plan.loadPlanDigest,
        size_bytes: Buffer.byteLength(json),
        forecast: forecastOf(
          compiled.plan,
          { engine, machineSize: folder.machineSize },
          compiledFolder.options.requestAverages,
        ),
      })
      console.log(`Wrote the load plan to ${resolve(out)}`)
    } else {
      yield* writeStdout(json)
    }
  }),
).pipe(
  Command.withDescription("Compile a LOAD/ folder into its load plan (capacitylab.load-plan/1) without running it"),
)
