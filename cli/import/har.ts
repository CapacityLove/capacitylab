/** Запись браузера HAR 1.2: терпимо к выгрузкам Chrome, Firefox, Safari и прокси. */
import type { Format, FormatInput } from "./format.js"
import { fieldsOf, get, listOf, numberOf, parseJsonFile, refuse, textOf } from "./limits.js"
import {
  emptyPlan,
  jsonTree,
  literal,
  literalText,
  Template,
  type Body,
  type FormPart,
  type NamedValue,
  type Node,
  type Origin,
  type Recorded,
  type Request,
  type Socket,
  type SocketMatch,
  type SocketMessage,
} from "./model.js"
import { addressOf, bodyOf, cookiesOf, FORM, headerOf, PlanFiles, requestNames, typeOfFile, utf8Of } from "./url.js"

const SOCKET_HOLD_MAX_MS = 30_000
const REPLY_TEXT_MAX = 200

type Entry = Readonly<{ value: unknown; startedMs: number; pointer: string }>

/** Время без зоны читается как UTC: важны только промежутки. */
function startOf(value: unknown): number | undefined {
  const text = textOf(value)
  if (text === undefined) return undefined
  const ms = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/u.test(text) ? text : `${text}Z`)
  return Number.isNaN(ms) ? undefined : ms
}

export const harFormat: Format = (input) => {
  const { file } = input
  const log = get(parseJsonFile(file.text, file.name), "log")
  if (!Array.isArray(get(log, "entries")))
    refuse("not_har", `${file.name}: no log.entries: this is not a HAR recording`)
  const pages = new Map(
    listOf(get(log, "pages")).flatMap((page) => {
      const id = textOf(get(page, "id"))
      return id === undefined ? [] : [[id, textOf(get(page, "title")) ?? ""] as const]
    }),
  )
  let last = 0
  const entries: Entry[] = listOf(get(log, "entries")).map((value, index) => {
    last = startOf(get(value, "startedDateTime")) ?? last
    return { value, startedMs: last, pointer: `/log/entries/${index}` }
  })
  const ordered = entries.toSorted((left, right) => left.startedMs - right.startedMs)
  const files = new PlanFiles()
  const reader = new EntryReader(input, pages, files)
  const nodes = ordered.flatMap((entry) => reader.read(entry))
  reader.finish(nodes)
  const name = file.name.replace(/\.(?:har|json)$/iu, "")
  return {
    ...emptyPlan(name),
    scenarios: [{ name, weight: 1, nodes, origin: { file: file.name, pointer: "/log" } }],
    files: files.files,
  }
}

const DROPPED: Readonly<Record<string, string>> = {
  aborted: "requests without an answer (status 0)",
  scheme: "addresses that are not http(s)",
  connect: "CONNECT requests of a proxy",
  preflight: "CORS preflight requests (OPTIONS)",
  cache: "answers from the browser's cache",
}

class EntryReader {
  private readonly dropped = new Map<string, { count: number; origin: Origin }>()

  constructor(
    private readonly input: FormatInput,
    private readonly pages: ReadonlyMap<string, string>,
    private readonly files: PlanFiles,
  ) {}

