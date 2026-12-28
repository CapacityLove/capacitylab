// Кому из машин достаются тики расписания: то же правило, что у движка (`segment.blood`). Нужно, чтобы не поднимать
// машину, которая по плану не начнёт ни одной итерации.
import { phaseIterations } from "./engine-load"
import type { LoadPlan } from "./load-plan"

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))

/** Взаимно простое с `l`, ближайшее к `l/φ` (при равенстве меньшее), кроме 1 и `l − 1`; таких нет — 1. */
export function spreadFactor(l: number): number {
  const ideal = l / 1.618033988749895
  let best = 1
  let gap = l
  for (let m = 2; m + 1 < l; m++) {
    const off = Math.abs(m - ideal)
    if (off < gap && gcd(m, l) === 1) {
      best = m
      gap = off
    }
  }
  return best
}

/** Сколько из первых `ticks` тиков берёт каждая часть с такими весами. */
export function ownedTicks(ticks: number, weights: readonly number[]): number[] {
  const divisor = weights.reduce(gcd, 0)
  const shares = weights.map((weight) => weight / divisor)
  const l = shares.reduce((sum, share) => sum + share, 0)
  const m = spreadFactor(l)
  const owned = shares.map((share) => Math.floor(ticks / l) * share)
  for (let k = 0; k < ticks % l; k++) {
    let left = (k * m) % l
    const part = shares.findIndex((share) => (left -= share) < 0)
    owned[part]! += 1
  }
  return owned
}

/** Плановых итераций открытого workflow: первая — в момент ноль. */
export const plannedTicks = (workflow: Pick<LoadPlan["workflows"][number], "phases">): number =>
  Math.ceil(workflow.phases.reduce((sum, phase) => sum + phaseIterations(phase), 0) - 1e-9)

/** Почему прогон в этих регионах не начать: какой-то части не достаётся ни одной итерации. */
export function emptyPartRefusal(
  plan: Pick<LoadPlan, "workflows">,
  parts: ReadonlyArray<Readonly<{ region: string; weight: number }>>,
): string | undefined {
  if (parts.length < 2) return undefined
  const weights = parts.map(({ weight }) => weight)
  const load = plan.workflows.filter(({ role }) => role !== "background")
  const open = load.filter(({ arrivals }) => arrivals.kind === "open").map(plannedTicks)
  // Пользователь `u` закрытой модели живёт на машине, которой достался бы тик `u`.
  const users = load.filter(({ arrivals }) => arrivals.kind === "closed").map(({ maxInFlight }) => maxInFlight)
  if (open.length + users.length === 0) return undefined
  const owned = [...open, ...users].map((ticks) => ownedTicks(ticks, weights))
  const empty = parts.find((_, part) => owned.every((counts) => counts[part] === 0))
  if (empty === undefined) return undefined
  const all = (counts: readonly number[]) => counts.reduce((sum, count) => sum + count, 0)
  return open.length === 0
    ? `Region ${empty.region} gets no user: the plan has ${all(users)} in all. Drop the region, or raise the number of users`
    : `Region ${empty.region} gets no iterations: the plan starts ${all(open)} in all. Drop the region, or raise the rate or the duration`
}
