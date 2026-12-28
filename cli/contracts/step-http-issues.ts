/** Правила настроек запроса шага (`steps[].http`): что читают их выражения и чей заголовок они пишут. */
import { Predicate, Result } from "effect"
import { parseStepValue, responseReferences, stepValueReferences } from "../../shared/program/business-expressions.js"
import { authHeader } from "../../shared/program/http-settings.js"
import { TRACE_FORM_HEADERS } from "../../shared/program/trace-settings.js"
import { SIGN_PARTS_MAX, signReferences, type StepSign } from "../../shared/program/signing-settings.js"
import { isCorrelationHeader, isTransportHeader } from "../../shared/program/reserved-headers.js"
import type { StepHttp } from "../../shared/program/step-http.js"
import type { BusinessOperationStep } from "./business-operations.js"
import {
  type Issue,
  type Path,
  type StepContext,
  type StepOperationShape,
  referenceIssues,
  secretInput,
} from "./business-step-issues.js"

function expressionIssues(value: unknown, context: StepContext, at: Path): Issue[] {
  if (typeof value === "string" && value.includes("$")) {
    const parsed = parseStepValue(value)
    if (Result.isFailure(parsed)) return [{ path: at, issue: parsed.failure }]
    if (responseReferences(parsed.success).length > 0)
      return [{ path: at, issue: "A request cannot read its own response: take an output of an earlier step" }]
    return stepValueReferences(parsed.success).flatMap((reference) => referenceIssues(reference, context, at))
  }
  return Predicate.isObjectOrArray(value)
    ? Object.entries(value).flatMap(([key, item]) => expressionIssues(item, context, [...at, key]))
    : []
}

/** Свойства есть только у частей, которые есть, а секрет место знает другое: значение части. */
function partsIssues(
  parts: NonNullable<StepHttp["parts"]>,
  operation: StepOperationShape,
  context: StepContext,
  at: Path,
): Issue[] {
  const { body } = operation
  if (body?.kind !== "multipart")
    return [{ path: at, issue: "`parts` describes the parts of a multipart body, and this step has none" }]
  return Object.entries(parts).flatMap(([index, { headers = {}, ...fields }]) => [
    ...(Number(index) < body.value.length
      ? []
      : [{ path: [...at, index], issue: `The payload has ${body.value.length} parts, numbered from 0` }]),
    ...[...Object.values(fields), ...Object.values(headers)].flatMap((text) => {
      const value = parseStepValue(text)
      return Result.isSuccess(value) && stepValueReferences(value.success).some((ref) => secretInput(ref, context))
        ? [{ path: [...at, index], issue: "A secret of a form goes to the value of a part, not to its headers" }]
        : []
    }),
  ])
}

/** `url` заменяет адрес целиком: дописывать к нему нечего, а секрет в адресе попал бы в журналы. */
function urlIssues(
  key: "url" | "form" | "follow",
  url: string,
  step: BusinessOperationStep,
  operation: StepOperationShape,
  context: StepContext,
  at: Path,
): Issue[] {
  const value = parseStepValue(url)
  const secret =
    Result.isSuccess(value) && stepValueReferences(value.success).some((reference) => secretInput(reference, context))
  const extra = step.parameters.find(({ in: place }) => ["path", "query", "querystring"].includes(place))
  return [
    ...(secret ? [{ path: at, issue: "A secret is never placed in the address: put it in a header or the body" }] : []),
    ...(extra === undefined && !operation.path.includes("?") && Object.keys(operation.query).length === 0
      ? []
      : [
          {
            path: at,
            issue: `\`${key}\` is the whole address, so step \`${context.stepId}\` cannot have ${extra === undefined ? "query values" : `the ${extra.in} parameter \`${extra.name}\``} too: drop one of them`,
          },
        ]),
  ]
}

/** `baggage` читают чужие серверы и журналы: секрету там не место. */
function traceIssues(
  { propagation = ["w3c"], baggage = {} }: Exclude<NonNullable<StepHttp["trace"]>, "off">,
  step: BusinessOperationStep,
  operation: StepOperationShape,
  context: StepContext,
  path: Path,
): Issue[] {
  const written = new Set(propagation.flatMap((form) => TRACE_FORM_HEADERS[form]))
  const own = writtenHeaders(step, operation).find((name) => written.has(name))
  return [
    ...Object.entries(baggage).flatMap(([name, text]) =>
      isSecret(text, context)
        ? [
            {
              path: [...path, "http", "trace", "baggage", name],
              issue: "A secret is never put in `baggage`: every service on the way reads and logs it",
            },
          ]
        : [],
    ),
    ...(own === undefined
      ? []
      : [
          {
            path: [...path, "http", "trace"],
            issue: `\`trace\` writes the ${own} header, and step \`${context.stepId}\` writes it too: drop the header, or set \`trace: off\` on this step`,
          },
        ]),
  ]
}

