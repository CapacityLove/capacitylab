// The live view of a followed run (report.console-live): a block redrawn in place on a terminal, plain lines in a CI
// log. It goes to stderr; stdout stays for the result. What to show is pure (`blockLines`, `logLine`); `livePrinter`
// owns the terminal.
import { Effect } from "effect"
import { liveFailureLines, type LiveFailures, type LiveProgress, type LiveStage } from "../shared/analysis/progress.js"
import { timeText } from "../shared/analysis/views/percentile-table.js"
import type { LoadPlan } from "../shared/load-plan.js"
import { stageAndSignalPrinter } from "./commands/print.js"
import { toggle } from "./run-options.js"

/** Steps in the table: those with errors first, then the slowest. */
const MAX_STEPS = 10
const REPAINT_MS = 1000
/** No new snapshot for this long is said instead of showing frozen numbers. */
const SILENT_MS = 5000
/** The log: a line every 5 seconds of the first minute of the run, then every minute. */
const LOG_FIRST_S = 60
const LOG_FIRST_EVERY_S = 5
const LOG_EVERY_S = 60
/** The current rate is measured over the last snapshots, at least this long apart. */
const RATE_WINDOW_S = 5
const MIN_WIDTH = 20
const FALLBACK_WIDTH = 80
/** Lines of the screen the block leaves alone. */
const SPARE_ROWS = 6

export const liveFlags = {
  quiet: toggle("quiet", "Print only the result and errors, nothing while the run goes"),
  noColor: toggle(
    "no-color",
    "Plain lines instead of the live view redrawn in place; also with $NO_COLOR, TERM=dumb and when stderr is not a terminal",
  ),
}
export type LiveFlags = Readonly<{ quiet: boolean; noColor: boolean }>
export type LiveMode = "block" | "log" | "quiet"

export function liveModeOf(
  flags: LiveFlags,
  env: Readonly<Record<string, string | undefined>>,
  isTerminal: boolean,
): LiveMode {
  if (flags.quiet) return "quiet"
  return flags.noColor || env.NO_COLOR !== undefined || env.TERM === "dumb" || !isTerminal ? "log" : "block"
}

type PlanStage = Readonly<{ id: string; from: number; seconds: number; startRate: number; rate: number }>
/** What the CLI knows of the schedule; a run followed by its id has only the length. */
export type LivePlan = Readonly<{
  profile?: string
  seconds?: number
  /** The run may end earlier: a search or stages of the needed length. */
  upTo?: boolean
  users?: number
  stages?: readonly PlanStage[]
}>

export function livePlanOf(plan: LoadPlan, profile?: string): LivePlan {
  const load = plan.workflows.filter((workflow) => workflow.role === "load")
  const phases = load[0]?.phases ?? []
  const seconds = Math.max(0, ...phases.map((phase) => phase.startsAfterSeconds + phase.durationSeconds))
  const counted = load.some(({ arrivals }) => arrivals.kind !== "once" && arrivals.iterations !== undefined)
  const upTo = counted || plan.search !== undefined || plan.adaptiveHold !== undefined
  const head = { ...(profile === undefined ? {} : { profile }), seconds, ...(upTo ? { upTo } : {}) }
  if (load.some((workflow) => workflow.arrivals.kind === "closed"))
    return { ...head, users: load.reduce((sum, workflow) => sum + workflow.maxInFlight, 0) }
  if (upTo || load.some((workflow) => workflow.arrivals.kind !== "open")) return head
  const sum = (index: number, field: "rateMilli" | "startRateMilli") =>
    load.reduce((total, workflow) => total + (workflow.phases[index]?.[field] ?? 0), 0) / 1000
  return {
    ...head,
    stages: phases.map((phase, index) => ({
      id: phase.id,
      from: phase.startsAfterSeconds,
      seconds: phase.durationSeconds,
      startRate: sum(index, "startRateMilli"),
      rate: sum(index, "rateMilli"),
    })),
  }
}

