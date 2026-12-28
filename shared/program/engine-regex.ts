/**
 * Regular expressions the generator engine (Go) accepts. JSONPath `match()`/`search()` take
 * I-Regexp (RFC 9485) and an input schema `pattern` takes RE2: JavaScript accepts more (lookahead,
 * back-references, `\u`, binary Unicode properties), and the engine refuses such a plan at load.
 * `check` refuses it first, with the place. Mirrors translateIRegexp in
 * generator/engine/internal/jsonpath/eval.go and regexp/syntax as built into the engine image
 * (golang:1.27 in generator/Dockerfile); the vectors in cli/test/engine-regex.test.ts were compiled
 * with regexp.Compile of Go 1.27.2.
 */

const MAX_REPEAT = 1000

/** General categories of the I-Regexp `\p{..}` (RFC 9485 §5.3). */
const I_REGEXP_CATEGORIES = new Set(
  "L Lu Ll Lt Lm Lo M Mn Mc Me N Nd Nl No P Pc Pd Ps Pe Pi Pf Po Z Zs Zl Zp S Sm Sc Sk So C Cc Cf Co Cn".split(" "),
)

/** A `{n}`, `{n,}` or `{n,m}` count RE2 accepts: at most 1000, and n <= m. */
function repeatFits(min: string, max: string | undefined): boolean {
  const low = Number(min)
  const high = max === undefined || max === "" ? low : Number(max)
  return low <= MAX_REPEAT && high <= MAX_REPEAT && low <= high
}

/** A `{..}` repetition and the `{..}` repetitions nested in what it repeats. */
type Repeat = { readonly min: number; readonly max: number; readonly inner: Repeat[] }

/** repeatIsValid of Go regexp/syntax: along any nesting, the counts multiply to at most n. */
function repeatIsValid(repeat: Repeat, n: number): boolean {
  if (repeat.max === 0) return true
  const m = repeat.max < 0 ? repeat.min : repeat.max
  if (m > n) return false
  const rest = m > 0 ? Math.floor(n / m) : n
  return repeat.inner.every((inner) => repeatIsValid(inner, rest))
}

/**
 * Whether nested `{..}` counts stay within RE2's 1000, as Go checks each repetition of count 2 or
 * more when it parses it: `(a{100}){11}` is refused, `(a{100}){10}` is not. Lexical: the pattern
 * already passed the I-Regexp or JavaScript syntax check.
 */
function nestedRepeatsFit(pattern: string): boolean {
  const s = Array.from(pattern)
  const frames: Repeat[][] = [[]]
  // The `{..}` repetitions inside the last atom, until a quantifier or the next atom takes them.
  let pending: Repeat[] = []
  const all: Repeat[] = []
  const current = (): Repeat[] => frames[frames.length - 1] ?? []
  const flush = (): void => {
    current().push(...pending)
    pending = []
  }
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "\\") {
      flush()
      const next = s[++i]
      if ((next === "p" || next === "P" || next === "u" || next === "x") && s[i + 1] === "{")
        i = Math.max(i, s.indexOf("}", i))
    } else if (c === "[") {
      flush()
      for (i++; i < s.length && s[i] !== "]"; i++) if (s[i] === "\\") i++
    } else if (c === "(") {
      flush()
      frames.push([])
      if (s[i + 1] === "?") {
        // A non-capturing, named or flag group: skip its prefix.
        const close = s.slice(i).findIndex((d, k) => k > 1 && (d === ":" || d === ">" || d === ")"))
        if (close > 0 && s[i + close] !== ")") i += close
      }
    } else if (c === ")") {
      flush()
      pending = frames.pop() ?? []
    } else if (c === "|") flush()
    else if (c === "*" || c === "+" || c === "?") flush()
    else if (c === "{") {
      const match = /^\{(\d+)(?:(,)(\d*))?\}/u.exec(s.slice(i).join(""))
      if (match === null) continue
      const min = Number(match[1])
      const max = match[2] === undefined ? min : match[3] === "" ? -1 : Number(match[3])
      const repeat: Repeat = { min, max, inner: pending }
      pending = []
      current().push(repeat)
      all.push(repeat)
      i += Array.from(match[0]).length - 1
    } else flush()
  }
  return all.every((repeat) => (repeat.min < 2 && repeat.max < 2) || repeatIsValid(repeat, MAX_REPEAT))
}

