// The target side of a compiled run: base URLs per source, the secrets it needs, requests per iteration.
import { SECRET_TABLE_SLOT, type PlanSecretData } from "../shared/program/secret-table.js"
import { secretColumns } from "./contracts/load-folder.js"
import { Predicate, Result, Schema } from "effect"
import { planProxy } from "../shared/program/proxy.js"
import { businessStepExecutions, type BusinessOperation, type SecretRef } from "./contracts/index.js"
import type { ParsedLoadFolder } from "./folder.js"
import type { CompileSpecOptions } from "./spec.js"
import type { WirePlan } from "./arazzo/wire-step.js"

const TARGET_DEPLOYMENT_ID = "target"
function normalizeTargetUrl(raw: string): Result.Result<string, string> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return Result.fail(`Invalid target URL: "${raw}"`)
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return Result.fail(`Target URL must use http:// or https://, got "${raw}"`)
  }
  if (url.username || url.password) {
    return Result.fail("Target URL cannot embed credentials: name them in `auth` of x-capacitylab-load.sources.<name>")
  }
  if (url.search || url.hash) {
    return Result.fail("Target URL cannot include query or hash")
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return Result.fail(`Target URL must be an origin without a path (put paths in Arazzo operationPath), got "${raw}"`)
  }
  return Result.succeed(url.origin)
}

/** `sources.<имя>.balance`: несколько адресов одной цели. */
export const balanceSchema = Schema.Array(
  Schema.Struct({
    url: Schema.String.check(
      Schema.makeFilter((raw: string) => {
        const url = normalizeTargetUrl(raw)
        return Result.isSuccess(url) || url.failure
      }),
    ),
    weight: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(16))

/** Адреса из `balance` в плане; `undefined` — у источника его нет. */
const balanceOf = (options: Readonly<Record<string, unknown>> | undefined) =>
  (options?.["balance"] as typeof balanceSchema.Type | undefined)?.map(({ url, weight = 1 }) => ({
    url: new URL(url).origin,
    weight,
  }))

/** Источнику с `balance` флаг не нужен, а `--target` заменяет весь его список одним адресом. */
export function withBalancedTargets(folder: ParsedLoadFolder, options: CompileSpecOptions): CompileSpecOptions {
  const own = Object.entries(folder.settings.targets).flatMap(([name, settings]) => {
    const pool = balanceOf(settings)
    const replaced =
      options.targets?.[name] !== undefined || (options.target !== undefined && folder.sourceNames[0] === name)
    return pool === undefined || replaced ? [] : [[name, pool[0]!.url] as const]
  })
  return own.length === 0 ? options : { ...options, targets: { ...options.targets, ...Object.fromEntries(own) } }
}

/** Прокси источников — в общий список `proxies`, у цели остаётся имя. */
export function withProxies(
  run: Readonly<Record<string, unknown>>,
  targetOptions: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]>,
) {
  const own = targetOptions.flatMap(([name, { proxy }]) =>
    Predicate.isObject(proxy) ? [planProxy(`source:${name}`, proxy as Parameters<typeof planProxy>[1])] : [],
  )
  const proxies = [...((run["proxies"] ?? []) as readonly object[]), ...own]
  return {
    ...(proxies.length === 0 ? {} : { proxies }),
    targetOptions: targetOptions.map(
      ([name, options]) =>
        [name, Predicate.isObject(options["proxy"]) ? { ...options, proxy: `source:${name}` } : options] as const,
    ),
  }
}

/** `balance` настроек цели — в `targetPools` плана, остальное — в `targetOptions`. */
export function splitBalance(
  targets: Readonly<Record<string, string>>,
  settings: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]>,
) {
  const pools = settings.flatMap(([name, options]) => {
    const pool = balanceOf(options)
    return pool !== undefined && targets[name] === pool[0]!.url ? [[name, pool] as const] : []
  })
  return {
    targetOptions: settings.flatMap(([name, { balance: _balance, ...rest }]) =>
      Object.keys(rest).length === 0 ? [] : [[name, rest] as const],
    ),
    ...(pools.length === 0 ? {} : { targetPools: Object.fromEntries(pools) }),
  }
}

export function maxRequestsPerIteration(bo: BusinessOperation): number {
  return bo.steps.reduce(
    (total, step) => total + businessStepExecutions(step) * (step.client?.retry?.maxAttempts ?? 1),
    0,
  )
}

/** Every table README.md declares gets a slot, in the order of the names. */
const secretTablesOf = (folder: Pick<ParsedLoadFolder, "manifest">): PlanSecretData =>
  Object.fromEntries(
    Object.entries(folder.manifest.secretData ?? {})
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
      .map(([name, table], index) => [name, { env: `${SECRET_TABLE_SLOT}${index}`, ...secretColumns(table) }]),
  )

