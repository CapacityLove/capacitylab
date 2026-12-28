/**
 * Журнал доступа → доли запросов и частота по минутам. Строка разбирается и забывается: остаются счётчики по минутам
 * и по шаблонам путей. Адреса, query, User-Agent и значения параметров дальше разбора строки не идут.
 */
import { createHash, randomBytes } from "node:crypto"
import { parseDocument } from "yaml"
import { STATIC_EXTENSION } from "./filter.js"
import type { ExistingFolder, FolderFiles } from "./emit.js"
import { fieldsOf, get, isFields, listOf, numberOf, refuse, textOf } from "./limits.js"
import { wholeWeights } from "./lower.js"
import { templatePath } from "./path-template.js"

export const LOG_FORMATS = ["nginx", "apache", "alb", "cloudfront", "json"] as const
export type LogFormat = (typeof LOG_FORMATS)[number]
export const ACCESS_LOG_SCHEMA = "capacitylab.access-log-report/1"

export const logLimits = {
  lineCharacters: 64 * 1024,
  templates: 10_000,
  /** Сегмент с большим числом значений при том же окружении — идентификатор. */
  segmentValues: 50,
  segmentCharacters: 32,
  minutes: 1_000_000,
  sessions: 200_000,
  chain: 6,
  chains: 20,
  /** Доли неразобранных строк: предупреждение и отказ. */
  warnShare: 0.01,
  refuseShare: 0.5,
} as const

const LOAD = "x-capacitylab-load"
const BOT =
  /bot\b|crawl|spider|slurp|bingpreview|facebookexternalhit|headlesschrome|lighthouse|python-requests|scrapy|semrush|ahrefs/iu
const HEALTH_AGENT = /kube-probe|ELB-HealthChecker|GoogleHC|Consul Health|Prometheus|UptimeRobot|Pingdom/iu
const HEALTH_PATH =
  /^\/(?:_?health(?:z|check|-check)?|livez?|readyz?|readiness|liveness|ping|metrics|nginx_status|status)\/?$/iu
const IP = /^\d{1,3}(?:\.\d{1,3}){3}$|^[0-9a-f]*:[0-9a-f:]+$/iu
const MONTHS: Readonly<Record<string, number>> = Object.fromEntries(
  "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ").map((name, index) => [name, index]),
)

export type LogLine = Readonly<{
  ms: number
  /** Смещение зоны журнала в минутах: пик показывается в ней. */
  zone: number
  method: string
  path: string
  agent: string
  session?: string
}>
export type LineParser = (line: string) => LogLine | "skip" | undefined

// ---- Строка ----

/** `10/Oct/2026:13:55:36 +0300`, ISO 8601 или секунды и миллисекунды эпохи. */
export function timeOf(text: string): Readonly<{ ms: number; zone: number }> | undefined {
  const common = /^\[?(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2})\]?$/u.exec(text)
  if (common !== null) {
    const [, day, month, year, hour, minute, second, sign, zoneHours, zoneMinutes] = common
    const zone = (Number(zoneHours) * 60 + Number(zoneMinutes)) * (sign === "-" ? -1 : 1)
    const at = MONTHS[month!]
    return at === undefined
      ? undefined
      : {
          ms: Date.UTC(Number(year), at, Number(day), Number(hour), Number(minute), Number(second)) - zone * 60_000,
          zone,
        }
  }
  if (/^\d{9,}(?:\.\d+)?$/u.test(text)) {
    const value = Number(text)
    return { ms: value > 1e11 ? value : value * 1000, zone: 0 }
  }
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/u.test(text)) return undefined
  const offset = /([+-])(\d{2}):?(\d{2})$/u.exec(text.slice(10))
  const ms = Date.parse(offset !== null || /z$/iu.test(text) ? text.replace(" ", "T") : `${text.replace(" ", "T")}Z`)
  if (Number.isNaN(ms)) return undefined
  return { ms, zone: offset === null ? 0 : (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === "-" ? -1 : 1) }
}

