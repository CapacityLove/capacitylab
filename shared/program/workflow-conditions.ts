import { Result, Schema } from "effect"
import { leadingCall, startsCall } from "./functions"

const operators = ["!", "==", "!=", "<", "<=", ">", ">=", "&&", "||"] as const
type Operator = (typeof operators)[number]
const workflowConditionTokenSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("literal"),
    value: Schema.Union([Schema.String.check(Schema.isMaxLength(8192)), Schema.Finite, Schema.Boolean, Schema.Null]),
  }),
  Schema.Struct({
    kind: Schema.Literal("reference"),
    expression: Schema.String.check(
      Schema.isMaxLength(8192),
      Schema.isPattern(
        /^\$(?:fn\.|user\.|run\.|workflow\.|step\.|inputs\.|steps\.|workflows\.|outputs\.|response\.|cookies\.|request\.|url$|method$|statusCode$|iteration\.failed$)/u,
      ),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("operator"), op: Schema.Literals(operators) }),
])
export type WorkflowConditionToken = typeof workflowConditionTokenSchema.Type
export const workflowConditionSchema = Schema.NonEmptyArray(workflowConditionTokenSchema).check(
  Schema.isMaxLength(512),
  Schema.makeFilter(
    (tokens) =>
      tokens.reduce(
        (sum, token) =>
          sum +
          (token.kind === "reference"
            ? token.expression.length
            : token.kind === "literal" && typeof token.value === "string"
              ? token.value.length
              : 0),
        0,
      ) <= 8192 || "A condition has at most 8192 value characters",
  ),
  Schema.makeFilter((tokens) => {
    let depth = 0
    for (const token of tokens) {
      if (token.kind !== "operator") depth += 1
      else {
        const arity = token.op === "!" ? 1 : 2
        if (depth < arity) return "Invalid condition stack"
        depth += 1 - arity
      }
    }
    return depth === 1 || "A condition produces one result"
  }),
)
type Pending = Operator | "("
const precedence: Readonly<Record<Pending, number>> = {
  "(": 0,
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  "<": 3,
  "<=": 3,
  ">": 3,
  ">=": 3,
  "!": 4,
}
const reference =
  /^\$(?:statusCode|url|method|iteration\.failed|(?:user|run|workflow|step|inputs|steps|workflows|outputs|response|cookies|request)\.[A-Za-z0-9_.#/~[\]-]+)/u
const literal = /^(?:'(?:[^']|'')*'|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true\b|false\b|null\b)/u
function literalValue(text: string): string | number | boolean | null {
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'")
  switch (text) {
    case "true":
      return true
    case "false":
      return false
    case "null":
      return null
    default:
      return Number(text)
  }
}

interface ConditionParserState {
  remaining: string
  needsOperand: boolean
  output: WorkflowConditionToken[]
  pending: Pending[]
}
function isOperator(value: string): value is Operator {
  return operators.some((operator) => operator === value)
}
function advanceCondition(state: ConditionParserState, length: number): void {
  state.remaining = state.remaining.slice(length).trimStart()
}
function closeConditionGroup(state: ConditionParserState): Result.Result<void, string> {
  if (state.needsOperand) return Result.fail("A condition group ends with a value")
  while (state.pending.length > 0) {
    const prior = state.pending.pop()
    if (prior === "(") {
      advanceCondition(state, 1)
      return Result.succeed(undefined)
    }
    if (prior !== undefined) state.output.push({ kind: "operator", op: prior })
  }
  return Result.fail("Unmatched condition parenthesis")
}
function consumeConditionOperator(state: ConditionParserState, op: Operator): Result.Result<void, string> {
  if ((op === "!") !== state.needsOperand) return Result.fail("A condition alternates values and operators")
  while (op !== "!") {
    const prior = state.pending.at(-1)
    if (prior === undefined || prior === "(" || precedence[prior] < precedence[op]) break
    state.pending.pop()
    state.output.push({ kind: "operator", op: prior })
  }
  state.pending.push(op)
  state.needsOperand = true
  advanceCondition(state, op.length)
  return Result.succeed(undefined)
}
function consumeConditionOperand(state: ConditionParserState): Result.Result<void, string> {
  if (!state.needsOperand) return Result.fail("A condition needs an operator between values")
  const expression = startsCall(state.remaining) ? leadingCall(state.remaining) : reference.exec(state.remaining)?.[0]
  const scalar = literal.exec(state.remaining)?.[0]
  if (expression !== undefined) {
    state.output.push({ kind: "reference", expression })
    advanceCondition(state, expression.length)
  } else if (scalar !== undefined) {
    state.output.push({ kind: "literal", value: literalValue(scalar) })
    advanceCondition(state, scalar.length)
  } else return Result.fail("A condition uses scoped runtime values, scalar literals and declarative operators only")
  state.needsOperand = false
  return Result.succeed(undefined)
}
function consumeConditionPiece(state: ConditionParserState): Result.Result<void, string> {
  switch (state.remaining[0]) {
    case undefined:
      return Result.fail("Empty condition token")
    case "(":
      if (!state.needsOperand) return Result.fail("A condition needs an operator before a group")
      state.pending.push("(")
      advanceCondition(state, 1)
      return Result.succeed(undefined)
    case ")":
      return closeConditionGroup(state)
  }
  const op = /^(?:&&|\|\||==|!=|<=|>=|<|>|!)/u.exec(state.remaining)?.[0]
  return op !== undefined && isOperator(op) ? consumeConditionOperator(state, op) : consumeConditionOperand(state)
}
function finishCondition(
  state: ConditionParserState,
): Result.Result<readonly [WorkflowConditionToken, ...WorkflowConditionToken[]], string> {
  if (state.needsOperand) return Result.fail("A condition ends with a value")
  while (state.pending.length > 0) {
    const op = state.pending.pop()
    if (op === "(") return Result.fail("Unmatched condition parenthesis")
    if (op !== undefined) state.output.push({ kind: "operator", op })
  }
  const decoded = Schema.decodeUnknownResult(workflowConditionSchema)(state.output)
  return Result.isSuccess(decoded) ? Result.succeed(decoded.success) : Result.fail("Invalid condition program")
}
/**
 * Bounded shunting-yard parser: a data program, never JavaScript eval or generated code.
 */
export function parseWorkflowConditionTokens(
  text: string,
): Result.Result<readonly [WorkflowConditionToken, ...WorkflowConditionToken[]], string> {
  if (text.length > 8192) return Result.fail("A workflow condition has at most 8192 characters")
  const state: ConditionParserState = {
    remaining: text.trim(),
    needsOperand: true,
    output: [],
    pending: [],
  }
  while (state.remaining.length > 0) {
    const consumed = consumeConditionPiece(state)
    if (Result.isFailure(consumed)) return Result.fail(consumed.failure)
    if (state.output.length + state.pending.length > 512) return Result.fail("A condition has at most 512 instructions")
  }
  return finishCondition(state)
}
