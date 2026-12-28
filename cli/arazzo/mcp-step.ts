// Шаг MCP (`x-capacitylab-load.mcp`): сообщение JSON-RPC пишется здесь, а в план идёт обычный POST с JSON. Заголовки
// протокола и сессию ведёт движок.
import { Predicate, Result, Schema } from "effect"
import { ARAZZO_LOAD_KEY, jsonPointer, type RefusalIssue } from "../contracts/index.js"
import { durationMs } from "./http-settings.js"
import {
  argumentIssue,
  headerParams,
  MCP_SESSIONLESS,
  MCP_VERSIONS,
  type mcpToolsFileSchema,
} from "../mcp/tools-file.js"
import type { Path } from "./arazzo-document.js"

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
const values = Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
const ACTIONS = ["call", "read", "prompt", "list"] as const
export const authoredMcpSchema = Schema.Struct({
  version: Schema.Literals(MCP_VERSIONS),
  call: Schema.optionalKey(Schema.Struct({ tool: text, arguments: values })),
  read: Schema.optionalKey(text),
  prompt: Schema.optionalKey(Schema.Struct({ name: text, arguments: values })),
  list: Schema.optionalKey(Schema.Literals(["tools", "resources", "prompts"])),
  tools: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  headers: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u)),
      Schema.String.check(Schema.isPattern(/^\/./u)),
    ),
  ),
  session: Schema.optionalKey(Schema.Literal("iteration")),
  timeout: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((span: string) => {
        const ms = durationMs(span) ?? 0
        return (ms >= 1000 && ms <= 600_000) || "`timeout` is 1s to 10m, e.g. 30s"
      }),
    ),
  ),
}).check(
  Schema.makeFilter(
    (step) => ACTIONS.filter((one) => step[one] !== undefined).length === 1 || "Write one of call, read, prompt, list",
  ),
)
export type AuthoredMcp = typeof authoredMcpSchema.Type
type ToolsFile = typeof mcpToolsFileSchema.Type

export const planMcp = ({ version, headers, timeout }: AuthoredMcp) => ({
  mcp: {
    version,
    ...(headers === undefined || Object.keys(headers).length === 0 ? {} : { headers }),
    ...(timeout === undefined ? {} : { timeoutMs: durationMs(timeout)! }),
  },
})

const decode = Schema.decodeUnknownResult(authoredMcpSchema, { onExcessProperty: "error" })

/** Метод, его параметры и имя строки отчёта. */
function messageOf({ call, read, prompt, list }: AuthoredMcp) {
  if (call !== undefined)
    return { method: "tools/call", params: { name: call.tool, arguments: call.arguments ?? {} }, row: call.tool }
  if (read !== undefined) return { method: "resources/read", params: { uri: read }, row: "resources/read" }
  if (prompt !== undefined)
    return {
      method: "prompts/get",
      params: { name: prompt.name, ...(prompt.arguments === undefined ? {} : { arguments: prompt.arguments }) },
      row: `prompts/get ${prompt.name}`,
    }
  return { method: `${list!}/list`, params: {}, row: `${list!}/list` }
}

const blocksOf = (document: unknown): readonly AuthoredMcp[] => {
  if (Array.isArray(document)) return document.flatMap(blocksOf)
  if (!Predicate.isObject(document)) return []
  const block = (document as Record<string, unknown>)[ARAZZO_LOAD_KEY]
  const own = Predicate.isObject(block) ? decode((block as Record<string, unknown>)["mcp"]) : undefined
  return own !== undefined && Result.isSuccess(own) ? [own.success] : Object.values(document).flatMap(blocksOf)
}
/** Записи `data`, где лежат описания инструментов, а не строки таблицы. */
export const mcpToolsNames = (document: unknown): ReadonlySet<string> =>
  new Set(blocksOf(document).flatMap(({ tools }) => tools ?? []))

/** Что `check` напоминает о вызовах инструментов, по одному разу. */
export function mcpWarnings(document: unknown): string[] {
  const calls = blocksOf(document).flatMap(({ call, tools }) =>
    call === undefined ? [] : [{ tool: call.tool, tools }],
  )
  const names = (list: readonly { tool: string }[]) => [...new Set(list.map(({ tool }) => tool))].join(", ")
  const unread = calls.filter(({ tools }) => tools === undefined)
  return [
    ...(calls.length === 0
      ? []
      : [
          `mcp: the run really calls ${names(calls)}: a tool may write, send or pay, so take a test account or a harmless one`,
        ]),
    ...(unread.length === 0
      ? []
      : [
          `mcp: the arguments of ${names(unread)} are not checked: \`capacitylab-load mcp describe <url> --out LOAD/data/mcp-tools.json\` writes the file for \`mcp.tools\``,
        ]),
  ]
}

