/**
 * The `$fn` language of the Blood engine: the closed function table and a parser that checks a call before a run. The
 * engine evaluates it; here only the shape, the argument kinds and the references matter. A new function is one entry in
 * `function_table()` of the engine (src/workflow/functions.blood): blood-functions.json is a copy of `loadgen functions`,
 * and oracle/capabilities.sh of the engine compares the two.
 */
import { nearestName } from "../analysis/suggest"
import { Result } from "effect"
import { regexSelectorRefusal, replaceRefusal } from "./engine-regex"
import bloodFunctions from "../blood-functions.json" with { type: "json" }

/**
 * One letter per argument, the last one repeated up to `max`: n number, s string, b bytes or a string, k scalar, l list
 * or object, x anything, a anything or absent. `ret` uses the same letters and t for a boolean.
 */
type FunctionSpec = Readonly<{
  name: string
  id: string
  args: string
  min: number
  max: number
  ret: string
  /** `keep`: as secret as the arguments; `sign`: hidden in output, allowed in a URL. */
  secret: "keep" | "sign"
  /** Draws from the iteration's generator or clock. */
  volatile: boolean
}>

const bounds = { characters: 8192, depth: 8, nodes: 64, args: 16 } as const

export const FUNCTIONS = bloodFunctions as readonly FunctionSpec[]
const byName = new Map(FUNCTIONS.map((spec) => [spec.name, spec]))

/** A checked call: the references it reads and the functions it names. */
export type FunctionCall = Readonly<{
  references: readonly string[]
  functions: readonly string[]
  /** References read only under a `sign` function: its result does not give a secret away. */
  signed: readonly string[]
}>

export const startsCall = (text: string): boolean => text.startsWith("$fn.")
export const hasCall = (text: string): boolean => startsCall(text) || text.includes("{$fn.")

/** The `{$…}` insertions of a text: where each is and the expression inside. Braces in a call's strings do not end it. */
export function insertionsOf(text: string): readonly Readonly<{ index: number; length: number; expression: string }>[] {
  const found: { index: number; length: number; expression: string }[] = []
  for (let open = text.indexOf("{$"); open >= 0; ) {
    // `{$$` — экранированные знаки `{$`.
    if (text[open + 2] === "$") {
      open = text.indexOf("{$", open + 3)
      continue
    }
    const end = text.startsWith("{$fn.", open) ? callInsertionEnd(text, open) : plainInsertionEnd(text, open)
    if (end !== undefined) found.push({ index: open, length: end - open, expression: text.slice(open + 1, end - 1) })
    open = text.indexOf("{$", end ?? open + 1)
  }
  return found
}
function plainInsertionEnd(text: string, open: number): number | undefined {
  const match = /^\{\$[^{}]+\}/u.exec(text.slice(open))
  return match === null ? undefined : open + match[0].length
}
function callInsertionEnd(text: string, open: number): number | undefined {
  let inString = false
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === "'") inString = !inString
    if (text[i] === "}" && !inString) return i + 1
  }
  return undefined
}

/** The result kind known without running; `a` is unknown. */
type Kind = string
const fits = (want: string, kind: Kind): boolean => {
  if (kind === "a" || kind === "x" || want === "a") return true
  switch (want) {
    case "b":
      return kind === "s" || kind === "b"
    case "k":
      return kind !== "b" && kind !== "l"
    case "x":
      return kind !== "b"
    default:
      return kind === want
  }
}

class CallError extends Error {}
const refuse = (message: string): never => {
  throw new CallError(message)
}
const LEVELS: readonly (readonly string[])[] = [
  ["||"],
  ["&&"],
  ["==", "!="],
  ["<=", ">=", "<", ">"],
  ["+", "-"],
  ["*", "/", "%"],
]
const ARITHMETIC = 4
const HASHES = ["sha256", "sha1", "sha512", "md5"]

class Reader {
  at = 0
  depth = 0
  parentheses = 0
  signs = 0
  nodes = 0
  readonly references: string[] = []
  readonly open = new Set<string>()
  readonly functions: string[] = []
  constructor(readonly text: string) {}