/** `extraNames` — secrets outside the folder (OTLP headers from the environment with `--otel`). */
export function collectSecrets(
  folder: ParsedLoadFolder,
  extraNames: readonly string[] = [],
): {
  secretSlots: Record<string, string>
  requiredSecretEnv: string[]
  inputSecretEnvironment: Record<string, string>
  operationSecrets: Array<{
    operationId: string
    name: SecretRef["name"]
    env: string
    placement: SecretRef["placement"]
  }>
  secretData: PlanSecretData
} {
  const names = new Set<string>([...folder.secretNames, ...extraNames])
  for (const op of folder.workload.operations) {
    for (const secret of op.secrets) names.add(secret.name)
  }
  for (const bo of folder.workload.businessOperations) {
    for (const gen of Object.values(bo.inputs)) {
      if (gen.kind === "secret") names.add(gen.name)
    }
  }
  const sorted = [...names].sort()
  const secretSlots: Record<string, string> = {}
  const requiredSecretEnv: string[] = []
  for (const [index, name] of sorted.entries()) {
    const slot = `CAPACITYLAB_SECRET_${index}`
    secretSlots[name] = slot
    requiredSecretEnv.push(slot)
  }

  const inputSecretEnvironment: Record<string, string> = {}
  for (const bo of folder.workload.businessOperations) {
    for (const gen of Object.values(bo.inputs)) {
      if (gen.kind === "secret") {
        const slot = secretSlots[gen.name]
        if (slot) inputSecretEnvironment[gen.name] = slot
      }
    }
  }

  const operationSecrets: Array<{
    operationId: string
    name: SecretRef["name"]
    env: string
    placement: SecretRef["placement"]
  }> = []
  for (const op of folder.workload.operations) {
    for (const secret of op.secrets) {
      const slot = secretSlots[secret.name]
      if (!slot) continue
      operationSecrets.push({
        operationId: op.id,
        name: secret.name,
        env: slot,
        placement: secret.placement,
      })
    }
  }

  const secretData = secretTablesOf(folder)
  requiredSecretEnv.push(...Object.values(secretData).map(({ env }) => env))
  return { secretSlots, requiredSecretEnv, inputSecretEnvironment, operationSecrets, secretData }
}

type TargetUrls = Readonly<{ targetBaseUrls: Record<string, string>; defaultDeploymentId: string }>

/** Адреса целей: у источников HTTP — из `--target`, у `endpoints` — свои, а `--target имя=…` заменяет и их. */
export function resolveTargetBaseUrls(
  sourceNames: readonly string[],
  options: CompileSpecOptions,
  wire?: WirePlan,
): Result.Result<TargetUrls, string> {
  const endpoints = Object.entries(wire?.endpoints ?? {})
  if (endpoints.length === 0) return httpBaseUrls(sourceNames, options)
  const http = sourceNames.filter((name) => wire?.endpoints[name] === undefined)
  const named = options.targets ?? {}
  const urls: Record<string, string> = {}
  for (const [name, endpoint] of endpoints) {
    const url = named[name] === undefined ? Result.succeed(endpoint.url) : endpoint.resolve(named[name])
    if (Result.isFailure(url)) return Result.fail(`Invalid --target ${name}=...: ${url.failure}`)
    urls[name] = url.success
  }
  const targets = Object.fromEntries(Object.entries(named).filter(([name]) => wire?.endpoints[name] === undefined))
  if (http.length === 0) {
    const unknown = options.target ?? Object.keys(targets)[0]
    if (unknown !== undefined)
      return Result.fail(
        `Every target of this scenario is an endpoint: replace its address with --target <name>=<url>, names are ${Object.keys(urls).join(", ")}`,
      )
    return Result.succeed({ targetBaseUrls: urls, defaultDeploymentId: endpoints[0]![0] })
  }
  const [only] = http
  // Рядом с целями протоколов операции называют источник по имени, поэтому и единственная цель HTTP едет под своим.
  const own =
    http.length === 1 && targets[only!] === undefined && options.target !== undefined
      ? { ...targets, [only!]: options.target }
      : targets
  return Result.map(httpBaseUrls(http, { ...options, targets: own }), (found) => ({
    targetBaseUrls: { ...found.targetBaseUrls, ...urls },
    defaultDeploymentId: found.defaultDeploymentId,
  }))
}

function httpBaseUrls(sourceNames: readonly string[], options: CompileSpecOptions): Result.Result<TargetUrls, string> {
  const named = options.targets ?? {}
  const declared = new Set(sourceNames)
  for (const name of Object.keys(named)) {
    if (!declared.has(name)) {
      return Result.fail(`Unknown target "${name}": declared sourceDescriptions are ${sourceNames.join(", ")}`)
    }
  }

  if (sourceNames.length <= 1) {
    const onlySource = sourceNames[0]
    const hasNamed = onlySource !== undefined && Object.hasOwn(named, onlySource)
    const raw = hasNamed ? named[onlySource] : options.target
    if (!raw) {
      return Result.fail("Missing required --target <url> (or --target <name>=<url>)")
    }
    const originResult = normalizeTargetUrl(raw)
    if (Result.isFailure(originResult)) return Result.fail(originResult.failure)
    const deploymentId = hasNamed ? onlySource : TARGET_DEPLOYMENT_ID
    return Result.succeed({
      targetBaseUrls: { [deploymentId]: originResult.success },
      defaultDeploymentId: deploymentId,
    })
  }

  const targetBaseUrls: Record<string, string> = {}
  const missing: string[] = []
  for (const [index, name] of sourceNames.entries()) {
    const raw = named[name] ?? (index === 0 ? options.target : undefined)
    if (!raw) {
      missing.push(name)
      continue
    }
    const originResult = normalizeTargetUrl(raw)
    if (Result.isFailure(originResult)) {
      return Result.fail(`Invalid --target ${name}=...: ${originResult.failure}`)
    }
    targetBaseUrls[name] = originResult.success
  }
  if (missing.length > 0) {
    return Result.fail(`Missing --target <name>=<url> for sourceDescriptions: ${missing.join(", ")}`)
  }
  return Result.succeed({
    targetBaseUrls,
    defaultDeploymentId: sourceNames[0]!,
  })
}
