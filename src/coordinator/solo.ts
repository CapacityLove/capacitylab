// Ход прогона на одной машине: движок сам ведёт ступени, координатор только хранит его последний снимок с точками.
import {
  liveFailuresOf,
  liveProgressOf,
  type LiveStage,
  mergeLiveStages,
  nextProgress,
  progressSnapshotOf,
} from "../../shared/analysis/progress"
import { CONTROL_LEAD_MS, type ControlOrder } from "../../shared/live-control"
import { CONTROLS_MAX } from "../../shared/run-limits"
import type { LiveState } from "./live"

export type SoloRun = { progress: Record<string, unknown>; stages: LiveStage[] }

const isOlder = (snapshot: Record<string, unknown>, than: Record<string, unknown>): boolean => {
  const [at, last] = [snapshot.elapsed_s, than.elapsed_s]
  return typeof at === "number" && typeof last === "number" && at < last
}

/** Точка хода — разница с прошлым снимком; закрытые ступени копятся отдельно: снимок несёт только последние. Опоздавший снимок старше принятого отбрасывается. */
export const keepSnapshot = (
  kept: SoloRun | undefined,
  { stages: incoming, ...snapshot }: Record<string, unknown>,
): SoloRun => {
  if (kept !== undefined && isOlder(snapshot, kept.progress)) return kept
  const stages = kept?.stages ?? []
  return {
    progress: nextProgress(kept?.progress ?? null, snapshot),
    stages: mergeLiveStages(stages, incoming) ?? stages,
  }
}

/** Команда человека одной машине: `at` — секунда нагрузки. */
export type SoloControl = ControlOrder & { readonly at: number }

/** Список команд с новой; повтор с тем же `id` ничего не меняет, а сотая — последняя. */
export function addControl(
  given: ReadonlyArray<SoloControl>,
  command: ControlOrder,
  loadSeconds: number,
): ReadonlyArray<SoloControl> {
  if (given.length >= CONTROLS_MAX || given.some(({ id }) => id === command.id)) return given
  const at = Math.max(1, Math.ceil(loadSeconds + CONTROL_LEAD_MS / 1000), (given.at(-1)?.at ?? 0) + 1)
  return [...given, { ...command, at }]
}

/** Следующая команда машине: снимок называет последнюю, которую она прочла. */
export const nextControl = (given: ReadonlyArray<SoloControl>, read: unknown): SoloControl | undefined =>
  given[given.findIndex(({ id }) => id === read) + 1]

export function soloLiveOf({ progress, stages }: SoloRun): LiveState {
  const { points = [], ...snapshot } = progressSnapshotOf(progress)
  const failures = liveFailuresOf(snapshot)
  const buildup = snapshot.queue_buildup
  const live = liveProgressOf(snapshot)
  return {
    points,
    snapshot,
    stages,
    ...(live === undefined ? {} : { progress: live }),
    ...(failures === undefined ? {} : { failures }),
    ...(buildup === undefined || buildup === null ? {} : { signals: { queue_buildup: buildup } }),
  }
}
