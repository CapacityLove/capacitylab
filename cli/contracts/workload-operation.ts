/** One HTTP operation of a Workload: its request, expected statuses, business refusals and their rules. */
import { PROTOBUF_CONTENT_TYPE } from "../../shared/program/program.js"
import { Schema } from "effect"
import { isFormContentType } from "../../shared/program/request-forms.js"
import { ACCOUNT_SECRET_LIMIT, SESSION_COOKIE_GUIDANCE, secretRefSchema } from "../../shared/program/secrets.js"
import {
  BODYLESS_METHODS,
  businessRefusalSchema,
  expectedStatusesSchema,
  graphqlRuleSchema,
  cloudServiceSchema,
  soapRuleSchema,
  httpMethodSchema,
  maxResponseBytesBounds,
  maxResponseBytesSchema,
  requestBodySchema,
} from "../../shared/program/operation.js"
import { responseCheckSchema } from "../../shared/program/response-checks.js"
import { httpHeaderNameSchema } from "../../shared/program/http-header-name.js"
import { correlationLiteralIssue, isTransportHeader } from "../../shared/program/reserved-headers.js"
import { trimmedString, withDefault } from "../../shared/program/effect-schema-primitives.js"
import { externalHttpPath } from "./url-path.js"
import { AGGREGATE_SCOPE, jsonPointerValue } from "../../shared/program/ids.js"
import { authRefusalStatus } from "./request-error-class.js"
import {
  businessOperationBounds,
  secretBodyTarget,
  SECRET_LOOKING_HEADER,
  workloadOperationIdSchema,
} from "./business-operations.js"

/**
 * The bounds of a Workload: the name length, the operation count, the mix weights, the
 * `maxResponseBytes` bounds and the business operation bounds.
 */
export const workloadBounds = {
  nameMaxLength: 240,
  operations: 100,
  mixWeight: { minimum: 1, maximum: 1000 },
  maxResponseBytes: maxResponseBytesBounds,
  businessOperations: businessOperationBounds,
} as const
/** The longest header or query value of an operation. */
export const operationValueMaxLength = 4096
const headerValueSchema = Schema.String.check(
  Schema.isMaxLength(operationValueMaxLength),
  Schema.makeFilter((value) => !/[\r\n]/u.test(value), {
    message: "Header values cannot contain CR or LF",
  }),
)
const queryNameSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
const queryValueSchema = Schema.String.check(Schema.isMaxLength(operationValueMaxLength))
/** A path template without a query: the query is its own field so nothing hides in the URL. */
const pathTemplateSchema = externalHttpPath.check(
  Schema.makeFilter((value) => !value.includes("?") || "Declare the query in `query`, not the path"),
)
/** The request fields of an operation. */
export const operationRequestFields = {
  method: httpMethodSchema,
  path: pathTemplateSchema,
  query: withDefault(Schema.Record(queryNameSchema, queryValueSchema), {}),
  headers: Schema.Record(httpHeaderNameSchema, headerValueSchema),
  body: Schema.optionalKey(requestBodySchema),
  /** A WebSocket session on this path (GET upgraded with 101); its body holds the messages it sends. */
  websocket: Schema.optionalKey(Schema.Literal(true)),
  expectedStatuses: expectedStatusesSchema,
  responseChecks: Schema.Array(responseCheckSchema)
    .check(Schema.isMaxLength(50))
    .pipe((schema) => withDefault(schema, [])),
  /** Expected business outcomes; empty when the operation declares none. */
  businessRefusals: Schema.Array(businessRefusalSchema)
    .check(Schema.isMaxLength(10))
    .pipe((schema) => withDefault(schema, [])),
  /** At most `ACCOUNT_SECRET_LIMIT` secret references. */
  secrets: Schema.Array(secretRefSchema).check(Schema.isMaxLength(ACCOUNT_SECRET_LIMIT)),
} as const
/**
 * An operation's business name in the customer's language, e.g. «Оформить заказ»: what every
 * report shows. `id` stays the stable key; the name is never part of a request.
 */
export const operationNameSchema = trimmedString(1, 80)

const workloadOperationStruct = Schema.Struct({
  id: workloadOperationIdSchema,
  name: operationNameSchema,
  source: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u))),
  ...operationRequestFields,
  maxResponseBytes: Schema.optionalKey(maxResponseBytesSchema),
  graphql: Schema.optionalKey(graphqlRuleSchema),
  soap: Schema.optionalKey(soapRuleSchema),
  cloud: Schema.optionalKey(cloudServiceSchema),
})
/** The request shape every consumer of an operation reads. */
type WorkloadOperationShape = Schema.Struct<typeof operationRequestFields>["Type"]

const JSON_CONTENT_TYPE = /^application\/(?:(?:[a-z0-9.+-]*\+)?json|x-amz-json-1\.[01])(?:\s*;|$)/iu

/** Unique refusal ids, no body match on HEAD, and no unmatched refusal on a success status. */
function businessRefusalIssues(operation: WorkloadOperationShape): Schema.FilterIssue[] {
  const issues: Schema.FilterIssue[] = []
  const refusalIds = new Set<string>()
  for (const [index, refusal] of operation.businessRefusals.entries()) {
    if (refusalIds.has(refusal.id))
      issues.push({
        path: ["businessRefusals", index, "id"],
        issue: "Business refusal ids are unique within an operation",
      })
    refusalIds.add(refusal.id)
    if (operation.method === "HEAD" && refusal.match)
      issues.push({
        path: ["businessRefusals", index, "match"],
        issue: "HEAD cannot match a response body",
      })
    if (
      refusal.statuses.some(
        (status) => !((status >= 200 && status < 300) || (status >= 400 && status < 500)) || authRefusalStatus(status),
      )
    )
      issues.push({
        path: ["businessRefusals", index, "statuses"],
        issue: "A business refusal answers with 2xx or 4xx, never a server error, a redirect or 401/403",
      })
    if (!refusal.match && refusal.statuses.some((status) => operation.expectedStatuses.includes(status)))
      issues.push({
        path: ["businessRefusals", index, "statuses"],
        issue: "A business refusal on an expected status needs a `match` that tells it from a success",
      })
  }
  return issues
}

