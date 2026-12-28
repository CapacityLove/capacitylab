/** Скрипты Postman: узнаются целые выражения верхнего уровня, остальное — запись `lost/script`. */
import type { AnyNode, AssignmentExpression, Expression, Statement } from "acorn"
import { chainOf, chainText, literalOf, parseScript, pointerOf, walkScript, type Bindings, type Link } from "./js.js"
import type { Check, Extract } from "./model.js"

type Found<A> = Readonly<{ value: A; element: string }>
export type ReadScript = Readonly<{
  expect: readonly number[]
  checks: readonly Found<Check>[]
  extracts: readonly (Found<Extract> & { name: string })[]
  /** Куски, которые не поняты, и имена переменных, которые они ставят. */
  lost: readonly string[]
  provides: readonly string[]
}>

const SETTERS =
  /^(?:pm\.(?:environment|collectionVariables|globals|variables)\.set|postman\.set(?:Environment|Global)Variable)$/u
/** Ответ целиком: так его называют новые и старые скрипты. */
const JSON_BODY = /^(?:pm\.response\.json\(\)|JSON\.parse\(\))$/u
const TEXT_BODY = /^(?:pm\.response\.text\(\)|responseBody)$/u
const STATUS = /^(?:pm\.response\.code|pm\.response\.status|responseCode\.code)$/u
const EQUAL = /^to\.(?:be\.|deep\.)*(?:eql|eq|equal|equals)\(\)$/u
const NAMED_STATUS: Readonly<Record<string, number>> = {
  ok: 200,
  accepted: 202,
  badRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  rateLimited: 429,
}
/** Имена чтения и правки ответа, которые в указатель не входят. */
const NOT_FIELD = new Set(["length", "map", "filter", "find", "at", "slice"])

export function readPostmanScript(text: string): ReadScript {
  const reader = new ScriptReader(text)
  const program = parseScript(text)
  if (program === undefined) return { expect: [], checks: [], extracts: [], lost: [text], provides: settersIn(text) }
  reader.statements(program.body, new Map())
  return reader
}

