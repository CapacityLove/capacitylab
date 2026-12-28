/**
 * Reads a JMESPath expression the way the engine does (src/jmespath/parse.blood), only to refuse it before a run: the
 * engine evaluates it. The grammar and the functions are those of the specification, without extensions.
 */
const MAX_CHARACTERS = 1024
const MAX_NESTING = 64

/** Arguments from and to (0 for any number) and which one, from 1, is an expression (`&name`). */
const FUNCTIONS: Readonly<Record<string, readonly [least: number, most: number, expression: number]>> = {
  ...Object.fromEntries(
    "abs avg ceil floor keys length max min reverse sort sum to_array to_string to_number type values"
      .split(" ")
      .map((name) => [name, [1, 1, 0] as const]),
  ),
  ...Object.fromEntries("contains ends_with join starts_with".split(" ").map((name) => [name, [2, 2, 0] as const])),
  ...Object.fromEntries("max_by min_by sort_by".split(" ").map((name) => [name, [2, 2, 2] as const])),
  map: [2, 2, 1],
  merge: [1, 0, 0],
  not_null: [1, 0, 0],
}
const POWER: Readonly<Record<string, number>> = {
  "|": 1,
  "||": 2,
  "&&": 3,
  "==": 5,
  "!=": 5,
  "<": 5,
  "<=": 5,
  ">": 5,
  ">=": 5,
  "[]": 9,
  "*": 20,
  "[?": 21,
  ".": 40,
  "!": 45,
  "{": 50,
  "[": 55,
  "(": 60,
}
/** `name`, `quoted`, `literal`, `number`, `end` or the sign itself; `at` is the character's index. */
type Token = Readonly<{ kind: string; at: number; text: string }>

class JmesPathError extends Error {}
const refuse = (at: number, why: string): never => {
  throw new JmesPathError(`character ${at + 1}: ${why}`)
}
const isJson = (text: string): boolean => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

