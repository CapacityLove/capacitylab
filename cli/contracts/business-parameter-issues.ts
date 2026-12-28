/** The parameter rules of a business operation step: path, query, header and cookie values. */
import { Predicate, Result } from "effect"
import { isHttpHeaderName } from "../../shared/program/http-header-name.js"
import { correlationLiteralIssue, isTransportHeader } from "../../shared/program/reserved-headers.js"
import {
  SECRET_LOOKING_HEADER,
  type StepValue,
  parameterItems,
  responseReferences,
  stepValueReferences,
  parseStepValue,
} from "../../shared/program/business-expressions.js"
import type { BusinessOperationStep } from "./business-operations.js"
import {
  type StepOperationShape,
  pathPlaceholders,
  pathLiteralIssue,
  type Issue,
  type Path,
  type StepContext,
  wholeSecret,
  referenceIssues,
  secretInput,
} from "./business-step-issues.js"

type StepParameter = BusinessOperationStep["parameters"][number]
/** What a step's parameters may not fill twice or override: the operation's own headers. */
type HeaderFills = Readonly<{ literal: ReadonlySet<string>; secret: ReadonlySet<string> }>

/** The value rules of one parameter: a scalar literal or a reference; secrets only in headers. */
function parameterValueIssues(parameter: StepParameter, value: StepValue, context: StepContext, place: Path): Issue[] {
  const issues: Issue[] = []
  if (value.kind === "literal") {
    if (value.value === null)
      issues.push({
        path: place,
        issue: `A ${parameter.in} value is a string, a number or a boolean`,
      })
    return issues
  }
  if (responseReferences(value).length > 0)
    return [{ path: place, issue: "A request cannot read its own response: take an output of an earlier step" }]
  const references = stepValueReferences(value)
  for (const reference of references) issues.push(...referenceIssues(reference, context, place))
  const secrets = references.filter((reference) => secretInput(reference, context))
  if (secrets.length === 0) return issues
  if (value.kind === "selection")
    issues.push({
      path: place,
      issue: "An AccountSecret cannot be selected or transformed",
    })
  if (parameter.in !== "header" && parameter.in !== "cookie")
    issues.push({
      path: place,
      issue:
        "A secret is placed only in a header, cookie, JSON body string or form field value, never in the path or the query",
    })
  if (secrets.some((reference) => !wholeSecret(reference, context)))
    issues.push({ path: place, issue: "A secret is placed whole, without a pointer" })
  if (value.kind === "interpolated" && !secretHeaderTemplate(value, context))
    issues.push({
      path: place,
      issue:
        "An AccountSecret header interpolates one whole secret after a literal prefix, without a suffix or other values",
    })
  return issues
}

function secretHeaderTemplate(value: Extract<StepValue, { kind: "interpolated" }>, context: StepContext): boolean {
  const parts = value.parts
  const last = parts[parts.length - 1]
  return (
    last?.kind === "input" &&
    secretInput(last, context) &&
    wholeSecret(last, context) &&
    parts.slice(0, -1).every((part) => part.kind === "literal" && !/[$\r\n{}]/u.test(part.text))
  )
}

/** A header parameter: an HTTP token the operation does not fill, never a literal credential. */
function headerParameterIssues(
  parameter: StepParameter,
  value: StepValue,
  operationId: string,
  fills: HeaderFills,
  at: Path,
): Issue[] {
  const issues: Issue[] = []
  const name = parameter.name.toLowerCase()
  if (!isHttpHeaderName(parameter.name)) issues.push({ path: [...at, "name"], issue: "A header name is an HTTP token" })
  if (isTransportHeader(parameter.name))
    issues.push({
      path: [...at, "name"],
      issue: "Hop-by-hop and origin-routing headers are not allowed",
    })
  if (fills.literal.has(name) || fills.secret.has(name))
    issues.push({
      path: [...at, "name"],
      issue: `Operation \`${operationId}\` already fills header \`${parameter.name}\`${fills.secret.has(name) ? " with a secret" : ""}; a step cannot override it`,
    })
  if (value.kind !== "literal") return issues
  const correlation = correlationLiteralIssue(parameter.name)
  if (correlation !== undefined) issues.push({ path: [...at, "name"], issue: correlation })
  if (SECRET_LOOKING_HEADER.test(parameter.name))
    issues.push({
      path: [...at, "value"],
      issue: "A secret-bearing header takes a secret input or an earlier step's output, never a literal",
    })
  if (/[\r\n]/u.test(String(value.value)))
    issues.push({ path: [...at, "value"], issue: "Header values cannot contain CR or LF" })
  return issues
}

