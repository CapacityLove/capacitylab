// Путь до первого прогона над заголовком каждой страницы кабинета (cabinet-layout, «Каркас страницы»).

export type JourneyStep = "connect" | "plan" | "smoke" | "run"
export type JourneyState = "done" | "current" | "todo"

/** Что известно о ключе: первый запрос, последний план и завершённые прогоны. */
export type JourneyInput = {
  readonly firstUsedAt: number | null
  readonly lastPlanDigest: string | null
  readonly smokeDone: boolean
  readonly runDone: boolean
}

const STEPS: ReadonlyArray<JourneyStep> = ["connect", "plan", "smoke", "run"]

/**
 * Шаги пути с состоянием: готовые — по таблице дизайна, первый неготовый — текущий, остальные — ещё нет.
 * После завершённого не-smoke прогона пути нет (`null`).
 */
export function journeyOf(input: JourneyInput): Array<{ step: JourneyStep; state: JourneyState }> | null {
  if (input.runDone) return null
  const ready: Record<JourneyStep, boolean> = {
    connect: input.firstUsedAt !== null,
    plan: input.lastPlanDigest !== null,
    smoke: input.smokeDone,
    run: false,
  }
  const current = STEPS.find((step) => !ready[step])
  return STEPS.map((step) => ({ step, state: ready[step] ? "done" : step === current ? "current" : "todo" }))
}