  whole(): FunctionCall {
    if (Array.from(this.text).length > bounds.characters)
      refuse(`An expression has at most ${bounds.characters} characters`)
    const kind = this.call()
    this.blanks()
    if (this.at < this.text.length) refuse("Unexpected text after the call")
    if (kind === "b") refuse("The result is bytes: wrap it in base64(...) or utf8(...)")
    return {
      references: this.references,
      functions: this.functions,
      signed: this.references.filter((reference) => !this.open.has(reference)),
    }
  }

  private blanks(): void {
    while (/[ \t\r\n]/u.test(this.text[this.at] ?? "")) this.at++
  }
  private eat(sign: string): boolean {
    this.blanks()
    if (!this.text.startsWith(sign, this.at)) return false
    this.at += sign.length
    return true
  }
  private count(): void {
    if (++this.nodes > bounds.nodes) refuse(`An expression has at most ${bounds.nodes} parts`)
  }

  private call(): Kind {
    this.at += "$fn.".length
    const name = /^[A-Za-z0-9_-]*/u.exec(this.text.slice(this.at))?.[0] ?? ""
    this.at += name.length
    this.count()
    if (++this.depth > bounds.depth) refuse(`Calls nest at most ${bounds.depth} deep`)
    const spec = byName.get(name) ?? refuse(`No function \`${name.slice(0, 40)}\`${nearest(name)}`)
    if (this.text[this.at] !== "(") refuse(`A call is $fn.${name}(...)`)
    this.at++
    const algorithm = /^\s*'([^']*)'/u.exec(this.text.slice(this.at))?.[1] ?? ""
    if (name === "hmac" && !HASHES.includes(algorithm))
      refuse("hmac takes 'sha256', 'sha1', 'sha512' or 'md5' as its first argument")
    if (spec.secret === "sign") this.signs++
    const kinds: Kind[] = []
    const written: string[] = []
    if (!this.eat(")"))
      for (;;) {
        this.blanks()
        const from = this.at
        const kind = this.level(0)
        written.push(this.text.slice(from, this.at).trim())
        const want = spec.args[Math.min(kinds.length, spec.args.length - 1)] ?? "a"
        if (!fits(want, kind))
          refuse(`Argument ${kinds.length + 1} of ${name} has another type${conversion(want, kind)}`)
        kinds.push(kind)
        if (this.eat(")")) break
        if (!this.eat(",")) refuse(`Expected , or ) after argument ${kinds.length} of ${name}`)
      }
    if (kinds.length < spec.min || kinds.length > spec.max)
      refuse(`${name} takes ${spec.min === spec.max ? spec.min : `${spec.min} to ${spec.max}`} arguments`)
    const refusal = literalRefusal(name, written.map(literalOf))
    if (refusal !== undefined) refuse(refusal)
    if (spec.secret === "sign") this.signs--
    this.depth--
    this.functions.push(name)
    if (spec.ret !== "a" || !["if", "default", "coalesce"].includes(name)) return spec.ret
    const branches = name === "if" ? kinds.slice(1) : kinds
    if (branches.includes("b")) return "b"
    return branches.every((kind) => kind === branches[0]) ? (branches[0] ?? "a") : "a"
  }

  private level(level: number): Kind {
    const signs = LEVELS[level]
    if (signs === undefined) return this.unary()
    let left = this.level(level + 1)
    for (;;) {
      const sign = signs.find((candidate) => this.eat(candidate))
      if (sign === undefined) return left
      this.count()
      const right = this.level(level + 1)
      const want = level >= ARITHMETIC ? "n" : "x"
      for (const kind of [left, right])
        if (!fits(want, kind))
          refuse(
            level >= ARITHMETIC
              ? `${sign} takes numbers${conversion("n", kind)}; join strings as text with {$...} insertions`
              : `${sign} does not take bytes`,
          )
      left = level >= ARITHMETIC ? "n" : "t"
      // Comparisons do not chain.
      if (level === 2 || level === 3) return left
    }
  }

  private unary(): Kind {
    this.blanks()
    this.count()
    const sign = this.text[this.at]
    if (sign !== "!" && !(sign === "-" && !/[0-9]/u.test(this.text[this.at + 1] ?? ""))) return this.atom()
    this.at++
    const kind = this.atom()
    if (!fits(sign === "-" ? "n" : "x", kind)) refuse("- takes a number")
    return sign === "-" ? "n" : "t"
  }

  private atom(): Kind {
    this.blanks()
    const rest = this.text.slice(this.at)
    if (rest === "") return refuse("A value is missing")
    if (rest.startsWith("(")) {
      this.at++
      if (++this.parentheses > bounds.nodes) refuse("Too many parentheses")
      const kind = this.level(0)
      this.parentheses--
      return this.eat(")") ? kind : refuse("A ) is missing")
    }
    if (rest.startsWith("'")) {
      const literal = /^'(?:[^']|'')*'/u.exec(rest)?.[0] ?? refuse("A string is not closed")
      this.at += literal.length
      return "s"
    }
    if (rest.startsWith("$fn.")) return this.call()
    const word = (rest.startsWith("$") ? /^[^ \t\r\n,)]+/u : /^[^ \t\r\n,()]*/u).exec(rest)?.[0] ?? ""
    this.at += word.length
    if (word.startsWith("$")) {
      if (/^\$(?:session|stream)\./u.test(word)) refuse(`\`${word.slice(0, 80)}\` is not available in a function`)
      this.references.push(word)
      if (this.signs === 0) this.open.add(word)
      return "a"
    }
    if (word === "true" || word === "false") return "t"
    if (word === "null") return "z"
    return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(word)
      ? "n"
      : refuse(
          `\`${word.slice(0, 40)}\` is not a value: a string is in single quotes, an operator has spaces around it`,
        )
  }
}

