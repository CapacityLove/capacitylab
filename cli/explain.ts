/** `compile --explain`: every value a run ends with, where it came from and what it replaced. */
import { targetEntries } from "../shared/target-urls.js"
import type { ParsedLoadFolder } from "./folder.js"
import { settingsOf } from "./passport.js"
import type { RunProfile } from "./profiles.js"
import type { CompileFlags } from "./run-options.js"
import { stageLabel } from "./schedule-forms.js"
import {
  type CompiledExecutionSpec,
  type CompileSpecOptions,
  DEFAULT_DURATION_SECONDS,
  type StageSpec,
} from "./spec.js"
import { describeStop } from "./commands/print.js"

export type ExplainedValue = Readonly<{
  field: string
  value: string
  source: string
  overridden: ReadonlyArray<Readonly<{ source: string; value: string }>>
}>

type Layer = "flag" | "profile" | "readme" | "default"
const LAYERS: readonly Layer[] = ["flag", "profile", "readme", "default"]
const stagesText = (stages: readonly StageSpec[] | undefined) =>
  stages?.map((stage) => stageLabel(stage, (seconds) => `${seconds}s`)).join(",")
const seconds = (value: number | undefined) => (value === undefined ? undefined : `${value}s`)

export function explainValues(run: {
  readonly flags: CompileFlags
  readonly profile: RunProfile | undefined
  readonly options: CompileSpecOptions
  readonly compiled: CompiledExecutionSpec
  readonly folder: ParsedLoadFolder
}): ExplainedValue[] {
  const { flags, profile, compiled, folder } = run
  const { model } = folder.workload
  /** What each layer says about a field, whether it won or not. */
  const said: Readonly<Record<string, Partial<Record<Layer, string | number | undefined>>>> = {
    rps: { flag: flags.rps, profile: profile?.rps, readme: model.kind === "open" ? model.nominalRate : undefined },
    duration: {
      flag: seconds(flags.duration),
      profile: seconds(profile?.durationSeconds),
      default: seconds(DEFAULT_DURATION_SECONDS),
    },
    stages: { flag: stagesText(flags.stages), profile: stagesText(profile?.stages) },
    startRps: { flag: flags.startRps, profile: profile?.startRps },
    maxVUs: { flag: flags.maxVus, profile: profile?.maxVUs },
    users: { flag: flags.users, profile: profile?.users, readme: model.kind === "closed" ? model.users : undefined },
    maxRate: {
      flag: flags.maxRate,
      profile: profile?.maxRate,
      readme: model.kind === "closed" ? model.maxRate : undefined,
    },
    rampUp: {
      flag: seconds(flags.rampUp),
      profile: seconds(profile?.rampUpSeconds),
      readme: model.kind === "closed" ? model.rampUp?.toString() : undefined,
    },
    warmup: { flag: seconds(flags.warmup), profile: seconds(profile?.warmupSeconds) },
    pauses: { flag: factorText(flags.pauses), profile: factorText(profile?.pauseFactor), default: "x1" },
    stop: {
      flag: flags.stopWhen === undefined ? undefined : "--stop-when",
      profile: profile?.stop === undefined ? undefined : profile.stop === "none" ? "none" : describeStop(profile.stop),
      readme: folder.stop === undefined ? undefined : describeStop(folder.stop),
    },
  }
  const layerName = (layer: Layer, field: string) =>
    ({
      flag: `--${FLAG_NAMES[field] ?? field}`,
      profile: `profile ${profile?.name}`,
      readme: "document",
      default: "default",
    })[layer]
  const explain = (field: string, value: string, source: Layer | "derived"): ExplainedValue => {
    const below = source === "derived" ? LAYERS : LAYERS.slice(LAYERS.indexOf(source) + 1)
    return {
      field,
      value,
      source: source === "derived" ? "computed" : layerName(source, field),
      overridden: below.flatMap((layer) => {
        const other = said[field]?.[layer]
        return other === undefined ? [] : [{ source: layerName(layer, field), value: String(other) }]
      }),
    }
  }
  const settings = settingsOf({ ...run, region: folder.region, regions: folder.regions, regionFlag: false }).filter(
    ({ name }) => name !== "region" || folder.region !== undefined,
  )
  const first = (field: string) => LAYERS.find((layer) => said[field]?.[layer] !== undefined)
  const pauses = first("pauses")!
  const stop = first("stop")
  return [
    ...targetEntries(compiled.plan).map(([name, url]) => ({
      field: Object.keys(compiled.plan.targets).length === 1 ? "target" : `target ${name}`,
      value: url,
      source: "--target",
      overridden: [],
    })),
    ...settings.map(({ name, value, source }) => explain(name, value, source)),
    ...(pauses === "default" ? [] : [explain("pauses", String(said["pauses"]![pauses]), pauses)]),
    ...(stop === undefined || compiled.stopConditions === undefined
      ? []
      : [explain("stop", describeStop(compiled.stopConditions), stop)]),
    ...folder.variables.map(({ name, value, source, overridden }) => ({
      field: `$vars.${name}`,
      value: String(value),
      source,
      overridden: overridden.map((other) => ({ source: other.source, value: String(other.value) })),
    })),
  ]
}

const FLAG_NAMES: Readonly<Record<string, string>> = {
  startRps: "start-rps",
  maxVUs: "max-vus",
  maxRate: "max-rate",
  rampUp: "ramp-up",
  stop: "stop-when",
}
const factorText = (factor: number | undefined) => (factor === undefined ? undefined : `x${factor}`)

export function explainLines(values: readonly ExplainedValue[]): string[] {
  const wide = (pick: (value: ExplainedValue) => string) => Math.max(0, ...values.map((value) => pick(value).length))
  const [fields, texts] = [
    wide(({ field }) => field),
    Math.min(
      40,
      wide(({ value }) => value),
    ),
  ]
  return values.map(({ field, value, source, overridden }) => {
    const lost = overridden.map((other) => `${other.source}: ${other.value}`).join(", ")
    return `${field.padEnd(fields)}  ${value.padEnd(texts)}  ${source}${lost === "" ? "" : ` (${lost})`}`
  })
}
