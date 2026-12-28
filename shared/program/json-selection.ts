import { test as validJsonPath } from "@swaggerexpert/jsonpath"
import { Predicate } from "effect"
import { cssSelectorIssues } from "./css-selector"
import { jmesPathIssues } from "./jmespath"
import { xpathExpressionIssues } from "./xpath-expression"
import { insertionsOf } from "./functions"
import { jsonPointerValue, pointerToken } from "./ids"
import { query, type QueryRunner } from "padvinder"

/**
 * Arazzo 1.1 selectors: JSONPath and JSON Pointer over JSON, and a narrow XPath subset over the
 * raw HTML of a response body; no executable expressions or caller functions.
 */
export type JsonSelectionType =
  | "jsonpath"
  | "jsonpointer"
  | "xpath"
  | "regex"
  | "jmespath"
  /** Текст между двумя метками, без выражений; `selector` — `{left, right}`. */
  | "between"
  | "css"
  | Readonly<{ type: "jsonpath"; version: "rfc9535" }>
  | Readonly<{ type: "jsonpointer"; version: "rfc6901" }>
  | Readonly<{ type: "xpath"; version: "xpath-31" | "xpath-30" | "xpath-20" | "xpath-10" }>
/** Which of the found values a selector takes. */
type SelectorMatch = "first" | "last" | "random" | "all" | "count" | number | Readonly<{ sample: number; min?: number }>
export type BetweenMarks = Readonly<{ left: string; right: string }>
export type JsonSelector = Readonly<{
  readonly context: string
  readonly selector: string | BetweenMarks
  readonly type: JsonSelectionType
  /** `type: regex` only: the group whose text is the value, by number or name, and the flags i, s, m. */
  readonly group?: number | string
  readonly flags?: string
  /** `type: regex` only: every group as an object, or a text such as `$1-$name`, in place of one `group`. */
  readonly groups?: "object"
  readonly template?: string
  /** `type: css`: text (when omitted), html, value or attribute:<name>; `type: xpath`: text, xml or attribute:<name>. */
  readonly take?: string
  /** `type: xpath` only: the prefixes of the selector, and how the body is read (by its Content-Type when omitted). */
  readonly namespaces?: Readonly<Record<string, string>>
  readonly parse?: "html" | "xml"
  readonly match?: SelectorMatch
}>
/** What an output does with the found value, left to right; the engine has the same closed set (transform.blood). */
export const PLAIN_TRANSFORMS = [
  "trim",
  "lower",
  "upper",
  "number",
  "integer",
  "boolean",
  "string",
  "parse_json",
  "url_encode",
  "url_decode",
  "base64_encode",
  "base64_decode",
  "html_unescape",
  "first_nonempty",
] as const
export const FORM_PARTS = ["fields", "action", "method", "enctype"] as const
export const FORM_CHOICES = ["first", "random"] as const
export const URL_PARTS = ["absolute", "path", "query", "hash"] as const
type Transform =
  | (typeof PLAIN_TRANSFORMS)[number]
  | Readonly<{ slice: readonly [number] | readonly [number, number] }>
  | Readonly<{ join: string }>
  | Readonly<{ replace: readonly [pattern: string, replacement: string] }>
  | Readonly<{ url: (typeof URL_PARTS)[number] | Readonly<{ param: string }> }>
/**
 * A step output as an object: a selector, or a plain reference (`type: value`, no `selector`), with what happens when
 * the response has no value: `default` replaces it, `required: false` leaves the output absent.
 */