const isSecret = (text: string, context: StepContext): boolean => {
  const value = parseStepValue(text)
  return Result.isSuccess(value) && stepValueReferences(value.success).some((ref) => secretInput(ref, context))
}

/** Все заголовки, которые шаг пишет сам. */
const writtenHeaders = (step: BusinessOperationStep, operation: StepOperationShape): readonly string[] =>
  [
    ...Object.keys(operation.headers),
    ...operation.secrets.flatMap(({ placement }) => (placement.kind === "header" ? [placement.name] : [])),
    ...step.parameters.flatMap((parameter) => (parameter.in === "header" ? [parameter.name] : [])),
  ].map((name) => name.toLowerCase())

function compressionIssues(step: BusinessOperationStep, operation: StepOperationShape, at: Path): Issue[] {
  if (operation.body === undefined)
    return [{ path: at, issue: "`requestCompression` compresses the body of the request, and this step sends none" }]
  return writtenHeaders(step, operation).includes("content-encoding")
    ? [
        {
          path: at,
          issue: "`requestCompression` writes the Content-Encoding header, and the step writes it too: drop one",
        },
      ]
    : []
}

/** Форма и ссылка делают запрос целиком: своё тело и другой адрес рядом с ними потерялись бы. */
function pageRequestIssues(
  key: "form" | "follow",
  { http = {} }: BusinessOperationStep,
  { method, body }: StepOperationShape,
  context: StepContext,
  at: Path,
): Issue[] {
  const others = (["url", "form", "follow", "parts"] as const).filter(
    (name) => name !== key && http[name] !== undefined,
  )
  return [
    ...others.map((name) => ({ path: at, issue: `\`${key}\` and \`${name}\` do not go together: drop one of them` })),
    ...(body === undefined ? [] : [{ path: at, issue: `\`${key}\` makes the body itself: drop \`requestBody\`` }]),
    ...(key === "form" && method !== "GET" && method !== "POST"
      ? [{ path: at, issue: `A form is sent with GET or POST, and the operation is ${method}` }]
      : []),
    ...(key === "form" && method === "GET"
      ? Object.entries(http.form?.fields ?? {}).flatMap(([name, value]) =>
          typeof value === "string" && isSecret(value, context)
            ? [
                {
                  path: [...at, "fields", name],
                  issue: "This form goes in the address, and a secret is never placed there",
                },
              ]
            : [],
        )
      : []),
  ]
}

/** Подпись считается последней: что она читает, должно быть готово, а что меняет — не входить в неё саму. */
function signIssues(
  sign: StepSign,
  step: BusinessOperationStep,
  operation: StepOperationShape,
  context: StepContext,
  at: Path,
): Issue[] {
  const texts = [
    { text: sign.message, at: [...at, "message"], query: false },
    ...sign.into.map((place, index) => ({
      text: place.value ?? "$sign.signature",
      at: [...at, "into", index, "value"],
      query: "query" in place,
    })),
  ]
  const headers = sign.into.flatMap((place) => ("header" in place ? [place.header.toLowerCase()] : []))
  const edits = sign.into.some((place) => "body" in place)
  const taken = new Set([
    ...writtenHeaders(step, operation),
    ...(step.http?.auth === undefined ? [] : [authHeader(step.http.auth).toLowerCase()]),
  ])
  const clash = headers.find((name) => taken.has(name) || isTransportHeader(name) || isCorrelationHeader(name))
  const reads = signReferences(sign.message).own
  const issue = (place: Path, text: string): Issue => ({ path: place, issue: text })
  return [
    ...(step.voice !== undefined || step.grpc !== undefined
      ? [issue(at, "`sign` works on HTTP and WebSocket requests, not on a gRPC or voice step")]
      : []),
    ...texts.flatMap(({ text, at: place, query }) => {
      const { own, rest, unknown } = signReferences(text)
      if (unknown !== undefined)
        return [
          issue(
            place,
            `\`sign\` does not know ${unknown}: it has $request.method, .path, .query, .url, .header.<name>, .body, .body_sha256 and $sign.unix, .unix_ms, .datetime, .nonce, .signature, outside of $fn calls`,
          ),
        ]
      return [
        ...expressionIssues(rest, context, place),
        ...(own.length > SIGN_PARTS_MAX ? [issue(place, `A signed text has at most ${SIGN_PARTS_MAX} parts`)] : []),
        ...(query && isSecret(rest, context)
          ? [issue(place, "A secret is never placed in the address: put it in a header or the body")]
          : []),
      ]
    }),
    ...(reads.includes("$sign.signature")
      ? [issue([...at, "message"], "The message cannot contain its own signature")]
      : []),
    ...headers.flatMap((name) =>
      reads.some((reference) => reference.toLowerCase() === `$request.header.${name}`)
        ? [
            issue(
              [...at, "message"],
              `\`sign.into\` writes the ${name} header after the signature: put its value into the message, not $request.header.${name}`,
            ),
          ]
        : [],
    ),
    ...(clash === undefined
      ? []
      : [
          issue(
            [...at, "into"],
            `\`sign\` writes the ${clash} header, and the step or the client writes it too: name another one`,
          ),
        ]),
    ...(edits ? bodySignIssues(sign, step, operation, at) : []),
  ]
}