/**
 * The operation rules (no literal secret-bearing or hop-by-hop header, no body on GET or HEAD, no
 * body checks on HEAD, a JSON body only with a JSON Content-Type), plus the placement rules of
 * `SecretRef`: a header reference fills a header the operation does not
 * also declare literally, at most once; a JSON body reference names an existing string leaf of a
 * `json` body; a text body carries no reference.
 */
export function workloadOperationIssues(operation: WorkloadOperationShape): ReadonlyArray<Schema.FilterIssue> {
  return [
    ...headerIssues(operation),
    ...methodIssues(operation),
    ...businessRefusalIssues(operation),
    ...contentTypeIssues(operation),
    ...secretPlacementIssues(operation),
  ]
}

/** No literal secret-bearing header, no hop-by-hop or origin-routing header, none the run writes itself. */
function headerIssues(operation: WorkloadOperationShape): Schema.FilterIssue[] {
  return Object.keys(operation.headers).flatMap((header) => [
    ...[correlationLiteralIssue(header)].flatMap((issue) =>
      issue === undefined ? [] : [{ path: ["headers", header], issue }],
    ),
    ...(SECRET_LOOKING_HEADER.test(header)
      ? [
          {
            path: ["headers", header],
            issue:
              header.toLowerCase() === "cookie"
                ? SESSION_COOKIE_GUIDANCE
                : "A secret-bearing header must use a secret reference, never a literal value",
          },
        ]
      : []),
    ...(isTransportHeader(header)
      ? [
          {
            path: ["headers", header],
            issue: "Hop-by-hop and origin-routing headers are not allowed",
          },
        ]
      : []),
  ])
}

/** HEAD and TRACE carry no body; HEAD has no body to check. */
function methodIssues(operation: WorkloadOperationShape): Schema.FilterIssue[] {
  const issues: Schema.FilterIssue[] = []
  if (BODYLESS_METHODS.includes(operation.method) && operation.body && operation.websocket !== true)
    issues.push({ path: ["body"], issue: `${operation.method} cannot declare a body` })
  if (operation.method === "HEAD" && operation.responseChecks.length > 0)
    issues.push({ path: ["responseChecks"], issue: "HEAD cannot declare body checks" })
  return issues
}

/** A JSON body is sent with an application/json Content-Type. */
function contentTypeIssues(operation: WorkloadOperationShape): Schema.FilterIssue[] {
  const kind = operation.body?.kind
  if (kind === "multipart" || kind === "urlencoded") {
    const declared = Object.entries(operation.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1]
    return declared !== undefined && isFormContentType(kind, declared.toLowerCase())
      ? []
      : [
          {
            path: ["headers"],
            issue: "Declare the form Content-Type without parameters; the harness owns the multipart boundary",
          },
        ]
  }
  const declared = Object.entries(operation.headers).some(
    ([name, value]) =>
      name.toLowerCase() === "content-type" &&
      (JSON_CONTENT_TYPE.test(value) || PROTOBUF_CONTENT_TYPE.test(value) || /^application\/grpc[+;]/iu.test(value)),
  )
  return operation.body?.kind === "json" && !declared
    ? [{ path: ["headers"], issue: "JSON operations require an application/json Content-Type" }]
    : []
}

/** Each secret fills its own placement: a whole header not also literal, or a JSON string leaf. */
function secretPlacementIssues(operation: WorkloadOperationShape): Schema.FilterIssue[] {
  const literalHeaders = new Set(Object.keys(operation.headers).map((name) => name.toLowerCase()))
  const placed = new Set<string>()
  const issues: Schema.FilterIssue[] = []
  for (const [index, reference] of operation.secrets.entries()) {
    const path = ["secrets", index, "placement"]
    const { placement } = reference
    const key =
      placement.kind === "header" ? `header:${placement.name.toLowerCase()}` : `json_body:${placement.pointer}`
    if (placed.has(key)) issues.push({ path, issue: "Two secret references cannot fill the same placement" })
    placed.add(key)
    const issue =
      placement.kind === "header"
        ? literalHeaders.has(placement.name.toLowerCase())
          ? "A secret fills a whole header value; the header cannot also be declared literally"
          : undefined
        : operation.body !== undefined && secretBodyTarget(operation.body.kind, placement.pointer)
          ? typeof jsonPointerValue(operation.body.value, placement.pointer) !== "string"
            ? "A body secret must replace a whole existing string value at its pointer"
            : undefined
          : "A secret can be placed only in a request header, a JSON body string or a form field's text value, never in a text body, a file, the path or the query"
    if (issue !== undefined) issues.push({ path, issue })
  }
  return issues
}

/** One Workload operation: its id and request shape. */
export const workloadOperationSchema = workloadOperationStruct.check(
  Schema.makeFilter((operation) => [
    ...(operation.id === AGGREGATE_SCOPE
      ? [{ path: ["id"], issue: `The operation id "${AGGREGATE_SCOPE}" is reserved` }]
      : []),
    ...workloadOperationIssues(operation),
  ]),
)
export type WorkloadOperation = typeof workloadOperationSchema.Type