/** `GET /a?b=1 HTTP/1.1` или адрес целиком: путь без query. */
function requestOf(text: string): Readonly<{ method: string; path: string }> | undefined {
  const match = /^([A-Z]{3,10}) (\S+)(?: HTTP\/[\d.]+)?$/u.exec(text)
  return match === null ? undefined : { method: match[1]!, path: pathOf(match[2]!) }
}
const pathOf = (target: string): string => {
  const path = target.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/iu, "").split(/[?#]/u)[0]!
  return path.startsWith("/") ? path : `/${path}`
}

const COMBINED = '$remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent'

/** Строка `log_format` nginx → разбор: каждая переменная берёт текст до следующего буквального знака. */
export function nginxParser(format: string, session: string | undefined): LineParser {
  const names: string[] = []
  const pattern = format.replace(/\$\{?(\w+)\}?|([^$]+)|\$/gu, (_whole, name?: string, plain?: string) => {
    if (name === undefined) return (plain ?? "$").replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&").replace(/ +/gu, " +")
    names.push(name)
    return "(\u0000)"
  })
  // Граница переменной — первый знак после неё.
  const source = pattern.replace(/\(\0\)(\\?.)?/gsu, (_whole, next?: string) => {
    if (next === undefined) return "(.*)"
    return next === '"' ? '((?:[^"\\\\]|\\\\.)*)"' : `([^${next === " " ? " " : next}]*)${next}`
  })
  const line = new RegExp(`^${source}`, "u")
  const at = (wanted: string) => names.indexOf(wanted)
  const time = ["time_local", "time_iso8601", "msec"].map(at).find((index) => index !== -1)
  const [request, method, uri, agent] = [
    at("request"),
    at("request_method"),
    Math.max(at("request_uri"), at("uri")),
    at("http_user_agent"),
  ]
  const own = session === undefined ? -1 : at(session.replace(/^\$/u, ""))
  if (time === undefined || (request === -1 && (method === -1 || uri === -1)))
    refuse(
      "log_format",
      "The log format needs $time_local, $time_iso8601 or $msec, and $request or $request_method with $request_uri",
    )
  if (session !== undefined && own === -1)
    refuse("log_session", `--session ${session}: the log format has no such variable`)
  return (text) => {
    const found = line.exec(text)
    if (found === null) return undefined
    const when = timeOf(found[time! + 1]!)
    const what =
      request === -1 ? { method: found[method + 1]!, path: pathOf(found[uri + 1]!) } : requestOf(found[request + 1]!)
    return when === undefined || what === undefined
      ? undefined
      : {
          ...when,
          ...what,
          agent: agent === -1 ? "" : found[agent + 1]!,
          ...(own === -1 ? {} : { session: found[own + 1]! }),
        }
  }
}

function albParser(): LineParser {
  return (text) => {
    const cells = [...text.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/gu)].map((match) => match[1] ?? match[2] ?? "")
    const when = timeOf(cells[1] ?? "")
    const what = requestOf(cells[12] ?? "")
    return when === undefined || what === undefined ? undefined : { ...when, ...what, agent: cells[13] ?? "" }
  }
}

function cloudfrontParser(session: string | undefined): LineParser {
  let names = [
    "date",
    "time",
    "x-edge-location",
    "sc-bytes",
    "c-ip",
    "cs-method",
    "cs(Host)",
    "cs-uri-stem",
    "sc-status",
    "cs(Referer)",
    "cs(User-Agent)",
  ]
  return (text) => {
    if (text.startsWith("#Fields:")) names = text.slice("#Fields:".length).trim().split(/\s+/u)
    if (text.startsWith("#")) return "skip"
    const cells = text.split("\t")
    const cell = (name: string) => cells[names.indexOf(name)] ?? ""
    const when = timeOf(`${cell("date")}T${cell("time")}Z`)
    if (when === undefined || !/^[A-Z]{3,10}$/u.test(cell("cs-method"))) return undefined
    return {
      ...when,
      method: cell("cs-method"),
      path: pathOf(cell("cs-uri-stem")),
      agent: cell("cs(User-Agent)").replaceAll("%20", " "),
      ...(session === undefined ? {} : { session: cell(session) }),
    }
  }
}

const FIELD_NAMES: Readonly<Record<string, readonly string[]>> = {
  time: ["time", "ts", "timestamp", "@timestamp", "time_local", "time_iso8601", "msec"],
  method: ["method", "request_method", "http_method"],
  path: ["path", "uri", "url", "request_uri"],
  request: ["request"],
  ua: ["ua", "user_agent", "http_user_agent"],
  session: ["session"],
}

