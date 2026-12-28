/**
 * Reads a CSS selector the way the engine does (css.blood), only to refuse it before a run: the engine finds the
 * elements.
 */
const MAX_CHARACTERS = 1024
const MAX_NESTING = 4
const PLAIN = new Set([
  "first-child",
  "last-child",
  "only-child",
  "first-of-type",
  "last-of-type",
  "empty",
  "checked",
  "disabled",
])

class CssError extends Error {}

class CssReader {
  private at = 0
  private readonly characters: readonly string[]
  constructor(text: string) {
    this.characters = Array.from(text)
  }

  read(): void {
    if (this.characters.length > MAX_CHARACTERS) {
      this.at = MAX_CHARACTERS - 1
      this.fail(`a CSS selector takes at most ${MAX_CHARACTERS} characters`)
    }
    while (true) {
      this.path(0)
      if (this.peek() === "") return
      this.at++
    }
  }

  private path(depth: number): void {
    this.space()
    this.compound(depth)
    while (true) {
      const gap = this.space()
      const c = this.peek()
      if (c === "" || c === "," || (c === ")" && depth > 0)) return
      if (/^[>+~]$/u.test(c)) {
        this.at++
        this.space()
      } else if (!gap) this.fail("unexpected character")
      this.compound(depth)
    }
  }

  private fail(why: string): never {
    throw new CssError(`character ${this.at + 1}: ${why}`)
  }
  private peek(): string {
    return this.characters[this.at] ?? ""
  }
  private space(): boolean {
    const from = this.at
    while (/^[ \t\r\n\f]$/u.test(this.peek())) this.at++
    return this.at > from
  }
  private name(): string {
    let out = ""
    const from = this.at
    while (true) {
      const c = this.peek()
      if (c === "\\") out += this.escape()
      else if (/^[A-Za-z0-9_-]$|^[^\u0000-\u007f]$/u.test(c) && !(this.at === from && /\d/u.test(c))) {
        out += c
        this.at++
      } else break
    }
    if (out === "" || out === "-") this.fail("a name is expected")
    return out
  }
  private escape(): string {
    this.at++
    if (this.peek() === "" || this.peek() === "\n") this.fail("an escape is not finished")
    const hex = /^[0-9A-Fa-f]{1,6}/u.exec(this.characters.slice(this.at, this.at + 6).join(""))?.[0]
    if (hex === undefined) return this.characters[this.at++]!
    this.at += hex.length
    if (/^[ \t\r\n\f]$/u.test(this.peek())) this.at++
    const code = Number.parseInt(hex, 16)
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code)
  }
  private compound(depth: number): void {
    const from = this.at
    const c = this.peek()
    if (c === "*") this.at++
    else if (/^[A-Za-z_\\-]$|^[^\u0000-\u007f]$/u.test(c)) this.name()
    if (this.peek() === "|") this.fail("namespaces are not supported")
    while (true) {
      const next = this.peek()
      if (next === "#" || next === ".") {
        this.at++
        this.name()
      } else if (next === "[") this.attribute()
      else if (next === ":") this.pseudo(depth)
      else break
    }
    if (this.at === from)
      this.fail(
        this.peek() === ""
          ? "the selector is not finished"
          : "a tag, #id, .class, [attribute] or :pseudo-class is expected",
      )
  }
  private attribute(): void {
    this.at++
    this.space()
    this.name()
    this.space()
    if (this.peek() === "]") {
      this.at++
      return
    }
    if (/^[~|^$*]$/u.test(this.peek())) this.at++
    if (this.peek() !== "=") this.fail("=, ~=, |=, ^=, $=, *= or ] is expected")
    this.at++
    this.space()
    if (this.peek() === '"' || this.peek() === "'") this.quoted(this.peek())
    else this.name()
    this.space()
    if (/^[iIsS]$/u.test(this.peek())) {
      this.at++
      this.space()
    }
    if (this.peek() !== "]") this.fail("] is expected")
    this.at++
  }
  private quoted(quote: string): void {
    this.at++
    while (this.peek() !== "" && this.peek() !== "\n") {
      if (this.peek() === quote) {
        this.at++
        return
      }
      if (this.peek() !== "\\") this.at++
      else if (this.characters[this.at + 1] === "\n") this.at += 2
      else this.escape()
    }
    this.fail("the quote is not closed")
  }
  private pseudo(depth: number): void {
    const from = this.at
    this.at++
    if (this.peek() === ":") this.fail("pseudo-elements are not supported")
    const name = this.name().toLowerCase()
    if (this.peek() !== "(") {
      if (PLAIN.has(name)) return
    } else {
      this.at++
      this.space()
      if (["nth-child", "nth-of-type", "nth-last-of-type"].includes(name)) {
        const rest = this.characters.slice(this.at)
        const end = rest.indexOf(")")
        const text = rest
          .slice(0, end === -1 ? undefined : end)
          .join("")
          .trim()
        if (!/^(?:odd|even|[+-]?\d{1,9}|[+-]?\d{0,9}n(?: *[+-] *[\d ]*\d[\d ]*)?)$/iu.test(text))
          this.fail("a number, odd, even or an+b is expected")
        this.at = end === -1 ? this.characters.length : this.at + end
        if (end === -1) this.fail(") is expected")
        this.at++
        return
      }
      if (name === "not" || name === "is" || name === "has") {
        if (depth >= MAX_NESTING) this.fail("pseudo-classes are nested too deep")
        while (true) {
          this.space()
          if (name === "has" && /^[>+~]$/u.test(this.peek())) this.at++
          this.path(depth + 1)
          if (this.peek() === ")") break
          if (this.peek() !== ",") this.fail(") is expected")
          this.at++
        }
        this.at++
        return
      }
    }
    this.at = from
    this.fail(`:${name} is not supported`)
  }
}

/** Why the engine would refuse the selector, with the character's number. */
export function cssSelectorIssues(selector: string): readonly string[] {
  try {
    new CssReader(selector).read()
    return []
  } catch (cause) {
    if (cause instanceof CssError) return [`CSS selector, ${cause.message}`]
    throw cause
  }
}
