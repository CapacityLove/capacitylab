/**
 * `x-capacitylab-load.environments`: where a scenario runs, by name — targets, region, profile, tables, variables and
 * the names its secrets are looked up under — so that no run command is written by hand. `--env <name>` picks one;
 * there is no default. Order: the document, the environment, the profile, the flags.
 */
import { targetUrls, type Targeted } from "../shared/target-urls.js"
import { Effect, Result, Schema } from "effect"
import { DEMO_ORIGIN } from "../shared/demo.js"
import { UsageError } from "./errors.js"
import type { ParsedLoadFolder } from "./folder.js"
import { parseRegion, parseRegions, type RegionWeights } from "./region.js"
import type { CompileFlags } from "./run-options.js"
import { decodeStrictResult } from "../shared/program/immutable-schema.js"
import { schemaRefusalIssues } from "../shared/program/ids.js"
import { didYouMean } from "./variables.js"

const ENVIRONMENTS_MAX = 16
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u

const texts = Schema.Record(Schema.String, Schema.String)
const environmentSchema = Schema.Struct({
  targets: Schema.optionalKey(texts),
  region: Schema.optionalKey(Schema.Json),
  regions: Schema.optionalKey(Schema.Json),
  profile: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(texts),
  vars: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]))),
  /** The scenario's name of a secret → the name its value is looked up under. */
  secrets: Schema.optionalKey(texts),
  confirm: Schema.optionalKey(Schema.Boolean),
})
const environmentsSchema = Schema.Record(
  Schema.String.check(
    Schema.isPattern(NAME, { message: "is a name like staging or eu-prod: ^[a-z0-9][a-z0-9-]{0,39}$" }),
  ),
  environmentSchema,
).check(Schema.isMaxProperties(ENVIRONMENTS_MAX))

export type Environment = Readonly<{
  name: string
  targets: Readonly<Record<string, string>>
  region?: string
  regions?: RegionWeights
  profile?: string
  /** A table of the README → another data file the README names, by its path in the folder. */
  data: Readonly<Record<string, string>>
  vars: Readonly<Record<string, string | number | boolean>>
  secrets: Readonly<Record<string, string>>
  confirm: boolean
}>
type Issue = Readonly<{ pointer: string; message: string }>

/** What the environments may name. */
type Known = Readonly<{
  sources: readonly string[]
  profiles: readonly string[]
  /** README data name → its path. */
  data: Readonly<Record<string, string>>
  variables: readonly string[]
  secrets: readonly string[]
}>

const isOrigin = (raw: string): boolean => {
  const url = URL.parse(raw)
  return (
    url !== null &&
    /^https?:$/u.test(url.protocol) &&
    `${url.origin}/` === url.href &&
    url.username === "" &&
    url.password === ""
  )
}

