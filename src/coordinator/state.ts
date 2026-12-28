// Состояние координатора многомашинного прогона (`RunCoordinator`): лежит в хранилище Durable Object целиком, меняет его
// только `step`.
import type { BucketHealth, CoordinatorCommand, PartSecondBucket } from "../../shared/bucket"
import type { Histogram } from "../../shared/analysis/histogram"
import type { LiveStage } from "../../shared/analysis/progress"
import type { Summary } from "../../shared/analysis/summary"
import type { LivePoint } from "../../shared/coordinator"

/** Чем закрыть прогон. `missing` — части, не вошедшие в барьер: нагрузки не было и не будет. */
export type Closing =
  | { type: "close_unstarted"; missing: string[] }
  /** Ждали команду старта, и нагрузки не будет; teardown выполнен. */
  | { type: "close_disarmed"; reason: Disarm; missing: string[] }
  | { type: "close_failed_setup"; summary: Summary | undefined }
  | { type: "finalize" }

/** Почему ожидание команды старта кончилось без неё. */
export type Disarm = "stop" | "armed_expired" | "part_lost"

/** Счёт части с начала прогона: по ступеням и одной гистограммой, поэтому с длиной прогона не растёт. */
export type PartTally = {
  requests: number
  failed: number
  hist?: Histogram
  stages: Array<{ id: string; requests: number; failed: number }>
}

export type PartState = {
  status: "starting" | "connected" | "running" | "drained" | "submitted" | "lost"
  /** Имя в сообщениях (регион) и вес из `run_parts`: лидер — часть наибольшего веса. */
  label: string
  weight: number
  watermark: number
  ackSeq: number
  lastSeen: number
  syncCount: number
  commands: CoordinatorCommand[]
  history: Array<Omit<PartSecondBucket, "evidence" | "ops" | "media_failed">>
  healthHistory: Array<{ at: number } & BucketHealth>
  /** Всё, что часть прислала кадрами: показать, если она пропадёт без сводки. */
  tally?: PartTally
  baselineHist?: Histogram
  baselineP95?: number
  baselineRequests?: number
  baselineFailed?: number
}

export type CoordinatorCounts = {
  /** Кадры, чья секунда уже закрыта: в ход они не вошли. */
  framesLate: number
  /** Кадры, которых нет в счёте номеров части: их потеряла связь или перезапуск координатора. */
  framesDropped: number
  d1Reads: number
  /** Секунды, закрытые без кадра живой части; первые [[GAPS_KEPT]]. */
  gaps: number[]
  gapsTotal: number
}
export const GAPS_KEPT = 10
export const countsOf = (meta: Meta): CoordinatorCounts =>
  (meta.counts ??= { framesLate: 0, framesDropped: 0, d1Reads: 0, gaps: [], gapsTotal: 0 })

export type Meta = {
  runId: string
  status: "starting" | "running" | "draining" | "submitting"
  /** Создание прогона: от него срок барьера. */
  createdAt: number
  /** `onPartLost: continue`: без потерянной части прогон идёт дальше, если жива ведущая и не меньше половины нагрузки. */
  keepGoing?: true
  t0Ms?: number
  /** t0, отправленный модели (`StartRun`): барьер открывается после её ответа. */
  startingAt?: number
  /** Прогон ждёт команду старта не дольше стольких мс; `armedAt` — с какого момента ждёт. */
  armedWaitMs?: number
  armedAt?: number
  disarm?: Disarm
  drainReason?: string
  drainDeadline?: number
  submitDeadline?: number
  sealedK: number
  stoppedAt?: number
  /** Срок доработки, названный в остановке; без него — STOP_GRACE_MS. */
  stopGraceMs?: number
  /** Закрытые ступени: счёт — по сложенным секундам, а вердикт и решение поиска ставит ведущая часть. */
  stages: LiveStage[]
  /** Идущая ступень: счёт её закрытых секунд. */
  stage?: { id: string; startS: number; endS: number; sent: number; failed: number; hist?: Histogram }
  /** Счёт операций с начала нагрузки. */
  operations?: Array<{ operation: string; sent: number; failed: number }>
  failures?: Array<{ operation: string; failed: number; reasons: Record<string, number> }>
  mediaFailed?: Record<string, number>
  setupStartedAt?: number
  setupOutputs?: Record<string, Record<string, unknown>>
  setupDone?: boolean
  leaderPart?: number
  teardownDone?: boolean
  teardownDeadline?: number
  attribution?: Summary["attribution"]
  pendingDrain?: { at: number; reason: string }
  /** Прогон закрывают; закрытие стирает состояние, а пока оно есть — закрытие не удалось и повторится в `at`. */
  closing?: { effect: Closing; at: number; tries: number }
  /** Принятые команды человека и их момент, мс. */
  controls?: Array<{ id: string; at: number }>
  /** Последние команды ступеней (`stage`, `cut_stage`, `control`): часть, чья связь оборвалась, получит их ещё раз. */
  steps?: CoordinatorCommand[]
  /** Счёт самого координатора: он уходит в ленту прогона. */
  counts?: CoordinatorCounts
  /** Когда план кончается вместе с доработкой итераций: позже части останавливают. */
  planEndMs?: number
}

/** Секунда складывается по мере прихода кадров: у пятидесяти машин хранить их порознь негде. */
export type OpenSecond = {
  readonly k: number
  /** Чьи кадры уже вошли. */
  readonly parts: ReadonlyArray<number>
  readonly sum: PartSecondBucket
  /** Сумма замеров полок. */
  readonly evidence?: unknown
}

export type Stored = {
  meta: Meta
  parts: Record<string, PartState>
  /** Секунды, которых ждут ещё не от всех, по номеру. */
  open: Record<string, OpenSecond>
  timeline: LivePoint[]
  /** Замеры полок всех частей, одной суммой, по секундам, получение которых ведущая часть ещё не подтвердила. */
  evidence: Array<{ k: number; parts: unknown[] }>
}

/** Часть при первом обращении; прогон уже идёт — её молчание считают с этой минуты. */
export const newPart = (row: Pick<PartState, "label" | "weight" | "status" | "lastSeen">): PartState => ({
  ...row,
  watermark: -1,
  ackSeq: 0,
  syncCount: 0,
  commands: [],
  history: [],
  healthHistory: [],
})

/** Команда встаёт в очередь части: её отдаст ответ на следующее сообщение части. */
export const queue = (state: Stored, part: string | number, command: CoordinatorCommand): void => {
  state.parts[String(part)]?.commands.push(command)
}

/** Частей, от которых ещё ждут работы: не потерянных и не сдавших сводку. */
export const working = (state: Stored): Array<[string, PartState]> =>
  Object.entries(state.parts).filter(([, p]) => p.status !== "lost" && p.status !== "submitted")
