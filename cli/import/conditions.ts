/** Условия чужих сценариев (JavaScript, JEXL, выражения Artillery) → `Test`. Читаются деревом, не исполняются. */
import type { AnyNode } from "acorn"
import type { Operand, Test } from "./model.js"

/** Что стоит за именем, вызовом или строкой; undefined — перенести нельзя. */
export type ReadOperand = (node: AnyNode) => Operand | undefined

const COMPARE: Readonly<Record<string, Extract<Test, { op: string }>["op"]>> = {
  "==": "==",
  "===": "==",
  "!=": "!=",
  "!==": "!=",
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",
}

export function testOf(node: AnyNode, read: ReadOperand): Test | undefined {
  switch (node.type) {
    case "ParenthesizedExpression":
    case "ChainExpression":
      return testOf(node.expression, read)
    case "LogicalExpression": {
      const [left, right] = [testOf(node.left, read), testOf(node.right, read)]
      if (left === undefined || right === undefined || node.operator === "??") return undefined
      return node.operator === "&&" ? { all: [left, right] } : { any: [left, right] }
    }
    case "UnaryExpression": {
      const inner = node.operator === "!" ? testOf(node.argument, read) : undefined
      return inner === undefined ? undefined : negated(inner)
    }
    case "BinaryExpression": {
      const op = COMPARE[node.operator]
      if (op === undefined) return truthy(read(node))
      if (node.left.type === "PrivateIdentifier") return undefined
      const [left, right] = [read(node.left), read(node.right)]
      if (left === undefined || right === undefined) return undefined
      // Сравнение с пустотой: есть ли значение.
      for (const [one, other] of [
        [left, right],
        [right, left],
      ] as const)
        if ("literal" in one && one.literal === null)
          return "value" in other && (op === "==" || op === "!=")
            ? op === "!="
              ? { present: other.value }
              : { not: { present: other.value } }
            : undefined
      return { op, left, right }
    }
    default:
      return truthy(read(node))
  }
}

/** Значение само по себе — условие: `if (токен)`, `if (__ITER % 2)`. */
function truthy(operand: Operand | undefined): Test | undefined {
  if (operand === undefined) return undefined
  if ("remainder" in operand) return { op: "!=", left: operand, right: { literal: 0 } }
  if ("value" in operand) return { present: operand.value }
  return "lastOk" in operand ? { op: "==", left: operand, right: { literal: true } } : undefined
}

export const negated = (test: Test): Test => ("not" in test ? test.not : { not: test })