/** Every environment of the document, or everything that is wrong with them. */
export function parseEnvironments(raw: unknown, known: Known): Result.Result<Environment[], Issue[]> {
  const decoded = decodeStrictResult(environmentsSchema, raw)
  if (Result.isFailure(decoded)) return Result.fail([...schemaRefusalIssues(decoded.failure)])
  const issues: Issue[] = []
  const environments = Object.entries(decoded.success).map(([name, block]): Environment => {
    const issue = (field: string, message: string) => issues.push({ pointer: `/${name}/${field}`, message })
    const named = (field: string, given: Readonly<Record<string, unknown>> | undefined, names: readonly string[]) => {
      for (const key of Object.keys(given ?? {}))
        if (!names.includes(key)) issue(`${field}/${key}`, `no \`${key}\` here${didYouMean(key, names)}`)
    }
    named("targets", block.targets, known.sources)
    named("data", block.data, Object.keys(known.data))
    named("vars", block.vars, known.variables)
    named("secrets", block.secrets, known.secrets)
    for (const [source, url] of Object.entries(block.targets ?? {}))
      if (!isOrigin(url))
        issue(`targets/${source}`, "is an origin without a path or a login: https://stage.example.com")
    const files = Object.values(known.data)
    for (const [table, path] of Object.entries(block.data ?? {}))
      if (!files.includes(path))
        issue(`data/${table}`, `${path} is not a file of the README's data: name it there under a name of its own`)
    for (const [secret, from] of Object.entries(block.secrets ?? {}))
      if (!SECRET_NAME.test(from))
        issue(`secrets/${secret}`, "is the name its value is looked up under, such as STAGING_PASSWORD, not the value")
    if (block.profile !== undefined && !known.profiles.includes(block.profile))
      issue(
        "profile",
        `no profile \`${block.profile}\` in x-capacitylab-load.runs${didYouMean(block.profile, known.profiles)}`,
      )
    if (block.region !== undefined && block.regions !== undefined) issue("regions", "write region or regions, not both")
    const region = block.region === undefined ? undefined : parseRegion(block.region)
    if (region !== undefined && Result.isFailure(region)) issue("region", region.failure)
    const regions = block.regions === undefined ? undefined : parseRegions(block.regions)
    if (regions !== undefined && Result.isFailure(regions)) issue("regions", regions.failure)
    return {
      name,
      targets: block.targets ?? {},
      ...(region !== undefined && Result.isSuccess(region) ? { region: region.success } : {}),
      ...(regions !== undefined && Result.isSuccess(regions) ? { regions: regions.success } : {}),
      ...(block.profile === undefined ? {} : { profile: block.profile }),
      data: block.data ?? {},
      vars: block.vars ?? {},
      secrets: block.secrets ?? {},
      confirm: block.confirm === true,
    }
  })
  return issues.length > 0 ? Result.fail(issues) : Result.succeed(environments)
}

/** The environment `--env` names. */
export function pickEnvironment(
  name: string,
  environments: readonly Environment[],
): Result.Result<Environment, string> {
  const names = environments.map((one) => one.name)
  const found = environments.find((one) => one.name === name)
  if (found !== undefined) return Result.succeed(found)
  return Result.fail(
    `No environment "${name}" in x-capacitylab-load.environments${names.length === 0 ? " (the document declares none)" : `${didYouMean(name, names)} (environments: ${names.join(", ")})`}`,
  )
}

/** The flags with what the folder itself says about the target and the profile; a flag wins over both. */
export function withEnvironment<Flags extends Pick<CompileFlags, "target" | "profile" | "smoke">>(
  folder: Pick<ParsedLoadFolder, "sourceNames" | "demoSources" | "environment">,
  flags: Flags,
): Flags {
  const { environment } = folder
  // An unnamed --target is the only source's address.
  const unnamed = flags.target.some((raw) => !/^[A-Za-z0-9_-]+=/u.test(raw))
  const own = unnamed
    ? []
    : Object.entries({
        ...Object.fromEntries(folder.demoSources.map((name) => [name, DEMO_ORIGIN])),
        ...environment?.targets,
      }).map(([name, url]) => `${name}=${url}`)
  const profile = flags.profile ?? (flags.smoke ? undefined : environment?.profile)
  return { ...flags, target: [...own, ...flags.target], profile }
}

/** `confirm: true`: the load starts after a yes in the terminal or `--yes`; without a terminal nobody can answer. */
export const confirmEnvironment = Effect.fnUntraced(function* (
  { environment }: Pick<ParsedLoadFolder, "environment">,
  plan: Targeted,
  yes: boolean,
) {
  if (environment?.confirm !== true || yes) return
  const question = `Send load to the environment ${environment.name} (${targetUrls(plan).join(", ")})?`
  if (process.stdin.isTTY && confirm(question)) return
  return yield* new UsageError({
    code: "confirmation_required",
    message: process.stdin.isTTY
      ? "Nothing was sent."
      : `The environment ${environment.name} asks for a confirmation and there is no terminal to ask in: add --yes.`,
  })
})
