// Структурные ключи шага (`x-capacitylab-load`: repeat, while, until, during и их пределы) — в `controls` узла программы.
import { Predicate, Result } from "effect"
import {
  ARAZZO_FLOW_KEY,
  isSetStep,
  type ArazzoDocumentStep,
  parseWorkflowCondition,
  type WorkflowCriterion,
} from "../contracts/index.js"
import { parseDurationRange } from "../client.js"
import {
  GATHER_TIMEOUT_MS,
  MAX_BACKGROUND_MS,
  MAX_EVERY_MS,
  MAX_FOREACH_CONCURRENCY,
  MIN_EVERY_MS,
  type workflowControlsSchema,
  workflowProgramBounds,
} from "../../shared/program/workflow-model.js"

type Repetition = NonNullable<(typeof workflowControlsSchema.Encoded)["repetition"]>
type Issue = (pointer: string, message: string) => void
export type StepFlow = NonNullable<ArazzoDocumentStep[typeof ARAZZO_FLOW_KEY]>

/** Вызов workflow, блок и пауза: своего запроса у шага нет. */
export const sendsNothing = (step: ArazzoDocumentStep): boolean =>
  step.workflowId !== undefined ||
  step[ARAZZO_FLOW_KEY]?.block === true ||
  step[ARAZZO_FLOW_KEY]?.pause !== undefined ||
  step[ARAZZO_FLOW_KEY]?.simulate !== undefined ||
  step[ARAZZO_FLOW_KEY]?.stopBackground !== undefined ||
  step[ARAZZO_FLOW_KEY]?.gather !== undefined ||
  isSetStep(step)

const MAX_PASSES = 10_000
const MAX_LOOP_MS = 3_600_000
const MAX_RETRY_DELAY_MS = 600_000
const LOOP_FIELDS = ["maxTimes", "maxDuration", "onLimit", "pace", "cut", "as", "collect"] as const

/** Условие одной строкой или списком строк, которые верны все. */
export function conditionOf(value: string | readonly string[], at: string, issue: Issue): readonly WorkflowCriterion[] {
  return (typeof value === "string" ? [value] : value).flatMap((text, index) => {
    const parsed = parseWorkflowCondition(text)
    if (Result.isSuccess(parsed)) return [parsed.success]
    issue(typeof value === "string" ? at : `${at}/${index}`, parsed.failure)
    return []
  })
}

/** Условие узла: без него узел пропускается. */
export function whenOf(flow: StepFlow, at: string, issue: Issue) {
  if (flow.when === undefined) {
    if (flow.whenEach !== undefined)
      issue(`${at}/${ARAZZO_FLOW_KEY}/whenEach`, "`whenEach` belongs to a block with `when`")
    return {}
  }
  if (flow.whenEach === true && flow.block !== true)
    issue(`${at}/${ARAZZO_FLOW_KEY}/whenEach`, "`whenEach` belongs to a block with `when`")
  return {
    when: conditionOf(flow.when, `${at}/${ARAZZO_FLOW_KEY}/when`, issue),
    ...(flow.whenEach === true ? { whenEach: true } : {}),
  }
}

/** Что делать с провалом, который не взяло ни одно действие, и повтор блока. `closed` — модель с пользователями. */
export function errorOf(
  flow: StepFlow,
  at: string,
  where: Readonly<{ insideBlock: boolean; closed: boolean }>,
  issue: Issue,
) {
  const { onError, affectsOutcome, retry, group, background } = flow
  const here = `${at}/${ARAZZO_FLOW_KEY}`
  if (background !== undefined) {
    for (const key of ["repeat", "while", "until", "during", "foreach", "retry", "group"] as const)
      if (flow[key] !== undefined)
        issue(`${here}/${key}`, `\`${key}\` does not go with \`background\`: write it on a step inside`)
    if (onError === "leave" || onError === "end-user")
      issue(`${here}/onError`, "A background takes `end` or `continue`, with `affectsOutcome: true`")
    if (onError !== undefined && affectsOutcome !== true)
      issue(`${here}/onError`, "A failed pass does not touch the iteration; `onError` needs `affectsOutcome: true`")
    return {
      ...(onError === undefined || onError === "end" ? {} : { onError }),
      ...(affectsOutcome === true ? { affectsOutcome } : {}),
    }
  }
  if (onError === "leave" && !where.insideBlock)
    issue(`${here}/onError`, "`leave` leaves the block around the step, and there is none; use `continue` or `end`")
  if (onError === "end-user" && !where.closed)
    issue(`${here}/onError`, "`end-user` needs the closed model (users); in the open model use `end`")
  if (affectsOutcome === false && onError !== "continue" && onError !== "leave" && flow.foreach?.onError !== "continue")
    issue(
      `${here}/affectsOutcome`,
      "`affectsOutcome: false` goes with `onError: continue` or `leave`: otherwise the failure ends the iteration",
    )
  const delay = retry?.delay === undefined ? undefined : parseDurationRange(retry.delay, true)
  if (delay !== undefined && Result.isFailure(delay)) issue(`${here}/retry/delay`, `delay ${delay.failure}`)
  const delayMs = delay !== undefined && Result.isSuccess(delay) ? delay.success.maxMs : 0
  if (delayMs > MAX_RETRY_DELAY_MS) issue(`${here}/retry/delay`, "delay is at most 10m")
  return {
    ...(onError === undefined || onError === "end" ? {} : { onError }),
    ...(affectsOutcome === false ? { affectsOutcome } : {}),
    ...(group === undefined ? {} : { group }),
    ...(retry === undefined
      ? {}
      : {
          blockRetry: {
            times: retry.times,
            delayMs,
            ...(retry.reset === true ? { reset: true } : {}),
            ...(retry.on === undefined ? {} : { on: retry.on }),
          },
        }),
  }
}