export type OutputSelector = Readonly<{
  readonly context: string
  readonly selector?: string | BetweenMarks
  readonly type: JsonSelectionType | "value" | "form" | "links"
  readonly group?: number | string
  readonly flags?: string
  readonly groups?: "object"
  readonly template?: string
  readonly take?: string
  readonly namespaces?: Readonly<Record<string, string>>
  readonly parse?: "html" | "xml"
  /** `type: form` only: which part of the form (its fields when omitted), the pressed button and what to pick. */
  readonly part?: (typeof FORM_PARTS)[number] | "whole"
  readonly submit?: string
  readonly choose?: (typeof FORM_CHOICES)[number]
  readonly match?: SelectorMatch
  readonly transform?: readonly Transform[]
  readonly operation?: string
  readonly default?: unknown
  readonly required?: boolean
}>
const jsonSelectionBounds = {
  queryCharacters: 8192,
  queryDepth: 64,
  nodes: 65_536,
  depth: 64,
  results: 4096,
  cacheEntries: 128,
} as const
const regexBounds = { characters: 1024, group: 99 } as const
const OUTPUT_DEFAULT_BYTES = 4096
const SAMPLE_MAX = 100
const TRANSFORMS_MAX = 10
// Admission converts this synchronous fault to diagnostic data; it never enters an Effect failure channel.
class JsonSelectionError extends Error {
  constructor() {
    super("json_selection_failed")
  }
}
function selectionFailure(): never {
  // type-shape: extraction failures are signalled by exception, never a data value.
  throw new JsonSelectionError()
}
const cache = new Map<string, QueryRunner>()

/** A declared native object is checked strictly, never silently treated as a literal. */
export function isJsonSelector(value: unknown): value is JsonSelector {
  return Predicate.isObject(value) && "context" in value && "selector" in value && "type" in value
}
/** The expression an output reads, however it is written. */
export const outputContext = (output: string | OutputSelector): string =>
  typeof output === "string" ? output : output.context
/** An output that may be missing without failing the step. */
export const isOptionalOutput = (output: string | OutputSelector): boolean =>
  typeof output !== "string" && ("default" in output || output.required === false)
export function selectionKind(
  type: JsonSelectionType,
): "jsonpath" | "jsonpointer" | "jmespath" | "xpath" | "regex" | "between" | "css" {
  return typeof type === "string" ? type : type.type
}
function jsonPointerIssues(pointer: string): readonly string[] {
  return (pointer === "" || pointer.startsWith("/")) && !/~(?:[^01]|$)/u.test(pointer)
    ? []
    : ["A JSON Pointer is empty or starts with / and uses ~0/~1 escapes"]
}
function boundedQuery(text: string): void {
  if (text.length === 0 || text.length > jsonSelectionBounds.queryCharacters) return selectionFailure()
  let depth = 0
  let quote = ""
  for (let i = 0; i < text.length; i++) {
    const character = text[i]
    if (quote !== "") {
      if (character === "\\") i++
      else if (character === quote) quote = ""
    } else if (character === '"' || character === "'") quote = character
    else if (character === "[" || character === "(") {
      if (++depth > jsonSelectionBounds.queryDepth) return selectionFailure()
    } else if (character === "]" || character === ")") depth--
  }
}
function compiled(text: string): QueryRunner {
  boundedQuery(text)
  const existing = cache.get(text)
  if (existing !== undefined) return existing
  try {
    // The evaluator deliberately accepts extra syntax. Enforce RFC grammar/type rules first.
    if (!validJsonPath(text)) return selectionFailure()
    const runner = query(
      text,
      {},
      {
        maxNodes: jsonSelectionBounds.nodes,
        maxDepth: jsonSelectionBounds.depth,
        maxResults: jsonSelectionBounds.results,
      },
    )
    if (cache.size >= jsonSelectionBounds.cacheEntries) cache.clear()
    cache.set(text, runner)
    return runner
  } catch {
    return selectionFailure()
  }
}
/** Diagnostics contain no values, context, query text or delegated exception message. */
export function jsonPathIssues(text: string): readonly string[] {
  try {
    compiled(text)
    return []
  } catch {
    return ["Invalid or over-budget RFC 9535 JSONPath"]
  }
}
const literalsOf = (text: string, insertions: ReturnType<typeof insertionsOf>): string =>
  insertions.reduceRight((rest, { index, length }) => rest.slice(0, index) + rest.slice(index + length), text)
