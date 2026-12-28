/** Запись браузера → действия пользователя: паузы между ними, названия страниц и отметка о параллельных запросах. */
import type { Capability, CapabilityTable } from "./capabilities.js"
import type { FormatOptions } from "./format.js"
import { literalText, type Node, type Plan, type Request, type Scenario } from "./model.js"
import type { Reporter } from "./report.js"

/** Промежуток длиннее — новое действие, короче — работа самой страницы. */
const ACTION_GAP_MS = 1000
/** Люди отвлекаются: длиннее в сценарии паузы не бывает. */
const RECORDED_PAUSE_MAX_MS = 30_000
const SPREAD = 0.2

export type GroupingOptions = Pick<
  FormatOptions,
  "pauses" | "splitPage" | "collapseRepeats" | "collapseRedirects" | "parallel"
>

/** Только для записей: у запросов есть время. */
export function groupRecording(plan: Plan, options: GroupingOptions, table: CapabilityTable, report: Reporter): Plan {
  return {
    ...plan,
    scenarios: plan.scenarios.flatMap((scenario) => {
      const requests = scenario.nodes.filter((node) => node._tag === "Request")
      if (requests.length === 0 || requests.some(({ recorded }) => recorded?.startedMs === undefined)) return [scenario]
      return splitPages(scenario, options).map((part) => new Recording(part, options, table, report).scenario())
    }),
  }
}

/** Каждая страница — свой workflow с её названием; запросы без страницы остаются с предыдущей. */
function splitPages(scenario: Scenario, { splitPage }: GroupingOptions): readonly Scenario[] {
  if (!splitPage) return [scenario]
  const parts: { id: string; title: string; nodes: Node[] }[] = []
  for (const node of scenario.nodes) {
    const page = node._tag === "Request" ? node.recorded?.page : undefined
    const last = parts.at(-1)
    if (last === undefined || (page !== undefined && page.id !== last.id))
      parts.push({ id: page?.id ?? "", title: page?.title ?? scenario.name, nodes: [node] })
    else last.nodes.push(node)
  }
  return parts.map(({ title, nodes }) => ({ ...scenario, name: title, nodes }))
}

const bodyText = (request: Request) =>
  JSON.stringify([request.method, request.server, request.path, request.query, request.body])

class Recording {
  constructor(
    private readonly source: Scenario,
    private readonly options: GroupingOptions,
    private readonly table: CapabilityTable,
    private readonly report: Reporter,
  ) {}

  scenario(): Scenario {
    const nodes: Node[] = []
    let action: Node[] = []
    let named: string | undefined
    const flush = () => {
      const group: Capability = this.table.group
      const [first] = action
      // Действие из нескольких запросов — группа; у одного название стоит на самом запросе.
      if (group.write !== undefined && named !== undefined && action.length > 1)
        nodes.push({ _tag: "Group", name: named, children: action, origin: first!.origin })
      else nodes.push(...action.map((node) => (node === first && named !== undefined ? titled(node, named) : node)))
      action = []
    }
    let endMs = 0
    let page: string | undefined
    let overlapping: { run: Request[]; endMs: number } = { run: [], endMs: 0 }
    let parallel = { requests: 0, serialMs: 0, realMs: 0 }
    const closeRun = () => {
      const { run } = overlapping
      if (run.length > 1) {
        const starts = run[0]!.recorded!.startedMs!
        parallel = {
          requests: parallel.requests + run.length,
          serialMs: parallel.serialMs + run.reduce((sum, { recorded }) => sum + (recorded!.timeMs ?? 0), 0),
          realMs: parallel.realMs + overlapping.endMs - starts,
        }
        // Параллельные шаги читать труднее, поэтому — только по просьбе.
        if (this.options.parallel)
          action.splice(-run.length, run.length, { _tag: "Parallel", children: run, origin: run[0]!.origin })
      }
    }
    for (const request of this.collapsed()) {
      const recorded = request.recorded!
      const started = recorded.startedMs!
      const isFirst = endMs === 0
      const gap = isFirst ? 0 : started - endMs
      const fresh = recorded.page !== undefined && recorded.page.id !== page
      if (started >= overlapping.endMs) {
        closeRun()
        overlapping = { run: [], endMs: started }
      }
      if (fresh || gap > ACTION_GAP_MS) {
        // Запросы, которые шли вместе через границу действий, вместе не пишутся.
        closeRun()
        overlapping = { run: [], endMs: overlapping.endMs }
        flush()
        // Название страницы, если это не её же адрес.
        const title = fresh ? recorded.page!.title : ""
        named = title === "" || /^[a-z]+:\/\//iu.test(title) ? undefined : title
        const pause = this.pause(gap, request)
        if (pause !== undefined && !isFirst) nodes.push(pause)
      }
      page = recorded.page?.id ?? page
      action.push(request)
      overlapping = {
        run: [...overlapping.run, request],
        endMs: Math.max(overlapping.endMs, started + (recorded.timeMs ?? 0)),
      }
      endMs = Math.max(endMs, started + (recorded.timeMs ?? 0))
    }
    closeRun()
    flush()
    if (parallel.requests > 0 && !this.options.parallel)
      this.report.row(
        this.table.parallel,
        this.source.origin,
        `${parallel.requests} requests: ${seconds(parallel.serialMs)} one after another instead of ${seconds(parallel.realMs)}`,
        [this.source.name],
      )
    return { ...this.source, nodes }
  }

