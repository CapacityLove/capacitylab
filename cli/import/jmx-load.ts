/** Группы потоков и таймеры пропускной способности → расписания; дальше решает `load-schedule.ts`. */
import { REDIRECTS_MAX, type Capability, type CapabilityTable } from "./capabilities.js"
import { numberOf } from "./limits.js"
import { secondsOf, type Ramp, type Schedule } from "./load-schedule.js"
import type { Node, Origin } from "./model.js"
import type { Reporter } from "./report.js"
import { flag, group, items, str, type Element, type Prop } from "./jmx-tree.js"

/** Группы нагрузки, стандартные и плагинов; подготовка и уборка — отдельно. */
export const THREAD_GROUPS = new Set([
  "ThreadGroup",
  "OpenModelThreadGroup",
  "ConcurrencyThreadGroup",
  "ArrivalsThreadGroup",
  "FreeFormArrivalsThreadGroup",
  "UltimateThreadGroup",
  "SteppingThreadGroup",
])
export const THROUGHPUT_TIMERS = new Set([
  "ConstantThroughputTimer",
  "PreciseThroughputTimer",
  "VariableThroughputTimer",
])

type Stages = Extract<Schedule, { kind: "closed" }>["stages"]
export type GroupLoad = Readonly<{ schedule: Schedule; startSeconds: number; poisson: boolean }>
type Input = Readonly<{
  element: Element
  origin: Origin
  /** Текст свойства с подставленными переменными и свойствами. */
  known: (text: string) => string | undefined
  pauseSeconds: number
  /** Наибольшее число запросов одной итерации. */
  requests: number
  table: CapabilityTable
  report: Reporter
}>

/** Расписание группы; undefined — нагрузку перенести нельзя, запись уже есть. */
export function scheduleOf(input: Input): GroupLoad | undefined {
  const { element, origin, known, pauseSeconds, requests, table, report } = input
  const { kind, props, name } = element
  const number = (key: string) => numberOf(known(str(props, key).trim()))
  /** Плагины blazemeter: единица `M` относится и ко времени, и к частоте. */
  const unit = /^m/iu.test(known(str(props, "Unit")) ?? "") ? 60 : 1
  const capOf = () => {
    const cap = number("ConcurrencyLimit")
    return cap === undefined || cap <= 0 ? {} : { maxVUs: cap }
  }
  const closed = (
    users: number,
    rampUpSeconds: number,
    holdSeconds: number,
    startSeconds = 0,
    stages?: Stages,
  ): GroupLoad => ({
    schedule: {
      kind: "closed",
      users,
      rampUpSeconds,
      holdSeconds,
      pauseSeconds,
      requests,
      ...(stages === undefined ? {} : { stages }),
    },
    startSeconds,
    poisson: false,
  })
  const open = (ramps: readonly Ramp[], poisson = false): GroupLoad => ({
    schedule: { kind: "open", ramps, ...capOf() },
    startSeconds: 0,
    poisson,
  })
  switch (kind) {
    case "ConcurrencyThreadGroup": {
      const users = number("TargetLevel") ?? 0
      const [rampUp, hold, steps] = [(number("RampUp") ?? 0) * unit, (number("Hold") ?? 0) * unit, number("Steps") ?? 0]
      const each = Array.from({ length: Math.max(0, steps) }, (_, index) => [
        { seconds: 0, to: Math.round((users * (index + 1)) / steps) },
        { seconds: rampUp / steps, to: Math.round((users * (index + 1)) / steps) },
      ]).flat()
      return closed(
        users,
        rampUp,
        hold,
        0,
        steps > 1 ? { start: 0, steps: [...each, { seconds: hold, to: users }] } : undefined,
      )
    }
    case "ArrivalsThreadGroup": {
      const rate = (number("TargetLevel") ?? 0) / unit
      const [rampUp, steps, hold] = [(number("RampUp") ?? 0) * unit, number("Steps") ?? 0, (number("Hold") ?? 0) * unit]
      // Лестница плагина: ровные ступени, каждая со скачком.
      const ramps: Ramp[] =
        steps > 1
          ? Array.from({ length: steps }, (_, index) => ({
              seconds: rampUp / steps,
              from: (rate * (index + 1)) / steps,
              to: (rate * (index + 1)) / steps,
            }))
          : rampUp > 0
            ? [{ seconds: rampUp, from: 0, to: rate }]
            : []
      return open([...ramps, { seconds: hold, from: rate, to: rate }].filter(({ seconds }) => seconds > 0))
    }
    case "FreeFormArrivalsThreadGroup":
      return open(
        rowsOf(items(props, "Schedule"), known).map(([from = 0, to = 0, seconds = 0]) => ({
          seconds: seconds * unit,
          from: from / unit,
          to: to / unit,
        })),
      )
    case "OpenModelThreadGroup": {
      const text = known(str(props, "OpenModelThreadGroup.schedule")) ?? ""
      const read = openModel(text)
      if (read === undefined) {
        report.row(table.unsupported_element, origin, `schedule ${text}`)
        return undefined
      }
      return open(read.ramps, read.poisson)
    }
    case "UltimateThreadGroup": {
      const rows = rowsOf(items(props, "ultimatethreadgroupdata"), known)
      return staircase(ultimate(rows), rows.length === 1 && rows[0]![1] === 0)
    }
    case "SteppingThreadGroup": {
      const users = number("ThreadGroup.num_threads") ?? 0
      const [step, period] = [number("Start users count") ?? 0, number("Start users period") ?? 0]
      const rampUp = step > 0 ? Math.max(0, Math.ceil(users / step) - 1) * period : 0
      const hold = number("flighttime") ?? 60
      const each = Array.from({ length: Math.ceil(rampUp / Math.max(1, period)) }, (_, index) => [
        { seconds: 0, to: step * (index + 1) },
        { seconds: period, to: step * (index + 1) },
      ]).flat()
      const stages = { start: 0, steps: [...each, { seconds: 0, to: users }, { seconds: hold, to: users }] }
      return closed(users, rampUp, hold, number("Threads initial delay") ?? 0, rampUp > 0 ? stages : undefined)
    }
    default: {
      const users = number("ThreadGroup.num_threads") ?? 1
      const rampUp = number("ThreadGroup.ramp_time") ?? 0
      const loops =
        number("LoopController.loops") ??
        numberOf(known(str(group(props, "ThreadGroup.main_controller"), "LoopController.loops")))
      const isTimed = flag(props, "ThreadGroup.scheduler")
      const duration = isTimed ? number("ThreadGroup.duration") : undefined
      const row: Capability = table.iteration_budget
      if (loops !== undefined && loops > 0 && users > 0 && row.write !== undefined) {
        const budget = { perUser: loops, ...(duration !== undefined && duration > 0 ? { maxSeconds: duration } : {}) }
        return {
          schedule: { kind: "closed", users, rampUpSeconds: rampUp, holdSeconds: 0, pauseSeconds, requests, budget },
          startSeconds: number("ThreadGroup.delay") ?? 0,
          poisson: false,
        }
      }
      if (loops !== undefined && loops >= 0) report.row(row, origin, `${name}: ${users} threads × ${loops} loops`)
      if (duration === undefined || duration <= 0) {
        if (loops === undefined || loops < 0) report.row(table.load_missing, origin, `${name}: it has no end`)
        return undefined
      }
      // Их длительность включает разгон, наша полка — нет.
      return closed(users, Math.min(rampUp, duration), Math.max(0, duration - rampUp), number("ThreadGroup.delay") ?? 0)
    }
  }

  function staircase(points: readonly (readonly [number, number])[], isSimple: boolean): GroupLoad | undefined {
    const users = Math.max(0, ...points.map(([, value]) => value))
    if (users === 0) return undefined
    const reached = points.find(([, value]) => value === users)![0]
    const end = points.at(-1)![0]
    const steps = points.slice(1).map(([at, to], index) => ({ seconds: at - points[index]![0], to }))
    return closed(users, reached, end - reached, 0, isSimple ? undefined : { start: points[0]![1], steps })
  }
}

