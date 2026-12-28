// `mcp describe`: какую версию протокола держит чужой сервер MCP и какие у него инструменты.
import { Predicate, Result } from "effect"
import { headerParams, MCP_SESSIONLESS, MCP_VERSIONS, type McpTool } from "./tools-file.js"

const TIMEOUT_MS = 30_000
const MAX_BYTES = 8 * 1024 * 1024
const PAGES = 100
const CLIENT = { name: "capacitylab-load", version: "1" }

type Fields = Readonly<Record<string, unknown>>
type Answer = Readonly<{ status: number; session: string | null; message: Fields | undefined }>
const fields = (value: unknown): Fields => (Predicate.isObject(value) && !Array.isArray(value) ? (value as Fields) : {})
const parsed = (text: string): Fields | undefined => {
  try {
    const value: unknown = JSON.parse(text)
    return Predicate.isObject(value) && !Array.isArray(value) ? (value as Fields) : undefined
  } catch {
    return undefined
  }
}

/** Ответ на запрос `id`: телом JSON или событием потока. Поток после ответа не дочитывается. */
async function answerOf(response: Response, id: number): Promise<Fields | undefined> {
  const stream = response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream") ?? false
  const decoder = new TextDecoder()
  let text = ""
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > MAX_BYTES) throw new Error("the answer is over 8 MiB")
    text += decoder.decode(chunk, { stream: true })
    if (!stream) continue
    const events = text.split(/\r\n\r\n|\n\n|\r\r/u)
    text = events.pop() ?? ""
    for (const event of events) {
      const data = event
        .split(/\r\n|\n|\r/u)
        .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).replace(/^ /u, "")] : []))
      const message = parsed(data.join("\n"))
      if (message?.["id"] === id && !("method" in message)) return message
    }
  }
  return stream ? undefined : parsed(text)
}

export type McpDescription = Readonly<{
  version: (typeof MCP_VERSIONS)[number]
  tools: readonly McpTool[]
  /** Инструменты с неверной пометкой заголовка: звать их нельзя. */
  dropped: readonly Readonly<{ name: string; why: string }>[]
}>

export async function describeMcp(url: URL, headers: Readonly<Record<string, string>>): Promise<McpDescription> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  let id = 0
  const send = async (method: string, params: Fields, extra: Readonly<Record<string, string>>): Promise<Answer> => {
    const own = method.startsWith("notifications/") ? undefined : ++id
    const response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal,
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...extra,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(own === undefined ? {} : { id: own }), method, params }),
    })
    const message = own === undefined ? undefined : await answerOf(response, own)
    if (own === undefined) await response.body?.cancel()
    return { status: response.status, session: response.headers.get("mcp-session-id"), message }
  }
  const listed = async (ask: (cursor: Fields) => Promise<Answer>, first?: Answer): Promise<readonly unknown[]> => {
    const tools: unknown[] = []
    let answer = first ?? (await ask({}))
    const seen = new Set<string>()
    for (let page = 1; ; page += 1) {
      if (answer.message?.["result"] === undefined) {
        const { code } = fields(answer.message?.["error"])
        // Сервер без инструментов вправе не знать метода.
        if (code === -32601) return tools
        throw new Error(`tools/list: HTTP ${answer.status}${code === undefined ? "" : `, error ${String(code)}`}`)
      }
      const result = fields(answer.message["result"])
      if (Array.isArray(result["tools"])) tools.push(...(result["tools"] as unknown[]))
      const { nextCursor } = result
      if (typeof nextCursor !== "string") return tools
      if (seen.has(nextCursor) || page >= PAGES) throw new Error("tools/list: the list of pages never ends")
      seen.add(nextCursor)
      answer = await ask({ cursor: nextCursor })
    }
  }

  const modern = (cursor: Fields) =>
    send(
      "tools/list",
      {
        ...cursor,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_SESSIONLESS,
          "io.modelcontextprotocol/clientInfo": CLIENT,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
      { "mcp-protocol-version": MCP_SESSIONLESS, "mcp-method": "tools/list" },
    )
  const first = await modern({})
  if (first.message?.["result"] !== undefined) return sorted(MCP_SESSIONLESS, await listed(modern, first))
  if (first.status === 401 || first.status === 403)
    throw new Error(`HTTP ${first.status}: the server wants a sign-in, give it with --header`)
  const { supported } = fields(fields(first.message?.["error"])["data"])
  const offered = Array.isArray(supported) ? supported.map(String) : undefined
  const known = offered === undefined ? "2025-11-25" : MCP_VERSIONS.find((version) => offered.includes(version))
  if (known === undefined) throw new Error(`the server speaks ${offered!.join(", ")}: none of these is known here`)
  if (offered === undefined && ![200, 400, 404, 405, 406].includes(first.status))
    throw new Error(`HTTP ${first.status}`)

  const opened = await send("initialize", { protocolVersion: known, capabilities: {}, clientInfo: CLIENT }, {})
  const agreed = fields(opened.message?.["result"])["protocolVersion"]
  if (agreed === undefined) {
    if (opened.status !== 404 && opened.status !== 405)
      throw new Error(`initialize: HTTP ${opened.status}, no MCP here`)
    const old = await fetch(url, { headers: { ...headers, accept: "text/event-stream" }, redirect: "manual", signal })
    await old.body?.cancel()
    throw new Error(
      old.headers.get("content-type")?.startsWith("text/event-stream")
        ? "the server speaks HTTP+SSE of 2024-11-05, which steps of `mcp` do not: it is left to `commands`"
        : `initialize: HTTP ${opened.status}, no MCP here`,
    )
  }
  const version = MCP_VERSIONS.find((one) => one === agreed)
  if (version === undefined || version === MCP_SESSIONLESS)
    throw new Error(`the server chose the version ${String(agreed)}, which steps of \`mcp\` do not speak`)
  const session = {
    ...(opened.session === null ? {} : { "mcp-session-id": opened.session }),
    ...(version === "2025-03-26" ? {} : { "mcp-protocol-version": version }),
  }
  try {
    await send("notifications/initialized", {}, session)
    return sorted(version, await listed((cursor) => send("tools/list", cursor, session)))
  } finally {
    if (opened.session !== null)
      await fetch(url, { method: "DELETE", headers: { ...headers, ...session }, signal }).then(
        (answer) => answer.body?.cancel(),
        () => undefined,
      )
  }
}

function sorted(version: McpDescription["version"], listed: readonly unknown[]): McpDescription {
  const dropped: { name: string; why: string }[] = []
  const tools = listed.flatMap((value) => {
    const { name, description, inputSchema } = fields(value)
    if (typeof name !== "string" || name === "") return []
    const marks = version === MCP_SESSIONLESS ? headerParams(inputSchema) : Result.succeed({})
    if (Result.isFailure(marks)) {
      dropped.push({ name, why: marks.failure })
      return []
    }
    return [
      {
        name,
        ...(typeof description === "string" ? { description } : {}),
        inputSchema: fields(inputSchema) as McpTool["inputSchema"],
      },
    ]
  })
  return { version, tools, dropped }
}