  read({ value, startedMs, pointer }: Entry): readonly Node[] {
    const origin = { file: this.input.file.name, pointer }
    const request = get(value, "request")
    const response = get(value, "response")
    const url = textOf(get(request, "url")) ?? ""
    const method = (textOf(get(request, "method")) ?? "GET").toUpperCase()
    const status = numberOf(get(response, "status")) ?? 0
    const headers = this.headers(get(request, "headers"))
    const socket = /^wss?:/iu.test(url) || get(value, "_resourceType") === "websocket"
    const drop = (why: string): readonly Node[] => {
      const known = this.dropped.get(why)
      if (known === undefined) this.dropped.set(why, { count: 1, origin })
      else known.count++
      return []
    }
    if (!/^(?:https?|wss?):/iu.test(url)) return drop("scheme")
    if (method === "CONNECT") return drop("connect")
    if (method === "OPTIONS" && headerOf(headers, "access-control-request-method") !== undefined)
      return drop("preflight")
    if (get(value, "_fromCache") !== undefined) return drop("cache")
    if (status === 0 && !socket) return drop("aborted")
    const address = addressOf(literal(url.replace(/^ws/iu, "http")), () => undefined)
    if (address === undefined) return drop("scheme")

    const page = textOf(get(value, "pageref"))
    const recorded: Recorded = {
      ...this.recorded(response, status),
      startedMs,
      timeMs: Math.max(0, numberOf(get(value, "time")) ?? 0),
      ...(page === undefined || !this.pages.has(page) ? {} : { page: { id: page, title: this.pages.get(page)! } }),
    }
    const cookieHeader = headerOf(headers, "cookie")
    const common = {
      _tag: "Request" as const,
      server: address.server,
      path: address.path,
      query: address.query,
      headers,
      cookies: cookieHeader === undefined ? this.cookies(get(request, "cookies")) : cookiesOf(cookieHeader),
      checks: [],
      extracts: [],
      recorded,
      origin,
    }
    if (socket) {
      const session = this.socket(value, headers)
      if (session === undefined) {
        this.input.report.row(this.input.table.websocket_frames, origin, `socket ${url.split("?")[0]}`)
        return []
      }
      const { stepId, name } = requestNames("WS", address.path)
      return [
        {
          ...common,
          headers: headers.filter(({ name: header }) => !/^(?:sec-websocket-|upgrade$|connection$)/iu.test(header)),
          method: "GET",
          name,
          stepId,
          socket: session,
          expect: [101],
        },
      ]
    }
    const body = this.body(get(request, "postData"), literalText(headerOf(headers, "content-type") ?? []), origin)
    const names = requestNames(method, address.path)
    const operation = graphqlOperation(body?.body)
    return [
      {
        ...common,
        method,
        name: operation === undefined ? names.name : `GraphQL ${operation}`,
        stepId: operation === undefined ? names.stepId : operation,
        expect: [this.expected(status, method, url, origin)],
        ...(body === undefined ? {} : { body: body.body }),
        ...(body?.disabled === undefined ? {} : { disabled: body.disabled }),
      },
    ]
  }

  /** Записи об убранном — по одной на причину; и о входе, который браузер вырезал. */
  finish(nodes: readonly Node[]): void {
    const { report } = this.input
    for (const [why, { count, origin }] of this.dropped)
      report.add({
        code: "entries_dropped",
        level: "changed",
        origin,
        element: `${count} × ${DROPPED[why]}`,
        reason: "they are the browser's own work, not requests of the scenario",
        action: "nothing",
      })
    const requests = nodes.filter((node): node is Request => node._tag === "Request")
    const signed = requests.some(
      ({ headers, cookies }) => cookies.length > 0 || headerOf(headers, "authorization") !== undefined,
    )
    const refused = requests.find(
      ({ recorded }) =>
        recorded!.status === 401 ||
        recorded!.headers.some(
          ({ name, value }) => name.toLowerCase() === "location" && /log-?in|sign-?in|auth/iu.test(value),
        ),
    )
    if (!signed && refused !== undefined)
      report.add({
        code: "credentials_stripped",
        level: "changed",
        origin: refused.origin,
        element: "no Cookie and no Authorization in the whole recording",
        reason: "the browser cut the login out of the export",
        action:
          "export again with sensitive data (Chrome: Settings → Preferences → Network → Allow to generate HAR with sensitive data)",
        ask: true,
      })
  }

  private expected(status: number, method: string, url: string, origin: Origin): number {
    const element = `${method} ${url.split("?")[0]} → ${status}`
    if (status === 304) {
      this.input.report.add({
        code: "cached_status",
        level: "changed",
        origin,
        element,
        reason: "the browser asked whether its copy is fresh; without that header the answer is 200",
        action: "nothing",
      })
      return 200
    }
    if (status >= 400)
      this.input.report.add({
        code: "recorded_error",
        level: "changed",
        origin,
        element,
        reason: "the recorded answer is an error, and the step now expects it",
        action: "drop the step or expect the right status",
        ask: true,
      })
    return status
  }

  private headers(list: unknown): readonly NamedValue[] {
    return listOf(list).flatMap((header) => {
      const name = textOf(get(header, "name"))
      return name === undefined ? [] : [{ name, value: literal(textOf(get(header, "value")) ?? "") }]
    })
  }

