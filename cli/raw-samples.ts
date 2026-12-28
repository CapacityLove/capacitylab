// `--samples`: файл сырых запросов. Флаги меняют `x-capacitylab-load.samples` по одному полю; шаг называют именем шага или
// операции, в план идут операции.
import { Result } from "effect"
import type { LoadPlan } from "../shared/load-plan.js"
import { spaced } from "../shared/analysis/run-notes.js"
import { type Samples, SAMPLES_MAX_BYTES } from "../shared/program/samples.js"
import { forecastOf } from "./forecast.js"

export type SampleFlags = Readonly<{
  samples: string | undefined
  samplesOnly: string | undefined
  samplesSteps: string | undefined
  samplesShare: string | undefined
  samplesMax: string | undefined
}>

const UNITS: Readonly<Record<string, number>> = { "": 1, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 }

/** `undefined` — файла не просили ни папка, ни флаги. */
export function samplesSetting(
  own: Samples | undefined,
  flags: SampleFlags,
): Result.Result<Samples | undefined, string> {
  const { samplesOnly, samplesSteps, samplesShare, samplesMax } = flags
  const asked = [samplesOnly, samplesSteps, samplesShare, samplesMax].some((flag) => flag !== undefined)
  if (own === undefined && flags.samples === undefined)
    return asked ? Result.fail("--samples-… needs --samples <file>") : Result.succeed(undefined)
  const slow = /^>(\d+)ms$/u.exec(samplesOnly ?? "")
  if (samplesOnly !== undefined && samplesOnly !== "all" && samplesOnly !== "errors" && slow === null)
    return Result.fail(`--samples-only takes all, errors or ">500ms", not "${samplesOnly}"`)
  const share = samplesShare === undefined ? undefined : Number(samplesShare)
  if (share !== undefined && !(share >= 0.0001 && share <= 1))
    return Result.fail("--samples-share takes a number from 0.0001 to 1")
  const size = /^(\d+)(KiB|MiB|GiB)?$/iu.exec(samplesMax ?? "")
  const most = size === null ? undefined : Number(size[1]) * UNITS[(size[2] ?? "").toLowerCase()]!
  if (samplesMax !== undefined && !(most !== undefined && most >= 1024 ** 2 && most <= 50 * 1024 ** 3))
    return Result.fail("--samples-max takes 1MiB to 50GiB, for example 2GiB")
  return Result.succeed({
    ...own,
    ...(samplesOnly === undefined
      ? {}
      : { only: slow === null ? (samplesOnly as "all" | "errors") : { slowerThanMs: Number(slow[1]) } }),
    ...(samplesSteps === undefined ? {} : { steps: samplesSteps.split(",").map((name) => name.trim()) }),
    ...(share === undefined ? {} : { share }),
    ...(most === undefined ? {} : { maxBytes: most }),
  })
}

/** Шаги по именам операций: их знает движок. Опечатка — отказ со списком. */
export function planSamples(samples: Samples, workflows: LoadPlan["workflows"]): Result.Result<Samples, string> {
  if (samples.steps === undefined) return Result.succeed(samples)
  const steps = workflows.flatMap(({ program }) => program.steps)
  const operations: string[] = []
  for (const name of samples.steps) {
    const found = steps.filter(({ stepId, operationId }) => stepId === name || operationId === name)
    if (found.length === 0)
      return Result.fail(
        `samples: there is no step "${name}": ${[...new Set(steps.map(({ stepId }) => stepId))].join(", ")}`,
      )
    operations.push(...found.map(({ operationId }) => operationId))
  }
  return Result.succeed({ ...samples, steps: [...new Set(operations)] })
}

/** Байт на строку со всеми полями; сжатие замерено на `oracle/files` движка. */
const ROW_BYTES = 280
const PACKED = 1 / 11
const MIB = 1024 * 1024

/** «about 43 MiB (1 200 000 rows)»; `over` — в предел не поместится. Отбор по исходу заранее неизвестен. */
export function samplesEstimate(plan: LoadPlan, path: string): Readonly<{ text: string; over: boolean }> | undefined {
  const { samples } = plan
  const { requests } = forecastOf(plan, { engine: "blood", machineSize: undefined })
  if (samples === undefined || requests === null) return undefined
  const picked = samples.only !== undefined && samples.only !== "all"
  const rows = requests * (picked ? 1 : (samples.share ?? 1))
  const bytes = rows * ROW_BYTES * (/\.(?:gz|zst)$/u.test(path) ? PACKED : 1)
  const most = samples.maxBytes ?? SAMPLES_MAX_BYTES
  const size = bytes < MIB ? "under 1 MiB" : `about ${spaced(bytes / MIB)} MiB`
  return {
    over: bytes > most,
    text: `${picked ? "at most " : ""}${size} (${spaced(rows)} rows)${bytes > most ? `, over the limit of ${spaced(most / MIB)} MiB: the file will stop early (--samples-max, --samples-share, --samples-only errors)` : ""}`,
  }
}