const conversion = (want: string, kind: Kind): string => {
  if (want === "n" && kind === "s") return ": convert it with $fn.number(...)"
  return kind === "b" ? ": wrap the bytes in base64(...) or utf8(...)" : ""
}
const literalOf = (text: string): string | number | undefined => {
  if (/^'(?:[^']|'')*'$/u.test(text)) return text.slice(1, -1).replaceAll("''", "'")
  return /^\d+$/u.test(text) ? Number(text) : undefined
}
const ZONE = /^(?:|UTC|Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/u
const SHIFT = /^[+-]?\d{1,12}(?:ms|s|m|h|d|w|mo|y)$/u
/** Patterns, zones and shifts written as literals: the engine builds them when it loads the plan. */
function literalRefusal(name: string, values: readonly (string | number | undefined)[]): string | undefined {
  if (name === "match" || name === "replace_regex") {
    const [, pattern, last] = values
    if (typeof pattern !== "string") return `${name} takes its pattern as a string in quotes`
    if (name === "replace_regex")
      return typeof last === "string"
        ? replaceRefusal(pattern, last)
        : "replace_regex takes its replacement as a string in quotes"
    if (values.length > 2 && last === undefined) return "The group of match is a number or a name in quotes"
    return regexSelectorRefusal(pattern, last)?.message
  }
  const zone = name === "now" ? values[1] : name === "format_time" || name === "parse_time" ? values[2] : undefined
  if (typeof zone === "string" && !ZONE.test(zone))
    return `\`${zone.slice(0, 40)}\` is not a zone: use UTC or an offset such as +03:00`
  const shift = name === "add_time" ? values[1] : undefined
  return typeof shift === "string" && !SHIFT.test(shift)
    ? `\`${shift.slice(0, 40)}\` is not a shift such as -90m, 1d, 2w, 3mo`
    : undefined
}
/** «did you mean» for a misspelt name. */
function nearest(name: string): string {
  const best = nearestName(
    name.slice(0, 40),
    FUNCTIONS.map((spec) => spec.name),
  )
  return best === undefined ? "" : `; did you mean \`${best}\`?`
}

/** Checks a string that is one call, `$fn.<name>(...)`. */
export function parseCall(text: string): Result.Result<FunctionCall, string> {
  try {
    return Result.succeed(new Reader(text).whole())
  } catch (cause) {
    if (cause instanceof CallError) return Result.fail(cause.message)
    throw cause
  }
}

/** The call at the start of a longer text (a condition), or undefined when it is not closed. */
export function leadingCall(text: string): string | undefined {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "'") inString = !inString
    if (inString) continue
    if (text[i] === "(") depth++
    if (text[i] === ")" && --depth === 0) return text.slice(0, i + 1)
  }
  return undefined
}

/** The capability ids behind the calls of a text. */
export const functionIdsOf = (text: string): readonly string[] =>
  hasCall(text)
    ? Array.from(text.matchAll(/\$fn\.([a-z0-9_]+)\(/gu)).flatMap(([, name = ""]) => byName.get(name)?.id ?? [])
    : []
