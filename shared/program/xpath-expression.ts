/** Reads the subset of XPath 1.0 the engine evaluates (xpath.blood), only to refuse the rest before a run. */
const MAX_CHARACTERS = 1024
const MAX_NESTING = 16
const AXES = new Set(["child", "descendant-or-self", "parent", "self", "attribute", "following-sibling"])
/** Fewest and most arguments. */
const FUNCTIONS: ReadonlyMap<string, readonly [number, number]> = new Map([
  ["last", [0, 0]],
  ["position", [0, 0]],
  ["count", [1, 1]],
  ["contains", [2, 2]],
  ["starts-with", [2, 2]],
  ["normalize-space", [0, 1]],
  ["string-length", [0, 1]],
  ["concat", [2, 64]],
  ["name", [0, 1]],
  ["local-name", [0, 1]],
  ["not", [1, 1]],
])
const TAKES_PATH = new Set(["count", "name", "local-name"])
const NAME = /[A-Za-z0-9_.\-\u{80}-\u{10ffff}]*/uy
const SPACE = /[ \t\r\n]*/uy
const NUMBER = /[0-9.]+/uy

class XPathError extends Error {}

class XPathReader {
  private at = 0
  private depth = 0
  constructor(
    private readonly text: string,
    private readonly prefixes: ReadonlySet<string>,
  ) {}

  read(): void {
    if (Array.from(this.text).length > MAX_CHARACTERS)
      throw new XPathError(`character ${MAX_CHARACTERS}: an XPath selector takes at most ${MAX_CHARACTERS} characters`)
    this.anyOf()
    if (this.at < this.text.length) this.fail("unexpected character")
  }