function jsonParser(fields: Readonly<Record<string, string>>, session: string | undefined): LineParser {
  for (const name of Object.keys(fields))
    if (!Object.hasOwn(FIELD_NAMES, name) && name !== "status")
      refuse("flag_syntax", `--fields: ${name} is not one of ${Object.keys(FIELD_NAMES).join(", ")}, status`)
  const names = { ...fields, ...(session === undefined ? {} : { session }) } as Readonly<Record<string, string>>
  const read = (row: unknown, field: string): string | undefined => {
    const wanted = names[field]
    if (wanted !== undefined)
      return textOf(get(row, ...(Object.hasOwn(fieldsOf(row), wanted) ? [wanted] : wanted.split("."))))
    for (const name of FIELD_NAMES[field]!) {
      const value = textOf(get(row, name))
      if (value !== undefined) return value
    }
    return undefined
  }
  return (text) => {
    let row: unknown
    try {
      row = JSON.parse(text)
    } catch {
      return undefined
    }
    if (!isFields(row)) return undefined
    const when = timeOf(read(row, "time") ?? "")
    const [method, path, request] = [read(row, "method"), read(row, "path"), read(row, "request")]
    const what =
      method !== undefined && path !== undefined && /^[A-Z]{3,10}$/u.test(method)
        ? { method, path: pathOf(path) }
        : requestOf(request ?? "")
    if (when === undefined || what === undefined) return undefined
    const own = names["session"] === undefined ? undefined : read(row, "session")
    return { ...when, ...what, agent: read(row, "ua") ?? "", ...(own === undefined ? {} : { session: own }) }
  }
}

export type LogOptions = Readonly<{
  format: LogFormat
  logFormat?: string
  fields: Readonly<Record<string, string>>
  session?: string
}>
export function lineParser({ format, logFormat, fields, session }: LogOptions): LineParser {
  switch (format) {
    case "json":
      return jsonParser(fields, session)
    case "alb":
      if (session !== undefined) refuse("log_session", "--session: an ALB log has no session field")
      return albParser()
    case "cloudfront":
      return cloudfrontParser(session)
    default: {
      if (logFormat !== undefined) return nginxParser(logFormat, session)
      const combined = nginxParser(`${COMBINED} "$http_referer" "$http_user_agent"`, session)
      const common = nginxParser(COMBINED, session)
      return (line) => combined(line) ?? common(line)
    }
  }
}

// ---- Счётчики ----

/** Операция папки: метод и сегменты пути, `undefined` — параметр. */
export type Operation = Readonly<{ method: string; segments: readonly (string | undefined)[] }>

/** Сегмент, который показывать нельзя или незачем: почта, адрес, длинный токен. */
const hides = (segment: string): boolean =>
  segment.includes("@") || segment.length > logLimits.segmentCharacters || IP.test(segment)

function templateOf(path: string): string {
  let text = path
  try {
    text = decodeURIComponent(path)
  } catch {
    // Кривое кодирование остаётся как есть: длинное и с `@` всё равно скроется.
  }
  return templatePath(text.replace(/\/{2,}/gu, "/").replace(/[\p{Cc}]/gu, "_"))
    .split("/")
    .map((segment) => (hides(segment) ? "{id}" : segment))
    .join("/")
}

export class LogStats {
  lines = 0
  bad = 0
  readonly badLines: number[] = []
  readonly dropped = { static: 0, bots: 0, health: 0 }
  requests = 0
  private readonly minutes = new Map<number, number>()
  private readonly matchedMinutes = new Map<number, number>()
  private readonly templates = new Map<string, number>()
  /** Шаблоны со слитым сегментом: новое значение сразу попадает в них. */
  private readonly merged = new Set<string>()
  private readonly aliases = new Map<string, string>()
  readonly matched: number[]
  private readonly byShape = new Map<string, number[]>()
  private other = 0
  private zone = 0
  private readonly salt = randomBytes(16)
  private readonly sessions = new Map<string, string[]>()
  sessionsDropped = 0

  constructor(
    private readonly parse: LineParser,
    private readonly operations: readonly Operation[] = [],
    private readonly range: Readonly<{ from?: number; to?: number }> = {},
  ) {
    this.matched = operations.map(() => 0)
    operations.forEach(({ method, segments }, index) => {
      const key = `${method} ${segments.length}`
      this.byShape.set(key, [...(this.byShape.get(key) ?? []), index])
    })
  }