/** Dynamic native conditions are syntax-checked after substitution, not with guessed values. */
export function jsonPathConditionIssues(text: string): readonly string[] {
  if (text.length === 0 || text.length > jsonSelectionBounds.queryCharacters)
    return ["Invalid or over-budget JSONPath condition"]
  const references = insertionsOf(text)
  if (references.length === 0) return jsonPathIssues(text)
  if (references.length > 64 || literalsOf(text, references).includes("{$"))
    return ["Malformed or over-budget JSONPath interpolation"]
  return []
}
/**
 * An XPath selector reads raw HTML: the text of the response body, or any other string. CapacityLab evaluates one
 * narrow subset of XPath, enough to take a CSRF token from a form or a `<meta>` tag:
 * `//<tag>[@<attr>='<value>']…/@<attr>` with 1-4 attribute equality predicates.
 */
const XPATH_VERSIONS: readonly string[] = ["xpath-31", "xpath-30", "xpath-20", "xpath-10"]
const xpathBounds = { characters: 512, predicates: 4, cacheEntries: 128 } as const
const XPATH_NAME = "[A-Za-z][A-Za-z0-9_-]{0,63}"
const XPATH_LITERAL = `(?:'[^']{0,256}'|"[^"]{0,256}")`
const XPATH_QUERY = new RegExp(
  `^//(${XPATH_NAME})((?:\\[@${XPATH_NAME}=${XPATH_LITERAL}\\]){1,${xpathBounds.predicates}})/@(${XPATH_NAME})$`,
  "u",
)
const XPATH_PREDICATE = new RegExp(`\\[@(${XPATH_NAME})=(?:'([^']*)'|"([^"]*)")\\]`, "gu")
const XPATH_FORM = "//<tag>[@<attr>='<value>']/@<attr>, for example //input[@name='csrfmiddlewaretoken']/@value"
type XPathQuery = Readonly<{
  tag: string
  predicates: ReadonlyArray<readonly [name: string, value: string]>
  attribute: string
}>
function parseXPath(selector: string): XPathQuery | undefined {
  if (selector.length === 0 || selector.length > xpathBounds.characters) return undefined
  const match = XPATH_QUERY.exec(selector)
  if (match === null) return undefined
  const predicates = Array.from(
    match[2]!.matchAll(XPATH_PREDICATE),
    (predicate) => [predicate[1]!.toLowerCase(), predicate[2] ?? predicate[3] ?? ""] as const,
  )
  return { tag: match[1]!.toLowerCase(), predicates, attribute: match[3]!.toLowerCase() }
}
/** Diagnostics name the accepted form, never the selector text. */
export function xpathSelectorIssues(selector: string): readonly string[] {
  return parseXPath(selector) === undefined
    ? [
        `An XPath selector takes one attribute: ${XPATH_FORM} (1-${xpathBounds.predicates} [@attr='value'] predicates, no spaces, at most ${xpathBounds.characters} characters)`,
      ]
    : []
}
const xpathCache = new Map<string, XPathQuery>()
function compiledXPath(selector: string): XPathQuery {
  const existing = xpathCache.get(selector)
  if (existing !== undefined) return existing
  const query = parseXPath(selector)
  if (query === undefined) return selectionFailure()
  if (xpathCache.size >= xpathBounds.cacheEntries) xpathCache.clear()
  xpathCache.set(selector, query)
  return query
}
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}
function decodeEntities(text: string): string {
  if (!text.includes("&")) return text
  return text.replace(
    /&(?:#([0-9]{1,7})|#[xX]([0-9A-Fa-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));?/gu,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return NAMED_ENTITIES[name] ?? whole
      const code = decimal !== undefined ? Number(decimal) : Number.parseInt(hex ?? "", 16)
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "�"
    },
  )
}
/**
 * Elements whose content is text, not markup, for a browser with scripting on: a tag inside them
 * is not an element. After `<plaintext>` the whole rest of the page is text.
 */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "noscript",
  "iframe",
  "xmp",
  "noembed",
  "noframes",
])
const isTagSpace = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f"
const isAsciiLetter = (c: string | undefined): boolean =>
  c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z"))
