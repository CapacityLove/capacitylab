/** Отбор запросов записи: свои хосты остаются, сторонние, статика и исключённое маской уходят. */
import { importLimits, refuse } from "./limits.js"
import type { Request } from "./model.js"
import type { HostRow } from "./report.js"
import { literalText } from "./model.js"

const SOURCES_MAX = 8
export type FilterOptions = Readonly<{
  hosts: readonly string[]
  include: readonly string[]
  exclude: readonly string[]
  withStatic: boolean
  /** Запись браузера: сторонние хосты и статика уходят сами. В написанном руками остаётся всё. */
  recording: boolean
}>

/** Маска пути: `*` — внутри сегмента, `**` — через сегменты. */
export function pathMask(mask: string): RegExp {
  const source = mask
    .split(/(\*\*|\*)/u)
    .map((piece) => (piece === "**" ? ".*" : piece === "*" ? "[^/]*" : piece.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")))
    .join("")
  return new RegExp(`^${source}$`, "u")
}

const STATIC_TYPE = /^(?:image|font|audio|video)\/|^text\/css\b|javascript\b|^application\/wasm\b/iu
export const STATIC_EXTENSION =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|css|m?js|map|mp4|webm|mp3|wasm)$/iu

const isStatic = (request: Request): boolean => {
  const type = request.recorded?.mimeType.split(";")[0]?.trim() ?? ""
  return type === "" ? STATIC_EXTENSION.test(literalText(request.path) ?? "") : STATIC_TYPE.test(type)
}
export const hostOf = (server: string): string => server.replace(/^[a-z]+:\/\//iu, "").toLowerCase()

/** Общий суффикс двух хостов в метках: `api.shop.co.uk` и `www.shop.co.uk` → 3. */
function sharedLabels(left: string, right: string): number {
  const a = left.replace(/:\d+$/u, "").split(".").reverse()
  const b = right.replace(/:\d+$/u, "").split(".").reverse()
  let same = 0
  while (same < a.length && same < b.length && a[same] === b[same]) same++
  return same
}

/**
 * Свой ли хост рядом с главным: списка суффиксов нет, поэтому «домен» — главный хост без первой метки (`www.`), а у
 * хоста из двух меток — он сам.
 */
export function sameSite(host: string, main: string): boolean {
  if (host === main) return true
  const labels = main.replace(/:\d+$/u, "").split(".")
  if (/^[\d.]+$/u.test(main.replace(/:\d+$/u, "")) || labels.length < 2) return false
  const shared = sharedLabels(host, main)
  // Домены второго уровня вида co.uk: общих двух меток мало, если первая из них короткая.
  const enough = labels.length > 2 && labels.at(-2)!.length <= 3 ? 3 : 2
  return shared >= enough
}

export type Filtered = Readonly<{ keep: (request: Request) => boolean; rows: readonly HostRow[] }>

/** Решение по каждому хосту; `named` даёт имена источникам оставшихся. */
export function filterRequests(requests: readonly Request[], options: FilterOptions): Filtered {
  const include = options.include.map(pathMask)
  const exclude = options.exclude.map(pathMask)
  const withStatic = options.withStatic || !options.recording
  const passes = (request: Request) => {
    const path = literalText(request.path) ?? "/"
    return (include.length === 0 || include.some((mask) => mask.test(path))) && !exclude.some((mask) => mask.test(path))
  }
  const counts = new Map<string, { all: number; dynamic: number; passed: number }>()
  for (const request of requests) {
    const host = hostOf(request.server)
    const entry = counts.get(host) ?? { all: 0, dynamic: 0, passed: 0 }
    entry.all++
    const dynamic = withStatic || !isStatic(request)
    if (dynamic) entry.dynamic++
    if (dynamic && passes(request)) entry.passed++
    counts.set(host, entry)
  }
  // Порядок хостов в записи решения не меняет: по числу запросов, при равенстве — по имени.
  const ordered = [...counts].sort(([a, left], [b, right]) => right.passed - left.passed || (a < b ? -1 : 1))
  const wanted = new Set(options.hosts.map((host) => host.toLowerCase()))
  for (const host of wanted)
    if (![...counts.keys()].some((known) => known === host || known.replace(/:\d+$/u, "") === host))
      refuse(
        "host_not_found",
        `No request goes to ${host}; hosts of the file: ${ordered.map(([name]) => name).join(", ")}`,
      )
  const main = ordered[0]?.[0]
  const own = (host: string) =>
    wanted.size > 0
      ? wanted.has(host) || wanted.has(host.replace(/:\d+$/u, ""))
      : !options.recording || (main !== undefined && sameSite(host, main))
  const kept = ordered.filter(([host, entry]) => own(host) && entry.passed > 0)
  if (kept.length > SOURCES_MAX)
    refuse(
      "too_many_hosts",
      `${kept.length} hosts are left, at most ${SOURCES_MAX}: choose with --host (${kept.map(([host, entry]) => `${host} ${entry.passed}`).join(", ")})`,
    )
  const names = new Set(kept.map(([host]) => host))
  return {
    keep: (request) => names.has(hostOf(request.server)) && (withStatic || !isStatic(request)) && passes(request),
    rows: ordered.slice(0, importLimits.literals).map(([host, entry]) => ({
      host,
      requests: entry.all,
      decision: names.has(host)
        ? ("kept" as const)
        : !own(host)
          ? ("third_party" as const)
          : entry.dynamic === 0
            ? ("static" as const)
            : ("excluded" as const),
    })),
  }
}
