// The suite command (cli.suite): several runs from one file, checked and priced together. The service leads them, so
// a closed laptop does not end the suite.
import { randomUUID } from "node:crypto"
import { Effect, Result, Schedule } from "effect"
import { Argument, Command } from "effect/cli"
import type { Suite, SuiteRun } from "../../shared/api.js"
import type { CompiledExecutionSpec } from "../spec.js"
import { EXIT_CODES, type ExitReason } from "../exit-codes.js"
import { CloudRunnerError, UsageError } from "../errors.js"
import { addData, endWith } from "../output.js"
import {
  createCloudSuite,
  followRetryPolicy,
  getCloudSuite,
  stopCloudSuite,
  type SuiteMember,
  transientRetry,
} from "../cloud-runner.js"
import { buildOf, clientInfoOf } from "../passport.js"
import { quoteOf } from "../machines.js"
import { parseCredits } from "../price.js"
import { parseRegion, REGION_MISSING } from "../region.js"
import { compileFlags, parsed, secretSources, text, toggle, usage } from "../run-options.js"
import { readSuiteFile, type SuiteFile } from "../suite-file.js"
import { parseTags } from "../tags.js"
import { CLI_VERSION } from "../version.js"
import { connect, connectionFlags } from "./flags.js"
import { compileFolder, printRunWarnings, readFolder } from "./folder.js"

type Priced = SuiteMember & { price: number; minutes: number; allowOverlap: boolean }

/** One run of the file, compiled as `run` compiles it with the same flags. */
const memberOf = Effect.fnUntraced(function* (run: SuiteFile["runs"][number]) {
  let built: { folder: Effect.Success<ReturnType<typeof readFolder>>; compiled: CompiledExecutionSpec } | undefined
  let profileTags: readonly string[] = []
  let machines: number | undefined
  const one = Command.make(
    "suite-run",
    { dir: Argument.String("dir"), compile: compileFlags },
    Effect.fnUntraced(function* (input) {
      const whole = yield* readFolder(input.dir, input.compile)
      const { compiled, folder, profile } = yield* compileFolder(whole, input.compile)
      built = { folder, compiled }
      profileTags = profile?.tags ?? []
      machines = profile?.machines ?? folder.machines
      printRunWarnings(folder, compiled)
    }),
  )
  yield* Command.runWith(one, { version: CLI_VERSION })([
    run.folder,
    ...(run.profile === undefined ? [] : ["--profile", run.profile]),
    ...(run.target === undefined ? [] : ["--target", run.target]),
  ])
  const { folder, compiled } = built!
  const region = run.region === undefined ? folder.region : yield* usage(parseRegion(run.region))
  const regions = run.region === undefined ? folder.regions : undefined
  if (region === undefined && regions === undefined) return yield* new UsageError({ message: REGION_MISSING })
  const quote = yield* usage(
    quoteOf(compiled.plan, {
      machines: regions === undefined && !compiled.smoke ? machines : undefined,
      machineSize: folder.machineSize,
      regions: regions !== undefined,
    }),
  )
  return {
    ...{ name: run.name, gate: run.gate ?? true, compiled, region, regions },
    ...{ machines: regions === undefined ? machines : undefined, machineSize: folder.machineSize },
    ...{ price: quote.price, minutes: quote.minutes, allowOverlap: folder.allowOverlap === true },
    tags: yield* usage(parseTags([...profileTags, ...(run.tags ?? [])])),
    client: clientInfoOf({
      argv: process.argv.slice(2),
      folder,
      secrets: Object.keys(compiled.secretSlots),
      settings: [],
      ci: buildOf(process.env, run.folder),
    }),
  } satisfies Priced
})

