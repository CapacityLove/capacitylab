/**
 * `--workflow <id>`: прогон части сценария. Из папки остаются названные workflow смеси и фона, setup и teardown;
 * частоты и пользователи документа и профиля берутся в доле выбранных, явные флаги действуют целиком. У части свой
 * digest и метка `partial:…`: сервис сравнивает её только с прогоном того же набора. Чистые функции.
 */
import { setupWorkflows } from "./contracts/setup-rows.js"
import { orderedSetups } from "./contracts/workload.js"
import { nearestName } from "../shared/analysis/suggest.js"
import { reachableWorkflows } from "../shared/workflow-nodes.js"
import { Result } from "effect"
import { workloadSecretNames } from "./contracts/index.js"
import { sha256 } from "./contracts/canonical-json.js"
import type { WorkloadDigest } from "../shared/program/ids.js"
import { modelRate } from "./spec-parse.js"
import { PARTIAL_TAG, TAG_PATTERN } from "../shared/run-limits.js"
import type { ParsedLoadFolder } from "./folder.js"
import type { CompileSpecOptions } from "./spec.js"
import type { StopConditions } from "./stop.js"
import { inIterations } from "./request-rate.js"

/** Какие числа назвал сам пользователь: их доля не меняет. */
export type ExplicitLoad = Readonly<{
  rps?: unknown
  stages?: unknown
  startRps?: unknown
  requestsPerSecond?: unknown
  maxVus?: unknown
  users?: unknown
  maxRate?: unknown
  search?: unknown
}>
export type Selection = Readonly<{
  folder: ParsedLoadFolder
  options: CompileSpecOptions
  /** Метка прогона, если выбрана часть. */
  tag?: string
}>

/** Метка части: имена через «+», длинный набор — его хешем. */
export function partialTag(selected: readonly string[]): string {
  const names = [...selected].sort()
  const tag = `${PARTIAL_TAG}${names.join("+")}`
  return TAG_PATTERN.test(tag)
    ? tag
    : `${PARTIAL_TAG}${names.length}-${sha256(names).replace("sha256:", "").slice(0, 16)}`
}

/** Частота в доле: кратна 0.001, как в плане. */
const shareOf = (rate: number, share: number) => Math.max(0.001, Math.round(rate * share * 1000) / 1000)

function stopOf(stop: StopConditions | undefined, workflows: ReadonlySet<string>, operations: ReadonlySet<string>) {
  if (stop === undefined) return undefined
  const conditions = stop.conditions.flatMap((condition) => {
    const own = condition.workflows?.filter((id) => workflows.has(id))
    const requests = condition.operations?.filter((id) => operations.has(id))
    if (own?.length === 0 || requests?.length === 0) return []
    return [
      {
        ...condition,
        ...(own === undefined ? {} : { workflows: own }),
        ...(requests === undefined ? {} : { operations: requests }),
      },
    ]
  })
  return conditions.length === 0 ? undefined : { ...stop, conditions }
}

/** `for` подготовок без невыбранных workflow. Чья подготовка не нужна никому из выбранных, идёт без `for`, и те, кого она ждёт, тоже. */
function servingOnly(
  workload: ParsedLoadFolder["workload"],
  stays: (id: string) => boolean,
): ParsedLoadFolder["workload"]["setup"] {
  const { setup } = workload
  if (setup === undefined || typeof setup === "string") return setup
  const rows = orderedSetups(workload, setup)
  const common = new Set(rows.flatMap((row) => (row.for.length > 0 && !row.for.some(stays) ? [row.workflow] : [])))
  // Обход Set видит добавленное по пути.
  for (const id of common)
    for (const row of rows) if (row.workflow === id) for (const next of row.dependsOn) common.add(next)
  return setup.map((row) => {
    if (typeof row === "string" || row.for === undefined) return row
    const { for: serves, ...rest } = row
    return common.has(row.workflow) ? rest : { ...rest, for: serves.filter(stays) }
  })
}

