/** Один адрес из командной строки (6.27) → папка LOAD/ тем же путём, что и импорт. Учётные данные — только имена. */
import type { ExistingFolder, FolderFiles } from "./emit.js"
import { capabilityTable } from "./capabilities.js"
import { refuse } from "./limits.js"
import {
  emptyPlan,
  joined,
  literal,
  literalText,
  type NamedValue,
  type Origin,
  type Part,
  type Request,
  type Value,
} from "./model.js"
import { finishPlan } from "./pipeline.js"
import { Reporter } from "./report.js"
import { Secrets } from "./secrets.js"
import { addressOf, bodyOf, cookiesOf, FORM, headerOf, marked, requestNames } from "./url.js"

export const QUICK_PROFILE = "quick"

export type QuickRequest = Readonly<{
  url: string
  method?: string
  headers: readonly string[]
  json?: string
  data?: string
  expectStatus: number
  rps: number
  durationSeconds: number
  /** The request goes from this machine: its own addresses are fine. */
  local?: boolean
}>

const NAME = "\\$(?:\\{([A-Z][A-Z0-9_]{0,63})\\}|([A-Z][A-Z0-9_]{0,63}))"
/** `$NAME` в конце заголовка, лист JSON целиком и поле формы целиком: там LOAD/ принимает секрет. */
const IN_HEADER = new RegExp(`${NAME}$`, "gu")
const IN_COOKIE = new RegExp(`(?<==)${NAME}(?=;|$)`, "gu")
const IN_JSON = new RegExp(`(?<=")${NAME}(?=")`, "gu")
const IN_FORM = new RegExp(`(?<==)${NAME}(?=&|$)`, "gu")

function named(text: string, pattern: RegExp): Value {
  const parts: Part[] = []
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const name = (match[1] ?? match[2])!
    if (name.startsWith("CAPACITYLAB_"))
      refuse("literal_secret", `$${name}: names of CAPACITYLAB_ belong to the CLI, choose another`)
    parts.push(...literal(text.slice(last, match.index)), { _tag: "Secret", name })
    last = match.index + match[0].length
  }
  return joined([...parts, ...literal(text.slice(last))])
}

function headersOf(lines: readonly string[]) {
  const headers: NamedValue[] = []
  const cookies: NamedValue[] = []
  for (const line of lines) {
    const at = line.indexOf(":")
    const [name, value] = [line.slice(0, at).trim(), line.slice(at + 1).trim()]
    // Значение не повторяется: в нём бывает ключ.
    if (at <= 0 || name === "") refuse("flag_syntax", "-H takes 'Name: value'")
    if (name.toLowerCase() === "cookie") cookies.push(...cookiesOf(named(value, IN_COOKIE)))
    else headers.push({ name, value: named(value, IN_HEADER) })
  }
  return { headers, cookies }
}

const LOCAL = /^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])$/iu

export type Quick = Readonly<{ files: FolderFiles; origin: string; method: string; path: string }>

export function quickFolder(input: QuickRequest, existing?: ExistingFolder): Quick {
  const origin: Origin = { file: "quick", pointer: "" }
  let host: string
  try {
    host = new URL(input.url).hostname
  } catch {
    return refuse("bad_url", "The address must be a full URL, e.g. https://shop.example.com/api/items")
  }
  if (!/^https?:\/\//iu.test(input.url)) refuse("bad_url", "Only http:// and https:// addresses are run")
  if (input.local !== true && LOCAL.test(host))
    refuse(
      "target_local",
      `${host} is this machine, and the load comes from the cloud: give a public address of a test stand`,
    )
  const address = addressOf(literal(input.url), () => undefined)
  if (address === undefined || address.unresolved !== undefined)
    return refuse("bad_url", "The address is not understood")
  if (address.userinfo !== undefined)
    refuse(
      "literal_secret",
      "The address holds a password: pass -H 'Authorization: Basic $BASIC_PAIR' and keep the value in --secrets-file",
    )
  if (input.json !== undefined && input.data !== undefined)
    refuse("flag_syntax", "--json-body and --data exclude each other")

  const { headers, cookies } = headersOf(input.headers)
  const raw = input.json ?? input.data
  const type =
    (literalText(headerOf(headers, "content-type") ?? []) ?? "").trim() ||
    (input.json === undefined ? FORM : "application/json")
  const isForm = type.toLowerCase().startsWith(FORM)
  const body = raw === undefined ? undefined : bodyOf(named(raw, isForm ? IN_FORM : IN_JSON), type)
  if (body?.kind === "opaque")
    refuse(
      "body_invalid_json",
      input.json === undefined ? "--data does not fit its content type" : "--json-body is not valid JSON",
    )
  const method = (input.method ?? (raw === undefined ? "GET" : "POST")).toUpperCase()
  if (raw !== undefined && (method === "GET" || method === "HEAD"))
    refuse("flag_syntax", `${method} has no body: drop it or choose -X POST`)

  const request: Request = {
    _tag: "Request",
    ...requestNames(method, address.path),
    method,
    server: address.server,
    path: address.path,
    query: address.query,
    headers: headers.filter(({ name }) => body === undefined || name.toLowerCase() !== "content-type"),
    cookies,
    ...(body === undefined ? {} : { body }),
    expect: [input.expectStatus],
    checks: [],
    extracts: [],
    origin,
  }
  const report = new Reporter()
  const secrets = new Secrets()
  const imported = finishPlan(
    {
      ...emptyPlan(`${method} ${marked(address.path).text}`),
      scenarios: [{ name: "quick", weight: 1, nodes: [request], origin }],
      load: {
        model: { kind: "open", nominalRate: input.rps },
        runs: { [QUICK_PROFILE]: { rps: input.rps, duration: `${input.durationSeconds}s` } },
      },
    },
    {
      table: capabilityTable,
      filter: { hosts: [], include: [], exclude: [], withStatic: true },
      keepUserAgent: true,
      replacements: [],
      recording: false,
      correlation: { off: true },
      grouping: { pauses: "none", splitPage: false, collapseRepeats: false, collapseRedirects: false, parallel: false },
      source: { format: "quick", files: [] },
      report,
      secrets,
      ...(existing === undefined ? {} : { existing }),
    },
  )
  const [found] = imported.secrets.keys()
  if (found !== undefined)
    refuse(
      "literal_secret",
      `A credential is written in the command (${found.toLowerCase()}): the shell history and \`ps\` show it. Write '$${found}' in single quotes in its place (a header, a JSON string or a form field) and keep the value in --secrets-file or the environment`,
    )
  const [lost] = report.items.filter(({ level }) => level === "lost")
  if (lost !== undefined) refuse(lost.code, `${lost.element}: ${lost.reason}`)
  return { files: imported.files, origin: address.server, method, path: marked(address.path).text }
}