  add(text: string): void {
    if (text.trim() === "") return
    const line = text.length > logLimits.lineCharacters ? undefined : this.parse(text)
    if (line === "skip") return
    this.lines++
    if (line === undefined) {
      this.bad++
      if (this.badLines.length < 3) this.badLines.push(this.lines)
      return
    }
    const { from = -Infinity, to = Infinity } = this.range
    if (line.ms < from || line.ms >= to) return
    if (HEALTH_AGENT.test(line.agent) || HEALTH_PATH.test(line.path)) this.dropped.health++
    else if (BOT.test(line.agent)) this.dropped.bots++
    else if (STATIC_EXTENSION.test(line.path)) this.dropped.static++
    else this.count(line)
  }

  private count(line: LogLine): void {
    this.requests++
    this.zone = line.zone
    const minute = Math.floor(line.ms / 60_000)
    this.minutes.set(minute, (this.minutes.get(minute) ?? 0) + 1)
    if (this.minutes.size > logLimits.minutes)
      refuse("log_range", `The log spans more than ${logLimits.minutes} minutes: narrow it with --from and --to`)
    const operation = this.operationOf(line)
    if (operation !== undefined) {
      this.matched[operation]!++
      this.matchedMinutes.set(minute, (this.matchedMinutes.get(minute) ?? 0) + 1)
    }
    const template = this.settle(`${line.method} ${templateOf(line.path)}`)
    const known = this.templates.get(template)
    if (known === undefined && this.templates.size >= logLimits.templates) this.compact()
    if (known !== undefined || this.templates.size < logLimits.templates)
      this.templates.set(template, (this.templates.get(template) ?? 0) + 1)
    else this.other++
    if (line.session !== undefined && line.session !== "" && line.session !== "-") this.follow(line.session, template)
  }

  private operationOf({ method, path }: LogLine): number | undefined {
    const segments = path.split("/")
    const found = this.byShape.get(`${method} ${segments.length}`)
    // Буквальный путь точнее параметра: `/orders/new` раньше `/orders/{id}`.
    let best: number | undefined
    let literal = -1
    for (const index of found ?? []) {
      const own = this.operations[index]!.segments
      if (!own.every((segment, at) => segment === undefined || segment === segments[at])) continue
      const exact = own.filter((segment) => segment !== undefined).length
      if (exact > literal) [best, literal] = [index, exact]
    }
    return best
  }

  private follow(value: string, template: string): void {
    const key = createHash("sha256").update(this.salt).update(value).digest("base64url").slice(0, 16)
    const chain = this.sessions.get(key)
    if (chain === undefined) {
      if (this.sessions.size >= logLimits.sessions) this.sessionsDropped++
      else this.sessions.set(key, [template])
    } else if (chain.length < logLimits.chain && chain.at(-1) !== template) chain.push(template)
  }

  /** Имя шаблона после слияний. */
  private settle(template: string): string {
    if (this.merged.size === 0) return template
    let current = this.aliases.get(template) ?? template
    const segments = current.split("/")
    for (let at = 1; at < segments.length; at++) {
      const wide = [...segments.slice(0, at), "{id}", ...segments.slice(at + 1)].join("/")
      if (segments[at] !== "{id}" && this.merged.has(wide)) {
        segments[at] = "{id}"
        current = wide
      }
    }
    return current
  }

  /** Сегмент с десятками значений при одном окружении становится `{id}`. */
  private compact(): void {
    for (let changed = true; changed; ) {
      changed = false
      const groups = new Map<string, string[]>()
      for (const template of this.templates.keys()) {
        const segments = template.split("/")
        for (let at = 1; at < segments.length; at++) {
          if (segments[at] === "{id}" || segments[at] === "") continue
          const wide = [...segments.slice(0, at), "{id}", ...segments.slice(at + 1)].join("/")
          const known = groups.get(wide)
          if (known === undefined) groups.set(wide, [template])
          else known.push(template)
        }
      }
      for (const [wide, members] of [...groups].sort((left, right) => right[1].length - left[1].length)) {
        const present = members.filter((member) => this.templates.has(member))
        if (present.length <= logLimits.segmentValues) continue
        const sum = present.reduce((total, member) => total + this.templates.get(member)!, 0)
        for (const member of present) this.templates.delete(member)
        this.templates.set(wide, (this.templates.get(wide) ?? 0) + sum)
        this.merged.add(wide)
        changed = true
      }
    }
  }