/** Исход группы по её собственному условию. */
export function verdictOf(flow: StepFlow, at: string, issue: Issue) {
  const here = `${at}/${ARAZZO_FLOW_KEY}`
  if (flow.successWhen !== undefined && flow.failWhen !== undefined)
    issue(`${here}/failWhen`, "A group has `successWhen` or `failWhen`, not both")
  const key = flow.successWhen === undefined ? "failWhen" : "successWhen"
  const written = flow[key]
  if (written === undefined) return {}
  if (flow.group === undefined) issue(`${here}/${key}`, `\`${key}\` goes with \`group\``)
  return { [key]: conditionOf(written, `${here}/${key}`, issue) }
}

/** Порядок шагов блока и право на проход: `order`, `maxTotal`, `atMostEvery` и их `scope`. */
export function turnOf(flow: StepFlow, at: string, closed: boolean, issue: Issue) {
  const here = `${at}/${ARAZZO_FLOW_KEY}`
  const { order, scope, maxTotal, atMostEvery, jitter, onLimit, pick } = flow
  if (scope !== undefined && pick !== "cycle" && maxTotal === undefined && atMostEvery === undefined)
    issue(`${here}/scope`, "`scope` goes with `pick: cycle`, `maxTotal` or `atMostEvery`")
  if (scope === "user" && !closed) issue(`${here}/scope`, "`scope: user` needs the closed model (users)")
  if (order !== undefined && (flow.block !== true || pick !== undefined || flow.background !== undefined))
    issue(`${here}/order`, "`order` belongs to a block with `steps`")
  if (jitter !== undefined && atMostEvery === undefined) issue(`${here}/jitter`, "`jitter` goes with `atMostEvery`")
  if ((onLimit === "skip" || onLimit === "end") && maxTotal === undefined)
    issue(`${here}/onLimit`, "`onLimit: skip` and `end` go with `maxTotal`")
  for (const key of ["maxTotal", "atMostEvery"] as const)
    if (flow[key] !== undefined && (flow.background !== undefined || flow.stopBackground !== undefined))
      issue(`${here}/${key}`, `\`${key}\` does not go with a background: write it on a step inside`)
  const range = atMostEvery === undefined ? undefined : parseDurationRange(atMostEvery, true)
  const ms = range !== undefined && Result.isSuccess(range) ? range.success.maxMs : MIN_EVERY_MS
  if (range !== undefined && Result.isFailure(range)) issue(`${here}/atMostEvery`, `atMostEvery ${range.failure}`)
  else if (ms < MIN_EVERY_MS || ms > MAX_EVERY_MS) issue(`${here}/atMostEvery`, "atMostEvery is from 1s to 24h")
  const whose = scope === "user" ? { scope } : {}
  return {
    ...(order === "random" ? { shuffle: true } : {}),
    ...(maxTotal === undefined
      ? {}
      : { limit: { total: maxTotal, ...whose, ...(onLimit === "end" ? { onLimit: "end" } : {}) } }),
    ...(range === undefined ? {} : { every: { ms, ...whose, ...(jitter === undefined ? {} : { jitter }) } }),
  }
}

