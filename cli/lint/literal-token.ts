import { Predicate } from "effect"
import { isUuid } from "../import/path-template.js"
import { secretKind } from "../import/secrets.js"
import { type LintStep, requestSteps, type Rule } from "./rule.js"

type Literal = Readonly<{ at: "path" | "query" | "header" | "cookie" | "json"; name: string; value: string }>

const isReference = (value: string) => value.startsWith("$") || value.includes("{$")

/** Имя поля здесь не важно: пароль с обычным видом — забота `literal_secret`. */
const looksRecorded = ({ at, value }: Literal): boolean =>
  !isReference(value) && (isUuid(value) || secretKind("", value, at) !== undefined)

function leaves(value: unknown, path: string): readonly Literal[] {
  if (typeof value === "string") return [{ at: "json", name: `body ${path}`, value }]
  return Predicate.isObjectOrArray(value)
    ? Object.entries(value).flatMap(([key, item]) => leaves(item, `${path}/${key}`))
    : []
}

function literalsOf({ step, operation }: LintStep): readonly Literal[] {
  const replaced = new Set(step.replacements.map(({ target }) => `body ${target}`))
  return [
    ...operation.path.split("/").map((value): Literal => ({ at: "path", name: "path", value })),
    ...Object.entries(operation.query).map(([name, value]): Literal => ({ at: "query", name: `query ${name}`, value })),
    ...Object.entries(operation.headers).map(
      ([name, value]): Literal => ({ at: "header", name: `header ${name}`, value }),
    ),
    ...step.parameters.flatMap((parameter): Literal[] =>
      typeof parameter.value === "string" && parameter.in !== "querystring"
        ? [{ at: parameter.in, name: `${parameter.in} ${parameter.name}`, value: parameter.value }]
        : [],
    ),
    ...(operation.body === undefined || operation.body.kind === "text" ? [] : leaves(operation.body.value, "")).filter(
      ({ name }) => !replaced.has(name),
    ),
  ]
}

/** Значение, записанное с чужого сеанса: оно устарело или принадлежит одному пользователю. */
export const literalToken: Rule = (folder) =>
  requestSteps(folder).flatMap((step) =>
    [...new Set(literalsOf(step).flatMap((literal) => (looksRecorded(literal) ? [literal.name] : [])))].map((name) => ({
      place: `${step.place} ${name}`,
      message:
        "the value looks like a recorded token or id; take it from an earlier step's output, a LOAD/data row or a secret",
    })),
  )