/** Whether a pattern is I-Regexp (RFC 9485) the engine compiles; `s` is the code points. */
export function isIRegexp(pattern: string): boolean {
  if (/\p{Cs}/u.test(pattern)) return false // a lone surrogate is not UTF-8
  const s = Array.from(pattern)
  let i = 0
  const peek = (): string | undefined => s[i]
  const codePoint = (c: string): number => c.codePointAt(0) ?? -1
  // An escape: the code point of a single character (usable in a range), MULTI for a category,
  // REFUSED otherwise.
  const MULTI = -2
  const REFUSED = -1
  const escape = (inClass: boolean): number => {
    i++
    const c = s[i++]
    if (c === "n") return 10
    if (c === "r") return 13
    if (c === "t") return 9
    if (c !== undefined && "()*+-.?[\\]^{|}".includes(c)) return codePoint(c)
    if (c !== "p" && c !== "P") return REFUSED
    if (peek() !== "{") return REFUSED
    const end = s.indexOf("}", i + 1)
    if (end < 0) return REFUSED
    const name = s.slice(i + 1, end).join("")
    if (!I_REGEXP_CATEGORIES.has(name) || (name === "Cn" && inClass)) return REFUSED
    i = end + 1
    return MULTI
  }
  // The upper end of a range: a single character, or REFUSED.
  const classChar = (): number => {
    const c = peek()
    if (c === undefined || c === "[" || c === "]" || c === "-") return REFUSED
    if (c === "\\") {
      const point = escape(true)
      return point >= 0 ? point : REFUSED
    }
    i++
    return codePoint(c)
  }
  // After a single character `low`: an optional `-high`, refused when reversed (as RE2 does).
  const rangeTail = (low: number): boolean => {
    if (peek() === "-" && i + 1 < s.length && s[i + 1] !== "]") {
      i++
      const high = classChar()
      return high >= 0 && high >= low
    }
    return true
  }
  const characterClass = (): boolean => {
    i++
    if (peek() === "^") i++
    for (let first = true; ; first = false) {
      const c = peek()
      if (c === undefined || c === "[") return false
      if (c === "]") {
        i++
        return !first
      }
      if (c === "-") {
        // `-` only first or last.
        if (!first && i + 1 < s.length && s[i + 1] !== "]") return false
        i++
      } else if (c === "\\") {
        const point = escape(true)
        if (point === REFUSED || (point >= 0 && !rangeTail(point))) return false
      } else {
        i++
        if (!rangeTail(codePoint(c))) return false
      }
    }
  }
  const quantifier = (): boolean => {
    const c = peek()
    if (c === "*" || c === "+" || c === "?") i++
    else if (c === "{") {
      const match = /^\{(\d+)(?:(,)(\d*))?\}/u.exec(s.slice(i).join(""))
      if (match === null) return false
      i += Array.from(match[0]).length
      return repeatFits(match[1] ?? "", match[2] === undefined ? undefined : (match[3] ?? ""))
    }
    return true
  }
  const piece = (): boolean => {
    const c = peek()
    if (c === "(") {
      i++
      if (!alternation() || peek() !== ")") return false
      i++
    } else if (c === "[") {
      if (!characterClass()) return false
    } else if (c === "\\") {
      if (escape(false) === REFUSED) return false
    } else if (c !== undefined && "*+?{}])|".includes(c)) return false
    else i++
    return quantifier()
  }
  const alternation = (): boolean => {
    for (;;) {
      while (i < s.length && peek() !== "|" && peek() !== ")") if (!piece()) return false
      if (peek() !== "|") return true
      i++
    }
  }
  return alternation() && i === s.length && nestedRepeatsFit(pattern)
}

/**
 * `\p{..}` names the engine's Go regexp accepts beyond scripts, compared ignoring case, `_`, `-`
 * and spaces (canonicalName in regexp/syntax of Go 1.27.2: Any, Assigned, ASCII, LC, the
 * categories and unicode.CategoryAliases). Long names and aliases such as \p{Letter}, \p{digit}
 * compile there, binary properties such as \p{Alphabetic} do not (engine-regex.test.ts).
 */