  report(top: number) {
    this.compact()
    const counts = new Map<string, number>()
    for (const [template, count] of this.templates) {
      const name = this.settle(template)
      counts.set(name, (counts.get(name) ?? 0) + count)
    }
    const ordered = [...counts].sort(([left, a], [right, b]) => b - a || (left < right ? -1 : 1))
    const rest = ordered.slice(top)
    const share = (count: number) => (this.requests === 0 ? 0 : count / this.requests)
    const minutes = [...this.minutes].sort(([left], [right]) => left - right)
    const [first, last] = [minutes[0]?.[0] ?? 0, minutes.at(-1)?.[0] ?? 0]
    const [peakAt, peak] = minutes.reduce((best, item) => (item[1] > best[1] ? item : best), [first, 0] as [
      number,
      number,
    ])
    // Минуты без запросов тоже были.
    const sorted = minutes.map(([, count]) => count).sort((left, right) => left - right)
    const span = minutes.length === 0 ? 0 : last - first + 1
    const p95 = sorted[Math.ceil(span * 0.95) - 1 - (span - sorted.length)] ?? 0
    const chains = new Map<string, number>()
    for (const chain of this.sessions.values()) {
      const text = chain.map((template) => this.settle(template)).join(" → ")
      chains.set(text, (chains.get(text) ?? 0) + 1)
    }
    return {
      schema: ACCESS_LOG_SCHEMA,
      lines: this.lines,
      unparsed: { lines: this.bad, examples: this.badLines },
      dropped: this.dropped,
      requests: this.requests,
      minutes: span,
      from: this.label(first),
      to: this.label(last),
      peak: { rps: peak / 60, requests: peak, minute: this.label(peakAt) },
      p95: { rps: p95 / 60 },
      templates: ordered.slice(0, top).map(([template, requests]) => {
        const at = template.indexOf(" ")
        return { method: template.slice(0, at), path: template.slice(at + 1), requests, share: share(requests) }
      }),
      rest: {
        templates: rest.length,
        requests: rest.reduce((sum, [, count]) => sum + count, 0) + this.other,
        share: share(rest.reduce((sum, [, count]) => sum + count, 0) + this.other),
      },
      ...(this.sessions.size === 0
        ? {}
        : {
            chains: [...chains]
              .sort(([left, a], [right, b]) => b - a || (left < right ? -1 : 1))
              .slice(0, logLimits.chains)
              .map(([text, sessions]) => ({ steps: text.split(" → "), sessions })),
          }),
    }
  }

  /** Наибольшая минута запросов, которые узнала папка. */
  get matchedPeak(): number {
    return [...this.matchedMinutes.values()].reduce((most, count) => Math.max(most, count), 0)
  }

  /** Минута в зоне журнала. */
  private label(minute: number): string {
    const sign = this.zone < 0 ? "-" : "+"
    const size = Math.abs(this.zone)
    const two = (value: number) => String(value).padStart(2, "0")
    return `${new Date((minute + this.zone) * 60_000).toISOString().slice(0, 16)}${this.zone === 0 ? "Z" : `${sign}${two(Math.floor(size / 60))}:${two(size % 60)}`}`
  }
}
export type AccessLogReport = ReturnType<LogStats["report"]>

// ---- Папка ----

type FolderFlow = Readonly<{ id: string; weight: number; operations: readonly number[] }>
export type LogFolder = Readonly<{ operations: readonly Operation[]; flows: readonly FolderFlow[]; closed: boolean }>