/** Скрипт не разобрался: имена берутся из текста, чтобы зависимые шаги всё равно нашлись. */
const settersIn = (text: string) =>
  [...text.matchAll(/\.set(?:EnvironmentVariable|GlobalVariable)?\(\s*["']([^"']+)["']/gu)].map((match) => match[1]!)

class ScriptReader implements ReadScript {
  readonly expect: number[] = []
  readonly checks: Found<Check>[] = []
  readonly extracts: (Found<Extract> & { name: string })[] = []
  readonly lost: string[] = []
  readonly provides: string[] = []

  constructor(private readonly text: string) {}

  statements(body: readonly (Statement | AnyNode)[], outer: Bindings): void {
    const bindings = new Map(outer)
    for (const statement of body) if (!this.statement(statement, bindings)) this.lose(statement)
  }

  private lose(node: AnyNode): void {
    this.lost.push(this.source(node))
    walkScript(node, (inner) => {
      if (inner.type !== "CallExpression") return
      const chain = chainOf(inner, new Map())
      const name = literalOf(inner.arguments[0])
      if (chain !== undefined && SETTERS.test(chainText(chain).replace(/\(\)$/u, "")) && typeof name === "string")
        this.provides.push(name)
    })
  }

  private source(node: AnyNode): string {
    return this.text.slice(node.start, node.end)
  }

  private statement(statement: AnyNode, bindings: Map<string, Expression>): boolean {
    if (statement.type === "EmptyStatement") return true
    if (statement.type === "VariableDeclaration") {
      for (const { id, init } of statement.declarations) {
        if (id.type !== "Identifier" || !init || !this.isPlain(init, bindings)) return false
        bindings.set(id.name, init)
      }
      return true
    }
    if (statement.type !== "ExpressionStatement") return false
    const { expression } = statement
    if (expression.type === "Literal") return true
    const element = this.source(statement)
    if (expression.type === "AssignmentExpression") return this.assignment(expression, bindings, element)
    const chain = chainOf(expression, bindings)
    if (chain === undefined) return false
    const [first, second] = chain
    if (first!.name === "console") return true
    const args = chain.at(-1)!.args
    if (first!.name === "pm" && second?.name === "test" && chain.length === 2)
      return this.test(second.args ?? [], bindings)
    if (args !== undefined && SETTERS.test(chainText(chain).replace(/\(\)$/u, "")))
      return this.set(args, bindings, element)
    return this.assertion(chain, bindings, element)
  }

  /** `tests["имя"] = условие`: прежний вид проверки; `x = …` меняет переменную, её значение больше не известно. */
  private assignment(node: AssignmentExpression, bindings: Map<string, Expression>, element: string): boolean {
    if (node.left.type === "Identifier") bindings.delete(node.left.name)
    const target = node.left.type === "MemberExpression" ? chainOf(node.left, new Map()) : undefined
    const { right } = node
    if (target?.[0]?.name !== "tests" || right.type !== "BinaryExpression" || !/^={2,3}$/u.test(right.operator))
      return false
    if (right.left.type === "PrivateIdentifier") return false
    return this.equal(right.left, literalOf(right.right, bindings), bindings, element)
  }

  private isPlain(node: AnyNode, bindings: Bindings): boolean {
    if (literalOf(node, bindings) !== undefined) return true
    const chain = chainOf(node, bindings)
    if (chain === undefined) return false
    return this.taken(chain) !== undefined || STATUS.test(chainText(chain)) || TEXT_BODY.test(chainText(chain))
  }

  /** `pm.test("имя", () => { … })`: тело — такие же выражения верхнего уровня. */
  private test(args: readonly AnyNode[], bindings: Bindings): boolean {
    const callback = args[1]
    if (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression") return false
    if (callback.params.length > 0 || callback.async) return false
    if (callback.body.type === "BlockStatement") {
      this.statements(callback.body.body, bindings)
      return true
    }
    const chain = chainOf(callback.body, bindings)
    if (chain === undefined || !this.assertion(chain, bindings, this.source(callback.body))) this.lose(callback.body)
    return true
  }

  /** Откуда берётся значение: поле JSON или заголовок ответа. */
  private taken(chain: readonly Link[]): Extract | undefined {
    const at = chain.findIndex((_, index) => JSON_BODY.test(chainText(chain.slice(0, index + 1))))
    const parsed = chain[at]
    if (at !== -1) {
      if (parsed!.name === "parse") {
        const source = parsed!.args?.[0] === undefined ? undefined : chainOf(parsed!.args[0], new Map())
        if (source === undefined || !TEXT_BODY.test(chainText(source))) return undefined
      }
      const rest = chain.slice(at + 1)
      return rest.some(({ name, args }) => args !== undefined || NOT_FIELD.has(name))
        ? undefined
        : { kind: "json", pointer: pointerOf(rest.map(({ name }) => name)) }
    }
    if (/^(?:pm\.response\.headers\.get|postman\.getResponseHeader)\(\)$/u.test(chainText(chain))) {
      const name = literalOf(chain.at(-1)!.args?.[0])
      return typeof name === "string" ? { kind: "header", name: name.toLowerCase() } : undefined
    }
    return undefined
  }

  private set(args: readonly AnyNode[], bindings: Bindings, element: string): boolean {
    const name = literalOf(args[0], bindings)
    const chain = args[1] === undefined ? undefined : chainOf(args[1], bindings)
    const value = chain === undefined ? undefined : this.taken(chain)
    if (typeof name !== "string" || value === undefined || args.length > 2) return false
    this.extracts.push({ name, value, element })
    return true
  }

  private assertion(chain: readonly Link[], bindings: Bindings, element: string): boolean {
    const text = chainText(chain)
    const last = chain.at(-1)!
    if (text === "pm.response.to.have.status()") return this.status([literalOf(last.args![0], bindings)])
    const named = /^pm\.response\.to\.be\.(\w+)$/u.exec(text)?.[1]
    if (named === "success") return true
    if (named !== undefined) return this.status([NAMED_STATUS[named]])
    if (chain[0]!.name !== "pm" || chain[1]?.name !== "expect" || chain[1].args?.length !== 1) return false
    const [subject] = chain[1].args
    const matcher = chain.slice(2)
    const how = chainText(matcher)
    const [argument] = last.args ?? []
    if (EQUAL.test(how)) return this.equal(subject!, literalOf(argument, bindings), bindings, element)
    if (how === "to.be.true" || how === "to.be.false" || how === "to.be.null")
      return this.equal(
        subject!,
        { "to.be.true": true, "to.be.false": false, "to.be.null": null }[how],
        bindings,
        element,
      )
    const source = chainOf(subject!, bindings)
    if (source === undefined) return false
    if (how === "to.be.oneOf()" && STATUS.test(chainText(source)) && argument?.type === "ArrayExpression")
      return this.status(argument.elements.map((item) => (item === null ? undefined : literalOf(item, bindings))))
    if (
      /^to\.(?:be\.)?(?:below|lessThan|lt)\(\)$/u.test(how) &&
      /^pm\.response\.responseTime$|^responseTime$/u.test(chainText(source))
    ) {
      const maxMs = literalOf(argument, bindings)
      if (typeof maxMs !== "number") return false
      this.checks.push({ value: { kind: "other", capability: "check_response_time", detail: { maxMs } }, element })
      return true
    }
    if (/^to\.(?:include|contain|contains|includes)\(\)$/u.test(how) && TEXT_BODY.test(chainText(source))) {
      const contains = literalOf(argument, bindings)
      if (typeof contains !== "string" || contains === "") return false
      this.checks.push({ value: { kind: "text", contains }, element })
      return true
    }
    const value = this.taken(source)
    if (value?.kind !== "json") return false
    if (how === "to.exist") return this.present(value.pointer, element)
    if (how !== "to.have.property()" || last.args!.length !== 1) return false
    const property = literalOf(argument, bindings)
    return typeof property === "string" && this.present(`${value.pointer}${pointerOf([property])}`, element)
  }

  private present(pointer: string, element: string): boolean {
    if (pointer === "") return false
    this.checks.push({ value: { kind: "present", pointer }, element })
    return true
  }

  private equal(
    subject: AnyNode,
    expected: string | number | boolean | null | undefined,
    bindings: Bindings,
    element: string,
  ): boolean {
    const chain = chainOf(subject, bindings)
    if (chain === undefined || expected === undefined) return false
    if (STATUS.test(chainText(chain))) return this.status([expected])
    const value = this.taken(chain)
    if (value?.kind === "json" && value.pointer !== "") {
      this.checks.push({ value: { kind: "json", pointer: value.pointer, expected }, element })
      return true
    }
    if (value?.kind !== "header" || typeof expected !== "string") return false
    this.checks.push({ value: { kind: "header", name: value.name, expected }, element })
    return true
  }

  private status(values: readonly unknown[]): boolean {
    if (!values.every((value): value is number => typeof value === "number" && value >= 100 && value < 600))
      return false
    this.expect.push(...values)
    return true
  }
}