/** Темп блока вне цикла: он длится не меньше. */
export function blockPaceOf(flow: StepFlow, at: string, issue: Issue) {
  const looped = [flow.repeat, flow.while, flow.until, flow.during, flow.foreach].some((loop) => loop !== undefined)
  if (flow.pace === undefined || flow.block !== true || looped) return {}
  const range = parseDurationRange(flow.pace, false)
  if (Result.isFailure(range)) issue(`${at}/${ARAZZO_FLOW_KEY}/pace`, `pace ${range.failure}`)
  else if (range.success.minMs < 1 || range.success.maxMs > MAX_LOOP_MS)
    issue(`${at}/${ARAZZO_FLOW_KEY}/pace`, "pace is from 1ms to 1h")
  else return { paceMinMs: range.success.minMs, paceMaxMs: range.success.maxMs }
  return {}
}

/** Точка сбора: сколько ждать и не дольше чего. */
export function gatherOf({ users, timeout }: NonNullable<StepFlow["gather"]>, at: string, issue: Issue) {
  const range = parseDurationRange(timeout, true)
  const timeoutMs = Result.isSuccess(range) ? range.success.maxMs : 0
  const { min, max } = GATHER_TIMEOUT_MS
  if (timeoutMs >= min && timeoutMs <= max) return { users, timeoutMs }
  issue(
    `${at}/${ARAZZO_FLOW_KEY}/gather/timeout`,
    Result.isFailure(range) ? `timeout ${range.failure}` : "timeout of gather is from 1s to 10m",
  )
  return { users, timeoutMs: min }
}

/** Часы спутника. */
export function backgroundOf(clock: NonNullable<StepFlow["background"]>, at: string, issue: Issue) {
  const ms = (key: "every" | "after", least: number) => {
    const raw = clock[key]
    if (raw === undefined) return 0
    const range = parseDurationRange(raw, true)
    if (Result.isSuccess(range) && range.success.maxMs >= least && range.success.maxMs <= MAX_BACKGROUND_MS)
      return range.success.maxMs
    issue(
      `${at}/${ARAZZO_FLOW_KEY}/background/${key}`,
      Result.isFailure(range) ? `${key} ${range.failure}` : `${key} is from ${least}ms to 1h`,
    )
    return least
  }
  return {
    everyMs: ms("every", 100),
    afterMs: ms("after", 0),
    ...(clock.maxTimes === undefined ? {} : { maxTimes: clock.maxTimes }),
  }
}

/**
 * Повторение узла; `undefined` — цикла нет. `leastPassMs` — сколько проход заведомо длится: по нему и сроку считается,
 * сколько проходов вообще возможно.
 */
