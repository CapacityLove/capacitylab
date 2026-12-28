/** Слова команд, скопированных из браузера или документации: bash и cmd. Ничего не исполняется. */
import { refuse } from "./limits.js"
import { joined, type Part, type Value } from "./model.js"

export type ShellCommand = Readonly<{ line: number; words: readonly Value[] }>

/** cmd экранирует `^`; bash так не пишет. */
const isCmd = (text: string): boolean => /\^(?:"|\r?\n)/u.test(text)

export function shellCommands(text: string, file: string): readonly ShellCommand[] {
  if (/\bInvoke-(?:WebRequest|RestMethod)\b/iu.test(text) || /`\r?\n/u.test(text))
    refuse("shell_syntax", `${file}: this is PowerShell: choose "Copy as cURL (bash)" in the browser`)
  return isCmd(text) ? cmdCommands(text) : new Bash(text, file).commands()
}

const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
}

class Bash {
  private at = 0
  constructor(
    private readonly text: string,
    private readonly file: string,
  ) {}

  private bad(what: string): never {
    const before = this.text.slice(0, this.at).split("\n")
    return refuse(
      "shell_syntax",
      `${this.file}:${before.length}:${before.at(-1)!.length + 1}: ${what}; nothing is executed here: write the value itself`,
    )
  }

  private line(): number {
    return this.text.slice(0, this.at).split("\n").length
  }

  commands(): readonly ShellCommand[] {
    const out: { line: number; words: Value[] }[] = []
    let current: { line: number; words: Value[] } | undefined
    let word: Part[] | undefined
    const flush = () => {
      if (word === undefined) return
      current ??= { line: this.line(), words: [] }
      current.words.push(joined(word))
      word = undefined
    }
    const end = () => {
      flush()
      if (current !== undefined) out.push(current)
      current = undefined
    }
    const put = (text: string) => (word ??= []).push({ _tag: "Literal", text })
    const { text } = this
    while (this.at < text.length) {
      const letter = text[this.at]!
      if (letter === "\\") {
        const newline = /^\\\r?\n/u.exec(text.slice(this.at, this.at + 3))
        if (newline !== null) this.at += newline[0].length
        else {
          put(text[this.at + 1] ?? "")
          this.at += 2
        }
      } else if (letter === "\n") {
        end()
        this.at++
      } else if (/\s/u.test(letter)) {
        flush()
        this.at++
      } else if (letter === "#" && word === undefined) {
        const next = text.indexOf("\n", this.at)
        this.at = next === -1 ? text.length : next
      } else if (letter === "'") {
        const close = text.indexOf("'", this.at + 1)
        if (close === -1) this.bad("a quote is not closed")
        put(text.slice(this.at + 1, close))
        this.at = close + 1
      } else if (letter === '"') {
        word = [...(word ?? []), { _tag: "Literal", text: "" }, ...this.double()]
      } else if (letter === "$") {
        word = [...(word ?? []), ...this.dollar()]
      } else if (text.startsWith("&&", this.at)) {
        end()
        this.at += 2
      } else if (letter === "`") this.bad("a command in backquotes")
      else if (/[|;<>&()]/u.test(letter)) this.bad(`\`${letter}\` of the shell`)
      else {
        put(letter)
        this.at++
      }
    }
    end()
    return out
  }

  private double(): Part[] {
    const out: Part[] = []
    this.at++
    for (;;) {
      const letter = this.text[this.at]
      if (letter === undefined) this.bad("a quote is not closed")
      if (letter === '"') {
        this.at++
        return out
      }
      if (letter === "\\") {
        const next = this.text[this.at + 1] ?? ""
        out.push({ _tag: "Literal", text: next === "\n" ? "" : /[$`"\\]/u.test(next) ? next : `\\${next}` })
        this.at += 2
      } else if (letter === "`") this.bad("a command in backquotes")
      else if (letter === "$") out.push(...this.dollar(true))
      else {
        out.push({ _tag: "Literal", text: letter! })
        this.at++
      }
    }
  }

  private dollar(quoted = false): Part[] {
    const rest = this.text.slice(this.at, this.at + 200)
    if (rest.startsWith("$(")) this.bad("a command substitution $(…)")
    if (!quoted && rest.startsWith("$'")) return [{ _tag: "Literal", text: this.ansi() }]
    if (!quoted && rest.startsWith('$"')) {
      this.at++
      return this.double()
    }
    const name = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/u.exec(rest)
    if (name !== null) {
      this.at += name[0].length
      return [{ _tag: "Variable", name: (name[1] ?? name[2])! }]
    }
    if (rest.startsWith("${") || /^\$[\d@*#?!-]/u.test(rest)) this.bad("a shell expansion")
    this.at++
    return [{ _tag: "Literal", text: "$" }]
  }

  /** `$'…'`: управляющие последовательности ANSI C. */
  private ansi(): string {
    this.at += 2
    // Байты \xNN и \NNN складываются в UTF-8, как в bash.
    const bytes: number[] = []
    const push = (text: string) => bytes.push(...new TextEncoder().encode(text))
    for (;;) {
      const letter = this.text[this.at]
      if (letter === undefined) this.bad("a quote is not closed")
      if (letter === "'") {
        this.at++
        return new TextDecoder().decode(new Uint8Array(bytes))
      }
      if (letter !== "\\") {
        const symbol = String.fromCodePoint(this.text.codePointAt(this.at)!)
        push(symbol)
        this.at += symbol.length
        continue
      }
      const code = /^\\(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4})|U([0-9a-f]{1,8})|([0-7]{1,3}))/iu.exec(
        this.text.slice(this.at, this.at + 12),
      )
      if (code !== null) {
        this.at += code[0].length
        if (code[1] !== undefined) bytes.push(Number.parseInt(code[1], 16))
        else if (code[4] !== undefined) bytes.push(Number.parseInt(code[4], 8) & 0xff)
        else push(this.unicode(Number.parseInt((code[2] ?? code[3])!, 16)))
        continue
      }
      const next = this.text[this.at + 1] ?? ""
      push(ESCAPES[next] ?? `\\${next}`)
      this.at += 2
    }
  }

  /** Chrome пишет символ вне BMP парой `\uD83D\uDE00`. */
  private unicode(unit: number): string {
    const low = /^\\u(d[c-f][0-9a-f]{2})/iu.exec(this.text.slice(this.at, this.at + 6))
    if (unit < 0xd800 || unit > 0xdbff || low === null) return unit > 0x10ffff ? "\uFFFD" : String.fromCodePoint(unit)
    this.at += low[0].length
    return String.fromCharCode(unit, Number.parseInt(low[1]!, 16))
  }
}

/** cmd: сначала `^`, потом кавычки и `\"` по правилам argv Windows. */
function cmdCommands(text: string): readonly ShellCommand[] {
  const out: ShellCommand[] = []
  let words: Value[] = []
  let word: string | undefined
  let quoted = false
  let cmdQuoted = false
  let line = 1
  let start = 1
  const flush = () => {
    if (word === undefined) return
    if (words.length === 0) start = line
    words.push(word === "" ? [] : [{ _tag: "Literal", text: word }])
    word = undefined
  }
  const end = () => {
    flush()
    if (words.length > 0) out.push({ line: start, words })
    words = []
  }
  const source = text.replaceAll("\r\n", "\n")
  for (let at = 0; at < source.length; at++) {
    let letter = source[at]!
    // Знаки оболочки cmd читает раньше программы: в счёт идут его кавычки, а не кавычки argv.
    const isBare = !cmdQuoted && letter !== "^"
    if (letter === "\n") line++
    if (letter === "^" && !cmdQuoted) {
      letter = source[++at] ?? ""
      if (letter === "\n") {
        line++
        // `^` и пустая строка — перевод строки внутри значения, просто `^` в конце — продолжение команды.
        if (source[at + 1] !== "\n") continue
        at++
        line++
        word = `${word ?? ""}\n`
        continue
      }
    } else if (letter === '"') cmdQuoted = !cmdQuoted
    else if (letter === "\n" && !quoted) {
      end()
      continue
    }
    if (letter === "\\") {
      // Обратные черты перед кавычкой считаются парами.
      let slashes = 1
      const next = () => (source[at + 1] === "^" && !cmdQuoted ? source[at + 2] : source[at + 1])
      const skip = () => (at += source[at + 1] === "^" && !cmdQuoted ? 2 : 1)
      while (next() === "\\") {
        slashes++
        skip()
      }
      if (next() === '"') {
        word = (word ?? "") + "\\".repeat(slashes >> 1)
        if (slashes % 2 === 1) {
          skip()
          word += '"'
        }
      } else word = (word ?? "") + "\\".repeat(slashes)
      continue
    }
    if (letter === '"') {
      quoted = !quoted
      word ??= ""
    } else if (isBare && letter === "&") {
      if (source[at + 1] === "&") at++
      end()
    } else if (isBare && /[|<>]/u.test(letter)) refuse("shell_syntax", `line ${line}: \`${letter}\` of the shell`)
    else if (/\s/u.test(letter) && !quoted) flush()
    else word = (word ?? "") + letter
  }
  if (quoted) refuse("shell_syntax", "a quote is not closed")
  end()
  return out
}