/** What the followed run says about itself; `CloudRunState` fits. */
export type LiveInput = Readonly<{
  status: string
  live?: LiveProgress | undefined
  stages?: readonly LiveStage[] | undefined
  failures?: LiveFailures | undefined
  signals?: unknown
  target?: Readonly<{ machines?: number | undefined; regions?: ReadonlyArray<unknown> | undefined }> | undefined
}>

export type LiveView = Readonly<{
  plan: LivePlan
  live: LiveProgress
  /** Iterations a second (requests, when the snapshot has no iterations) over the last seconds. */
  rate?: Readonly<{ perSecond: number; unit: "it" | "req" }>
  machines?: number
  stopping: boolean
  silentSeconds?: number
}>

const count = (n: number) => Math.round(n).toLocaleString("en-US")
const rateText = (n: number) => (n < 10 && n % 1 !== 0 ? n.toFixed(1) : count(n))
const clock = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds))
  const minutes = String(Math.floor((s % 3600) / 60)).padStart(2, "0")
  return `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ""}${minutes}:${String(s % 60).padStart(2, "0")}`
}
const errorsText = (sent: number, failed: number) => (sent === 0 ? "—" : `${((failed / sent) * 100).toFixed(2)}%`)

const stageAt = (plan: LivePlan, elapsed: number) =>
  plan.stages?.find((stage) => elapsed >= stage.from && elapsed < stage.from + stage.seconds)

function headParts({ plan, live, rate, stopping, silentSeconds }: LiveView): string[] {
  const stage = stageAt(plan, live.elapsed_s)
  const length =
    plan.seconds === undefined || plan.users !== undefined
      ? ""
      : ` / ${plan.upTo ? "up to " : ""}${clock(plan.seconds)}`
  const now = rate === undefined ? undefined : `now ${rateText(rate.perSecond)} ${rate.unit}/s`
  const planned =
    stage === undefined
      ? undefined
      : `plan ${rateText(stage.startRate + ((stage.rate - stage.startRate) * (live.elapsed_s - stage.from)) / stage.seconds)} it/s`
  return [
    ...(plan.profile === undefined ? [] : [plan.profile]),
    `${clock(live.elapsed_s)}${length}`,
    ...(stage === undefined ? [] : [`stage ${stage.id}`]),
    ...(plan.users === undefined ? [] : [`${count(plan.users)} users`]),
    ...(planned === undefined && now === undefined
      ? []
      : [[planned, now].filter((part) => part !== undefined).join(", ")]),
    ...(stopping ? ["stopping"] : []),
    ...(silentSeconds === undefined ? [] : [`no news for ${silentSeconds} s`]),
  ]
}

const totalsParts = ({ live, machines }: LiveView): string[] => [
  `${count(live.in_flight)} in flight`,
  ...(live.p99_ms === undefined ? [] : [`p99 ${timeText(live.p99_ms, "auto")}`]),
  `errors ${errorsText(live.sent, live.failed)}`,
  ...(machines === undefined || machines < 2 ? [] : [`${machines} machines`]),
]

export const logLine = (view: LiveView): string => `  ${[...headParts(view), ...totalsParts(view)].join("  ")}`

const WIDE =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u
const ZERO = /\p{Mn}|\p{Me}|\p{Cf}/u
const columns = (char: string) => (ZERO.test(char) ? 0 : WIDE.test(char) ? 2 : 1)
const widthOf = (text: string) => [...text].reduce((sum, char) => sum + columns(char), 0)
/** Names come from the plan: a control character in one would move the cursor. */
const printable = (text: string) => text.replaceAll(/\p{Cc}/gu, "?")

export function cut(text: string, width: number): string {
  if (widthOf(text) <= width) return text
  let used = 0
  let out = ""
  for (const char of text) {
    if (used + columns(char) > width - 1) break
    used += columns(char)
    out += char
  }
  return `${out}…`
}

