// Самоконтроль генератора: недостоверные секунды, итерации без отправки и нехватка CPU.

import { stagePlannedIterations } from "./stages"
import type { StageCause, Summary, StageSummary as SharedStageSummary } from "./summary"

/** Секунда недостоверна, если p99 планировщика или p99 задержки отправки (без ожидания слота) больше 5 ms. */
export const INVALID_SECOND_MS = 5
/** Ступень недостоверна, если недостоверны больше 5% её секунд (и не меньше трёх: одна из 10 — шум)… */
export const MAX_INVALID_SECONDS_SHARE = 0.05
export const MIN_INVALID_SECONDS = 3
/** …или генератор не начал при свободном слоте больше 1% плана (`unsent_dispatch`). */
export const MAX_UNSENT_DISPATCH_SHARE = 0.01

export type TimelineLike = ReadonlyArray<{
  readonly t_s: number
  readonly seconds: number
  readonly dispatch_delay_p99_ms?: number
  readonly invalid_seconds?: number
}>

type SelfCheckSummary = Readonly<{ precision?: "exact" | "coarse"; timeline?: TimelineLike; generator?: unknown }>

/**
 * Есть ли в сводке самоконтроль генератора: не переведённая из прежнего формата и с `invalid_seconds` в таймлайне
 * или полем `generator`. Без него недостоверных секунд нет: задержку отправки переведённой сводки не судим.
 */
export const hasSelfCheck = (summary: SelfCheckSummary): boolean =>
  summary.precision !== "coarse" &&
  (summary.generator !== undefined || (summary.timeline ?? []).some((point) => point.invalid_seconds !== undefined))

/**
 * Недостоверные секунды окна [startS, startS + seconds) по таймлайну сводки; 0 без самоконтроля (`hasSelfCheck`).
 * Точка без `invalid_seconds` считается по задержке отправки, только если это одна секунда; ожидание слота не
 * считается.
 */
export function invalidSecondsIn(summary: SelfCheckSummary, startS: number, seconds: number): number {
  if (!hasSelfCheck(summary)) return 0
  let invalid = 0
  for (const point of summary.timeline ?? []) {
    if (point.t_s < startS || point.t_s >= startS + seconds) continue
    if (point.invalid_seconds !== undefined) invalid += point.invalid_seconds
    else if (point.seconds <= 1 && (point.dispatch_delay_p99_ms ?? 0) > INVALID_SECOND_MS) invalid += point.seconds
  }
  return invalid
}

export type NotDelivered = Readonly<{
  invalidSeconds: number
  seconds: number
  unsentDispatch: number
  planned: number
  /** Итерации потерянной машины прогона, который продолжили без неё; `planned` — план оставшихся. */
  unsentPartLost?: number
}>

/** Недосланное потерянной машиной сверх этой доли плана — ступень не довезена. */
const MAX_PART_LOST_SHARE = 0.05

/** Своих ошибок (файлы, порты) больше этой доли плана, % — ступень не довезена. */
const MAX_OWN_FAULTS_PCT = 1
/** Целевая занятость машины в совете, %. */
const ADVISED_BUSY_PCT = 70

/** Причина сама не даёт ступени быть довезённой, сколько бы секунд она ни заняла. */
const decides = (cause: StageCause): boolean =>
  cause.code === "below_plan" ||
  ((cause.code === "files" || cause.code === "ports") && cause.worst > MAX_OWN_FAULTS_PCT)

/** Опоздали только старты: при других причинах ответы могли пролежать в буфере генератора, и цель винить нельзя. */
export const onlyLateStarts = (stage: Pick<SharedStageSummary, "causes">): boolean =>
  (stage.causes ?? []).every((cause) => ["dispatch", "below_plan", "network"].includes(cause.code))

const causeText = ({ code, seconds, worst }: StageCause): string => {
  const value = `${+worst.toFixed(1)}`
  switch (code) {
    case "dispatch":
      return seconds === 0
        ? "iterations not started although a slot was free"
        : `starts up to ${value} ms late in ${seconds} s`
    case "cpu":
      return `CPU ${value}% of its cores, busy for ${seconds} s`
    case "thread":
      return `busiest thread ${value}% of a core, busy for ${seconds} s`
    case "cpu_quota":
      return `held back by the container's CPU quota up to ${value} ms a second for ${seconds} s`
    case "memory":
      return `memory ${value}% of its limit for ${seconds} s`
    case "response_memory":
      return `answers waited up to ${value} ms a second for memory in ${seconds} s`
    case "files":
      return `out of file descriptors for ${value}% of the plan`
    case "ports":
      return `out of local ports for ${value}% of the plan`
    case "below_plan":
      return `only ${value}% of the planned iterations started`
    default:
      return `${code} ${value} for ${seconds} s`
  }
}

const SHORT_OF: Readonly<Record<string, string>> = {
  dispatch: "time to start iterations when they are due",
  cpu: "CPU",
  thread: "CPU for one of its threads",
  cpu_quota: "CPU: the container's quota held it back",
  memory: "memory",
  response_memory: "memory for the answers",
  files: "file descriptors",
  ports: "local ports",
  proxy: "a proxy that lets the requests through",
}

