/** Значения ответа, которые может прочитать следующий запрос: место, способ достать и вид после раскодирования. */
import { get, isFields } from "./limits.js"
import type { Extract, SourceExtract, Value } from "./model.js"
import { literal } from "./model.js"

type Transform = NonNullable<SourceExtract["transform"]>[number]
export type AnswerValue = Readonly<{
  /** Имя поля в ответе: из него имя выхода. */
  name: string
  /** Для человека: `/token`, `header x-csrf-token`. */
  selector: string
  from: Extract
  text: string
  transform: readonly Transform[]
  /** Элемент первого массива длиннее одного: `array` и `index` — где он, `rest` — путь внутри. */
  item?: Readonly<{ array: string; index: string; rest: string }>
}>
export type Answer = Readonly<{
  mimeType: string
  headers: readonly Readonly<{ name: string; value: string }>[]
  body?: string
}>

/** Заголовки ответа, которые описывают ответ, а не сеанс. */
const PLAIN_HEADER =
  /^(?:accept-|access-control-|content-|cache-control$|connection$|date$|etag$|expires$|last-modified$|server$|set-cookie$|location$|vary$|via$|age$|strict-transport-security$|transfer-encoding$|x-(?:powered-by|frame-options|content-type-options|xss-protection|request-id|cache|served-by)$)/iu
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
const SCRIPT_VALUE = /(?<![\w$-])["']?([A-Za-z_$][\w$-]{1,63})["']?\s*[:=]\s*(["'])([^"'\\<>\s]{6,4096})\2/gu
const COMMENTS = /<!--[\s\S]*?-->/gu
const SCRIPTS = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu
/** Текст, в котором движок элементов не ищет. */
const NOT_SEARCHED = /<(script|style|textarea|title|noscript|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/giu
const TAG = /<(input|meta)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/giu
const ATTRIBUTE = /([A-Za-z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gu
const PREDICATE_NAME = /^[^'"]{1,256}$/u

const token = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1")
export const isJson = ({ mimeType, body = "" }: Answer): boolean => /json/iu.test(mimeType) || /^\s*[[{]/u.test(body)
const isPage = ({ mimeType, body = "" }: Answer): boolean => /html/iu.test(mimeType) || /^\s*</u.test(body)

export const unescapeHtml = (text: string): string =>
  text.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/giu,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return ENTITIES[name.toLowerCase()] ?? whole
      const code = decimal === undefined ? Number.parseInt(hex!, 16) : Number(decimal)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    },
  )
export function unescapeUrl(text: string): string | undefined {
  if (!/%[0-9a-f]{2}/iu.test(text)) return undefined
  try {
    return decodeURIComponent(text)
  } catch {
    return undefined
  }
}
const BASE64 = /^(?:[A-Za-z0-9+/]{4}){2,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u
export function unescapeBase64(text: string): string | undefined {
  if (!BASE64.test(text)) return undefined
  const decoded = Buffer.from(text, "base64").toString("utf8")
  return /^[\u0020-\u007e]+$/u.test(decoded) ? decoded : undefined
}

/** Разобранный JSON ответа; undefined — не JSON. */
export function jsonOf(answer: Answer): unknown {
  if (answer.body === undefined || !isJson(answer)) return undefined
  try {
    return JSON.parse(answer.body)
  } catch {
    return undefined
  }
}

function eachLeaf(root: unknown, visit: (value: AnswerValue) => void): void {
  const walk = (value: unknown, pointer: string, name: string, item: AnswerValue["item"]): void => {
    if (Array.isArray(value))
      return value.forEach((inner, index) =>
        walk(
          inner,
          `${pointer}/${index}`,
          name,
          item === undefined
            ? value.length > 1
              ? { array: pointer, index: String(index), rest: "" }
              : undefined
            : { ...item, rest: `${item.rest}/${index}` },
        ),
      )
    if (isFields(value)) {
      for (const [key, inner] of Object.entries(value))
        walk(
          inner,
          `${pointer}/${token(key)}`,
          key,
          item === undefined ? undefined : { ...item, rest: `${item.rest}/${token(key)}` },
        )
      return
    }
    if (typeof value !== "string" && typeof value !== "number") return
    visit({
      name,
      selector: pointer === "" ? "the whole body" : pointer,
      from: { kind: "json", pointer },
      text: String(value),
      transform: [],
      ...(item === undefined ? {} : { item }),
    })
  }
  walk(root, "", "value", undefined)
}

const attributesOf = (text: string): ReadonlyMap<string, string> => {
  const found = new Map<string, string>()
  for (const [, name, double, single, bare] of text.matchAll(ATTRIBUTE)) {
    const key = name!.toLowerCase()
    if (!found.has(key)) found.set(key, unescapeHtml(double ?? single ?? bare ?? ""))
  }
  return found
}

function eachTag(page: string, visit: (value: AnswerValue) => void): void {
  const taken = new Set<string>()
  for (const [, element, inside] of page.replace(COMMENTS, "").replace(NOT_SEARCHED, "").matchAll(TAG)) {
    const tag = element!.toLowerCase()
    const attributes = attributesOf(inside!)
    const attribute = tag === "input" ? "value" : "content"
    const text = attributes.get(attribute)
    const by = ["name", "id", "property"].find((key) => PREDICATE_NAME.test(attributes.get(key) ?? ""))
    if (text === undefined || by === undefined) continue
    const name = attributes.get(by)!
    const selector = `//${tag}[@${by}='${name}']/@${attribute}`
    // Движок берёт первый такой элемент: до следующих этим путём не дойти.
    if (taken.has(selector)) continue
    taken.add(selector)
    visit({ name, selector, from: { kind: "xpath", selector }, text, transform: [] })
  }
}

/** Есть ли в странице элемент, который назвало правило: `//input[@type="hidden"][@name="csrf"]/@value`. */
export function hasElement(page: string, selector: string): boolean {
  const [, wanted, predicates, attribute] = /^\/\/(\w+)(.*)\/@([\w-]+)$/u.exec(selector) ?? []
  if (wanted === undefined) return false
  const pairs = [...predicates!.matchAll(/\[@([\w-]+)=(["'])(.*?)\2\]/gu)].map(
    ([, name, , value]) => [name!.toLowerCase(), value!] as const,
  )
  return [...page.replace(COMMENTS, "").replace(NOT_SEARCHED, "").matchAll(TAG)].some(([, element, inside]) => {
    const attributes = attributesOf(inside!)
    return (
      element!.toLowerCase() === wanted &&
      attributes.has(attribute!) &&
      pairs.every(([name, value]) => attributes.get(name) === value)
    )
  })
}

const quoted = (text: string) => text.replace(/[\\^$.|?*+()[\]{}]/gu, "\\$&")
const byPattern = (pattern: string, context: string): Extract => ({
  kind: "other",
  capability: "extract_regex",
  detail: { pattern, group: 1, context },
})

/** Поиск по странице дорог: только для значений, которые запросы и правда шлют. */
function eachScript(page: string, isSent: (text: string) => boolean, visit: (value: AnswerValue) => void): void {
  const taken = new Set<string>()
  for (const [, script] of page.matchAll(SCRIPTS))
    for (const [, name, , text] of script!.matchAll(SCRIPT_VALUE)) {
      const pattern = `(?:^|[^\\w$-])["']?${quoted(name!)}["']?\\s*[:=]\\s*["']([^"']+)["']`
      if (taken.has(name!) || !isSent(text!) || new RegExp(pattern, "u").exec(page)?.[1] !== text) continue
      taken.add(name!)
      visit({
        name: name!,
        selector: `script ${name}`,
        from: byPattern(pattern, "$response.body"),
        text: text!,
        transform: [],
      })
    }
}

function eachLocation(value: string, visit: (value: AnswerValue) => void): void {
  const url = URL.parse(value, "http://relative.invalid")
  if (url === null) return
  const context = "$response.header.Location"
  for (const name of new Set(url.searchParams.keys()))
    visit({
      name,
      selector: `Location ?${name}`,
      from: { kind: "header", name: "Location" },
      text: url.searchParams.get(name)!,
      transform: [{ url: { param: name } }],
    })
  for (const [name, text] of new URLSearchParams(url.hash.slice(1)))
    if (text !== "")
      visit({
        name,
        selector: `Location #${name}`,
        from: byPattern(`[#&]${quoted(encodeURIComponent(name))}=([^&]+)`, context),
        text,
        transform: ["url_decode"],
      })
  url.pathname.split("/").forEach((segment, index, all) => {
    // Слово («callback») — адрес страницы, а не значение сеанса.
    if (index === 0 || !/\d/u.test(segment)) return
    visit({
      name: all[index - 1] === "" ? "location" : `${all[index - 1]}_id`,
      selector: `Location path segment ${index}`,
      from: byPattern(`^(?:https?://[^/?#]+)?(?:/[^/?#]*){${index - 1}}/([^/?#]+)`, context),
      text: segment,
      transform: [],
    })
  })
}

/** Все значения ответа, похожие на переданные `isSent`; кука идёт последней: её и так несёт банка куки. */
export function eachValue(
  answer: Answer,
  isSent: (text: string) => boolean,
  visit: (value: AnswerValue) => void,
): void {
  const json = jsonOf(answer)
  if (json !== undefined) eachLeaf(json, visit)
  for (const { name, value } of answer.headers) {
    if (/^location$/iu.test(name)) eachLocation(value, visit)
    if (PLAIN_HEADER.test(name)) continue
    const from = { kind: "header", name } as const
    visit({ name, selector: `header ${name.toLowerCase()}`, from, text: value, transform: [] })
  }
  if (json === undefined && answer.body !== undefined && isPage(answer)) {
    eachTag(answer.body, visit)
    eachScript(answer.body, isSent, visit)
  }
  for (const { name, value } of answer.headers)
    if (/^set-cookie$/iu.test(name))
      for (const line of value.split("\n")) {
        const [, cookie, text] = /^\s*([^=;\s]+)=([^;]*)/u.exec(line) ?? []
        if (cookie === undefined || !/^[\w.-]+$/u.test(cookie)) continue
        const from = { kind: "other", capability: "extract_cookie", detail: { name: cookie } } as const
        visit({ name: cookie, selector: `cookie ${cookie}`, from, text: text!, transform: [] })
      }
}

/** Значение и те его виды, в которых оно встречается в запросе; каждый — цепочкой преобразований выхода. */
export function formsOf(value: AnswerValue): readonly Readonly<{ text: string; transform: readonly Transform[] }>[] {
  const { text, transform, from } = value
  const more = (next: string | undefined, step: Transform) =>
    next === undefined || next === text ? [] : [{ text: next, transform: [...transform, step] }]
  return [
    { text, transform },
    ...more(unescapeUrl(text), "url_decode"),
    // Атрибуты элемента движок раскодирует сам.
    ...(from.kind === "xpath" || !text.includes("&") ? [] : more(unescapeHtml(text), "html_unescape")),
    ...more(unescapeBase64(text), "base64_decode"),
  ]
}

/** Место запроса без схемы (`Bearer `): что искать и что оставить перед ссылкой. */
export function placeForms(
  text: string,
  isHeader: boolean,
): readonly Readonly<{ text: string; prefix: Value; transform: readonly Transform[] }>[] {
  const scheme = isHeader ? /^(?:Bearer|Token|JWT|ApiKey)\s+/iu.exec(text)?.[0] : undefined
  const own = scheme === undefined ? text : text.slice(scheme.length)
  const prefix = literal(scheme ?? "")
  const plain = unescapeUrl(own)
  const decoded = unescapeBase64(own)
  return [
    { text: own, prefix, transform: [] },
    ...(plain !== undefined && encodeURIComponent(plain) === own
      ? [{ text: plain, prefix, transform: ["url_encode"] }]
      : []),
    ...(decoded === undefined ? [] : [{ text: decoded, prefix, transform: ["base64_encode"] }]),
  ]
}

/** Значение указателя в разобранном теле. */
export const atPointer = (root: unknown, pointer: string): unknown =>
  get(
    root,
    ...pointer
      .split("/")
      .slice(1)
      .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~")),
  )