type Step = LiveProgress["operations"][number]
const topReason = (step: Step) => {
  const [top] = Object.entries(step.reasons ?? {}).sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
  return top === undefined ? "" : `${top[0]} ×${count(top[1])}`
}

function stepRows(steps: readonly Step[], limit: number): Array<{ text: string; bad: boolean }> {
  if (steps.length === 0 || limit < 1) return []
  const shown = [...steps]
    .sort(
      (a, b) => Math.sign(b.failed) - Math.sign(a.failed) || (b.p95_ms ?? 0) - (a.p95_ms ?? 0) || b.failed - a.failed,
    )
    .slice(0, limit)
  const cells = shown.map((step) => [
    printable(step.operation),
    count(step.sent),
    errorsText(step.sent, step.failed),
    step.p95_ms === undefined ? "—" : timeText(step.p95_ms, "auto"),
  ])
  const header = ["step", "requests", "errors", "p95"]
  const widths = header.map((title, i) => Math.max(...[title, ...cells.map((row) => row[i]!)].map(widthOf)))
  const line = (row: readonly string[]) =>
    `    ${row.map((cell, i) => (i === 0 ? cell + " ".repeat(widths[i]! - widthOf(cell)) : cell.padStart(widths[i]!))).join("  ")}`
  const hidden = steps.length - shown.length
  return [
    { text: line(header), bad: false },
    ...shown.map((step, i) => ({
      text: `${line(cells[i]!)}  ${printable(topReason(step))}`.trimEnd(),
      bad: step.failed > 0,
    })),
    ...(hidden > 0 ? [{ text: `    ${hidden} more ${hidden === 1 ? "step" : "steps"}`, bad: false }] : []),
  ]
}

const RED = "\u001b[31m"
const BOLD = "\u001b[1m"
const RESET = "\u001b[0m"

/** The block: every line fits `width`, so the terminal never wraps one. */
export function blockLines(view: LiveView, width: number, rows = Number.POSITIVE_INFINITY): string[] {
  const fit = (text: string) => cut(text, Math.max(MIN_WIDTH, width) - 1)
  return [
    `${BOLD}${fit(`  ${headParts(view).join("  ")}`)}${RESET}`,
    fit(`  ${totalsParts(view).join("   ")}`),
    ...stepRows(view.live.operations, Math.min(MAX_STEPS, rows - SPARE_ROWS)).map(({ text, bad }) =>
      bad ? `${RED}${fit(text)}${RESET}` : fit(text),
    ),
  ]
}

const SGR = /\u001b\[\d+m/gu
/** Lines the block takes on a screen of `width` columns: a narrowed terminal wraps what was wider. */
const heightOf = (lines: readonly string[], width: number) =>
  lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(widthOf(line.replaceAll(SGR, "")) / width)), 0)

const logDue = (elapsed: number, last: number): boolean => {
  const slot = (s: number) =>
    s < LOG_FIRST_S ? Math.floor(s / LOG_FIRST_EVERY_S) : LOG_FIRST_S / LOG_FIRST_EVERY_S + Math.floor(s / LOG_EVERY_S)
  return slot(elapsed) > slot(last)
}

export type LivePrinter = Readonly<{
  update: (state: LiveInput) => void
  close: () => void
}>

type Terminal = Readonly<{ write: (text: string) => void; columns: () => number; rows: () => number }>

/** While the block is up, whatever else the CLI prints goes above it. */
function above(show: () => void, hide: () => void): () => void {
  const saved = { log: console.log, error: console.error }
  const around =
    (print: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      hide()
      print(...args)
      show()
    }
  console.log = around(saved.log)
  console.error = around(saved.error)
  return () => {
    console.log = saved.log
    console.error = saved.error
  }
}