/** The whole file: every run is compiled before anything is sent, and all their errors are shown at once. */
const compileSuite = Effect.fnUntraced(function* (path: string) {
  const file = yield* usage(readSuiteFile(path))
  const built = yield* Effect.forEach(
    file.runs,
    (run) => Effect.map(Effect.result(memberOf(run)), (result) => ({ name: run.name, result })),
    { concurrency: 1 },
  )
  const broken = built.flatMap(({ name, result }) =>
    Result.isFailure(result) ? [`${name}: ${(result.failure as { message?: string }).message ?? result.failure}`] : [],
  )
  if (broken.length > 0)
    return yield* new UsageError({ message: `No run of the suite was sent.\n${broken.join("\n")}` })
  const runs = built.flatMap(({ result }) => (Result.isSuccess(result) ? [result.success] : []))
  return { file, runs, price: runs.reduce((sum, run) => sum + run.price, 0) }
})

const priceLine = (count: number, price: number) => `${count} ${count === 1 ? "run" : "runs"}, up to ${price} credits.`

const RESULTS: Readonly<Record<string, string>> = {
  pass: "passed",
  fail: "failed",
  cancelled: "cancelled",
  not_run: "did not run",
}

export const suiteRunLine = (run: SuiteRun, width: number): string =>
  [
    run.name.padEnd(width),
    (run.status === "finished" || run.outcome !== undefined
      ? (RESULTS[run.outcome!] ?? run.outcome!)
      : run.status
    ).padEnd(11),
    [
      ...(run.p95_ms === undefined ? [] : [`p95 ${Math.round(run.p95_ms)} ms`]),
      ...(run.failed_rate === undefined ? [] : [`errors ${(run.failed_rate * 100).toFixed(1)} %`]),
      ...(run.error === undefined ? [] : [run.error.message]),
      ...(run.gate ? [] : ["(its conditions do not count)"]),
    ].join("  "),
  ]
    .join("  ")
    .trimEnd()

const reasonOf = (code: number): ExitReason => {
  const known = Object.entries(EXIT_CODES).find(([, value]) => value === code)
  return known === undefined ? "no_result" : (known[0] as ExitReason)
}

/** The table and the code of a suite: the code of its worst run. */
const printSuite = Effect.fnUntraced(function* (suite: Suite) {
  addData({ suite })
  const width = Math.max(...suite.runs.map((run) => run.name.length))
  for (const run of suite.runs) console.log(suiteRunLine(run, width))
  if (suite.exit_code === null) {
    console.log(`The suite is ${suite.status}. Follow it: capacitylab-load suite status ${suite.id} --wait`)
    return
  }
  if (suite.exit_code !== 0)
    console.log(`Code ${suite.exit_code}: ${reasonOf(suite.exit_code)}, the worst of its runs.`)
  yield* endWith({ reason: reasonOf(suite.exit_code) })
})

type Address = Effect.Success<ReturnType<typeof connect>>

/** Until the suite ends; a run is named when its state changes. */
const follow = Effect.fnUntraced(function* (address: Address, first: Suite) {
  const seen = new Map<string, string>()
  const show = (suite: Suite) => {
    for (const run of suite.runs) {
      if (seen.get(run.name) !== run.status && run.status !== "waiting") console.error(`  ${run.name}: ${run.status}`)
      seen.set(run.name, run.status)
    }
  }
  let suite = first
  show(suite)
  while (suite.finished_at === null) {
    yield* Effect.sleep("5 seconds")
    suite = yield* getCloudSuite({ ...address, id: first.id }).pipe(Effect.retry(transientRetry(followRetryPolicy())))
    show(suite)
  }
  return suite
})

const file = Argument.String("suite.yaml").pipe(Argument.withDescription("The suite: its runs, order and rule"))
const id = Argument.String("id").pipe(Argument.withDescription("The suite id (ste_...)"))

const check = Command.make(
  "check",
  { file },
  Effect.fnUntraced(function* (input) {
    const { runs, price } = yield* compileSuite(input.file)
    addData({ price, runs: runs.map(({ name, price, minutes }) => ({ name, price, minutes })) })
    for (const run of runs) console.log(`${run.name}: ${run.minutes} min, ${run.price} credits`)
    console.log(priceLine(runs.length, price))
  }),
).pipe(Command.withDescription("Compile every run and add up the price; nothing is sent or charged"))