/** Index of the `</tag` that closes a raw-text element (ASCII case-insensitive), or -1. */
function rawTextEnd(html: string, tag: string, from: number): number {
  for (let at = html.indexOf("</", from); at >= 0; at = html.indexOf("</", at + 2)) {
    if (html.slice(at + 2, at + 2 + tag.length).toLowerCase() !== tag) continue
    const after = html[at + 2 + tag.length]
    if (after === undefined || after === ">" || after === "/" || isTagSpace(after)) return at
  }
  return -1
}
/**
 * The XPath subset on raw HTML in one linear pass: comments, doctype, processing instructions,
 * end tags and the text of raw-text elements are skipped; each start tag's attributes are read
 * as HTML reads them (quoted or not, names in lower case, the first of repeated names wins,
 * entities decoded). The value is the attribute of the first matching element that has it.
 */
function htmlAttribute(html: string, query: XPathQuery): string | undefined {
  const n = html.length
  let i = 0
  while (i < n) {
    const open = html.indexOf("<", i)
    if (open < 0) return undefined
    if (html.startsWith("<!--", open)) {
      // `<!-->` and `<!--->` end at once, as HTML reads them.
      if (html.startsWith(">", open + 4)) i = open + 5
      else if (html.startsWith("->", open + 4)) i = open + 6
      else {
        const end = html.indexOf("-->", open + 4)
        if (end < 0) return undefined
        i = end + 3
      }
      continue
    }
    const first = html[open + 1]
    if (first === "!" || first === "?" || first === "/") {
      const end = html.indexOf(">", open + 2)
      if (end < 0) return undefined
      i = end + 1
      continue
    }
    if (!isAsciiLetter(first)) {
      i = open + 1
      continue
    }
    let j = open + 1
    while (j < n && !isTagSpace(html[j]) && html[j] !== "/" && html[j] !== ">") j++
    const tag = html.slice(open + 1, j).toLowerCase()
    const attributes = new Map<string, string>()
    let closed = false
    while (j < n) {
      while (j < n && (isTagSpace(html[j]) || html[j] === "/")) j++
      if (j >= n) break
      if (html[j] === ">") {
        j++
        closed = true
        break
      }
      const nameStart = j
      j++ // A name is at least one character, even `=`.
      while (j < n && !isTagSpace(html[j]) && html[j] !== "/" && html[j] !== ">" && html[j] !== "=") j++
      const name = html.slice(nameStart, j).toLowerCase()
      while (j < n && isTagSpace(html[j])) j++
      let value = ""
      if (html[j] === "=") {
        j++
        while (j < n && isTagSpace(html[j])) j++
        const quote = html[j]
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, j + 1)
          if (end < 0) return undefined
          value = html.slice(j + 1, end)
          j = end + 1
        } else {
          const valueStart = j
          while (j < n && !isTagSpace(html[j]) && html[j] !== ">") j++
          value = html.slice(valueStart, j)
        }
      }
      if (!attributes.has(name)) attributes.set(name, decodeEntities(value))
    }
    if (!closed) return undefined
    if (
      tag === query.tag &&
      attributes.has(query.attribute) &&
      query.predicates.every(([name, value]) => attributes.get(name) === value)
    ) {
      const value = attributes.get(query.attribute)
      return value === "" ? undefined : value
    }
    if (tag === "plaintext") return undefined
    if (RAW_TEXT_ELEMENTS.has(tag)) {
      const end = rawTextEnd(html, tag, j)
      if (end < 0) return undefined
      i = end
      continue
    }
    i = j
  }
  return undefined
}
function supportedSelectorType(type: unknown): type is JsonSelectionType {
  if (typeof type === "string")
    return ["jsonpath", "jsonpointer", "jmespath", "xpath", "regex", "between", "css"].includes(type)
  if (!Predicate.isObject(type)) return false
  if (Object.keys(type).some((key) => !["type", "version"].includes(key))) return false
  const kind: unknown = Reflect.get(type, "type")
  const version: unknown = Reflect.get(type, "version")
  return (
    (kind === "jsonpath" && version === "rfc9535") ||
    (kind === "jsonpointer" && version === "rfc6901") ||
    (kind === "xpath" && typeof version === "string" && XPATH_VERSIONS.includes(version))
  )
}
export function jsonSelectorIssues(value: unknown): readonly string[] {
  if (!Predicate.isObject(value)) return ["Expected a JSON Selector Object"]
  const context: unknown = Reflect.get(value, "context")
  const selector: unknown = Reflect.get(value, "selector")
  const type: unknown = Reflect.get(value, "type")
  if (typeof context !== "string" || context.length > 8192 || !context.startsWith("$"))
    return ["A selector context is a bounded runtime expression"]
  const fields = [
    "context",
    "selector",
    "type",
    "match",
    ...(type === "regex"
      ? ["group", "groups", "template", "flags"]
      : type === "css"
        ? ["take"]
        : isXPathType(type)
          ? XPATH_FIELDS
          : []),
  ]
  if (Object.keys(value).some((key) => !fields.includes(key))) return ["Unknown JSON Selector Object field"]
  const match = matchIssues(Reflect.get(value, "match"))
  if (match.length > 0) return match
  if (!supportedSelectorType(type)) return ["Unsupported JSON selector type or version"]
  if (type === "between") return betweenIssues(selector)
  if (typeof selector !== "string" || selector.length > 8192) return ["A selector is a bounded string"]
  switch (selectionKind(type)) {
    case "jsonpath":
      return jsonPathIssues(selector)
    case "jsonpointer":
      return jsonPointerIssues(selector)
    case "jmespath":
      return Reflect.get(value, "match") === undefined
        ? jmesPathIssues(selector)
        : ["A JMESPath gives one value: choose it in the expression, as in items[-1], in place of match"]
    case "xpath":
      return isAttributeXPath(value) ? [] : xpathIssues(value, selector)
    case "regex":
      return regexSelectorIssues(selector, value)
    case "between":
      return betweenIssues(selector)
    case "css":
      return [...cssSelectorIssues(selector), ...takeIssues(value, "html", ["value"])]
  }
}
function betweenIssues(selector: unknown): readonly string[] {
  const marks = Predicate.isObject(selector) ? [Reflect.get(selector, "left"), Reflect.get(selector, "right")] : []
  if (!marks.every((mark) => typeof mark === "string" && mark.length <= 1024) || marks.length !== 2)
    return ["A between selector is {left, right}: two texts of at most 1024 characters"]
  return marks.some((mark) => mark !== "") ? [] : ["A between selector needs at least one of left and right"]
}
function matchIssues(match: unknown): readonly string[] {
  const whole = (value: unknown, least: number, most: number): boolean =>
    Number.isSafeInteger(value) && Number(value) >= least && Number(value) <= most
  if (typeof match === "number" && !whole(match, 0, Number.MAX_SAFE_INTEGER))
    return ["A match number is a whole number from 0"]
  if (!Predicate.isObject(match)) return []
  const sample: unknown = Reflect.get(match, "sample")
  const min: unknown = Reflect.get(match, "min")
  if (!whole(sample, 1, SAMPLE_MAX)) return [`match.sample is a whole number 1-${SAMPLE_MAX}`]
  return min === undefined || whole(min, 0, Number(sample)) ? [] : ["match.min is a whole number from 0 to sample"]
}
const takeIssues = (value: object, markup: string, more: readonly string[]): readonly string[] => {
  const take: unknown = Reflect.get(value, "take")
  const names = ["text", markup, ...more]
  return take === undefined || (typeof take === "string" && (names.includes(take) || /^attribute:./u.test(take)))
    ? []
    : [`take is ${names.join(", ")} or attribute:<name>`]
}
const XPATH_FIELDS: readonly string[] = ["namespaces", "take", "parse"]
const isXPathType = (type: unknown): boolean => supportedSelectorType(type) && selectionKind(type) === "xpath"
/** The one-attribute form, which reads the page as raw text; with a new field or another shape it is read as a tree. */
export const isAttributeXPath = (value: object): boolean =>
  XPATH_FIELDS.every((field) => Reflect.get(value, field) === undefined) &&
  parseXPath(String(Reflect.get(value, "selector"))) !== undefined