function tokensOf(text: string): readonly Token[] {
  const s = Array.from(text)
  const out: Token[] = []
  let i = 0
  while (i < s.length) {
    const at = i
    const c = s[i]!
    const rest = s.slice(i).join("")
    if (/^[ \t\n\r]$/u.test(c)) {
      i++
      continue
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(rest)?.[0]
    const number = /^-?\d*/u.exec(rest)?.[0]
    if (name !== undefined) {
      i += name.length
      out.push({ kind: "name", at, text: name })
    } else if (number !== undefined && number !== "") {
      if (number === "-" || number.length > 10) refuse(at, "a number of at most 9 digits is expected")
      i += number.length
      out.push({ kind: "number", at, text: number })
    } else if (c === '"' || c === "'" || c === "`") {
      i++
      while (i < s.length && s[i] !== c) i += s[i] === "\\" ? 2 : 1
      if (i >= s.length) refuse(at, "the quote is not closed")
      i++
      const whole = s.slice(at, i).join("")
      if (c === '"' && !isJson(whole)) refuse(at, "a name in quotes is written as a JSON string")
      if (c === "`" && !isJson(whole.slice(1, -1).replaceAll("\\`", "`")))
        refuse(at, "a literal in backticks is JSON; a text is written in single quotes")
      out.push({ kind: c === '"' ? "quoted" : "literal", at, text: whole })
    } else {
      const sign = /^(?:\[\]|\[\?|\|\||&&|==|!=|<=|>=|[.*,:@&|!<>[\]{}()])/u.exec(rest)?.[0]
      if (sign === undefined) return refuse(at, "unexpected character")
      i += sign.length
      out.push({ kind: sign, at, text: sign })
    }
  }
  out.push({ kind: "end", at: s.length, text: "" })
  return out
}

class JmesPathReader {
  private at = 0
  private depth = 0
  private readonly tokens: readonly Token[]
  constructor(text: string) {
    this.tokens = tokensOf(text)
  }

  read(): void {
    this.expression(0)
    if (this.kind() !== "end") this.fail("unexpected character")
  }

  private kind(ahead = 0): string {
    return this.tokens[this.at + ahead]?.kind ?? "end"
  }
  private power(): number {
    return POWER[this.kind()] ?? 0
  }
  private fail(why: string, at = this.at): never {
    const token = this.tokens[Math.min(at, this.tokens.length - 1)]!
    return refuse(token.at, token.kind === "end" ? "the expression is not finished" : why)
  }
  private take(kind: string, name = kind): void {
    if (this.kind() !== kind) this.fail(`${name} is expected`)
    this.at++
  }
  private expression(power: number): void {
    if (++this.depth > MAX_NESTING) this.fail("the expression is nested too deep")
    this.first()
    while (power < this.power()) this.next()
    this.depth--
  }
  private first(): void {
    const at = this.at++
    const token = this.tokens[at]!
    switch (token.kind) {
      case "literal":
      case "@":
        return
      case "name":
        return this.kind() === "(" ? this.call(token) : undefined
      case "quoted":
        if (this.kind() === "(") this.fail("a function name has no quotes")
        return
      case "!":
        return this.expression(45)
      case "*":
        return this.kind() === "]" ? undefined : this.rest(20)
      case "[?":
        return this.filter()
      case "{":
        return this.object()
      case "[]":
        return this.rest(9)
      case "[":
        if (this.kind() === "number" || this.kind() === ":") return this.index()
        if (this.kind() === "*" && this.kind(1) === "]") {
          this.at += 2
          return this.rest(20)
        }
        return this.list()
      case "(":
        this.expression(0)
        return this.take(")")
      default:
        return this.fail("a name, a literal, @ or a bracket is expected", at)
    }
  }
  private next(): void {
    const at = this.at++
    const kind = this.tokens[at]!.kind
    switch (kind) {
      case ".":
        if (this.kind() !== "*") return this.afterDot(40)
        this.at++
        return this.rest(40)
      case "[?":
        return this.filter()
      case "[]":
        return this.rest(9)
      case "[":
        if (this.kind() === "number" || this.kind() === ":") return this.index()
        this.take("*", "a number, : or *")
        this.take("]")
        return this.rest(20)
      case "*":
      case "!":
      case "{":
      case "(":
        return this.fail("unexpected character", at)
      default:
        return this.expression(POWER[kind]!)
    }
  }
  private rest(power: number): void {
    if (this.power() < 10) return
    if (this.kind() === "[" || this.kind() === "[?") return this.expression(power)
    this.take(".", "a dot or a bracket")
    this.afterDot(power)
  }
  private afterDot(power: number): void {
    const kind = this.kind()
    if (kind === "name" || kind === "quoted" || kind === "*") return this.expression(power)
    if (kind !== "[" && kind !== "{") this.fail("a name, *, [ or { is expected after a dot")
    this.at++
    if (kind === "[") this.list()
    else this.object()
  }
  private filter(): void {
    this.expression(0)
    this.take("]")
    if (this.kind() !== "[]") this.rest(21)
  }
  private index(): void {
    const parts: Array<string | undefined> = [undefined, undefined, undefined]
    let at = 0
    for (; this.kind() !== "]"; this.at++) {
      if (this.kind() === ":") {
        if (++at > 2) this.fail("] is expected")
      } else if (this.kind() === "number" && parts[at] === undefined) parts[at] = this.tokens[this.at]!.text
      else this.fail("a number, : or ] is expected")
    }
    if (at > 0 && parts[2] !== undefined && Number(parts[2]) === 0) this.fail("the step of a slice is not 0")
    this.at++
    if (at > 0) this.rest(20)
  }
  private list(): void {
    while (true) {
      this.expression(0)
      if (this.kind() === "]") break
      this.take(",", ", or ]")
    }
    this.at++
  }
  private object(): void {
    while (true) {
      if (this.kind() !== "name" && this.kind() !== "quoted") this.fail("a name is expected")
      this.at++
      this.take(":")
      this.expression(0)
      if (this.kind() === "}") break
      this.take(",", ", or }")
    }
    this.at++
  }
  private call({ text: name, at }: Token): void {
    if (!Object.hasOwn(FUNCTIONS, name)) refuse(at, `JMESPath has no function ${name}`)
    const [least, most, expression] = FUNCTIONS[name]!
    this.at++
    let count = 0
    while (this.kind() !== ")") {
      const wants = ++count === expression
      if ((this.kind() === "&") !== wants)
        this.fail(wants ? `argument ${count} of ${name} is an expression: &name` : `${name} takes no expression here`)
      if (wants) this.at++
      this.expression(0)
      if (this.kind() === ")") break
      this.take(",", ", or )")
      if (this.kind() === ")") this.fail("an argument is expected")
    }
    this.at++
    if (count < least || (most > 0 && count > most))
      refuse(at, `${name} takes ${least} argument${least === 1 ? "" : "s"}${most === 0 ? " or more" : ""}`)
  }
}

/** Why the engine would refuse the expression, with the character's number. */
export function jmesPathIssues(text: string): readonly string[] {
  if (Array.from(text).length > MAX_CHARACTERS)
    return [`JMESPath, character ${MAX_CHARACTERS}: a JMESPath takes at most ${MAX_CHARACTERS} characters`]
  try {
    new JmesPathReader(text).read()
    return []
  } catch (cause) {
    if (cause instanceof JmesPathError) return [`JMESPath, ${cause.message}`]
    throw cause
  }
}