const status = Command.make(
  "status",
  { id, wait: toggle("wait", "Follow the suite until its last run ends"), connection: connectionFlags },
  Effect.fnUntraced(function* (input) {
    const address = yield* connect(input.connection)
    const suite = yield* getCloudSuite({ ...address, id: input.id })
    yield* printSuite(input.wait ? yield* follow(address, suite) : suite)
  }),
).pipe(Command.withDescription("Show the runs of a suite"))

const stop = Command.make(
  "stop",
  { id, connection: connectionFlags },
  Effect.fnUntraced(function* (input) {
    const suite = yield* stopCloudSuite({ ...(yield* connect(input.connection)), id: input.id })
    addData({ suite })
    console.log(`The suite is ${suite.status}: the active run ends, the others do not start.`)
  }),
).pipe(Command.withDescription("Stop the active run of a suite and cancel the rest"))

export const suite = Command.make(
  "suite",
  {
    file,
    maxCredits: parsed(
      "max-credits",
      "<credits>",
      "Agree on the price of all runs together: a dearer suite is refused before anything is charged",
      parseCredits,
    ),
    detach: toggle("detach", "Submit the suite and exit; the service runs it to the end"),
    idempotencyKey: text("idempotency-key", "<k>", "Idempotency-Key header (default: a random UUID)"),
    secretSources,
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* (input) {
    const { file, runs, price } = yield* compileSuite(input.file)
    console.log(priceLine(runs.length, price))
    let agreed = input.maxCredits
    if (agreed === undefined) {
      if (!process.stdin.isTTY)
        return yield* new UsageError({
          code: "consent_required",
          message: `There is no terminal to ask in: agree on the price with --max-credits ${price}.`,
        })
      if (!confirm("Start the suite?"))
        return yield* new UsageError({ code: "consent_required", message: "Nothing was sent." })
      agreed = price
    }
    if (price > agreed)
      return yield* new CloudRunnerError({
        status: 422,
        code: "price_over_max",
        message: `The suite costs up to ${price} credits, more than --max-credits ${agreed}. Nothing was sent.`,
      })
    const address = yield* connect(input.connection)
    const idempotencyKey = input.idempotencyKey ?? randomUUID()
    const { replayed: _replayed, ...suite } = yield* createCloudSuite({
      ...address,
      ...{ runs, idempotencyKey, secretSources: input.secretSources, secretsFile: input.connection.secretsFile },
      suite: {
        ...{ suite: file.suite, order: file.order ?? "sequential", on_fail: file.onFail ?? "stop" },
        ...(file.allowOverlap === true || runs.some((run) => run.allowOverlap) ? { allow_overlap: true } : {}),
        max_price_credits: agreed,
      },
    })
    console.error(`Suite ${suite.id} accepted.`)
    if (input.detach) {
      addData({ suite })
      console.log(`Follow it: capacitylab-load suite status ${suite.id} --wait`)
      console.log(`Stop it:   capacitylab-load suite stop ${suite.id}`)
      return
    }
    yield* printSuite(
      yield* follow(address, suite).pipe(
        Effect.onInterrupt(() =>
          stopCloudSuite({ ...address, id: suite.id }).pipe(
            Effect.retry(Schedule.recurs(3)),
            Effect.matchEffect({
              onSuccess: () =>
                Effect.sync(() => console.error("The active run is stopped, the others will not start.")),
              onFailure: () =>
                Effect.sync(() =>
                  console.error(`The suite goes on. Stop it with: capacitylab-load suite stop ${suite.id}`),
                ),
            }),
          ),
        ),
      ),
    )
  }),
).pipe(
  Command.withSubcommands([check, status, stop]),
  Command.withDescription("Run several LOAD/ folders from one suite.yaml, in order and under one price"),
)