function xpathIssues(value: object, selector: string): readonly string[] {
  const namespaces: unknown = Reflect.get(value, "namespaces") ?? {}
  if (!Predicate.isObject(namespaces) || Object.values(namespaces).some((uri) => typeof uri !== "string" || uri === ""))
    return ["namespaces is an object of prefixes and their addresses"]
  const parse: unknown = Reflect.get(value, "parse")
  if (parse !== undefined && parse !== "html" && parse !== "xml") return ["parse is html or xml"]
  if (parse === "html" && Object.keys(namespaces).length > 0) return ["namespaces belong to XML: drop parse: html"]
  return [...xpathExpressionIssues(selector, Object.keys(namespaces)), ...takeIssues(value, "xml", [])]
}
/** The bounds of a regex selector; `check` also reads the pattern as RE2 (./engine-regex.ts). */
function regexSelectorIssues(selector: string, value: object): readonly string[] {
  const group: unknown = Reflect.get(value, "group")
  const flags: unknown = Reflect.get(value, "flags")
  const groups: unknown = Reflect.get(value, "groups")
  const template: unknown = Reflect.get(value, "template")
  if ([group, groups, template].filter((field) => field !== undefined).length > 1)
    return ["group, groups and template of a regex selector exclude one another"]
  if (groups !== undefined && groups !== "object") return ["groups of a regex selector is object"]
  if (template !== undefined && (typeof template !== "string" || Array.from(template).length > regexBounds.characters))
    return [`A regex template has at most ${regexBounds.characters} characters`]
  if (selector.length === 0 || Array.from(selector).length > regexBounds.characters)
    return [`A regex selector has 1-${regexBounds.characters} characters`]
  if (typeof group === "number" && !(Number.isInteger(group) && group >= 0 && group <= regexBounds.group))
    return [`A regex group is a number 0-${regexBounds.group} or a name`]
  if (typeof flags === "string" && (!/^[ism]+$/u.test(flags) || new Set(flags).size !== flags.length))
    return ["Regex flags are a set of i, s and m"]
  return []
}
/** The rules of an output written as an object: its selector, then `default` and `required`. */
export function outputSelectorIssues(value: OutputSelector): readonly string[] {
  const { default: fallback, required, transform = [], operation, ...selector } = value
  if (transform.length > TRANSFORMS_MAX) return [`transform has at most ${TRANSFORMS_MAX} steps`]
  if (transform.some((step) => typeof step === "object" && "slice" in step && !step.slice.every(Number.isInteger)))
    return ["slice takes whole numbers"]
  if (operation !== undefined && !value.context.startsWith("$cookies."))
    return ["operation belongs to a `$cookies.<name>` output"]
  if ("default" in value && required === true) return ["An output with a default is never required"]
  if (fallback !== undefined && new TextEncoder().encode(JSON.stringify(fallback)).length > OUTPUT_DEFAULT_BYTES)
    return [`default takes at most ${OUTPUT_DEFAULT_BYTES} bytes as JSON`]
  if (value.type === "form" || value.type === "links") return pageOutputIssues(value.type, selector)
  if (value.type !== "value") return jsonSelectorIssues(selector)
  if (Object.keys(selector).some((key) => !["context", "type", "match"].includes(key)))
    return [
      "A reference output has only context, match, transform, operation, default and required: add type for a selector",
    ]
  return value.context.startsWith("$") && value.context.length <= 8192
    ? matchIssues(value.match)
    : ["A selector context is a bounded runtime expression"]
}
function pageOutputIssues(type: "form" | "links", value: Readonly<Record<string, unknown>>): readonly string[] {
  const { context, selector, submit } = value
  if (context !== "$response.body") return [`type: ${type} reads the page itself: context is $response.body`]
  const fields = ["context", "selector", "type", ...(type === "form" ? ["part", "submit", "choose"] : [])]
  if (Object.keys(value).some((key) => !fields.includes(key))) return [`type: ${type} has only ${fields.join(", ")}`]
  if (typeof selector !== "string") return [`type: ${type} needs a CSS selector`]
  return [...cssSelectorIssues(selector), ...(typeof submit === "string" ? cssSelectorIssues(submit) : [])]
}
/** An XPath selector: the attribute of the first matching element; none or empty is absent. */
function xpathValue(selector: string, text: unknown): string | undefined {
  if (typeof text !== "string") return selectionFailure()
  return htmlAttribute(text, compiledXPath(selector))
}
function pointerValue(value: unknown, pointer: string): unknown {
  return jsonPointerIssues(pointer).length > 0 ? selectionFailure() : jsonPointerValue(value, pointer)
}
/**
 * Selection preserves value types. Singular JSONPath binds a value, plural binds a nodelist. Nothing in the CLI selects
 * values: this (with the XPath reading above) is the oracle the tests hold the Go engine to, through the shared corpus
 * (cli/test/engine-corpus.test.ts; selectJSON in the engine's workflow/values.go).
 */