/** Операции workflow из `mix`: по ним запросы журнала узнают свои шаги. */
export function folderOperations(existing: ExistingFolder): LogFolder {
  const document: unknown = parseDocument(existing.arazzo).toJS({ maxAliasCount: 0 })
  const keys = new Map<string, number>()
  const operations: Operation[] = []
  const mix = fieldsOf(get(document, LOAD, "mix"))
  // Шаги блока лежат в его настройках: `steps`, `else`, `cases[].steps`, `choose[].steps`. Ветка и проход цикла считаются
  // один раз: сколько раз их выберут, из папки не видно.
  const stepsOf = (steps: unknown): readonly string[] =>
    listOf(steps).flatMap((step) => {
      if (get(step, LOAD, "disabled") !== undefined) return []
      const path = textOf(get(step, "operationPath"))
      return path === undefined ? blocksOf(get(step, LOAD)) : [path]
    })
  const blocksOf = (value: unknown): readonly string[] => {
    if (Array.isArray(value)) return value.flatMap(blocksOf)
    return Object.entries(fieldsOf(value)).flatMap(([key, item]) =>
      (key === "steps" || key === "else") && Array.isArray(item) ? stepsOf(item) : blocksOf(item),
    )
  }
  const flows = listOf(get(document, "workflows")).flatMap((workflow): readonly FolderFlow[] => {
    const id = textOf(get(workflow, "workflowId")) ?? ""
    if (!Object.hasOwn(mix, id)) return []
    const own = stepsOf(get(workflow, "steps")).flatMap((path) => {
      const match = /#\/paths\/(.+)\/([a-z]+)$/u.exec(path)
      if (match === null) return []
      const segments = match[1]!
        .replaceAll("~1", "/")
        .replaceAll("~0", "~")
        .split("?")[0]!
        .split("/")
        .map((segment) => (/\{[^{}]+\}/u.test(segment) ? undefined : segment))
      const method = match[2]!.toUpperCase()
      const key = JSON.stringify([method, segments.map((segment) => segment ?? null)])
      const index = keys.get(key) ?? operations.length
      if (index === operations.length) {
        keys.set(key, index)
        operations.push({ method, segments })
      }
      return [index]
    })
    return [{ id, weight: numberOf(mix[id]) ?? 1, operations: own }]
  })
  return { operations, flows, closed: get(document, LOAD, "model", "kind") === "closed" }
}

const PEAKS = [1, 2, 3]
const PEAK_DURATION = "10m"
export type LogMerge = Readonly<{
  files: FolderFiles
  matched: readonly string[]
  unmatched: readonly string[]
  peak: number
}>

/** Веса узнанных workflow и профили `peak-1x…3x`; остальной документ остаётся как был. */
export function mergeLog(existing: ExistingFolder, folder: LogFolder, stats: LogStats): LogMerge {
  const { flows } = folder
  const uses = folder.operations.map((_, index) =>
    flows.reduce((sum, { operations }) => sum + operations.filter((own) => own === index).length, 0),
  )
  // Запросы общего шага делятся поровну; итерация — запросы workflow, делённые на число его запросов.
  const iterations = flows.map(({ operations }) =>
    operations.length === 0
      ? 0
      : operations.reduce((sum, own) => sum + stats.matched[own]! / uses[own]!, 0) / operations.length,
  )
  const matched = flows.filter((_, index) => iterations[index]! > 0)
  if (matched.length === 0)
    refuse("log_no_match", "No request of the log matches a step of the folder: nothing to merge")
  const weights = wholeWeights(iterations.filter((value) => value > 0))
  const total = stats.matched.reduce((sum, count) => sum + count, 0)
  const all = iterations.reduce((sum, value) => sum + value, 0)
  const own = weights.reduce((sum, weight) => sum + weight, 0)
  const rest = flows.filter((flow) => !matched.includes(flow)).reduce((sum, { weight }) => sum + weight, 0)
  // Не узнанные workflow сохраняют вес, поэтому общая частота больше на их долю.
  const peak = ((stats.matchedPeak / 60) * (all / total) * (own + rest)) / own
  const document = parseDocument(existing.arazzo)
  matched.forEach(({ id }, index) => document.setIn([LOAD, "mix", id], weights[index]))
  if (!folder.closed)
    for (const times of PEAKS)
      document.setIn(
        [LOAD, "runs", `peak-${times}x`],
        document.createNode({ rps: Math.max(0.001, Math.round(peak * times * 1000) / 1000), duration: PEAK_DURATION }),
      )
  return {
    files: { [existing.arazzoFile]: document.toString({ lineWidth: 0 }) },
    matched: matched.map(({ id }) => id),
    unmatched: flows.filter((flow) => !matched.includes(flow)).map(({ id }) => id),
    peak,
  }
}