function querystringParameterIssues(
  value: StepValue,
  step: BusinessOperationStep,
  operation: StepOperationShape,
  at: Path,
): Issue[] {
  if (
    Object.keys(operation.query).length > 0 ||
    operation.path.includes("?") ||
    step.parameters.some((other) => other.in === "query") ||
    step.parameters.filter((other) => other.in === "querystring").length > 1
  )
    return [{ path: [...at], issue: "One complete querystring cannot coexist with query parameters" }]
  if (
    value.kind === "literal" &&
    (typeof value.value !== "string" || /[#\r\n]/u.test(value.value) || value.value.includes("\0"))
  )
    return [
      {
        path: [...at, "value"],
        issue: "A querystring is a complete string without a fragment or control characters",
      },
    ]
  return []
}
function cookieParameterIssues(parameter: StepParameter, value: StepValue, at: Path): Issue[] {
  if (!isHttpHeaderName(parameter.name)) return [{ path: [...at, "name"], issue: "A cookie name is an HTTP token" }]
  if (
    value.kind === "literal" &&
    (typeof value.value !== "string" ||
      /[^\u0021\u0023-\u002b\u002d-\u003a\u003c-\u005b\u005d-\u007e]/u.test(value.value))
  )
    return [{ path: [...at, "value"], issue: "A cookie value uses RFC 6265 cookie octets" }]
  if (value.kind === "literal" && SECRET_LOOKING_HEADER.test(parameter.name))
    return [
      {
        path: [...at, "value"],
        issue: "A credential cookie takes a secret input or a previous response output",
      },
    ]
  return []
}

/** The rules of one parameter by where it goes; a path parameter counts toward its placeholder. */
function placedParameterIssues(
  parameter: StepParameter,
  value: StepValue,
  step: BusinessOperationStep,
  operation: StepOperationShape,
  fills: HeaderFills,
  at: Path,
): Issue[] {
  switch (parameter.in) {
    case "path": {
      if (!pathPlaceholders(operation.path).includes(parameter.name))
        return [
          {
            path: [...at, "name"],
            issue: `The path \`${operation.path}\` of operation \`${step.operationId}\` has no placeholder \`{${parameter.name}}\``,
          },
        ]
      const issue = value.kind === "literal" ? pathLiteralIssue(value.value) : undefined
      return issue === undefined ? [] : [{ path: [...at, "value"], issue }]
    }
    case "query":
      return Object.hasOwn(operation.query, parameter.name)
        ? [
            {
              path: [...at, "name"],
              issue: `Operation \`${step.operationId}\` already declares the query value \`${parameter.name}\`; remove it there or here`,
            },
          ]
        : []
    case "querystring":
      return querystringParameterIssues(value, step, operation, at)
    case "cookie":
      return cookieParameterIssues(parameter, value, at)
    case "header":
      return headerParameterIssues(parameter, value, step.operationId, fills, at)
  }
}

/** Each path placeholder of the operation is filled by exactly one path parameter. */
function placeholderIssues(
  step: BusinessOperationStep,
  operation: StepOperationShape,
  context: StepContext,
  path: Path,
): Issue[] {
  return pathPlaceholders(operation.path).flatMap((placeholder) => {
    const count = step.parameters.filter(
      (parameter) => parameter.in === "path" && parameter.name === placeholder,
    ).length
    if (count === 1) return []
    return [
      {
        path: [...path, "parameters"],
        issue:
          count === 0
            ? `The placeholder \`{${placeholder}}\` of path \`${operation.path}\` in step \`${context.stepId}\` is not filled; add a \`path\` parameter \`${placeholder}\``
            : `The placeholder \`{${placeholder}}\` of path \`${operation.path}\` is filled ${count} times; fill it exactly once`,
      },
    ]
  })
}

/** The parameter rules of one step: `(name, in)` unique, header names without case. */
export function parameterIssues(
  step: BusinessOperationStep,
  operation: StepOperationShape,
  context: StepContext,
  path: Path,
): Issue[] {
  const issues: Issue[] = []
  const seen = new Set<string>()
  const fills: HeaderFills = {
    literal: new Set(Object.keys(operation.headers).map((name) => name.toLowerCase())),
    secret: new Set(
      operation.secrets.flatMap((reference) =>
        reference.placement.kind === "header" ? [reference.placement.name.toLowerCase()] : [],
      ),
    ),
  }
  for (const [index, parameter] of step.parameters.entries()) {
    const at = [...path, "parameters", index]
    const name = parameter.in === "header" ? parameter.name.toLowerCase() : parameter.name
    const key = `${parameter.in}:${name}`
    if (seen.has(key))
      issues.push({
        path: [...at, "name"],
        issue: `${parameter.in} parameter \`${parameter.name}\` is filled twice; keep one`,
      })
    seen.add(key)
    const list = Array.isArray(parameter.value)
    // Метаданные gRPC повторяются по спецификации, прочие заголовки шлют одно значение.
    if (list && parameter.in !== "query" && !(parameter.in === "header" && step.grpc))
      issues.push({
        path: [...at, "value"],
        issue: `Only a query parameter takes a list of values, not a ${parameter.in} one`,
      })
    const items = parameterItems(parameter.value).flatMap((item) => Result.getOrUndefined(parseStepValue(item)) ?? [])
    for (const [item, value] of items.entries())
      issues.push(...parameterValueIssues(parameter, value, context, [...at, "value", ...(list ? [item] : [])]))
    const [first] = items
    if (first !== undefined || list)
      issues.push(
        ...placedParameterIssues(parameter, first ?? { kind: "literal", value: "" }, step, operation, fills, at),
      )
  }
  // С готовым адресом путь операции — только имя, заполнять его нечем.
  if ([step.http?.url, step.http?.form, step.http?.follow].every(Predicate.isUndefined))
    issues.push(...placeholderIssues(step, operation, context, path))
  return issues
}