const RE2_PROPERTIES = new Set(
  [
    ...I_REGEXP_CATEGORIES,
    "Cs LC Any Assigned ASCII Cased_Letter Close_Punctuation Connector_Punctuation Control",
    "Currency_Symbol Dash_Punctuation Decimal_Number Enclosing_Mark Final_Punctuation Format",
    "Initial_Punctuation Letter Letter_Number Line_Separator Lowercase_Letter Mark Math_Symbol",
    "Modifier_Letter Modifier_Symbol Nonspacing_Mark Number Open_Punctuation Other Other_Letter",
    "Other_Number Other_Punctuation Other_Symbol Paragraph_Separator Private_Use Punctuation",
    "Separator Space_Separator Spacing_Mark Surrogate Symbol Titlecase_Letter Unassigned",
    "Uppercase_Letter Combining_Mark digit punct cntrl",
  ]
    .flatMap((names) => names.split(" "))
    .map(canonicalProperty),
)
function canonicalProperty(name: string): string {
  return name.replace(/[\s_-]/gu, "").toLowerCase()
}

const NOT_JAVASCRIPT =
  "JavaScript with the u flag must read it too: write (?i:abc) for (?i)abc, - for \\-, \\p{L} for [[:alpha:]], ^ and $ for \\A and \\z"

/**
 * Why the engine's RE2 (Go regexp) refuses a pattern, or undefined. Accepted is what both RE2 and
 * JavaScript with the `u` flag parse, and `\x{hex}` of RE2.
 */
export function re2Refusal(pattern: string): string | undefined {
  try {
    new RegExp(
      pattern.replace(/\\(?:x(\{[0-9A-Fa-f]+\})|[^])/gu, (escape, hex) => (hex === undefined ? escape : `\\u${hex}`)),
      "u",
    )
  } catch {
    return NOT_JAVASCRIPT
  }
  const s = Array.from(pattern)
  let inClass = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "\\") {
      const next = s[++i] ?? ""
      if (/[1-9]/u.test(next)) return "back-references (\\1) are not RE2"
      if (next === "k") return "named back-references (\\k<name>) are not RE2"
      if (next === "c") return "control escapes (\\cX) are not RE2"
      if (next === "u") return "\\u escapes are not RE2: write \\x{hex}"
      if (next === "x" && s[i + 1] === "{") i = s.indexOf("}", i)
      if (next === "b" && inClass) return "[\\b] is not RE2"
      if (next === "p" || next === "P") {
        const end = s.indexOf("}", i)
        const name = s.slice(i + 2, end).join("")
        if (name.includes("=") || !RE2_PROPERTIES.has(canonicalProperty(name)))
          return `\\${next}{${name}} is not RE2: use a general category such as \\p{L}`
        i = end
      }
    } else if (inClass) {
      if (c === "]") inClass = false
      else if (
        c === "[" &&
        s[i + 1] === ":" &&
        s
          .slice(i + 2)
          .join("")
          .includes(":]")
      )
        return "a POSIX class [:name:] is not read the same by JavaScript: use \\p{L}"
    } else if (c === "[") {
      inClass = true
      if (s[i + 1] === "^") i++
      if (s[i + 1] === "]") return "an empty class [] or [^] is not RE2"
    } else if (c === "(" && s[i + 1] === "?") {
      const rest = s.slice(i + 2).join("")
      if (/^(?:=|!|<=|<!)/u.test(rest)) return "lookahead and lookbehind are not RE2"
      if (/^[a-z]*-:/u.test(rest)) return "a group without flags after - is not RE2"
      const name = /^<([^>]*)>/u.exec(rest)?.[1]
      if (name !== undefined && !/^[A-Za-z0-9_]+$/u.test(name)) return "RE2 group names use only A-Z, a-z, 0-9 and _"
    } else if (c === "{") {
      const match = /^\{(\d+)(?:(,)(\d*))?\}/u.exec(s.slice(i).join(""))
      if (match !== null && !repeatFits(match[1] ?? "", match[2] === undefined ? undefined : (match[3] ?? "")))
        return "RE2 repeat counts are at most 1000, and {n,m} needs n <= m"
    }
  }
  return nestedRepeatsFit(pattern) ? undefined : "RE2 nested repeat counts multiply to at most 1000, as in (a{100}){10}"
}

/** The capturing groups of a pattern [[re2Refusal]] accepts: a name or undefined for each, from number 1. */
function capturingGroups(pattern: string): readonly (string | undefined)[] {
  const outside = pattern.replace(/\\[^]|\[\^?(?:\\[^]|[^\]\\])*\]/gu, "")
  return Array.from(outside.matchAll(/\((?:\?<([^>]*)>|(?!\?))/gu), (match) => match[1])
}

