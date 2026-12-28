/**
 * Чужие скрипты читаются деревом и никогда не исполняются. Общее для Postman и k6: разбор, цепочки
 * `pm.expect(x).to.eql(1)` и `res.json().a[0]`, буквальные значения и подстановка `const x = …`.
 */
import { parse, type AnyNode, type Expression, type Program } from "acorn"
import { importLimits } from "./limits.js"

/** Программа или undefined, если это не JavaScript. */
export function parseScript(text: string, sourceType: "script" | "module" = "script"): Program | undefined {
  try {
    return parse(text, {
      ecmaVersion: "latest",
      sourceType,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      locations: true,
    })
  } catch (error) {
    // RangeError — вложенность, на которой кончается стек разбора.
    if (error instanceof SyntaxError || error instanceof RangeError) return undefined
    throw error
  }
}

/** Звено цепочки: имя свойства и, если это вызов, его аргументы. */
export type Link = Readonly<{ name: string; args?: readonly AnyNode[] }>
export type Bindings = ReadonlyMap<string, Expression>

/** `a.b(1)[0].c` → звенья; имя в начале раскрывается по `bindings`; undefined — цепочка собрана иначе. */
export function chainOf(node: AnyNode, bindings: Bindings, depth = 0): readonly Link[] | undefined {
  if (depth > importLimits.depth) return undefined
  switch (node.type) {
    case "Identifier": {
      const bound = bindings.get(node.name)
      return bound === undefined
        ? [{ name: node.name }]
        : (chainOf(bound, without(bindings, node.name), depth + 1) ?? [{ name: node.name }])
    }
    case "ChainExpression":
    case "ParenthesizedExpression":
      return chainOf(node.expression, bindings, depth + 1)
    case "MemberExpression": {
      const before = chainOf(node.object, bindings, depth + 1)
      const { property } = node
      if (before === undefined) return undefined
      if (!node.computed) return property.type === "Identifier" ? [...before, { name: property.name }] : undefined
      const key = literalOf(property, bindings)
      return typeof key === "string" || (typeof key === "number" && Number.isInteger(key) && key >= 0)
        ? [...before, { name: String(key) }]
        : undefined
    }
    case "CallExpression": {
      const before = chainOf(node.callee, bindings, depth + 1)
      const last = before?.at(-1)
      if (before === undefined || last === undefined || last.args !== undefined) return undefined
      return [...before.slice(0, -1), { name: last.name, args: node.arguments }]
    }
    default:
      return undefined
  }
}

const without = (bindings: Bindings, name: string): Bindings => new Map([...bindings].filter(([key]) => key !== name))

/** Имена звеньев строкой: `pm.response.json()`; аргументы видны скобками. */
export const chainText = (chain: readonly Link[]): string =>
  chain.map(({ name, args }) => `${name}${args === undefined ? "" : "()"}`).join(".")

export type Scalar = string | number | boolean | null
/** Литерал, шаблон без вставок, `-1`, `10 * 60`; undefined — значение известно только при исполнении. */
export function literalOf(node: AnyNode | undefined, bindings: Bindings = new Map(), depth = 0): Scalar | undefined {
  if (node === undefined || depth > importLimits.depth) return undefined
  const inner = (next: AnyNode) => literalOf(next, bindings, depth + 1)
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ||
        typeof node.value === "number" ||
        typeof node.value === "boolean" ||
        node.raw === "null"
        ? (node.value as Scalar)
        : undefined
    case "TemplateLiteral": {
      const values = node.expressions.map(inner)
      return values.includes(undefined)
        ? undefined
        : node.quasis.map((quasi, index) => `${quasi.value.cooked ?? ""}${values[index] ?? ""}`).join("")
    }
    case "Identifier": {
      const bound = bindings.get(node.name)
      return bound === undefined ? undefined : literalOf(bound, without(bindings, node.name), depth + 1)
    }
    case "ParenthesizedExpression":
      return inner(node.expression)
    case "UnaryExpression": {
      const value = inner(node.argument)
      if (value === undefined) return undefined
      if (node.operator === "-" && typeof value === "number") return -value
      if (node.operator === "+" && value !== null) return Number(value)
      return node.operator === "!" ? !value : undefined
    }
    case "BinaryExpression": {
      if (node.left.type === "PrivateIdentifier") return undefined
      const left = inner(node.left)
      const right = inner(node.right)
      if (left === undefined || right === undefined) return undefined
      if (node.operator === "+")
        return typeof left === "number" && typeof right === "number" ? left + right : `${left}${right}`
      if (node.operator === "===" || node.operator === "==") return left === right
      if (node.operator === "!==" || node.operator === "!=") return left !== right
      if (typeof left !== "number" || typeof right !== "number") return undefined
      if (node.operator === "*") return left * right
      if (node.operator === "/") return left / right
      return node.operator === "-" ? left - right : undefined
    }
    case "LogicalExpression": {
      const left = inner(node.left)
      if (left === undefined) return undefined
      if (node.operator === "||") return left ? left : inner(node.right)
      if (node.operator === "&&") return left ? inner(node.right) : left
      return left ?? inner(node.right)
    }
    default:
      return undefined
  }
}

/** Обход всех узлов сверху вниз. */
export function walkScript(node: AnyNode, visit: (node: AnyNode) => void): void {
  const queue: AnyNode[] = [node]
  for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
    visit(current)
    for (const value of Object.values(current))
      for (const child of Array.isArray(value) ? value : [value])
        if (
          typeof child === "object" &&
          child !== null &&
          typeof (child as AnyNode).type === "string" &&
          "start" in child
        )
          queue.push(child as AnyNode)
  }
}

/** Указатель JSON из имён звеньев. */
export const pointerOf = (names: readonly string[]): string =>
  names.map((name) => `/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("")