/** Документ, где тело шагов MCP уже написано; `file` отдаёт описания записи `data` или почему их нет. */
export function writeMcpSteps(document: unknown, file: (name: string) => Result.Result<ToolsFile, string>) {
  const issues: RefusalIssue[] = []
  const warnings = new Set<string>()
  const written = new Set<string>()
  // Имя операции отчёта одно на `stepId`.
  const owners = new Map<string, unknown>()
  const named = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(named)
    if (!Predicate.isObject(value)) return
    const { stepId, description } = value as Record<string, unknown>
    if (typeof stepId === "string") owners.set(typeof description === "string" ? description : stepId, stepId)
    Object.values(value).forEach(named)
  }
  named(document)
  const describe = (row: string, id: unknown) => {
    const name = (owners.get(row) ?? id) === id ? row : `${row} (${String(id)})`
    owners.set(name, id)
    return name
  }
  const step = (value: Record<string, unknown>, at: Path): Record<string, unknown> => {
    const block = value[ARAZZO_LOAD_KEY]
    const authored = Predicate.isObject(block) ? (block as Record<string, unknown>)["mcp"] : undefined
    const decoded = authored === undefined ? undefined : decode(authored)
    // Форму блока назовёт схема настроек.
    if (decoded === undefined || Result.isFailure(decoded)) return value
    const mcp = decoded.success
    const refuse = (path: Path, message: string) => {
      issues.push({ pointer: jsonPointer([...at, ...path]), message })
      return value
    }
    const place = [ARAZZO_LOAD_KEY, "mcp"]
    if (value["requestBody"] !== undefined)
      return refuse(["requestBody"], "An MCP step writes its body itself: drop `requestBody`")
    if (typeof value["operationPath"] === "string" && !value["operationPath"].endsWith("/post"))
      return refuse(["operationPath"], "Every MCP message is a POST to the address of the server")
    const parameters = Array.isArray(value["parameters"]) ? (value["parameters"] as Record<string, unknown>[]) : []
    const own = parameters.findIndex(
      ({ in: where, name }) =>
        where === "header" && /^(?:accept|content-type|last-event-id|mcp-.*)$/iu.test(String(name)),
    )
    if (own !== -1) return refuse(["parameters", own], "An MCP step sends this header itself: drop the parameter")
    if (mcp.call !== undefined && /\$/u.test(mcp.call.tool))
      return refuse([...place, "call", "tool"], "Name the tool itself: which tool a run calls is not left to a value")
    if (mcp.headers !== undefined && mcp.version !== MCP_SESSIONLESS)
      return refuse([...place, "headers"], `Only ${MCP_SESSIONLESS} repeats arguments in headers: drop \`headers\``)
    if (mcp.headers !== undefined && mcp.call === undefined && mcp.prompt === undefined)
      return refuse([...place, "headers"], "This message has no arguments to repeat in headers: drop `headers`")
    if (mcp.tools !== undefined && mcp.call === undefined)
      return refuse(
        [...place, "tools"],
        "The file describes the arguments of `call`, and this step calls no tool: drop `tools`",
      )
    let headers = mcp.headers
    if (mcp.tools !== undefined) {
      const read = file(mcp.tools)
      if (Result.isFailure(read)) return refuse([...place, "tools"], read.failure)
      if (read.success.version !== mcp.version)
        warnings.add(
          `mcp: the file of \`${mcp.tools}\` was written from ${read.success.version}, and a step speaks ${mcp.version}: the server may offer other tools there`,
        )
      if (mcp.call !== undefined) {
        const { tools } = read.success
        const tool = tools.find(({ name }) => name === mcp.call!.tool)
        if (tool === undefined)
          return refuse(
            [...place, "call", "tool"],
            `The server has no tool \`${mcp.call.tool}\`; there are ${tools.map(({ name }) => name).join(", ")}`,
          )
        const issue = argumentIssue(mcp.call.arguments ?? {}, tool.inputSchema)
        if (issue !== undefined)
          return refuse(
            [...place, "call", ...(mcp.call.arguments === undefined ? [] : ["arguments", ...issue.at])],
            issue.message,
          )
        const marks = headerParams(tool.inputSchema)
        if (Result.isFailure(marks)) return refuse([...place, "call", "tool"], `x-mcp-header: ${marks.failure}`)
        headers = { ...marks.success, ...headers }
      }
    }
    // Заголовки параметров есть только у новой версии.
    if (mcp.version !== MCP_SESSIONLESS) headers = undefined
    const { method, params, row } = messageOf(mcp)
    written.add(jsonPointer(at))
    const { headers: _, ...rest } = mcp
    return {
      description: describe(row, value["stepId"]),
      successCriteria: [{ condition: "$statusCode == 200" }],
      ...value,
      [ARAZZO_LOAD_KEY]: { ...(block as object), mcp: { ...rest, ...(headers === undefined ? {} : { headers }) } },
      requestBody: {
        contentType: "application/json",
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method,
          params:
            mcp.version === MCP_SESSIONLESS
              ? {
                  ...params,
                  _meta: {
                    "io.modelcontextprotocol/protocolVersion": mcp.version,
                    "io.modelcontextprotocol/clientInfo": { name: "capacitylab-load", version: "1" },
                    "io.modelcontextprotocol/clientCapabilities": {},
                  },
                }
              : params,
        },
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
    warnings: [...warnings],
    /** Место в документе автора: тела, которое написал компилятор, там нет. */
    origin: (pointer: string): string => {
      const [, at, inside] = /^(.*)\/requestBody(?:\/payload\/params(\/arguments\/.*)?)?(?:\/.*)?$/u.exec(pointer) ?? []
      if (at === undefined || !written.has(at)) return pointer
      return `${at}/${ARAZZO_LOAD_KEY}/mcp${inside === undefined ? "" : `/call${inside}`}`
    },
  }
}