const rowsOf = (rows: readonly Prop[], known: Input["known"]): readonly (readonly number[])[] =>
  rows.flatMap((row) =>
    Array.isArray(row)
      ? [(row as readonly Prop[]).map((cell) => (typeof cell === "string" ? (numberOf(known(cell)) ?? 0) : 0))]
      : [],
  )

/** Строки Ultimate Thread Group накладываются: сумма пользователей в точках перелома. */
function ultimate(rows: readonly (readonly number[])[]): readonly (readonly [number, number])[] {
  const moments = new Set<number>([0])
  for (const [, delay = 0, up = 0, hold = 0, down = 0] of rows)
    for (const at of [delay, delay + up, delay + up + hold, delay + up + hold + down]) moments.add(at)
  /** Пользователи прямо перед мигом `at` или сразу после него: у скачка они разные. */
  const users = (at: number, isAfter: boolean) =>
    Math.round(
      rows.reduce((sum, [count = 0, delay = 0, up = 0, hold = 0, down = 0]) => {
        const time = at - delay
        const isPast = (end: number) => (isAfter ? time >= end : time > end)
        if (!isPast(0) || isPast(up + hold + down)) return sum
        if (!isPast(up)) return sum + (count * time) / up
        return sum + (isPast(up + hold) ? (count * (up + hold + down - time)) / down : count)
      }, 0),
    )
  const sorted = [...moments].sort((left, right) => left - right)
  return sorted.flatMap((at, index) => {
    const [before, after] = [users(at, false), users(at, true)]
    if (index === sorted.length - 1) return [[at, before] as const]
    return index === 0 || before === after
      ? [[at, after] as const]
      : ([
          [at, before],
          [at, after],
        ] as const)
  })
}