  private fail(why: string, at = this.at): never {
    throw new XPathError(`character ${Array.from(this.text.slice(0, at)).length + 1}: ${why}`)
  }
  private scan(pattern: RegExp, at: number): string {
    pattern.lastIndex = at
    return pattern.exec(this.text)?.[0] ?? ""
  }
  private gap(): void {
    this.at += this.scan(SPACE, this.at).length
  }
  private sees(what: string, at = this.at): boolean {
    return this.text.startsWith(what, at)
  }
  /** Spaces around the sign do not matter. */
  private takes(what: string): boolean {
    this.gap()
    if (!this.sees(what)) return false
    this.at += what.length
    this.gap()
    return true
  }
  private takesWord(word: string): boolean {
    this.gap()
    if (this.scan(NAME, this.at) !== word) return false
    this.at += word.length
    this.gap()
    return true
  }
  /** Like `operand`: true for a path or for paths joined by |, never for a comparison. */
  private anyOf(): boolean {
    this.depth++
    if (this.depth > MAX_NESTING) this.fail("the expression is nested too deep")
    const paths = this.chain(
      () => this.allOf(),
      () => this.takesWord("or"),
    )
    this.depth--
    return paths
  }
  private chain(one: () => boolean, more: () => boolean): boolean {
    let paths = one()
    while (more()) {
      one()
      paths = false
    }
    return paths
  }
  private allOf(): boolean {
    return this.chain(
      () => this.equality(),
      () => this.takesWord("and"),
    )
  }
  private equality(): boolean {
    return this.chain(
      () => this.relation(),
      () => this.takes("!=") || this.takes("="),
    )
  }
  private relation(): boolean {
    return this.chain(
      () => this.union(),
      () => this.takes("<=") || this.takes(">=") || this.takes("<") || this.takes(">"),
    )
  }
  private union(): boolean {
    const from = this.at
    let paths = this.operand()
    if (!this.takes("|")) return paths
    do paths = this.operand() && paths
    while (this.takes("|"))
    if (!paths) this.fail("| joins paths", from)
    return true
  }
  /** Whether it is a path. */
  private operand(): boolean {
    this.gap()
    const c = this.text[this.at]
    if (c === undefined) this.fail("the expression is not finished")
    if (c === "'" || c === '"') {
      const end = this.text.indexOf(c, this.at + 1)
      if (end === -1) this.fail("the quote is not closed")
      this.at = end + 1
      return false
    }
    if (/^\.?\d/u.test(this.text.slice(this.at, this.at + 2))) {
      const number = this.scan(NUMBER, this.at)
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(number)) this.fail("not a number")
      this.at += number.length
      return false
    }
    if (this.takes("(")) {
      const paths = this.anyOf()
      if (!this.takes(")")) this.fail(") is expected")
      if (this.sees("[") || this.sees("/")) this.fail("a filter or a step after ( ) is not supported: use match")
      return paths
    }
    const from = this.at
    const name = c === "." || c === "-" ? "" : this.scan(NAME, this.at)
    const next = this.at + name.length + this.scan(SPACE, this.at + name.length).length
    if (name === "" || name === "text" || name === "node" || !this.sees("(", next)) {
      this.path()
      return true
    }
    const bounds = FUNCTIONS.get(name)
    if (bounds === undefined) this.fail(`the function ${name}( ) is not supported`)
    this.at = next + 1
    this.gap()
    let count = 0
    let paths = true
    if (!this.takes(")"))
      while (true) {
        paths = this.anyOf() && paths
        count++
        if (this.takes(")")) break
        if (!this.takes(",")) this.fail(", or ) is expected")
      }
    if (count < bounds[0] || count > bounds[1]) this.fail(`${name}( ) takes another number of arguments`, from)
    if (TAKES_PATH.has(name) && !paths) this.fail(`${name}( ) takes a path`, from)
    return false
  }
  private path(): void {
    if (!this.takes("//") && this.takes("/") && !this.stepStarts()) return
    do this.step()
    while (this.takes("//") || this.takes("/"))
  }
  private stepStarts(): boolean {
    return /^[A-Za-z_.*@\u{80}-\u{10ffff}]/u.test(this.text.slice(this.at))
  }
  private step(): void {
    this.gap()
    if (this.takes("..")) return this.filters()
    if (this.at >= this.text.length) this.fail("the path is not finished")
    if (!this.stepStarts()) this.fail("a name, *, @, . or .. is expected")
    if (this.takes(".")) return this.filters()
    if (!this.takes("@")) {
      const axis = this.scan(NAME, this.at)
      const next = this.at + axis.length + this.scan(SPACE, this.at + axis.length).length
      if (this.sees("::", next)) {
        if (!AXES.has(axis)) this.fail(`the axis is not supported: ${Array.from(AXES).join(", ")} are`)
        this.at = next + 2
        this.gap()
      }
    }
    if (!this.takes("*")) this.test()
    this.filters()
  }
  private test(): void {
    const from = this.at
    const name = this.word()
    if (this.sees(":") && !this.sees("::")) {
      if (!this.prefixes.has(name)) this.fail(`the prefix ${name} is not in namespaces`, from)
      this.at++
      if (this.sees("*")) this.at++
      else this.word()
    } else if (this.takes("(") && ((name !== "text" && name !== "node") || !this.takes(")")))
      this.fail("text( ) or node( ) is expected", from)
  }
  private word(): string {
    const name = this.scan(NAME, this.at)
    if (!/^[A-Za-z_\u{80}-\u{10ffff}]/u.test(name)) this.fail("a name is expected")
    this.at += name.length
    return name
  }
  private filters(): void {
    while (this.takes("[")) {
      this.anyOf()
      if (!this.takes("]")) this.fail("] is expected")
    }
  }
}

/** Why the engine would refuse the expression, with the character's number. */
export function xpathExpressionIssues(selector: string, prefixes: readonly string[]): readonly string[] {
  try {
    new XPathReader(selector, new Set(["xml", ...prefixes])).read()
    return []
  } catch (cause) {
    if (cause instanceof XPathError) return [`XPath selector, ${cause.message}`]
    throw cause
  }
}
