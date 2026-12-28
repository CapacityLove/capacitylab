// Шаг SOAP (`x-capacitylab-load.soap`): конверт пишется здесь, а в план идёт обычный POST с текстом.
import { Predicate, Result, Schema } from "effect"
import { SaxesParser } from "saxes"
import { ARAZZO_LOAD_KEY, jsonPointer, type RefusalIssue } from "../contracts/index.js"
import { insertionsOf } from "../../shared/program/functions.js"
import type { Path } from "./arazzo-document.js"

const MAX_FRAGMENT_BYTES = 1024 * 1024
const ENVELOPES = {
  "1.1": "http://schemas.xmlsoap.org/soap/envelope/",
  "1.2": "http://www.w3.org/2003/05/soap-envelope",
} as const
const PREFIX = "soapenv"

const fragment = Schema.String.check(
  Schema.makeFilter(
    (text: string) => Buffer.byteLength(text) <= MAX_FRAGMENT_BYTES || "A part of a SOAP message is at most 1 MiB",
  ),
)
export const authoredSoapSchema = Schema.Struct({
  version: Schema.Literals(["1.1", "1.2"]),
  /** Стоит в кавычках заголовка. */
  action: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\x21\x23-\x5b\x5d-\x7e]{0,1024}$/u))),
  namespaces: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^(?!xml)[A-Za-z_][\w.-]{0,63}$/iu)),
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    ),
  ),
  header: Schema.optionalKey(fragment),
  body: fragment,
  expectFault: Schema.optionalKey(Schema.Boolean),
})
export type AuthoredSoap = typeof authoredSoapSchema.Type
/** `{xml: $inputs.fragment}` — готовый кусок XML, он вставляется как есть. */
const RAW = /\{xml:\s*(\$[^{}]+)\}/gu

const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")

/** Кусок, где значения экранирует движок, а куски `{xml: …}` стоят как есть. */
function withValues(text: string): string {
  const raw: string[] = []
  const marked = text.replaceAll(RAW, (_, expression: string) => `\u0000${raw.push(expression.trim()) - 1}\u0000`)
  let out = ""
  let from = 0
  for (const { index, length, expression } of insertionsOf(marked)) {
    out += `${marked.slice(from, index)}{$fn.xml_escape($fn.string(${expression}))}`
    from = index + length
  }
  // Знак NUL в XML запрещён, поэтому своим он не был.
  return (out + marked.slice(from)).replaceAll(/\0(\d+)\0/gu, (_, at: string) => `{${raw[Number(at)]!}}`)
}

/** Первая ошибка XML, если на место значений поставить слово. */
function xmlIssue(text: string): string | undefined {
  const plain = text.replaceAll(RAW, "x")
  const sample = insertionsOf(plain).reduceRight(
    (done, { index, length }) => `${done.slice(0, index)}x${done.slice(index + length)}`,
    plain,
  )
  const parser = new SaxesParser({ xmlns: true })
  let issue: string | undefined
  parser.on("error", (error) => {
    issue ??= error.message.replace(/^\d+:\d+: /u, "")
  })
  parser.write(sample).close()
  return issue
}

function envelopeOf({ version, namespaces = {}, header, body }: AuthoredSoap, part: (text: string) => string): string {
  const spaces = Object.entries(namespaces).map(([prefix, uri]) => ` xmlns:${prefix}="${escaped(uri)}"`)
  return (
    `<?xml version="1.0" encoding="utf-8"?><${PREFIX}:Envelope xmlns:${PREFIX}="${ENVELOPES[version]}"${spaces.join("")}>` +
    (header === undefined ? "" : `<${PREFIX}:Header>${part(header)}</${PREFIX}:Header>`) +
    `<${PREFIX}:Body>${part(body)}</${PREFIX}:Body></${PREFIX}:Envelope>`
  )
}

const decodeSoap = Schema.decodeUnknownResult(authoredSoapSchema, { onExcessProperty: "error" })

/** Документ, где тело и заголовки шагов SOAP уже написаны. */
export function writeSoapBodies(document: unknown) {
  const issues: RefusalIssue[] = []
  const written = new Set<string>()
  const step = (value: Record<string, unknown>, at: Path): Record<string, unknown> => {
    const block = value[ARAZZO_LOAD_KEY]
    const authored = Predicate.isObject(block) ? (block as Record<string, unknown>)["soap"] : undefined
    if (authored === undefined) return value
    const decoded = decodeSoap(authored)
    // Форму блока назовёт схема настроек.
    if (Result.isFailure(decoded)) return value
    const soap = decoded.success
    const refuse = (path: Path, message: string) => {
      issues.push({ pointer: jsonPointer([...at, ...path]), message })
      return value
    }
    if (value["requestBody"] !== undefined)
      return refuse(["requestBody"], "A SOAP step writes its body itself: drop `requestBody`")
    const { operationPath } = value
    if (typeof operationPath === "string" && !operationPath.endsWith("/post"))
      return refuse(["operationPath"], "A SOAP step is a POST")
    const parameters = Array.isArray(value["parameters"]) ? (value["parameters"] as Record<string, unknown>[]) : []
    const own = parameters.findIndex(
      ({ in: place, name }) => place === "header" && /^(?:content-type|soapaction)$/iu.test(String(name)),
    )
    if (own !== -1)
      return refuse(["parameters", own], "A SOAP step sends this header itself: use `soap.version` and `soap.action`")
    if (soap.namespaces !== undefined && Object.hasOwn(soap.namespaces, PREFIX))
      return refuse([ARAZZO_LOAD_KEY, "soap", "namespaces", PREFIX], `The prefix ${PREFIX} belongs to the envelope`)
    for (const field of ["header", "body"] as const) {
      const text = soap[field]
      const issue =
        text === undefined
          ? undefined
          : xmlIssue(
              envelopeOf({ version: soap.version, namespaces: soap.namespaces ?? {}, body: text }, (part) => part),
            )
      if (issue !== undefined) return refuse([ARAZZO_LOAD_KEY, "soap", field], `Not well-formed XML: ${issue}`)
    }
    written.add(jsonPointer(at))
    const action = soap.action ?? ""
    return {
      ...value,
      // 1.1 требует SOAPAction и пустым; у 1.2 действие — параметр типа.
      ...(soap.version === "1.1"
        ? { parameters: [...parameters, { name: "SOAPAction", in: "header", value: `"${action}"` }] }
        : {}),
      requestBody: {
        contentType:
          soap.version === "1.1"
            ? "text/xml; charset=utf-8"
            : `application/soap+xml; charset=utf-8${action === "" ? "" : `; action="${action}"`}`,
        payload: envelopeOf(soap, withValues),
      },
    }
  }
  const walk = (value: unknown, at: Path): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, [...at, index]))
    if (!Predicate.isObject(value)) return value
    const inner = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, [...at, key])]))
    return typeof inner["stepId"] === "string" ? step(inner, at) : inner
  }
  return {
    document: walk(document, []),
    issues,
    /** Место в документе автора: тела, которое написал компилятор, там нет. */
    origin: (pointer: string): string => {
      const at = /^(.*)\/requestBody(?:\/.*)?$/u.exec(pointer)?.[1]
      return at === undefined || !written.has(at) ? pointer : `${at}/${ARAZZO_LOAD_KEY}/soap/body`
    },
  }
}