/** Почему генератор остановил прогон сам; о цели такой прогон ничего не говорит. */
export const generatorStopText = ({
  reason,
  cause,
  from_s,
  seconds,
}: NonNullable<Summary["generator_stop"]>): string =>
  reason === "proxy"
    ? `the proxy in front of the target failed (${cause}) for ${seconds} seconds in a row from second ${from_s}: this says nothing about the target`
    : `the generator was short of ${SHORT_OF[cause] ?? cause} for ${seconds} seconds in a row from second ${from_s}: this says nothing about the target`

/** «busiest thread 97% of a core, busy for 24 s»: чего не хватило генератору; пусто — сводка причин не называет. */
export const overloadText = (stage: Pick<SharedStageSummary, "causes" | "unsent_part_lost">): string =>
  [
    ...(stage.unsent_part_lost === undefined
      ? []
      : [`a machine of the run was lost and ${stage.unsent_part_lost} planned iterations were not sent`]),
    ...(stage.causes ?? []).filter((cause) => cause.code !== "network").map(causeText),
  ].join("; ")

/** Что сделать с перегруженным генератором; `held` — частота последней пройденной ступени. */
export function overloadAdvice(stage: Pick<SharedStageSummary, "causes">, held?: number): string {
  const causes = new Map((stage.causes ?? []).map((cause) => [cause.code, cause]))
  const busy = Math.max(causes.get("cpu")?.worst ?? 0, causes.get("thread")?.worst ?? 0)
  const lower = held === undefined ? "lower the rate" : `drop to ${+held.toFixed(3)}/s`
  return [
    ...(busy > 0
      ? [`use ${Math.max(2, Math.ceil(busy / ADVISED_BUSY_PCT))} machines for each one of this run, or ${lower}`]
      : []),
    ...(causes.has("cpu_quota") ? ["raise the container's CPU limit"] : []),
    ...(causes.has("memory") ? ["use a machine with more memory, or fewer iterations in flight"] : []),
    ...(causes.has("response_memory")
      ? ["use a machine with more memory, keep fewer iterations in flight, or lower maxResponseBytes"]
      : []),
    ...(causes.has("ports") ? ["keep connections open between iterations, or give the target more addresses"] : []),
    ...(causes.has("proxy") ? ["look at the proxy: the target got only a part of the load"] : []),
    ...(causes.has("files") ? ["raise the open files limit (ulimit -n, or LimitNOFILE of the systemd unit)"] : []),
  ].join("; ")
}

/** Повторы TCP: только подсказка, виноватым может быть путь или цель. */
export function retransmitText(stage: Pick<SharedStageSummary, "causes">): string {
  const cause = stage.causes?.find((one) => one.code === "network")
  return cause === undefined
    ? ""
    : `up to ${+cause.worst.toFixed(1)}% of TCP segments were sent again (${cause.seconds} s over 2%): the path or the target loses packets`
}

/**
 * Генератор не довёз ступень: больше 5% (и не меньше 3) секунд недостоверны или `unsent_dispatch` больше 1% плана, или так решает причина из `causes`. Ожидание слота и
 * `unsent_slot` сюда не входят: это поведение цели, оно идёт в SLO. Переведённые сводки этих полей не знают — undefined.
 */
export function stageNotDelivered(
  stage: SharedStageSummary,
  seconds: number,
  invalidSeconds: number,
): NotDelivered | undefined {
  const unsentDispatch = stage.unsent_dispatch ?? 0
  const planned = stage.planned ?? stagePlannedIterations(stage, seconds)
  const badSeconds =
    seconds > 0 && invalidSeconds >= MIN_INVALID_SECONDS && invalidSeconds / seconds > MAX_INVALID_SECONDS_SHARE
  const badDispatch = planned > 0 && unsentDispatch / planned > MAX_UNSENT_DISPATCH_SHARE
  const lost = stage.unsent_part_lost ?? 0
  const badLost = lost > MAX_PART_LOST_SHARE * (planned + lost)
  return badLost || badSeconds || badDispatch || (stage.causes ?? []).some(decides)
    ? { invalidSeconds, seconds, unsentDispatch, planned, ...(lost === 0 ? {} : { unsentPartLost: lost }) }
    : undefined
}

/**
 * Сколько нарушений SLO по задержке добавляют тики, не дождавшиеся слота (`unsent_slot`): по одному у первого шага
 * workflow, у итерации и в общем SLO по всем запросам; у шагов 2..N — ни одного (они не начинались). В долю ошибок
 * они не идут: ответа не было.
 */
export function unsentSlotViolations(
  unsentSlot: number,
  scope: "all_requests" | "iteration" | { readonly stepIndex: number },
): number {
  if (scope === "all_requests" || scope === "iteration") return unsentSlot
  return scope.stepIndex === 0 ? unsentSlot : 0
}
