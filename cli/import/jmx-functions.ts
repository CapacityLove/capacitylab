/** `${имя}` и `${__функция(…)}` JMeter → части значения. Скриптовые функции не исполняются. */
import { importLimits, numberOf } from "./limits.js"
import { joined, literal, literalText, type Generator, type Value } from "./model.js"

const SCRIPTS = /^__(?:groovy|jexl\d?|BeanShell|javaScript|jexl)$/iu

export type JmxNames = Readonly<{
  /** Свойство `-J`, из файла или undefined. */
  property: (name: string) => string | undefined
  environment: (name: string) => string | undefined
  /** Имя переменной с учётом группы потоков. */
  variable: (name: string) => string
  /** Имя непереносимой переменной, которая стоит вместо скрипта. */
  script: (source: string) => string
}>

/** Куски текста: буквальные и содержимое `${…}` со скобками внутри. */
export function pieces(text: string): readonly Readonly<{ text: string; code: boolean }>[] {
  const out: { text: string; code: boolean }[] = []
  let plain = ""
  for (let at = 0; at < text.length; at++) {
    if (text[at] === "\\" && (text[at + 1] === "$" || text[at + 1] === "\\")) {
      plain += text[++at]!
      continue
    }
    if (text[at] !== "$" || text[at + 1] !== "{") {
      plain += text[at]!
      continue
    }
    const end = closing(text, at + 2)
    if (end === undefined) {
      plain += text[at]!
      continue
    }
    if (plain !== "") out.push({ text: plain, code: false })
    plain = ""
    out.push({ text: text.slice(at + 2, end), code: true })
    at = end
  }
  if (plain !== "") out.push({ text: plain, code: false })
  return out
}

/** Место `}` этого `${`. */
function closing(text: string, from: number): number | undefined {
  let depth = 1
  for (let at = from; at < text.length; at++) {
    if (text[at] === "\\") at++
    else if (text[at] === "{") depth++
    else if (text[at] === "}" && --depth === 0) return at
  }
  return undefined
}

/** Аргументы вызова: запятые вне `${…}`, скобок и кавычек. */
export function argumentsOf(text: string): readonly string[] {
  const out: string[] = []
  let current = ""
  let depth = 0
  for (let at = 0; at < text.length; at++) {
    const letter = text[at]!
    if (letter === "\\" && at + 1 < text.length) {
      // `\,` внутри функции — обычная запятая.
      current += text[at + 1] === "," ? "," : `\\${text[at + 1]!}`
      at++
      continue
    }
    if (letter === "{" || letter === "(") depth++
    if (letter === "}" || letter === ")") depth--
    if (letter === "," && depth === 0) {
      out.push(current)
      current = ""
    } else current += letter
  }
  return [...out, current]
}

export function jmxValue(text: string, names: JmxNames, depth = 0): Value {
  if (!text.includes("${") || depth > importLimits.variableDepth) return literal(text)
  return joined(
    pieces(text).flatMap((piece): Value => {
      if (!piece.code) return literal(piece.text)
      const call = /^(__\w+)\s*(?:\(([\s\S]*)\))?$/u.exec(piece.text)
      if (call === null) return [{ _tag: "Variable", name: names.variable(piece.text.trim()) }]
      return called(call[1]!, call[2] === undefined ? [] : argumentsOf(call[2]), piece.text, names, depth + 1)
    }),
  )
}

function called(name: string, args: readonly string[], source: string, names: JmxNames, depth: number): Value {
  const make = (generator: Generator): Value => [{ _tag: "Generated", generator }]
  const value = (index: number) => jmxValue((args[index] ?? "").trim(), names, depth)
  const text = (index: number) => literalText(value(index))
  const unknown: Value = [{ _tag: "Unknown", source: `\${${source}}` }]
  switch (name) {
    case "__UUID":
      return make({ kind: "uuid" })
    case "__threadNum":
      return make({ kind: "user" })
    case "__counter":
      return make({ kind: "counter", start: 1, step: 1, ...(/^true$/iu.test(text(0) ?? "") ? { scope: "user" } : {}) })
    case "__Random": {
      const [min, max] = [numberOf(text(0)), numberOf(text(1))]
      return min === undefined || max === undefined || min < 0 || max < min
        ? unknown
        : make({ kind: "random", min, max })
    }
    case "__RandomString": {
      const [length, alphabet] = [numberOf(text(0)), text(1)]
      return length === undefined ? unknown : make({ kind: "random-string", length, alphabet: alphabet || "unicode" })
    }
    case "__time":
    case "__timeShift": {
      if (name === "__timeShift" && (args[1] ?? "").trim() !== "") return unknown
      const shift = name === "__timeShift" ? (args[2] ?? "").trim() : ""
      const days =
        shift === "" ? 0 : Number(/^(-?)P(-?\d+)D$/iu.exec(shift)?.slice(1).join("").replace("--", "") ?? NaN)
      if (Number.isNaN(days)) return unknown
      const moved = days === 0 ? {} : { days }
      const format = (args[0] ?? "").trim()
      if (format === "" || format === "/1") return make({ kind: "date", format: "unix_ms", ...moved })
      if (format === "/1000") return make({ kind: "date", format: "unix", ...moved })
      if (format === "yyyy-MM-dd") return make({ kind: "date", format: "date", ...moved })
      return /^yyyy-MM-dd'T'HH:mm:ss/u.test(format) ? make({ kind: "date", format: "datetime", ...moved }) : unknown
    }
    case "__P":
    case "__property": {
      const key = text(0) ?? ""
      const known = names.property(key)
      const fallback = name === "__P" ? 1 : 2
      if (known !== undefined) return literal(known)
      if (args.length > fallback) return value(fallback)
      return [{ _tag: "Variable", name: key }]
    }
    case "__env": {
      const key = text(0) ?? ""
      const known = names.environment(key)
      return known !== undefined ? literal(known) : args.length > 2 ? value(2) : [{ _tag: "Variable", name: key }]
    }
    case "__V":
      return literalText(value(0)) === undefined ? unknown : [{ _tag: "Variable", name: names.variable(text(0)!) }]
    case "__eval":
    case "__unescape":
      return value(0)
    case "__urlencode": {
      const known = text(0)
      return known === undefined ? value(0) : literal(encodeURIComponent(known))
    }
    default:
      return SCRIPTS.test(name) ? [{ _tag: "Variable", name: names.script(`\${${source}}`) }] : unknown
  }
}

/** Файл `.properties`: `имя=значение`, строки `#` и `!` — замечания. */
export function propertiesOf(text: string): Readonly<Record<string, string>> {
  return Object.fromEntries(
    text
      .replace(/^\uFEFF/u, "")
      .replace(/\\\r?\n\s*/gu, "")
      .split(/\r?\n/u)
      .flatMap((line) => {
        const match = /^\s*(?![#!])([^=:\s]+)\s*[=:\s]\s*(.*)$/u.exec(line)
        return match === null ? [] : [[match[1]!, match[2]!.replace(/\\(.)/gu, "$1")] as const]
      }),
  )
}
