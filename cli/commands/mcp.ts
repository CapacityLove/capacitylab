import { realpathSync, statSync, writeFileSync } from "node:fs"
import { Effect, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { FileWriteError, UsageError } from "../errors.js"
import { addData, warning } from "../output.js"
import { repeated, text } from "../run-options.js"
import { MCP_SESSIONLESS, mcpToolsText } from "../mcp/tools-file.js"

const serve = Command.make(
  "serve",
  { root: text("root", "<dir>", "The only folder the tools read and write in (default: the current one)") },
  Effect.fnUntraced(function* ({ root = "." }) {
    const real = Result.try(() => realpathSync(root))
    if (Result.isFailure(real) || !statSync(real.success).isDirectory())
      return yield* new UsageError({ message: `--root ${root}: no such folder` })
    addData({ root: real.success })
    // stdout — только протокол.
    console.log = console.error
    const { serveMcp } = yield* Effect.promise(() => import("../mcp/server.js"))
    return yield* serveMcp(real.success)
  }),
).pipe(
  Command.withDescription(
    "Serve check, estimate, run and others as MCP tools over stdin and stdout, for an agent without a shell",
  ),
)

/** `Name: value`; `$NAME` в значении — переменная окружения: ключ не попадает в историю команд. */
function headersOf(lines: readonly string[]): Result.Result<Readonly<Record<string, string>>, string> {
  const headers: Record<string, string> = {}
  for (const line of lines) {
    const [, name, value] = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+):\s*(.*)$/u.exec(line) ?? []
    if (name === undefined || value === undefined) return Result.fail("--header is 'Name: value'")
    let missing: string | undefined
    headers[name.toLowerCase()] = value.replaceAll(/\$([A-Z_][A-Z0-9_]*)/gu, (_, key: string) => {
      const own = process.env[key]
      if (own === undefined || own === "") missing ??= key
      return own ?? ""
    })
    if (missing !== undefined) return Result.fail(`--header: ${missing} is not in the environment`)
  }
  return Result.succeed(headers)
}

const describe = Command.make(
  "describe",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription("The address of the MCP server, e.g. https://api.example.com/mcp"),
    ),
    out: text("out", "<file>", "Write the tools here, e.g. LOAD/data/mcp-tools.json, for `mcp.tools` of the steps"),
    header: repeated(
      "header",
      "<'Name: value'>",
      "A header; repeatable. A credential goes by name in single quotes, -H 'Authorization: Bearer $API_TOKEN': the value comes from the environment",
    ).pipe(Flag.withAlias("H")),
  },
  Effect.fnUntraced(function* ({ url, out, header }) {
    const address = Result.try(() => new URL(url))
    if (Result.isFailure(address) || !/^https?:$/u.test(address.success.protocol))
      return yield* new UsageError({ message: `${url} is not an http(s) address` })
    const headers = headersOf(header)
    if (Result.isFailure(headers)) return yield* new UsageError({ message: headers.failure })
    const { describeMcp } = yield* Effect.promise(() => import("../mcp/describe.js"))
    const { version, tools, dropped } = yield* Effect.tryPromise({
      try: () => describeMcp(address.success, headers.success),
      catch: (error) =>
        new UsageError({
          message: `${address.success.host}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    })
    for (const { name, why } of dropped)
      console.error(
        `mcp_tool_dropped: ${warning("mcp_tool_dropped", `${name} is left out, its x-mcp-header is wrong: ${why}`)}`,
      )
    if (out !== undefined)
      yield* Effect.try({
        try: () => writeFileSync(out, mcpToolsText({ version, tools })),
        catch: (cause) =>
          new FileWriteError({ message: `${out}: ${cause instanceof Error ? cause.message : String(cause)}` }),
      })
    addData({ version, tools: tools.map(({ name }) => name), ...(out === undefined ? {} : { file: out }) })
    const session = version === MCP_SESSIONLESS ? "no session" : "a session per iteration"
    console.log(`Version ${version}, ${session}; ${tools.length} tool${tools.length === 1 ? "" : "s"}`)
    if (out === undefined) return tools.forEach(({ name }) => console.log(`  ${name}`))
    console.log(
      `Written: ${out}. Name it in \`data\` of README.md, then put \`version: "${version}"\` and \`tools: <that name>\` in the steps of \`mcp\``,
    )
  }),
).pipe(
  Command.withDescription(
    "Ask an MCP server for its protocol version and tools, for the steps of `mcp`; calls no tool",
  ),
)
export const mcp = Command.make("mcp").pipe(
  Command.withDescription("CapacityLab as an MCP server, and what another MCP server offers"),
  Command.withSubcommands([serve, describe]),
)