/**
 * Папка и настройки прогона только с выбранными workflow, нагрузка — в итерациях. Запросы профиля заданы на всю смесь, и
 * часть берёт свою долю; `--requests-per-second` — нагрузка самой части.
 */
export const selectWorkflows = (
  folder: ParsedLoadFolder,
  options: CompileSpecOptions,
  names: readonly string[],
  explicit: ExplicitLoad,
): Result.Result<Selection, string> =>
  Result.gen(function* () {
    const whole = explicit.requestsPerSecond === undefined ? yield* inIterations(folder, options) : options
    const chosen = yield* chosenPart(folder, whole, names, explicit)
    return { ...chosen, options: yield* inIterations(chosen.folder, chosen.options) }
  })

function chosenPart(
  folder: ParsedLoadFolder,
  options: CompileSpecOptions,
  names: readonly string[],
  explicit: ExplicitLoad,
): Result.Result<Selection, string> {
  if (names.length === 0) return Result.succeed({ folder, options })
  const { workload } = folder
  const weights = Object.entries(workload.mix).filter(([, weight]) => weight > 0)
  const background = Object.keys(workload.background ?? {})
  const known = [...weights.map(([id]) => id), ...background]
  const roles = new Set([...setupWorkflows(workload.setup), ...setupWorkflows(workload.teardown)])
  const selected = new Set(names)
  for (const name of selected) {
    if (known.includes(name)) continue
    if (roles.has(name))
      return Result.fail(`--workflow ${name}: setup and teardown always run; name a workflow of the mix or background`)
    const near = nearestName(name, known)
    return Result.fail(
      `Unknown workflow "${name}"${near === undefined ? "" : `: did you mean "${near}"?`} (workflows: ${known.join(", ")})`,
    )
  }
  const chosen = weights.filter(([id]) => selected.has(id))
  if (chosen.length === 0)
    return Result.fail(
      `--workflow names only background workflows: add one of the mix (${weights.map(([id]) => id).join(", ")})`,
    )
  if (known.every((id) => selected.has(id))) return Result.succeed({ folder, options })

  const total = weights.reduce((sum, [, weight]) => sum + weight, 0)
  const share = chosen.reduce((sum, [, weight]) => sum + weight, 0) / total
  const sides = new Set(
    [...selected].flatMap((id) =>
      Object.values<string>(Object.entries(workload.userSteps ?? {}).find(([owner]) => owner === id)?.[1] ?? {}),
    ),
  )
  const stays = (id: string) => selected.has(id) || sides.has(id) || roles.has(id)
  const only = <A>(record: Readonly<Record<string, A>>): Record<string, A> =>
    Object.fromEntries(Object.entries(record).filter(([id]) => stays(id)))
  // Программа блоков несёт все workflow документа: остаются те, до которых доходит выбранный.
  const businessOperations = workload.businessOperations
    .filter(({ id }) => stays(id))
    .map((business) => {
      const { program } = business
      if (program === undefined) return business
      const reached = reachableWorkflows(program)
      const workflows = Object.fromEntries(Object.entries(program.workflows).filter(([id]) => reached.has(id)))
      return { ...business, program: { ...program, workflows } }
    })
  const operationIds = new Set(businessOperations.flatMap(({ steps }) => steps.map((step) => step.operationId)))
  const kept = {
    ...workload,
    ...(workload.setup === undefined ? {} : { setup: servingOnly(workload, stays) }),
    operations: workload.operations.filter(({ id }) => operationIds.has(id)),
    businessOperations,
    mix: only(workload.mix),
    ...(workload.slo === undefined
      ? {}
      : { slo: { ...workload.slo, perBusinessOperation: only(workload.slo.perBusinessOperation) } }),
  }
  const { background: _background, rooms: _rooms, ...bare } = kept
  const backgroundLeft = only(workload.background ?? {})
  const roomsLeft = only(workload.rooms ?? {})
  const part = {
    ...bare,
    ...(Object.keys(backgroundLeft).length === 0 ? {} : { background: backgroundLeft }),
    ...(Object.keys(roomsLeft).length === 0 ? {} : { rooms: roomsLeft }),
  } as unknown as ParsedLoadFolder["workload"]
  const used = new Set(workloadSecretNames(part))
  const dropped = new Set<string>(workloadSecretNames(workload).filter((name) => !used.has(name)))
  const { stop: _stop, ...rest } = folder
  const stop = stopOf(folder.stop, selected, operationIds)
  const tag = partialTag([...selected])

  const { model } = workload
  const rate = (value: number) => shareOf(value, share)
  const { profileStop } = options
  const scaledStop =
    profileStop === undefined || profileStop === "none"
      ? profileStop
      : (stopOf(profileStop, selected, operationIds) ?? "none")
  const byRate =
    explicit.rps !== undefined ||
    options.requestsPerSecond !== undefined ||
    explicit.stages !== undefined ||
    explicit.search !== undefined
      ? {}
      : options.stages !== undefined
        ? {
            stages: options.stages.map((stage) => ({
              ...stage,
              targetRps: stage.targetRps === 0 ? 0 : rate(stage.targetRps),
              ...(stage.fromRps === undefined ? {} : { fromRps: stage.fromRps === 0 ? 0 : rate(stage.fromRps) }),
              ...(stage.count === undefined ? {} : { count: Math.max(1, Math.round(stage.count * share)) }),
              ...(stage.burst === undefined
                ? {}
                : { burst: { ...stage.burst, size: Math.max(1, Math.round(stage.burst.size * share)) } }),
            })),
          }
        : model.kind === "open" && options.smoke !== true && options.search === undefined
          ? { rps: rate(options.rps ?? modelRate(model)) }
          : {}
  const closed =
    model.kind !== "closed" || options.smoke === true
      ? {}
      : {
          ...(explicit.users === undefined && options.userStages === undefined
            ? { users: Math.max(chosen.length, Math.round((options.users ?? model.users) * share)) }
            : {}),
          ...(options.userStages === undefined || explicit.users !== undefined
            ? {}
            : {
                userStages: options.userStages.map((stage) => ({
                  ...stage,
                  targetRps: Math.round(stage.targetRps * share),
                  ...(stage.fromRps === undefined ? {} : { fromRps: Math.round(stage.fromRps * share) }),
                })),
              }),
          ...(options.budget === undefined || !("total" in options.budget)
            ? {}
            : { budget: { total: Math.max(1, Math.round(options.budget.total * share)) } }),
          ...(explicit.maxRate === undefined ? { maxRate: rate(options.maxRate ?? model.maxRate) } : {}),
        }
  return Result.succeed({
    tag,
    folder: {
      ...rest,
      workload: part,
      secretNames: folder.secretNames.filter((name) => !dropped.has(name)),
      digest: sha256([folder.digest, tag]) as WorkloadDigest,
      settings: { ...folder.settings, workflows: only(folder.settings.workflows) },
      ...(stop === undefined ? {} : { stop }),
    },
    options: {
      ...options,
      ...byRate,
      ...closed,
      ...(explicit.startRps === undefined &&
      options.startRps !== undefined &&
      explicit.stages === undefined &&
      options.startRps > 0
        ? { startRps: rate(options.startRps) }
        : {}),
      ...(explicit.maxVus === undefined && options.maxVUs !== undefined
        ? { maxVUs: Math.max(chosen.length, Math.ceil(options.maxVUs * share)) }
        : {}),
      ...(explicit.search === undefined && options.search !== undefined && Object.keys(roomsLeft).length === 0
        ? { search: { ...options.search, fromRps: rate(options.search.fromRps), toRps: rate(options.search.toRps) } }
        : {}),
      ...(scaledStop === undefined ? {} : { profileStop: scaledStop }),
    },
  })
}
