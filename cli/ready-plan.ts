/** `run --plan`: a load plan compiled earlier. It goes through the same checks as a plan compiled now. */
import { SECRET_TABLE_SLOT } from "../shared/program/secret-table.js"
import { readFileSync } from "node:fs"
import { Effect, Predicate, Result } from "effect"
import { compareVersions } from "../shared/cli-version.js"
import { LOAD_PLAN_SCHEMA, receiversOf, telemetrySlots, type LoadPlan } from "../shared/load-plan.js"
import { EXTERNAL_HTTP_COMPILER_VERSION } from "../shared/program/harness-constants.js"
import { CLOUD_ENGINE, requirementsOf, type EngineId } from "../shared/requirements.js"
import { UsageError } from "./errors.js"
import type { CompileFlags } from "./run-options.js"
import { checkedPlan, engineRefusal, isEngineRefusal, type CompiledExecutionSpec } from "./spec.js"
import { stdinText } from "./secret-sources.js"
import { planReceiversOf, telemetrySecretsOf, type TelemetrySpec } from "./telemetry.js"

const REBUILD = "compile the folder again: capacitylab-load compile <LOAD/> --target <url> --out plan.json"

/** Flags that change what a plan already says. */
export function planFlagsRefusal(flags: CompileFlags, tables: readonly string[]): string | undefined {
  const given = Object.entries({ ...flags, data: tables }).flatMap(([name, value]) =>
    value === undefined || value === false || (Array.isArray(value) && value.length === 0)
      ? []
      : [`--${name.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`],
  )
  return given.length === 0
    ? undefined
    : `--plan runs the plan as it is: drop ${given.join(", ")}, or give them to capacitylab-load compile`
}

/** `keyEngine` — the engine the operator gave the key: asked only when the default one cannot run the plan. */
export const readPlan = Effect.fnUntraced(function* (source: string, keyEngine: Effect.Effect<EngineId>) {
  const text = yield* Effect.tryPromise({
    try: () => (source === "-" ? stdinText() : Promise.resolve(readFileSync(source, "utf8"))),
    catch: () => new UsageError({ message: `--plan ${source}: the file cannot be read` }),
  })
  const parsed = parsePlan(text)
  const engine = Result.isFailure(parsed) && isEngineRefusal(parsed.failure) ? yield* keyEngine : CLOUD_ENGINE
  const plan = yield* Effect.mapError(
    Effect.fromResult(engine === CLOUD_ENGINE ? parsed : parsePlan(text, engine)),
    (message) => new UsageError({ message: `--plan ${source}: ${message}` }),
  )
  return { plan, engine }
})

export function parsePlan(text: string, engine: EngineId = CLOUD_ENGINE): Result.Result<LoadPlan, string> {
  const parsed = Result.try((): unknown => JSON.parse(text))
  if (Result.isFailure(parsed) || !Predicate.isObject(parsed.success)) return Result.fail("this is not a JSON plan")
  const { schema, compilerVersion } = parsed.success as Record<string, unknown>
  if (schema !== LOAD_PLAN_SCHEMA)
    return Result.fail(
      `its schema is ${JSON.stringify(schema ?? null)}, and this CLI runs ${LOAD_PLAN_SCHEMA}: ${REBUILD}`,
    )
  if (
    typeof compilerVersion === "string" &&
    (compareVersions(compilerVersion, EXTERNAL_HTTP_COMPILER_VERSION) ?? 0) > 0
  )
    return Result.fail(
      `it was made by the compiler ${compilerVersion}, and this CLI has ${EXTERNAL_HTTP_COMPILER_VERSION}: update the CLI or ${REBUILD}`,
    )
  const checked = checkedPlan(parsed.success, engine)
  if (Result.isFailure(checked)) return checked
  const refused = engineRefusal(checked.success, engine)
  return refused === undefined ? checked : Result.fail(refused)
}

/**
 * The plan's OTLP receiver again from the environment (`--otel`): a plan names only the slots of the header values,
 * not where they come from.
 */