  private pause(gapMs: number, request: Request): Node | undefined {
    const { pauses } = this.options
    if (pauses === "none") return undefined
    if (pauses !== "recorded") return { _tag: "Pause", ...pauses, origin: request.origin }
    if (gapMs <= ACTION_GAP_MS) return undefined
    const middle = Math.min(gapMs, RECORDED_PAUSE_MAX_MS)
    if (gapMs > RECORDED_PAUSE_MAX_MS)
      this.report.add({
        code: "pause_shortened",
        level: "changed",
        origin: request.origin,
        element: `pause of ${seconds(gapMs)}`,
        reason: `a recorded pause is written as at most ${seconds(RECORDED_PAUSE_MAX_MS)}`,
        action: "write the real pause if users do wait that long",
      })
    return {
      _tag: "Pause",
      minMs: Math.round(middle * (1 - SPREAD)),
      maxMs: Math.min(RECORDED_PAUSE_MAX_MS, Math.round(middle * (1 + SPREAD))),
      origin: request.origin,
    }
  }

  /** Опрос: одинаковые запросы подряд становятся одним. */
  private collapsed(): readonly Request[] {
    const all = this.source.nodes.filter((node): node is Request => node._tag === "Request")
    const requests = this.options.collapseRedirects ? redirected(all) : all
    if (!this.options.collapseRepeats) return requests
    const kept = requests.filter(
      (request, index) => index === 0 || bodyText(request) !== bodyText(requests[index - 1]!),
    )
    if (kept.length < requests.length)
      this.report.add({
        code: "repeats_collapsed",
        level: "changed",
        origin: this.source.origin,
        element: `${requests.length - kept.length} equal requests in a row`,
        reason: "--collapse-repeats keeps the first of them",
        action: "describe polling as a structured workflow (load-format 3.11) if it matters",
      })
    return kept
  }
}

const addressText = ({ server, path, query }: Request): string | undefined => {
  const text = literalText(path)
  const pairs = query.map(({ name, value }) => [name, literalText(value) ?? ""] as [string, string])
  return text === undefined ? undefined : `${server}${text}?${new URLSearchParams(pairs)}`
}

/** Записанный переход (3xx и запрос по его `Location`) — один запрос, который идёт по переходам сам. */
function redirected(requests: readonly Request[]): readonly Request[] {
  const gone = new Set<Request>()
  return requests.flatMap((request, index) => {
    if (gone.has(request)) return []
    let last = request
    for (;;) {
      const { status = 0, headers = [] } = last.recorded ?? {}
      const location = headers.find(({ name }) => name.toLowerCase() === "location")?.value
      const from = addressText(last)
      if (!/^30[12378]$/u.test(String(status)) || location === undefined || from === undefined) break
      const target = URL.parse(location, from)
      if (target === null) break
      const wanted = `${target.origin}${target.pathname}?${target.searchParams}`
      const next = requests
        .slice(index + 1)
        .find((other) => !gone.has(other) && other.socket === undefined && addressText(other) === wanted)
      if (next === undefined) break
      gone.add(next)
      last = next
    }
    if (last === request) return [request]
    const [first, end] = [request.recorded!, last.recorded!]
    const timeMs = Math.max(0, end.startedMs! + (end.timeMs ?? 0) - first.startedMs!)
    return [
      {
        ...request,
        followsRedirects: true,
        ...(last.expect === undefined ? {} : { expect: last.expect }),
        recorded: {
          ...first,
          status: end.status,
          mimeType: end.mimeType,
          headers: end.headers,
          timeMs,
          body: end.body ?? "",
        },
      },
    ]
  })
}

const titled = (node: Node, name: string): Node => (node._tag === "Request" ? { ...node, name } : node)
const seconds = (ms: number) => `${Math.round(ms / 100) / 10}s`