  private cookies(list: unknown): readonly NamedValue[] {
    return listOf(list).flatMap((cookie) => {
      const name = textOf(get(cookie, "name"))
      return name === undefined || name === "" ? [] : [{ name, value: literal(textOf(get(cookie, "value")) ?? "") }]
    })
  }

  private recorded(response: unknown, status: number): Recorded {
    const content = get(response, "content")
    const mimeType = textOf(get(content, "mimeType")) ?? ""
    const text = textOf(get(content, "text"))
    const body =
      text !== undefined && get(content, "encoding") === "base64" ? utf8Of(Buffer.from(text, "base64")) : text
    return {
      status,
      mimeType: mimeType === "x-unknown" ? "" : mimeType,
      headers: listOf(get(response, "headers")).map((header) => ({
        name: textOf(get(header, "name")) ?? "",
        value: textOf(get(header, "value")) ?? "",
      })),
      ...(body === undefined ? {} : { body }),
    }
  }

  private body(
    data: unknown,
    header: string | undefined,
    origin: Origin,
  ): Readonly<{ body: Body; disabled?: string }> | undefined {
    if (data === undefined || data === null) return undefined
    const type = (textOf(get(data, "mimeType")) || header) ?? ""
    const raw = textOf(get(data, "text")) ?? ""
    const encoded = get(data, "encoding") === "base64" || get(data, "_encoding") === "base64"
    const bytes = encoded ? Buffer.from(raw, "base64") : Buffer.from(raw)
    const params = listOf(get(data, "params"))
    if (/^multipart\/form-data/iu.test(type)) {
      const parts = raw === "" ? paramParts(params) : multipartParts(bytes, type)
      return this.multipart(parts, origin)
    }
    if (raw === "")
      return params.length === 0
        ? undefined
        : {
            body: {
              kind: "form",
              fields: params.map((param) => ({
                name: textOf(get(param, "name")) ?? "",
                value: literal(textOf(get(param, "value")) ?? ""),
              })),
            },
          }
    const text = utf8Of(bytes)
    if (text === undefined || text.includes("\uFFFD"))
      return {
        body: {
          kind: "opaque",
          contentType: type,
          bytes: bytes.length,
          file: this.files.add("body.bin", type, bytes),
        },
      }
    const body = bodyOf(literal(text), type === "" ? FORM : type)
    return body === undefined ? undefined : { body }
  }

  private multipart(parts: readonly RawPart[], origin: Origin): Readonly<{ body: Body; disabled?: string }> {
    let disabled: string | undefined
    const kept = parts.map((part): FormPart => {
      if (part.filename === undefined) return { name: part.name, value: literal(utf8Of(part.bytes) ?? "") }
      if (part.bytes.length === 0) {
        // Chrome записывает имя файла, но не его байты.
        disabled = "the recording holds no bytes of the uploaded file"
        this.input.report.add({
          code: "file_missing",
          level: "lost",
          origin,
          element: part.filename,
          reason: "the recording holds the name of the file, not its bytes",
          action: "put the file in data/, name it in README.md and enable the step (load-format 5)",
        })
      }
      return {
        name: part.name,
        file: this.files.add(part.filename, part.contentType ?? typeOfFile(part.filename), part.bytes),
      }
    })
    return { body: { kind: "multipart", parts: kept }, ...(disabled === undefined ? {} : { disabled }) }
  }

  /** Сообщения сессии: отправленные и первый ответ на каждое; undefined — текстовых сообщений в записи нет. */
  private socket(entry: unknown, headers: readonly NamedValue[]): Socket | undefined {
    const frames = listOf(get(entry, "_webSocketMessages")).map((frame) => ({
      sent: get(frame, "type") === "send",
      text: numberOf(get(frame, "opcode")) === 2 ? undefined : textOf(get(frame, "data")),
      at: (numberOf(get(frame, "time")) ?? 0) * 1000,
    }))
    if (frames.length === 0 || frames.some(({ text }) => text === undefined)) return undefined
    const messages: SocketMessage[] = []
    let waited = 0
    frames.forEach((frame, index) => {
      if (!frame.sent) return
      const answer = frames.slice(index + 1).findIndex(({ sent }) => !sent)
      const next = frames.slice(index + 1).findIndex(({ sent }) => sent)
      // Ответ, который пришёл до следующей отправки; его вид узнаётся по устойчивому полю.
      const replied = answer !== -1 && (next === -1 || answer < next) ? frames[index + 1 + answer]! : undefined
      const reply = replied === undefined ? undefined : matchOf(replied.text!)
      messages.push({ kind: "send", data: messageTree(frame.text!), ...(reply === undefined ? {} : { reply }) })
      waited = replied?.at ?? frame.at
    })
    const first = frames[0]!.at
    const hold = Math.min(SOCKET_HOLD_MAX_MS, Math.round(frames.at(-1)!.at - (messages.length === 0 ? first : waited)))
    if (hold >= 1000 || messages.length === 0) messages.push({ kind: "hold", ms: Math.max(1000, hold) })
    const subprotocol = literalText(headerOf(headers, "sec-websocket-protocol") ?? [])
    return { messages, ...(subprotocol ? { subprotocol: subprotocol.split(",")[0]!.trim() } : {}) }
  }
}

