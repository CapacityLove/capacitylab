/** Ограничитель частоты у цели: доля ответов 429 растёт со ступенями. */
import { stageStartTimes } from "./stages"
import type { Summary } from "./summary"

const MIN_SHARE = 0.05
const TIMES = 2
const MIN_REQUESTS = 50

export type RateLimited = Readonly<{
  stage: string
  share: number
  first_share: number
  /** Адресов нагрузки у прогона: столько отправителей видит цель. */
  addresses: number
}>

/**
 * Ступень с худшей долей 429, если она больше 5 % и вдвое больше, чем у первой. Причины есть только у точек хода, поэтому
 * точка относится к ступени, в которой лежит её середина.
 */
export function detectRateLimited(
  summary: Pick<Summary, "stages" | "timeline" | "search" | "parts">,
): RateLimited | undefined {
  const stages = summary.stages ?? []
  // У сценария со своим расписанием начало записано в ступени, у поиска (между ступенями паузы) — в его решении.
  const starts = stageStartTimes(
    stages.map((stage) => {
      const start_s =
        stage.start_s ?? summary.search?.decisions?.find((decision) => decision.stage === stage.id)?.start_s
      return { duration_s: stage.duration_s, ...(start_s === undefined ? {} : { start_s }) }
    }),
  )
  const shares = stages.map(({ id, duration_s }, index) => {
    const start = starts[index]!
    const end = start + duration_s
    const points = (summary.timeline ?? []).filter(({ t_s, seconds }) => {
      const middle = t_s + seconds / 2
      return middle >= start && middle < end
    })
    const requests = points.reduce((sum, { sent }) => sum + sent, 0)
    const limited = points.reduce((sum, { more }) => sum + (more?.reasons?.["429"] ?? 0), 0)
    return { stage: id, requests, share: requests === 0 ? 0 : limited / requests }
  })
  const [first, ...rest] = shares.filter(({ requests }) => requests >= MIN_REQUESTS)
  if (first === undefined) return undefined
  const worst = rest.reduce((most, row) => (row.share > most.share ? row : most), first)
  if (worst === first || worst.share <= MIN_SHARE || worst.share <= first.share * TIMES) return undefined
  return {
    stage: worst.stage,
    share: worst.share,
    first_share: first.share,
    addresses: Math.max(1, summary.parts?.length ?? 1),
  }
}