/** Подпись внутри тела меняет то, что ещё не подписано: сжатые байты и хеш тела с ней не сойдутся. */
function bodySignIssues(sign: StepSign, step: BusinessOperationStep, { body }: StepOperationShape, at: Path): Issue[] {
  if (body?.kind !== "json") return [{ path: [...at, "into"], issue: "A signature goes only into a JSON body" }]
  const cycle =
    step.http?.requestCompression !== undefined && sign.bodyBytes !== "uncompressed"
      ? "with `requestCompression` it cannot sign the compressed bytes: write `bodyBytes: uncompressed`"
      : sign.into.some(
            ({ value = "" }) => value.includes("$request.body") || value.includes("$request.header.content-length"),
          ) || sign.message.includes("$request.header.content-length")
        ? "nothing else may carry the body, its hash or its length"
        : undefined
  return cycle === undefined
    ? []
    : [{ path: [...at, "into"], issue: `The signature changes the body it stands in: ${cycle}` }]
}

export function stepHttpIssues(
  step: BusinessOperationStep,
  operation: StepOperationShape,
  context: StepContext,
  path: Path,
): Issue[] {
  const { http } = step
  if (http === undefined) return []
  const issues = [
    ...expressionIssues({ ...http, sign: undefined }, context, [...path, "http"]),
    ...(http.sign === undefined ? [] : signIssues(http.sign, step, operation, context, [...path, "http", "sign"])),
    ...(http.host === undefined || step.voice === undefined
      ? []
      : [
          {
            path: [...path, "http", "host"],
            issue: "`host` is for HTTP and WebSocket requests, not for a voice step",
          },
        ]),
    ...(http.host === undefined || http.resources === undefined
      ? []
      : [
          {
            path: [...path, "http", "resources"],
            issue: "`resources` follows the addresses of the page, and `host` hides the real one: drop one of them",
          },
        ]),
    ...(http.host === undefined || http.url === undefined
      ? []
      : [{ path: [...path, "http", "host"], issue: "`url` names the host itself: drop `host`" }]),
    ...(http.url === undefined ? [] : urlIssues("url", http.url, step, operation, context, [...path, "http", "url"])),
    ...(["form", "follow"] as const).flatMap((key) =>
      http[key] === undefined
        ? []
        : [
            ...urlIssues(key, http[key].from, step, operation, context, [...path, "http", key]),
            ...pageRequestIssues(key, step, operation, context, [...path, "http", key]),
          ],
    ),
    ...(http.parts === undefined ? [] : partsIssues(http.parts, operation, context, [...path, "http", "parts"])),
    ...(http.expectContinue === undefined || operation.body !== undefined || http.form !== undefined
      ? []
      : [
          {
            path: [...path, "http", "expectContinue"],
            issue: "`expectContinue` holds back the body of the request, and this step sends none",
          },
        ]),
    ...(http.requestCompression === undefined
      ? []
      : compressionIssues(step, operation, [...path, "http", "requestCompression"])),
  ]
  if (http.trace !== undefined && http.trace !== "off")
    issues.push(...traceIssues(http.trace, step, operation, context, path))
  if (http.auth === undefined) return issues
  if (http.auth.type === "digest" && (step.websocket !== undefined || step.voice !== undefined))
    return [
      ...issues,
      {
        path: [...path, "http", "auth"],
        issue: "`auth: {type: digest}` works on ordinary and streaming requests, not on a WebSocket or voice step",
      },
    ]
  if (http.auth.type === "aws-sigv4") {
    const at = [...path, "http", "auth"]
    if (http.sign !== undefined)
      return [
        ...issues,
        {
          path: at,
          issue: "`auth: {type: aws-sigv4}` and `sign` both sign last: keep one, `sign: none` removes an inherited one",
        },
      ]
    if (step.voice !== undefined || step.grpc !== undefined)
      return [
        ...issues,
        {
          path: at,
          issue: "`auth: {type: aws-sigv4}` works on HTTP and WebSocket requests, not on a gRPC or voice step",
        },
      ]
  }
  const name = authHeader(http.auth)
  return writtenHeaders(step, operation).includes(name.toLowerCase())
    ? [
        ...issues,
        {
          path: [...path, "http", "auth"],
          issue: `\`auth\` writes the ${name} header, and step \`${context.stepId}\` writes it too: drop the header, or set \`auth: none\` on this step`,
        },
      ]
    : issues
}