export function livePrinter(
  options: Readonly<{
    mode: LiveMode
    plan?: LivePlan
    terminal?: Terminal
    now?: () => number
  }>,
): LivePrinter {
  const { mode, plan = {}, now = Date.now } = options
  if (mode === "quiet") return { update: () => {}, close: () => {} }
  const terminal = options.terminal ?? {
    write: (text: string) => process.stderr.write(text),
    columns: () => process.stderr.columns || FALLBACK_WIDTH,
    rows: () => process.stderr.rows || Number.POSITIVE_INFINITY,
  }
  const notes = stageAndSignalPrinter()
  let state: LiveInput | undefined
  let freshAt = now()
  let seen: Array<{ at: number; n: number }> = []
  let logged = 0
  let silentLogged = 0
  let failures = ""
  let drawn: string[] = []

  const viewNow = (): LiveView | undefined => {
    const live = state?.live
    if (state === undefined || live === undefined) return undefined
    const silent = now() - freshAt
    const [first, last] = [seen[0], seen.at(-1)]
    const machines = state.target?.machines ?? state.target?.regions?.length
    return {
      plan,
      live: silent < SILENT_MS ? { ...live, elapsed_s: live.elapsed_s + silent / 1000 } : live,
      ...(first !== undefined && last !== undefined && last.at > first.at
        ? {
            rate: {
              perSecond: (last.n - first.n) / (last.at - first.at),
              unit: live.iterations === undefined ? ("req" as const) : ("it" as const),
            },
          }
        : {}),
      ...(machines === undefined ? {} : { machines }),
      stopping: state.status === "stopping",
      ...(silent < SILENT_MS ? {} : { silentSeconds: Math.floor(silent / 1000) }),
    }
  }

  const eraseText = () => (drawn.length === 0 ? "" : `\u001b[${heightOf(drawn, terminal.columns())}A\r\u001b[J`)
  const hide = () => {
    const erase = eraseText()
    drawn = []
    if (erase !== "") terminal.write(erase)
  }
  /** One write: a block erased and drawn in two would flicker. */
  const repaint = () => {
    const view = viewNow()
    if (view === undefined) return
    const erase = eraseText()
    drawn = blockLines(view, terminal.columns(), terminal.rows())
    terminal.write(`${erase}${drawn.join("\n")}\n`)
  }
  const log = () => {
    const view = viewNow()
    if (view === undefined) return
    const elapsed = view.live.elapsed_s
    if (view.silentSeconds !== undefined) {
      if (silentLogged > 0 && view.silentSeconds - silentLogged < LOG_EVERY_S) return
      silentLogged = view.silentSeconds
    } else {
      silentLogged = 0
      if (!logDue(elapsed, logged)) return
      logged = elapsed
    }
    console.error(logLine(view))
    const lines = liveFailureLines(state?.failures)
    if (lines.join("\n") === failures) return
    failures = lines.join("\n")
    for (const line of lines) console.error(`  live ${line}`)
  }

  const restore = mode === "block" ? above(repaint, hide) : () => {}
  const timer = setInterval(mode === "block" ? repaint : log, REPAINT_MS)
  timer.unref()
  return {
    update: (next) => {
      const elapsed = next.live?.elapsed_s
      if (elapsed !== undefined && elapsed !== state?.live?.elapsed_s) {
        freshAt = now()
        const at = { at: elapsed, n: next.live?.iterations ?? next.live?.sent ?? 0 }
        const kept = [...seen, at]
        // The newest point that is still far enough back starts the window.
        const from = kept.findLastIndex((point) => elapsed - point.at >= RATE_WINDOW_S)
        seen = kept.slice(Math.max(0, from))
      }
      state = next
      notes(next)
      if (mode === "block") repaint()
      else log()
    },
    close: () => {
      clearInterval(timer)
      hide()
      restore()
    },
  }
}

/** Follows a run with the live view, and takes it off the screen however the following ends. */
export const withLive = <A, E, R>(
  flags: LiveFlags,
  plan: LivePlan | undefined,
  follow: (live: LivePrinter) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      livePrinter({
        mode: liveModeOf(flags, process.env, process.stderr.isTTY === true),
        ...(plan === undefined ? {} : { plan }),
      }),
    ),
    follow,
    (live) => Effect.sync(live.close),
  )