export function selectJson(selector: JsonSelector, context: unknown): unknown {
  if (typeof selector.selector !== "string") return selectionFailure()
  if (selectionKind(selector.type) === "xpath") {
    if (!isAttributeXPath(selector)) return selectionFailure()
    try {
      return xpathValue(selector.selector, context)
    } catch {
      return selectionFailure()
    }
  }
  if (["regex", "css"].includes(selectionKind(selector.type)) || !Predicate.isObjectOrArray(context))
    return selectionFailure()
  try {
    if (selectionKind(selector.type) === "jsonpointer") return pointerValue(context, selector.selector)
    const runner = compiled(selector.selector)
    const values: unknown[] = runner(context)
    return runner.singular ? values[0] : values
  } catch {
    return selectionFailure()
  }
}
/** Lower a singular static target to the existing immutable JSON Pointer write contract. */
export function jsonPathTargetPointers(text: string, payload: unknown): readonly string[] {
  try {
    const runner = compiled(text)
    const path = runner.paths[0]
    if (!runner.singular || runner.paths.length !== 1 || path?.[0] !== "$" || runner(payload).length !== 1) return []
    let value: unknown = payload
    const tokens: string[] = []
    for (const segment of path.slice(1)) {
      if (typeof segment === "string") return []
      let key: string
      switch (segment[0]) {
        case "name":
          key = segment[1]
          break
        case "index":
          key = String(segment[1] < 0 && Array.isArray(value) ? value.length + segment[1] : segment[1])
          break
        case "wildcard":
        case "union":
        case "slice":
        case "filter":
        case "descendant":
          return []
      }
      tokens.push(pointerToken(key))
      value = pointerValue(value, "/" + tokens.at(-1))
      if (value === undefined) return []
    }
    return [tokens.length === 0 ? "" : "/" + tokens.join("/")]
  } catch {
    return []
  }
}