/** Why a `type: regex` selector does not load, with the field at fault. RE2 also writes a named group `(?P<name>…)`. */
export function regexSelectorRefusal(
  pattern: string,
  group: unknown,
): { field: "selector" | "group"; message: string } | undefined {
  const written = pattern.replace(/\\[^]|\(\?P</gu, (text) => (text === "(?P<" ? "(?<" : text))
  const refusal = re2Refusal(written)
  if (refusal !== undefined) return { field: "selector", message: `Unsupported regular expression: ${refusal}` }
  if (group === undefined || group === 0) return undefined
  const groups = capturingGroups(written)
  const found = typeof group === "string" ? groups.includes(group) : Number(group) <= groups.length
  if (found) return undefined
  const names = groups.filter((name) => name !== undefined)
  return {
    field: "group",
    message: `The regular expression has no group ${JSON.stringify(group)}: it has ${groups.length} groups${names.length === 0 ? "" : ` and the names ${names.join(", ")}`}`,
  }
}

/** Why a `replace` transform is refused: its pattern, or a group its replacement names and the pattern does not have. */
export function replaceRefusal(pattern: string, replacement: string): string | undefined {
  const refusal = regexSelectorRefusal(pattern, undefined)
  if (refusal !== undefined) return refusal.message
  for (const [written, braced, plain] of replacement.matchAll(/\$\$|\$(?:\{([A-Za-z0-9_]+)\}|([A-Za-z0-9_]+))?/gu)) {
    if (written === "$$") continue
    const name = braced ?? plain
    if (name === undefined) return "A dollar sign that is not a group is written $$"
    const missing = regexSelectorRefusal(pattern, /^\d+$/u.test(name) ? Number(name) : name)
    if (missing !== undefined) return missing.message
  }
  return undefined
}

/** Decodes a JSONPath string literal starting at `start` (a quote); undefined when malformed. */
function jsonPathString(text: string, start: number): { value: string; end: number } | undefined {
  const quote = text[start]
  let value = ""
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i]
    if (c === quote) return { value, end: i + 1 }
    if (c !== "\\") {
      value += c
      continue
    }
    const e = text[++i]
    const simple: Record<string, string> = {
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      "/": "/",
      "\\": "\\",
      "'": "'",
      '"': '"',
    }
    if (e !== undefined && e in simple) value += simple[e]
    else if (e === "u" && /^[0-9A-Fa-f]{4}$/u.test(text.slice(i + 1, i + 5))) {
      value += String.fromCharCode(parseInt(text.slice(i + 1, i + 5), 16))
      i += 4
    } else return undefined
  }
  return undefined
}

/**
 * The literal patterns of `match()`/`search()` in an RFC 9535 query (as the engine compiles them
 * at load); a non-literal pattern is evaluated at run time and is not listed.
 */
export function jsonPathRegexLiterals(text: string): readonly string[] {
  const found: string[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "'" || c === '"') {
      i = (jsonPathString(text, i)?.end ?? text.length) - 1
      continue
    }
    const call = /^(?:match|search)\(/u.exec(text.slice(i))
    if (call === null || /[A-Za-z0-9_.]/u.test(text[i - 1] ?? "")) continue
    // Skip the first argument to the top-level comma.
    let j = i + call[0].length
    for (let depth = 0; j < text.length; j++) {
      const d = text[j]
      if (d === "'" || d === '"') j = (jsonPathString(text, j)?.end ?? text.length) - 1
      else if (d === "(" || d === "[") depth++
      else if (d === ")" || d === "]") {
        if (depth-- === 0) break
      } else if (d === "," && depth === 0) break
    }
    if (text[j] !== ",") continue
    j++
    while (/[ \t\n\r]/u.test(text[j] ?? "")) j++
    if (text[j] !== "'" && text[j] !== '"') continue
    const literal = jsonPathString(text, j)
    if (literal === undefined) continue
    let k = literal.end
    while (/[ \t\n\r]/u.test(text[k] ?? "")) k++
    if (text[k] === ")") found.push(literal.value)
    i += call[0].length - 1
  }
  return found
}

/** The first `match()`/`search()` literal of a query that is not I-Regexp. */
export function jsonPathRegexRefusal(text: string): string | undefined {
  const bad = jsonPathRegexLiterals(text).find((pattern) => !isIRegexp(pattern))
  return bad === undefined
    ? undefined
    : `JSONPath match()/search() pattern ${JSON.stringify(bad)} is not I-Regexp (RFC 9485), which the generator requires: no lookahead or lookbehind, back-references, \\d, \\w, \\s or lazy quantifiers (write [0-9] for \\d); match() already spans the whole string`
}