/** `rate(10/min) random_arrivals(5 min) rate(20/min)`: частота меняется линейно между соседними `rate`. */
function openModel(source: string): Readonly<{ ramps: readonly Ramp[]; poisson: boolean }> | undefined {
  const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, " ").trim()
  const tokens = [...text.matchAll(/(rate|random_arrivals|even_arrivals|pause)\s*\(([^()]*)\)/gu)]
  if (
    tokens.length === 0 ||
    text.replace(/(rate|random_arrivals|even_arrivals|pause)\s*\(([^()]*)\)/gu, "").trim() !== ""
  )
    return undefined
  const rate = (value: string): number | undefined => {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(ms|s|sec|m|min|h|hour|d|day)\w*)?\s*$/u.exec(value)
    const size = match === null ? undefined : secondsOf(`1${match[2] ?? "s"}`, "s")
    return size === undefined ? undefined : Number(match![1]) / size
  }
  const ramps: Ramp[] = []
  let current = 0
  let poisson = false
  for (const [index, [, name, argument]] of tokens.entries()) {
    if (name === "rate") {
      const value = rate(argument!)
      if (value === undefined) return undefined
      current = value
      continue
    }
    const seconds = secondsOf(argument, "s")
    if (seconds === undefined) return undefined
    if (name === "pause") {
      ramps.push({ seconds, from: 0, to: 0 })
      continue
    }
    poisson ||= name === "random_arrivals"
    const next = tokens[index + 1]?.[1] === "rate" ? rate(tokens[index + 1]![2]!) : undefined
    ramps.push({ seconds, from: current, to: next ?? current })
  }
  return ramps.length === 0 ? undefined : { ramps, poisson }
}

/** Наименьшая сумма пауз одного прохода, ожидаемое число его запросов и наибольшее (`most`). */
export function passOf(nodes: readonly Node[]): Readonly<{ pauseMs: number; requests: number; most: number }> {
  let [pauseMs, requests, most] = [0, 0, 0]
  for (const node of nodes) {
    const times = node._tag === "Loop" ? (node.count ?? node.over?.values.length ?? 1) : 1
    if (node._tag === "Pause") pauseMs += node.minMs
    else if (node._tag === "Request") {
      requests += node.disabled === undefined ? 1 : 0
      // Так же считает приём плана: переходы и ответ на вызов digest — тоже запросы.
      if (node.disabled === undefined)
        most += 1 + (node.followsRedirects === true ? REDIRECTS_MAX : 0) + (node.auth?.type === "digest" ? 1 : 0)
    } else if (node._tag === "Choose") {
      const total = node.branches.reduce((sum, { weight }) => sum + weight, 0)
      for (const { weight, children } of node.branches) requests += (passOf(children).requests * weight) / total
      most += Math.max(0, ...node.branches.map(({ children }) => passOf(children).most))
    } else if ("children" in node) {
      const inner = passOf(node.children)
      pauseMs += inner.pauseMs * times
      requests += inner.requests * times
      most += inner.most * times
    }
  }
  return { pauseMs, requests, most }
}

/** Таймер частоты запросов поверх группы: частота итераций — частота запросов, делённая на запросы итерации. */
export function throttled(
  timer: Element,
  load: GroupLoad | undefined,
  requests: number,
  share: number,
  input: Omit<Input, "element" | "pauseSeconds" | "requests">,
): GroupLoad | undefined {
  const { origin, known, table, report } = input
  const { props, kind, name } = timer
  const number = (key: string) => numberOf(known(str(props, key)))
  const perIteration = share / Math.max(1, requests)
  const divided = () =>
    report.row(table.rate_from_requests, origin, `${name}: ${+requests.toFixed(2)} requests in an iteration`)
  if (kind === "VariableThroughputTimer") {
    const ramps = rowsOf(items(props, "load_profile"), known).map(([from = 0, to = 0, seconds = 0]) => ({
      seconds,
      from: from * perIteration,
      to: to * perIteration,
    }))
    if (ramps.length === 0) return load
    divided()
    const users = load?.schedule.kind === "closed" ? { maxVUs: load.schedule.users } : {}
    return { schedule: { kind: "open", ramps, ...users }, startSeconds: 0, poisson: false }
  }
  if (kind === "PreciseThroughputTimer") {
    const value = ((number("throughput") ?? 0) / (number("throughputPeriod") || 3600)) * perIteration
    const seconds =
      number("duration") ||
      (load?.schedule.kind === "closed" ? load.schedule.rampUpSeconds + load.schedule.holdSeconds : 3600)
    if (value <= 0) return load
    divided()
    return { schedule: { kind: "open", ramps: [{ seconds, from: value, to: value }] }, startSeconds: 0, poisson: true }
  }
  const perMinute = number("throughput") ?? 0
  const mode = str(props, "calcMode")
  if (perMinute <= 0) return load
  // Режим 0 — темп одного потока; прочие делят частоту на всех.
  if (mode === "0" || mode === "") {
    if (load?.schedule.kind === "closed")
      return { ...load, schedule: { ...load.schedule, paceSeconds: (60 / perMinute) * Math.max(1, requests) } }
    report.row(table.pacing, origin, `${name}: ${perMinute} requests a minute for each user`)
    return load
  }
  if (load?.schedule.kind !== "closed") {
    report.row(table.request_rate_cap, origin, `${name}: ${perMinute} requests a minute`)
    return load
  }
  divided()
  return { ...load, schedule: { ...load.schedule, maxRate: (perMinute / 60) * perIteration } }
}
