/** Адрес и тело чужого запроса: общие правила всех форматов. Вставки остаются частями, а не текстом. */
import { importLimits } from "./limits.js"
import {
  joined,
  jsonTemplate,
  literal,
  literalText,
  templateOf,
  type Body,
  type NamedValue,
  type Part,
  type PlanFile,
  type Value,
} from "./model.js"
import { cleanName } from "./names.js"
import { templatePath } from "./path-template.js"

/** Вставка внутри текста: область частного использования Unicode, в данных её не бывает. */
const MARK = /\uE000(\d+)\uE001/gu
/** Значение одной строкой, где вставки — метки; `restore` возвращает части. */
export function marked(value: Value): Readonly<{ text: string; restore: (text: string) => Value }> {
  const parts: Part[] = []
  const text = value
    .map((part) => (part._tag === "Literal" ? part.text : `\uE000${parts.push(part) - 1}\uE001`))
    .join("")
  return {
    text,
    restore: (piece) =>
      templateOf(piece, MARK, (match) => [parts[Number(match[1])] ?? { _tag: "Literal", text: match[0] }]),
  }
}

const decodeText = (text: string): string => {
  try {
    return decodeURIComponent(text.replaceAll("+", " "))
  } catch {
    return text
  }
}
/** Буквальные куски раскодированы, вставки на местах. */
export const decodedValue = (value: Value): Value =>
  joined(value.map((part) => (part._tag === "Literal" ? { ...part, text: decodeText(part.text) } : part)))
export const encodedValue = (value: Value): Value =>
  value.map((part) =>
    part._tag === "Literal" ? { ...part, text: encodeURIComponent(part.text.toWellFormed()) } : part,
  )

/** `a=1&b=x%20y` → пары; имя со вставкой пары не образует и уходит в `unnamed`. */
export function pairsOf(value: Value): Readonly<{ pairs: readonly NamedValue[]; unnamed: number }> {
  const { text, restore } = marked(value)
  const pairs: NamedValue[] = []
  let unnamed = 0
  for (const piece of text.split("&")) {
    if (piece === "") continue
    const at = piece.indexOf("=")
    const name = literalText(decodedValue(restore(at === -1 ? piece : piece.slice(0, at))))
    if (name === undefined) unnamed++
    else pairs.push({ name, value: at === -1 ? [] : decodedValue(restore(piece.slice(at + 1))) })
  }
  return { pairs, unnamed }
}

export type Address = Readonly<{
  /** `https://host:port`; пусто — адреса в исходнике нет, его даст `--target`. */
  server: string
  path: Value
  query: readonly NamedValue[]
  /** `user:password@` перед хостом. */
  userinfo?: string
  /** Имя переменной, из-за которой адрес неизвестен. */
  unresolved?: string
  unnamedQuery: number
}>

const AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*[/?#]/iu

/** Разбирает адрес со вставками; переменные до пути подставляет `lookup`, `base` — адрес относительного пути. */
export function addressOf(
  value: Value,
  lookup: (name: string) => Value | undefined,
  base?: string,
): Address | undefined {
  const queue: { part: Part; depth: number }[] = value.map((part) => ({ part, depth: 0 }))
  const head: Part[] = []
  let unresolved: string | undefined
  const headText = () => head.map((part) => (part._tag === "Literal" ? part.text : "\uE002")).join("")
  // Переменные раскрываются, пока не закончился хост.
  while (queue.length > 0) {
    const { part, depth } = queue.shift()!
    if (part._tag === "Literal" || AUTHORITY.test(headText()) || /^[/?]/u.test(headText())) {
      head.push(part)
      continue
    }
    const inner = part._tag === "Variable" && depth < importLimits.variableDepth ? lookup(part.name) : undefined
    if (inner === undefined) {
      // Вставка в пути относительного адреса — обычное значение.
      const relative = headText() !== "" && !/^[a-z][a-z0-9+.-]*:/iu.test(headText()) && !/^\uE002/u.test(headText())
      if (!relative) unresolved ??= part._tag === "Variable" ? part.name : "address"
      head.push(part)
    } else queue.unshift(...inner.map((item) => ({ part: item, depth: depth + 1 })))
  }
  const { text, restore } = marked(joined(head))
  let rest = text.trim()
  let server = ""
  let userinfo: string | undefined
  if (unresolved === undefined) {
    const absolute = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/iu.exec(rest)
    if (absolute !== null) {
      let url: URL
      try {
        url = new URL(absolute[0])
      } catch {
        return undefined
      }
      if (url.host === "") return undefined
      server = `${url.protocol}//${url.host}`
      if (absolute[2]!.includes("@")) userinfo = absolute[2]!.slice(0, absolute[2]!.lastIndexOf("@"))
      rest = rest.slice(absolute[0].length)
    } else if (base !== undefined) server = base
  } else {
    // Всё до пути — неизвестный адрес: `{{baseUrl}}/orders`, `https://{{host}}/orders`.
    rest = rest.replace(/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/?#]*/iu, "")
  }
  rest = rest.split("#")[0]!
  const question = rest.indexOf("?")
  const path = question === -1 ? rest : rest.slice(0, question)
  const { pairs, unnamed } = pairsOf(question === -1 ? [] : restore(rest.slice(question + 1)))
  return {
    server,
    path: restore(path.startsWith("/") ? path : `/${path}`),
    query: pairs,
    unnamedQuery: unnamed,
    ...(userinfo === undefined ? {} : { userinfo }),
    ...(unresolved === undefined ? {} : { unresolved }),
  }
}

/** Имя запроса по методу и шаблону пути: `GET /orders/{id}/items` и `get_orders_id_items`. */
export function requestNames(method: string, path: Value): Readonly<{ name: string; stepId: string }> {
  const text = path.map((part) => (part._tag === "Literal" ? part.text : "{id}")).join("")
  let plain = text
  try {
    plain = decodeURIComponent(text)
  } catch {
    // Неверная кодировка остаётся как есть.
  }
  const template = templatePath(plain)
  const verb = method.toLowerCase()
  return {
    name: `${method.toUpperCase()} ${template}`,
    stepId: cleanName(template === "/" ? `${verb}_root` : `${verb}_${template}`, verb),
  }
}

// ---- Тело ----

export const FORM = "application/x-www-form-urlencoded"
const JSON_TYPE = /^application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/iu

/** Тело по виду содержимого: JSON — структурой, форма — полями, остальное — текстом. */
export function bodyOf(value: Value, contentType: string): Body | undefined {
  if (value.length === 0) return undefined
  const type = contentType.trim()
  const essence = type.split(";")[0]!.trim().toLowerCase()
  if (JSON_TYPE.test(type)) {
    const { text, restore } = marked(value)
    const tree = jsonTemplate(text, MARK, (match) => restore(match[0]))
    return tree === undefined
      ? { kind: "opaque", contentType: type, bytes: Buffer.byteLength(text), capability: "body_invalid_json" }
      : { kind: "json", contentType: type, value: tree }
  }
  if (essence === FORM) {
    const { pairs, unnamed } = pairsOf(value)
    const { text } = marked(value)
    const regular = unnamed === 0 && text.split("&").every((piece) => piece.indexOf("=") > 0)
    // Не пары, а что-то своё (XML, одно слово): уходит как есть, для этого у типа обязан быть параметр.
    return regular
      ? { kind: "form", fields: pairs }
      : { kind: "text", contentType: essence === type.toLowerCase() ? `${FORM}; charset=utf-8` : type, value }
  }
  return { kind: "text", contentType: type === "" ? "text/plain" : type, value }
}

/** Байты файла как текст; не UTF-8 — undefined. */
export function utf8Of(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

const TYPES: Readonly<Record<string, string>> = {
  gif: "image/gif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
  txt: "text/plain",
  csv: "text/csv",
  htm: "text/html",
  html: "text/html",
  pdf: "application/pdf",
  xml: "application/xml",
  json: "application/json",
}
/** Тип файла по расширению, когда исходник его не назвал. */
export const typeOfFile = (name: string): string =>
  TYPES[/\.([A-Za-z0-9]+)$/u.exec(name)?.[1]?.toLowerCase() ?? ""] ?? "application/octet-stream"

const FILENAME_MAX_BYTES = 255
/** Двоичные файлы плана: одинаковые байты под одним именем хранятся один раз. */
export class PlanFiles {
  readonly files: Record<string, PlanFile> = {}

  /** Схема protobuf по пути, под которым её зовёт `import`; возвращает имя для `schema`. */
  addSchema(path: string, bytes: Uint8Array, imported: boolean): string {
    const place = path.endsWith(".proto") ? `data/proto/${path}` : `data/${path.split("/").at(-1)!}`
    const known = Object.entries(this.files).find(([, { schema }]) => schema?.path === place)
    const base = cleanName(
      path
        .split("/")
        .at(-1)!
        .replace(/\.[A-Za-z0-9]+$/u, ""),
      "schema",
      50,
    )
    let name = known?.[0] ?? base
    for (let index = 2; known === undefined && this.files[name] !== undefined; index++) name = `${base}_${index}`
    this.files[name] = {
      filename: path,
      contentType: "application/octet-stream",
      bytes,
      schema: { path: place, imported: imported && known?.[1].schema?.imported !== false },
    }
    return name
  }

  add(filename: string, contentType: string, bytes: Uint8Array): string {
    const base =
      (filename.split(/[/\\]/u).at(-1) ?? "").replace(/["\p{Cc}\p{Surrogate}]/gu, "_").replace(/^\.{0,2}$/u, "file") ||
      "file"
    const name = [...base].reduce(
      (text, letter) => (Buffer.byteLength(text + letter) > FILENAME_MAX_BYTES ? text : text + letter),
      "",
    )
    const type = contentType.split(";")[0]!.trim()
    for (let index = 1; ; index++) {
      const key = `${cleanName(name.replace(/\.[A-Za-z0-9]+$/u, ""), "file", 50)}${index === 1 ? "" : `_${index}`}`
      const known = this.files[key]
      if (
        known !== undefined &&
        !(known.filename === name && known.contentType === type && Buffer.compare(known.bytes, bytes) === 0)
      )
        continue
      this.files[key] = {
        filename: name,
        contentType: /^[\w.+-]+\/[\w.+-]+$/u.test(type) ? type : "application/octet-stream",
        bytes,
      }
      return key
    }
  }
}

/** Значение одного заголовка по имени без учёта регистра. */
export const headerOf = (headers: readonly NamedValue[], name: string): Value | undefined =>
  headers.find((header) => header.name.toLowerCase() === name)?.value

/** `a=1; b=2` заголовка Cookie. */
export function cookiesOf(value: Value): readonly NamedValue[] {
  const { text, restore } = marked(value)
  return text.split(";").flatMap((piece) => {
    const at = piece.indexOf("=")
    const name = piece.slice(0, at).trim()
    return at <= 0 || name === "" ? [] : [{ name, value: restore(piece.slice(at + 1).trim()) }]
  })
}

/** Basic: пара целиком — секрет, потому что закодировать её при прогоне пока нельзя. */
export function basicAuthorization(user: Value, password: Value): Value {
  const [name, pass] = [literalText(user), literalText(password)]
  return name === undefined || pass === undefined
    ? [
        { _tag: "Literal", text: "Basic " },
        { _tag: "Variable", name: "basic_credentials_secret" },
      ]
    : literal(`Basic ${Buffer.from(`${name}:${pass}`).toString("base64")}`)
}