export function repetitionOf(flow: StepFlow, at: string, leastPassMs: number, issue: Issue): Repetition | undefined {
  const here = `${at}/${ARAZZO_FLOW_KEY}`
  const kinds = (["repeat", "while", "until", "during", "foreach"] as const).filter((key) => flow[key] !== undefined)
  const [kind, second] = kinds
  /** `onLimit` предела `maxTotal`, а не цикла. */
  const ofTotal = flow.onLimit === "skip" || flow.onLimit === "end"
  if (kind === undefined) {
    for (const key of LOOP_FIELDS)
      if (flow[key] !== undefined && !(key === "onLimit" && ofTotal) && !(key === "pace" && flow.block === true))
        issue(`${here}/${key}`, `\`${key}\` belongs to a loop: repeat, while, until, during or foreach`)
    return undefined
  }
  if (second !== undefined) issue(`${here}/${second}`, `A step has one loop: \`${kind}\` or \`${second}\``)
  const only = (keys: readonly (typeof LOOP_FIELDS)[number][]) => {
    for (const key of LOOP_FIELDS)
      if (flow[key] !== undefined && !keys.includes(key) && !(key === "onLimit" && ofTotal))
        issue(`${here}/${key}`, `\`${key}\` does not go with \`${kind}\``)
  }
  const duration = (key: "during" | "maxDuration" | "pace") => {
    const raw = flow[key]
    if (raw === undefined) return undefined
    const range = parseDurationRange(raw, key !== "pace")
    if (Result.isFailure(range)) {
      issue(`${here}/${key}`, `${key} ${range.failure}`)
      return undefined
    }
    if (range.success.maxMs > MAX_LOOP_MS || range.success.maxMs < 1) {
      issue(`${here}/${key}`, `${key} is from 1ms to 1h`)
      return undefined
    }
    return range.success
  }
  if (kind === "foreach") {
    only([])
    const { in: from, max, from: offset = 0, to, concurrency = 1, onError: onItemError } = flow.foreach!
    const { arrayItems } = workflowProgramBounds
    if (max === undefined && to === undefined)
      issue(`${here}/foreach`, `A list needs a limit: \`max\`, \`to\` or both, up to ${arrayItems} items`)
    if (to !== undefined && to <= offset)
      issue(`${here}/foreach/to`, "`to` is above `from`: the item `to` is not included")
    if (concurrency > MAX_FOREACH_CONCURRENCY)
      issue(`${here}/foreach/concurrency`, `concurrency is at most ${MAX_FOREACH_CONCURRENCY}`)
    const most = Math.min(max ?? Infinity, to === undefined ? Infinity : Math.max(1, to - offset))
    if (most > arrayItems && most !== Infinity) issue(`${here}/foreach`, `A list has at most ${arrayItems} items`)
    return {
      kind: "foreach",
      from,
      input: flow.itemInput!,
      maxItems: Math.min(most, arrayItems),
      ...(concurrency === 1 ? {} : { concurrency: Math.min(concurrency, MAX_FOREACH_CONCURRENCY) }),
      ...(offset === 0 ? {} : { offset }),
      ...(to === undefined ? {} : { end: to }),
      ...(onItemError === "continue" ? { onItemError } : {}),
      ...(flow.indexInput === undefined ? {} : { indexInput: flow.indexInput }),
    }
  }
  const pace = duration("pace")
  const shared = {
    ...(flow.indexInput === undefined ? {} : { indexInput: flow.indexInput }),
    ...(pace === undefined ? {} : { paceMinMs: pace.minMs, paceMaxMs: pace.maxMs }),
  }
  const collect = (names: readonly string[] | undefined) => (names === undefined ? {} : { collect: names })
  /** Столько проходов помещается в срок. */
  const fits = (ms: number) => {
    const pass = Math.max(leastPassMs, pace?.minMs ?? 0)
    return pass === 0 ? MAX_PASSES : Math.min(MAX_PASSES, Math.ceil(ms / pass))
  }
  if (kind === "repeat") {
    only(["pace", "as", "collect"])
    const raw = flow.repeat!
    const repeat = Predicate.isObject(raw) ? raw : { times: raw }
    if (repeat.as !== undefined && flow.as !== undefined) issue(`${here}/as`, "The loop is already named in `repeat`")
    if (repeat.collect !== undefined && flow.collect !== undefined)
      issue(`${here}/collect`, "`collect` is already in `repeat`")
    const { times } = repeat
    if (typeof times === "string" && repeat.max === undefined)
      issue(`${here}/repeat`, "A computed number of passes needs `max`: {times: <expression>, max: <1-10000>}")
    if (typeof times === "number" && repeat.max !== undefined && repeat.max < times)
      issue(`${here}/repeat/max`, "`max` is below `times`")
    return {
      kind: "times",
      ...(typeof times === "string" ? { timesFrom: times } : { times }),
      maxItems: Math.max(1, repeat.max ?? (typeof times === "number" ? times : 1)),
      ...collect(repeat.collect ?? flow.collect),
      ...shared,
    }
  }
  if (kind === "during") {
    only(["pace", "cut", "as", "collect"])
    const during = duration("during")
    if (during === undefined) return undefined
    return {
      kind: "during",
      seconds: during.maxMs / 1000,
      ...(flow.cut === true ? { cut: true } : {}),
      maxItems: fits(during.maxMs),
      ...collect(flow.collect),
      ...shared,
    }
  }
  only(["maxTimes", "maxDuration", "onLimit", "pace", "as", "collect"])
  if (flow.maxTimes === undefined && flow.maxDuration === undefined)
    issue(`${here}/${kind}`, "A loop on a condition needs a limit: `maxTimes`, `maxDuration` or both")
  const longest = duration("maxDuration")
  return {
    kind: "while",
    condition: conditionOf(flow[kind]!, `${here}/${kind}`, issue),
    test: kind === "until" ? "after" : "before",
    maxItems: Math.min(flow.maxTimes ?? MAX_PASSES, longest === undefined ? MAX_PASSES : fits(longest.maxMs)),
    ...(longest === undefined ? {} : { maxSeconds: longest.maxMs / 1000 }),
    ...(flow.onLimit === "fail" || flow.onLimit === "continue" ? { onLimit: flow.onLimit } : {}),
    ...collect(flow.collect),
    ...shared,
  }
}