/** JSON уходит структурой, прочий текст — как есть. */
export function messageTree(text: string) {
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value === "object" && value !== null) return jsonTree(value)
  } catch {
    // Не JSON.
  }
  return new Template(literal(text))
}

/** По чему узнать ответ: поле вида сообщения; тексты без него меняются от раза к разу. */
export function matchOf(text: string): SocketMatch | undefined {
  try {
    const value = fieldsOf(JSON.parse(text))
    for (const key of ["type", "event", "op", "action", "method", "kind"]) {
      const found = value[key]
      if (typeof found === "string" && found !== "") return { pointer: `/${key}`, equals: found }
    }
    return undefined
  } catch {
    return /^[\x20-\x7e]{1,32}$/u.test(text) && text.length <= REPLY_TEXT_MAX && !/\d{4,}/u.test(text)
      ? { contains: text }
      : undefined
  }
}

/** Имя операции GraphQL в JSON-теле. */
export function graphqlOperation(body: Body | undefined): string | undefined {
  if (body?.kind !== "json") return undefined
  const query = get(body.value, "query")
  const text = query instanceof Template ? literalText(query.parts) : undefined
  if (text === undefined || !/^\s*(?:query|mutation|subscription|\{|#|fragment)/u.test(text)) return undefined
  const named = get(body.value, "operationName")
  return (
    (named instanceof Template ? literalText(named.parts) : undefined) ||
    /\b(?:query|mutation|subscription)\s+([A-Za-z_]\w*)/u.exec(text)?.[1]
  )
}

// ---- multipart ----

type RawPart = Readonly<{ name: string; bytes: Uint8Array; filename?: string; contentType?: string }>

const paramParts = (params: readonly unknown[]): readonly RawPart[] =>
  params.map((param) => {
    const filename = textOf(get(param, "fileName"))
    const contentType = textOf(get(param, "contentType"))
    return {
      name: textOf(get(param, "name")) ?? "",
      bytes: Buffer.from(textOf(get(param, "value")) ?? ""),
      ...(filename === undefined ? {} : { filename }),
      ...(contentType === undefined ? {} : { contentType }),
    }
  })

/** Части по границе из типа; байты частей не меняются. */
export function multipartParts(bytes: Uint8Array, type: string): readonly RawPart[] {
  const boundary = /boundary="?([^";]+)"?/iu.exec(type)?.[1]
  if (boundary === undefined) return []
  const buffer = Buffer.from(bytes)
  const mark = Buffer.from(`--${boundary}`)
  const parts: RawPart[] = []
  let from = buffer.indexOf(mark)
  while (from !== -1) {
    const next = buffer.indexOf(mark, from + mark.length)
    if (next === -1) break
    const part = buffer.subarray(from + mark.length, next)
    from = next
    const split = part.indexOf("\r\n\r\n")
    if (split === -1) continue
    const head = part.subarray(0, split).toString()
    const name = /\bname="([^"]*)"/iu.exec(head)?.[1]
    if (name === undefined) continue
    const filename = /\bfilename="([^"]*)"/iu.exec(head)?.[1]
    const contentType = /^content-type:\s*(.+)$/imu.exec(head)?.[1]?.trim()
    parts.push({
      name,
      bytes: new Uint8Array(part.subarray(split + 4, Math.max(split + 4, part.length - 2))),
      ...(filename === undefined ? {} : { filename }),
      ...(contentType === undefined ? {} : { contentType }),
    })
  }
  return parts
}
