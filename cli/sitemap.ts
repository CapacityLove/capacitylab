/**
 * 8.4 data.sitemap: адреса карты сайта — таблица `path`, `lastmod`, `priority`. Карту читает CLI перед сборкой, её строки
 * ложатся в план: повтор прогона берёт те же адреса. Ничего из карты, кроме этих трёх значений, в план не попадает.
 */
import { gunzipSync } from "node:zlib"
import { Effect } from "effect"
import { loadFolderBounds } from "./contracts/load-folder.js"
import { warning } from "./output.js"

const BYTES = 50 * 1024 * 1024
/** Карта, индекс над ней и индекс над индексом. */
const LEVELS = 3
const FILES = 500
const TIMEOUT_MS = 60_000
const REDIRECTS = 5

type Row = Readonly<{ path: string; lastmod: string; priority: number }>
type Entry = Readonly<{ loc: string; lastmod: string; priority: string }>
/** Один документ: карта с адресами или индекс с другими картами. */
export type SitemapDocument = Readonly<{ kind: "urlset" | "sitemapindex"; entries: readonly Entry[] }>

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
const plain = (text: string) =>
  text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>|&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/giu, (whole, cdata, hex, dec, name) => {
      if (cdata !== undefined) return cdata
      if (name !== undefined) return ENTITIES[name] ?? whole
      const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16)
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole
    })
    .trim()

/** Разбирает текст карты; `undefined` — это не карта сайта или она оборвана. */
export function parseSitemap(text: string): SitemapDocument | undefined {
  const body = text.replace(/<!--[\s\S]*?-->/gu, "")
  const root = /<((?:[\w.-]+:)?)(urlset|sitemapindex)[\s>]/u.exec(body)
  if (root === null) return undefined
  const [, prefix = "", kind = ""] = root
  if (!new RegExp(`</${prefix}${kind}\\s*>\\s*$|<${prefix}${kind}[^>]*/>\\s*$`, "u").test(body)) return undefined
  const item = `${prefix}${kind === "urlset" ? "url" : "sitemap"}`
  const field = (block: string, name: string) =>
    plain(new RegExp(`<${prefix}${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${prefix}${name}\\s*>`, "u").exec(block)?.[1] ?? "")
  const blocks = body.matchAll(new RegExp(`<${item}(?:\\s[^>]*)?>([\\s\\S]*?)</${item}\\s*>`, "gu"))
  return {
    kind: kind === "urlset" ? "urlset" : "sitemapindex",
    entries: Array.from(blocks, ([, block = ""]) => ({
      loc: field(block, "loc"),
      lastmod: field(block, "lastmod"),
      priority: field(block, "priority"),
    })),
  }
}

/** Ответ целиком, не больше предела; сжатый gzip узнаётся по началу, а не по имени. */
async function read(url: URL, signal: AbortSignal): Promise<string> {
  let at = url
  for (let hop = 0; hop <= REDIRECTS; hop += 1) {
    const answer = await fetch(at, { redirect: "manual", signal })
    const next = answer.status >= 300 && answer.status < 400 ? answer.headers.get("location") : null
    if (next !== null) {
      at = new URL(next, at)
      if (at.host !== url.host) throw new Error(`redirects to another host, ${at.host}`)
      continue
    }
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`)
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of answer.body ?? []) {
      size += chunk.length
      if (size > BYTES) throw new Error("is over 50 MiB")
      chunks.push(chunk)
    }
    const packed = Buffer.concat(chunks)
    if (packed[0] !== 0x1f || packed[1] !== 0x8b) return packed.toString("utf8")
    try {
      return gunzipSync(packed, { maxOutputLength: BYTES }).toString("utf8")
    } catch {
      throw new Error("is broken gzip or over 50 MiB when unpacked")
    }
  }
  throw new Error(`redirects more than ${REDIRECTS} times`)
}

/** Строки таблицы файлом JSON: дальше их читают как обычную таблицу папки. */
export const sitemapTable = (rows: readonly Row[]) => Buffer.from(JSON.stringify(rows))

/** Строки таблицы и предупреждения. Ошибка — текст для человека, с адресом карты. */
export const readSitemap = (name: string, address: string, limit: number): Effect.Effect<readonly Row[], string> =>
  Effect.gen(function* () {
    const first = new URL(address)
    const rows = new Map<string, Row>()
    const seen = new Set<string>()
    const left = { foreign: 0, unusable: 0, deep: 0 }
    let full = false
    let level = [first]
    for (let depth = 1; level.length > 0 && !full; depth += 1) {
      const below: URL[] = []
      for (const url of level) {
        if (full) break
        if (seen.has(url.href)) continue
        seen.add(url.href)
        if (seen.size > FILES) return yield* Effect.fail(`${address} names more than ${FILES} sitemaps`)
        const text = yield* Effect.tryPromise({
          try: (signal) => read(url, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])),
          catch: (error) => `${url.href}: ${error instanceof Error ? error.message : "no answer"}`,
        })
        const document = parseSitemap(text)
        if (document === undefined) return yield* Effect.fail(`${url.href} is not a whole sitemap`)
        for (const entry of document.entries) {
          const target = URL.parse(entry.loc)
          if (target === null || !/^https?:$/u.test(target.protocol)) left.unusable += 1
          else if (target.host !== first.host) left.foreign += 1
          else if (document.kind === "sitemapindex") {
            if (depth < LEVELS) below.push(target)
            else left.deep += 1
          } else {
            const path = target.pathname + target.search
            if (Buffer.byteLength(path) > loadFolderBounds.dataValueBytes) left.unusable += 1
            else if (rows.has(path)) continue
            else if (rows.size === limit) {
              full = true
              break
            } else {
              const priority = Number(entry.priority === "" ? "0.5" : entry.priority)
              rows.set(path, {
                path,
                lastmod: entry.lastmod.slice(0, 40),
                priority: priority >= 0 && priority <= 1 ? priority : 0.5,
              })
            }
          }
        }
      }
      level = below
    }
    if (rows.size === 0)
      return yield* Effect.fail(
        `sitemap_empty: ${address} names no page of ${first.host}${left.foreign > 0 ? ` (${left.foreign} of other hosts)` : ""}`,
      )
    const notes = [
      full ? `more than ${limit} addresses, the first ${limit} are taken` : "",
      left.foreign > 0 ? `${left.foreign} addresses of other hosts are dropped` : "",
      left.unusable > 0 ? `${left.unusable} addresses are not http(s) or too long` : "",
      left.deep > 0 ? `${left.deep} sitemaps below level ${LEVELS} are not read` : "",
    ].filter((note) => note !== "")
    if (notes.length > 0)
      console.error(`warnings: ${warning("sitemap_partial", `the table ${name}: ${notes.join("; ")}`)}`)
    return [...rows.values()]
  })
