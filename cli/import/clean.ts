/** Очистка запросов: заголовки соединения, браузера и трассировки в сценарий не переносятся. */
import { isTraceContextHeader, isTransportHeader } from "../../shared/program/reserved-headers.js"
import { isHttpHeaderName } from "../../shared/program/http-header-name.js"
import type { Capability, CapabilityTable } from "./capabilities.js"
import { DocumentBlock } from "./document.js"
import { hostOf } from "./filter.js"
import { literalText, mapPlanRequests, requestsOf, type Plan, type Request } from "./model.js"
import type { Reporter } from "./report.js"
import { cookiesOf } from "./url.js"

/** Заголовки, которые ставит клиент, а не сценарий; `isTransportHeader` и `isTraceContextHeader` — сверх списка. */
const DROPPED = new Set([
  "keep-alive",
  "te",
  "trailer",
  "accept-encoding",
  "dnt",
  "priority",
  "upgrade-insecure-requests",
  "if-none-match",
  "if-modified-since",
  "cache-control",
  "pragma",
  "x-request-id",
  "x-capacitylab-load-run-id",
])
const DROPPED_PREFIX = /^(?::|sec-|proxy-|x-b3-)/iu

export function droppedHeader(name: string, keepUserAgent: boolean): boolean {
  const lower = name.toLowerCase()
  if (lower === "user-agent") return !keepUserAgent
  return (
    isTransportHeader(lower) ||
    isTraceContextHeader(lower) ||
    DROPPED.has(lower) ||
    DROPPED_PREFIX.test(lower) ||
    !isHttpHeaderName(lower)
  )
}

/** Куки ответов записи: имя, которого сервер не ставил, требует решения человека. */
const setCookieNames = (requests: readonly Request[]) =>
  new Set(
    requests.flatMap(({ recorded }) =>
      (recorded?.headers ?? [])
        .filter(({ name }) => name.toLowerCase() === "set-cookie")
        .flatMap(({ value }) => value.split("\n"))
        .map((value) => value.split("=")[0]!.trim()),
    ),
  )

export type CleanOptions = Readonly<{ keepUserAgent: boolean }>

export function cleanPlan(plan: Plan, options: CleanOptions, table: CapabilityTable, report: Reporter): Plan {
  const requests = plan.scenarios.flatMap(({ nodes }) => requestsOf(nodes))
  const answered = setCookieNames(requests)
  const reported = new Set<string>()
  const block = new DocumentBlock()
  block.add(plan.document ?? {})
  const cleaned = mapPlanRequests(plan, (request) => {
    const kept: Request["headers"][number][] = []
    const cookies: Request["cookies"][number][] = []
    let disabled = request.disabled
    let needs = request.needs ?? []
    for (const header of request.headers) {
      const lower = header.name.toLowerCase()
      const text = literalText(header.value)
      if (lower === "host" && text !== "" && (text === undefined || hostOf(text) !== hostOf(request.server))) {
        const detail = { host: text?.toLowerCase() }
        needs = [...needs, { capability: "host_header", detail, element: "header Host" }]
        if ((table.host_header as Capability).write?.(detail) === undefined) disabled ??= "needs its own Host header"
        else block.add({ allowHosts: [detail.host] })
      }
      if (lower === "referer") {
        if (request.body?.kind === "form" && !reported.has("referer")) {
          reported.add("referer")
          report.add({
            code: "referer_removed",
            level: "changed",
            origin: request.origin,
            element: "header Referer",
            reason: "the address of the previous page is not carried over",
            action: "add the header if the form's protection checks it",
          })
        }
        continue
      }
      // Тело называет свой тип само.
      if (lower === "content-type" && request.body !== undefined) continue
      if (lower === "cookie") {
        if (request.recorded !== undefined) continue
        const own = cookiesOf(header.value)
        cookies.push(...own.filter(({ name }) => !request.cookies.some((cookie) => cookie.name === name)))
        if (own.length === 0 && text !== "")
          report.add({
            code: "cookie_unreadable",
            level: "lost",
            origin: request.origin,
            element: "header Cookie",
            reason: "the whole header is one value, and the names of the cookies in it are not known",
            action: "send each cookie as a parameter with `in: cookie`",
          })
        continue
      }
      if (droppedHeader(header.name, options.keepUserAgent)) continue
      const at = kept.findIndex(({ name }) => name.toLowerCase() === lower)
      if (at === -1) kept.push({ name: lower, value: header.value })
      else kept[at] = { name: lower, value: [...kept[at]!.value, { _tag: "Literal", text: ", " }, ...header.value] }
    }
    for (const cookie of request.cookies) {
      // У записи есть ответы: куку, которую сервер поставил сам, вернёт банка куки.
      if (request.recorded === undefined) {
        cookies.push(cookie)
        continue
      }
      if (answered.has(cookie.name) || reported.has(`cookie ${cookie.name}`)) continue
      reported.add(`cookie ${cookie.name}`)
      report.add({
        code: "cookie_unknown_origin",
        level: "changed",
        origin: request.origin,
        element: `cookie ${cookie.name}`,
        reason:
          "no answer of the recording sets this cookie, so it is left out: a consent, a variant or an earlier session",
        action: "if the application needs it, send it with `in: cookie` or log in inside the workflow",
        ask: true,
      })
    }
    return { ...request, headers: kept, cookies, needs, ...(disabled === undefined ? {} : { disabled }) }
  })
  return { ...cleaned, document: block.fields }
}