export function withTelemetry(plan: LoadPlan, telemetry: TelemetrySpec | undefined) {
  if (telemetry === undefined)
    return plan.telemetry === undefined
      ? Result.succeed({ plan, names: {} })
      : Result.fail(
          "the plan exports to an OTLP receiver, and a plan does not say where the header values come from: pass --otel with OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS",
        )
  const old = new Set(receiversOf(plan).flatMap(telemetrySlots))
  const named = new Set(Object.values(planSecretNames(plan)))
  const kept = plan.requiredSecretEnv.filter((slot) => !old.has(slot) || named.has(slot))
  let next = 0
  const names = Object.fromEntries(
    [...new Set(telemetrySecretsOf(telemetry))].map((secret) => {
      while (kept.includes(`CAPACITYLAB_SECRET_${next}`)) next++
      return [secret, `CAPACITYLAB_SECRET_${next++}`]
    }),
  )
  const { requires: _before, telemetryMore: _more, ...rest } = plan
  const exported = {
    ...rest,
    requiredSecretEnv: [...kept, ...Object.values(names)],
    ...planReceiversOf(telemetry, (secret) => names[secret]!),
  } satisfies LoadPlan
  const requires = [...requirementsOf(exported).keys()]
  return Result.succeed({
    plan: requires.length === 0 ? exported : { ...exported, requires },
    names,
  })
}

/** Secret name → slot, as far as the plan tells. */
const planSecretNames = (plan: LoadPlan): Record<string, string> => ({
  ...Object.fromEntries(plan.secrets.map(({ name, env }) => [name, env])),
  ...plan.inputSecretEnvironment,
})

/** What the rest of `run` needs to know about a plan; a compiled folder gives the same. */
export function compiledPlan(plan: LoadPlan, extra: Readonly<Record<string, string>> = {}): CompiledExecutionSpec {
  const load = plan.workflows.filter(({ role }) => role === "load")
  const peak = (workflow: LoadPlan["workflows"][number]) =>
    Math.max(...workflow.phases.map(({ startRateMilli, rateMilli }) => Math.max(startRateMilli, rateMilli))) / 1000
  const total = load.reduce((sum, workflow) => sum + peak(workflow), 0)
  const names = { ...planSecretNames(plan), ...extra }
  const known = new Set(Object.values(names))
  // A slot no name leads to (a sign-in setting, a declared but unused secret) is asked for by the slot's own name.
  const secretSlots = {
    ...names,
    ...Object.fromEntries(
      plan.requiredSecretEnv
        .filter((slot) => !known.has(slot) && !slot.startsWith(SECRET_TABLE_SLOT))
        .map((slot) => [slot, slot]),
    ),
  }
  const closed = load.some(({ arrivals }) => arrivals.kind === "closed")
  return {
    plan,
    secretSlots,
    modelKind: closed ? "closed" : "open",
    ...(closed
      ? {
          closed: {
            users: load.reduce((sum, { maxInFlight }) => sum + maxInFlight, 0),
            maxRate: total,
            thinkMinMs: 0,
            thinkMaxMs: 0,
            rampUpSeconds: 0,
          },
        }
      : {}),
    ...(plan.stopConditions === undefined ? {} : { stopConditions: plan.stopConditions }),
    smoke: load.every(({ arrivals }) => arrivals.kind === "once"),
    totalDurationSeconds: Math.max(
      0,
      ...load.flatMap(({ phases }) => phases.map((phase) => phase.startsAfterSeconds + phase.durationSeconds)),
    ),
    workflows: load.map((workflow) => {
      const share = total === 0 ? 1 / load.length : peak(workflow) / total
      return {
        id: workflow.id,
        name: workflow.id,
        weight: Math.round(share * 100),
        share,
        peakRps: peak(workflow),
        maxVUs: workflow.maxInFlight,
        steps: workflow.program.steps.length,
        ...(workflow.room === undefined ? {} : { roomSize: workflow.room.size }),
      }
    }),
    ...(plan.setup === undefined ? {} : { setup: plan.setup.id }),
    ...(plan.teardown === undefined ? {} : { teardown: plan.teardown.id }),
    background: plan.workflows
      .filter(({ role }) => role === "background")
      .map((workflow) => ({ id: workflow.id, rate: peak(workflow) })),
  }
}
