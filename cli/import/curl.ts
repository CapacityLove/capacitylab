/** Команды curl: «Copy as cURL» браузеров и примеры из документации. */
import { Result } from "effect"
import { DocumentBlock } from "./document.js"
import type { CapabilityId } from "./capabilities.js"
import type { Format, FormatInput } from "./format.js"
import { refuse } from "./limits.js"
import {
  emptyPlan,
  joined,
  literal,
  literalText,
  type Body,
  type FormPart,
  type NamedValue,
  type Origin,
  type Request,
  type Value,
} from "./model.js"
import { shellCommands, type ShellCommand } from "./shell-words.js"
import {
  addressOf,
  basicAuthorization,
  bodyOf,
  cookiesOf,
  encodedValue,
  FORM,
  headerOf,
  marked,
  pairsOf,
  PlanFiles,
  requestNames,
  typeOfFile,
  utf8Of,
} from "./url.js"

/** Короткие имена флагов. */
const SHORT: Readonly<Record<string, string>> = {
  X: "request",
  H: "header",
  A: "user-agent",
  e: "referer",
  b: "cookie",
  u: "user",
  d: "data",
  F: "form",
  m: "max-time",
  L: "location",
  k: "insecure",
  x: "proxy",
  G: "get",
  I: "head",
  o: "output",
  s: "silent",
  S: "show-error",
  v: "verbose",
  i: "include",
  w: "write-out",
  f: "fail",
  N: "no-buffer",
  O: "remote-name",
  J: "remote-header-name",
  D: "dump-header",
  c: "cookie-jar",
  T: "upload-file",
  r: "range",
  g: "globoff",
  E: "cert",
  K: "config",
  U: "proxy-user",
  "#": "progress-bar",
  "0": "http1.0",
  "4": "ipv4",
  "6": "ipv6",
  n: "netrc",
  q: "disable",
  Z: "parallel",
  j: "junk-session-cookies",
  l: "list-only",
  a: "append",
  B: "use-ascii",
  C: "continue-at",
  P: "ftp-port",
  Q: "quote",
  R: "remote-time",
  t: "telnet-option",
  y: "speed-time",
  Y: "speed-limit",
  z: "time-cond",
  h: "help",
  V: "version",
}
/** На запрос не влияют: вывод, ход и строгость самого curl. */
const SILENT = new Set(
  "silent,show-error,verbose,include,show-headers,fail,fail-with-body,no-buffer,remote-name,remote-name-all,remote-header-name,progress-bar,no-progress-meter,trace-time,trace-ids,create-dirs,parallel,styled-output,no-styled-output,disable,no-keepalive,tcp-nodelay,tcp-fastopen,no-sessionid,compressed,globoff,path-as-is,remote-time,no-alpn,no-npn,http1.1,http2,junk-session-cookies,location-trusted".split(
    ",",
  ),
)
const SILENT_WITH_VALUE = new Set(
  "output,write-out,stderr,trace,trace-ascii,dump-header,cookie-jar,output-dir,parallel-max,max-filesize,keepalive-time,create-file-mode,libcurl,etag-save".split(
    ",",
  ),
)
/** Прочие флаги со значением: без списка следующее слово стало бы адресом. */
const WITH_VALUE = new Set(
  "request,header,user-agent,referer,cookie,user,data,data-raw,data-binary,data-ascii,data-urlencode,json,form,form-string,max-time,url,url-query,oauth2-bearer,connect-timeout,resolve,connect-to,cacert,capath,cert,cert-type,key,key-type,pass,proxy,proxy-user,proxy-header,preproxy,noproxy,socks4,socks4a,socks5,socks5-hostname,proxy1.0,proxy-cacert,proxy-cert,proxy-key,interface,unix-socket,abstract-unix-socket,local-port,dns-servers,doh-url,dns-interface,upload-file,range,config,netrc-file,aws-sigv4,delegation,ciphers,tls13-ciphers,tls-max,curves,pinnedpubkey,crlfile,retry,retry-delay,retry-max-time,max-redirs,limit-rate,rate,speed-time,speed-limit,time-cond,request-target,expect100-timeout,happy-eyeballs-timeout-ms,alt-svc,hsts,engine,etag-compare,continue-at,proto,proto-default,proto-redir,service-name,quote,telnet-option,ftp-port,variable,ech,ip-tos,vlan-priority".split(
    ",",
  ),
)
/** Флаг → строка таблицы возможностей; `off` — без него запрос не тот. */
const LOST: Readonly<Record<string, Readonly<{ row: CapabilityId; off?: boolean }>>> = {
  "connect-timeout": { row: "connect_timeout" },
  cacert: { row: "custom_ca" },
  capath: { row: "custom_ca" },
  cert: { row: "mtls", off: true },
  key: { row: "mtls" },
  proxy: { row: "http_proxy" },
  preproxy: { row: "http_proxy" },
  socks5: { row: "http_proxy" },
  "socks5-hostname": { row: "http_proxy" },
  "proxy-user": { row: "http_proxy" },
  interface: { row: "ip_family" },
  ntlm: { row: "auth_other", off: true },
  negotiate: { row: "auth_other", off: true },
  "aws-sigv4": { row: "auth_aws", off: true },
}

type Flag = Readonly<{ name: string; value?: Value }>

/** Слова команды → флаги и адреса. */
function parseWords(words: readonly Value[]): Readonly<{ flags: readonly Flag[]; urls: readonly Value[] }> {
  const flags: Flag[] = []
  const urls: Value[] = []
  const takesValue = (name: string) => WITH_VALUE.has(name) || SILENT_WITH_VALUE.has(name)
  const known = (name: string) => takesValue(name) || SILENT.has(name) || LOST[name] !== undefined || PLAIN.has(name)
  let only = false
  for (let index = 1; index < words.length; index++) {
    const word = words[index]!
    const { text, restore } = marked(word)
    if (only || !text.startsWith("-") || text === "-") {
      urls.push(word)
      continue
    }
    if (text === "--") {
      only = true
      continue
    }
    if (text.startsWith("--")) {
      const name = text.slice(2)
      const next = words[index + 1]
      // Незнакомый флаг со словом следом, которое адресом не выглядит, — флаг со значением.
      const stray =
        !known(name) && next !== undefined && !/^-|:\/\/|^[\w-]+(?:\.[\w-]+)+(?:[:/]|$)/u.test(marked(next).text)
      if (takesValue(name) || stray) {
        flags.push({ name, value: next ?? [] })
        index++
      } else flags.push({ name })
      continue
    }
    // `-sSLXPOST`: буквы без значения подряд, у последней значение слитно или следующим словом.
    for (let at = 1; at < text.length; at++) {
      const name = SHORT[text[at]!] ?? text[at]!
      if (!takesValue(name)) {
        flags.push({ name })
        continue
      }
      const rest = text.slice(at + 1)
      flags.push({ name, value: rest === "" ? (words[++index] ?? []) : restore(rest) })
      break
    }
  }
  return { flags, urls }
}
/** Без значения и с разбором ниже. */
const PLAIN = new Set(["get", "head", "location", "insecure", "basic", "netrc", "http1.0", "next", "ipv4", "ipv6"])

export const curlFormat: Format = (input) => {
  const { file } = input
  const files = new PlanFiles()
  const block = new DocumentBlock()
  const commands = shellCommands(file.text.replace(/^\uFEFF/u, ""), file.name)
  if (commands.length === 0) refuse("nothing_to_import", `${file.name}: no curl command`)
  const nodes = commands.flatMap((command) => {
    // `$ curl …` из документации.
    const words = literalText(command.words[0]!) === "$" ? command.words.slice(1) : command.words
    if (!/^(?:.*[/\\])?curl(?:\.exe)?$/u.test(literalText(words[0] ?? []) ?? ""))
      refuse("shell_syntax", `${file.name}:${command.line}: only curl commands are read; nothing is executed here`)
    return new CurlCommand(input, { ...command, words }, files, block).requests()
  })
  return {
    ...emptyPlan("curl"),
    scenarios: [{ name: "curl", weight: 1, nodes, origin: { file: file.name, pointer: "" } }],
    files: files.files,
    document: block.fields,
  }
}

/** `[::1]` в правиле curl — адрес; в LOAD/ скобки нужны только рядом с портом. */
const bracketed = (address: string) => address.replace(/^\[(.*)\]$/u, "$1")

/** `--resolve имя:порт:адрес[,адрес]`; `*` и удаление правила пары не имеют. */
function resolveRule(text: string): Readonly<Record<string, unknown>> | undefined {
  const rule = /^\+?([^-+*:][^:*]*):(\d+):(.+)$/u.exec(text)
  if (rule === null) return undefined
  const addresses = rule[3]!.split(",").map(bracketed)
  return { [`${rule[1]!.toLowerCase()}:${rule[2]!}`]: addresses.length === 1 ? addresses[0] : addresses }
}

/** `--connect-to имя:порт:место:порт`: пустые порты и место — «любой» и «тот же». */
function connectRule(text: string): Readonly<Record<string, unknown>> | undefined {
  const rule = /^([^:*]+):(\d*):(\[[^\]]*\]|[^:]*):(\d*)$/u.exec(text)
  if (rule === null) return undefined
  const [, name, port, place, to] = rule as unknown as readonly string[]
  const target = place === "" ? name! : to === "" ? bracketed(place!) : place!
  return { [`${name!.toLowerCase()}${port === "" ? "" : `:${port}`}`]: `${target}${to === "" ? "" : `:${to}`}` }
}

class CurlCommand {
  private readonly origin: Origin
  private readonly headers: NamedValue[] = []
  private readonly removed = new Set<string>()
  private readonly cookies: NamedValue[] = []
  private readonly data: Value[] = []
  private readonly parts: FormPart[] = []
  private readonly needs: { capability: CapabilityId; detail: Record<string, unknown>; element: string }[] = []
  private readonly extraQuery: Value[] = []
  private readonly urls: Value[]
  private readonly flags: readonly Flag[]
  private contentType = FORM
  private method: string | undefined
  private implied = "GET"
  private asQuery = false
  private follows = false
  private timeoutMs: number | undefined
  private disabled: string | undefined
  private binary: Readonly<{ contentType: string; bytes: number; file: string }> | undefined
  private globs = true

  constructor(
    private readonly input: FormatInput,
    command: ShellCommand,
    private readonly files: PlanFiles,
    private readonly block: DocumentBlock,
  ) {
    this.origin = { file: input.file.name, pointer: "", line: command.line }
    const { flags, urls } = parseWords(command.words)
    this.flags = flags
    this.urls = [...urls]
  }

  requests(): readonly Request[] {
    for (const flag of this.flags) this.flag(flag)
    if (this.urls.length === 0)
      refuse("curl_no_url", `${this.origin.file}:${this.origin.line}: the command has no address`)
    return this.urls.map((url) => this.request(url))
  }

  private lost(row: CapabilityId, element: string, off = false): void {
    this.input.report.row(this.input.table[row], this.origin, element)
    if (off) this.disabled ??= this.input.table[row].reason
  }

  /** `--user` и `--digest`: порядок флагов любой, поэтому вход пишется в конце. */
  private login: Readonly<{ username: Value; secret: Value }> | undefined
  private digest = false

  private header(name: string, value: Value): void {
    this.headers.push({ name, value })
  }

  /** Файл `@путь`; stdin и чужие папки — потеря. */
  private read(reference: string): Uint8Array | undefined {
    const bytes = reference === "-" ? undefined : this.input.neighbours.read(reference)
    if (bytes === undefined)
      this.lost("file_missing", reference === "-" ? "stdin" : (reference.split(/[/\\]/u).at(-1) ?? "file"), true)
    return bytes
  }

  /** Содержимое `@файла` как текст; двоичное тело в сценарий не помещается. */
  private readText(reference: string, contentType: string): string {
    const bytes = this.read(reference)
    if (bytes === undefined) return ""
    const text = utf8Of(bytes)
    if (text === undefined) this.sendFile(reference, contentType, bytes)
    return text ?? ""
  }

  private sendFile(path: string, contentType: string, bytes: Uint8Array): void {
    this.binary = { contentType, bytes: bytes.length, file: this.files.add(path, contentType, bytes) }
  }

  private flag({ name, value = [] }: Flag): void {
    const text = literalText(value)
    switch (name) {
      case "request":
        this.method = (text ?? "GET").toUpperCase()
        return
      case "get":
        this.asQuery = true
        return
      case "head":
        this.implied = "HEAD"
        return
      case "url":
        this.urls.push(value)
        return
      case "resolve":
      case "connect-to": {
        const hosts = (name === "resolve" ? resolveRule : connectRule)(text ?? "")
        if (!this.block.carry(this.input.table.host_aliases, { hosts })) this.lost("host_aliases", `--${name}`)
        return
      }
      case "ipv4":
      case "ipv6": {
        const dns = { family: name === "ipv4" ? "only4" : "only6" }
        if (!this.block.carry(this.input.table.ip_family, { dns })) this.lost("ip_family", `--${name}`)
        return
      }
      case "header":
        return this.headerFlag(value)
      case "user-agent":
        return this.header("user-agent", value)
      case "referer":
        return this.header("referer", value)
      case "cookie":
        // Без `=` это имя файла с куками.
        if (!marked(value).text.includes("=")) return this.lost("curl_flag", "--cookie <file>")
        this.cookies.push(...cookiesOf(value))
        return
      case "user": {
        const { text: pair, restore } = marked(value)
        const at = pair.indexOf(":")
        this.login = {
          username: at === -1 ? value : restore(pair.slice(0, at)),
          secret: at === -1 ? [{ _tag: "Variable", name: "password" }] : restore(pair.slice(at + 1)),
        }
        return
      }
      case "digest":
        this.digest = true
        return
      case "oauth2-bearer":
        return this.header("authorization", joined([...literal("Bearer "), ...value]))
      case "data":
      case "data-ascii":
      case "data-binary":
      case "data-raw":
      case "json": {
        this.implied = this.implied === "HEAD" ? "HEAD" : "POST"
        if (name === "json") {
          this.contentType = "application/json"
          if (headerOf(this.headers, "accept") === undefined) this.header("accept", literal("application/json"))
        }
        const file = name !== "data-raw" && text?.startsWith("@") === true ? text.slice(1) : undefined
        if (file === undefined) this.data.push(value)
        else {
          const content = this.readText(file, this.contentType)
          this.data.push(
            literal(name === "data" || name === "data-ascii" ? content.replace(/[\r\n\0]/gu, "") : content),
          )
        }
        return
      }
      case "data-urlencode":
        this.implied = this.implied === "HEAD" ? "HEAD" : "POST"
        this.data.push(this.urlEncoded(value))
        return
      case "url-query":
        this.extraQuery.push(text?.startsWith("+") === true ? literal(text.slice(1)) : this.urlEncoded(value))
        return
      case "form":
      case "form-string":
        this.implied = "POST"
        return this.formPart(value, name === "form-string")
      case "upload-file": {
        this.implied = "PUT"
        const bytes = text === undefined ? undefined : this.read(text)
        if (bytes !== undefined) this.sendFile(text!, "application/octet-stream", bytes)
        return
      }
      case "range":
        return this.header("range", joined([...literal("bytes="), ...value]))
      case "max-time":
        if (Number(text) > 0) this.timeoutMs = Math.round(Number(text) * 1000)
        return
      case "location":
      case "location-trusted":
        this.follows = true
        return
      case "insecure":
        this.input.report.add({
          code: "tls_verify_flag",
          level: "changed",
          origin: this.origin,
          element: "--insecure",
          reason: "not checking the certificate is a flag of a run, not a part of the scenario",
          action: "pass --insecure to `run` if the stand needs it",
        })
        return
      case "globoff":
        this.globs = false
        return
      case "basic":
        return
      case "netrc":
      case "netrc-file":
        return this.lost("curl_flag", `--${name}`, true)
      case "next":
      case "config":
        return this.lost("curl_flag", `--${name}: the rest of the command`, true)
    }
    if (SILENT.has(name) || SILENT_WITH_VALUE.has(name)) return
    const known = LOST[name]
    if (known !== undefined) return this.lost(known.row, `--${name}`, known.off)
    this.lost("curl_flag", name.length === 1 ? `-${name}` : `--${name}`)
  }

  private headerFlag(value: Value): void {
    const { text, restore } = marked(value)
    if (text.startsWith("@")) {
      for (const line of this.readText(text.slice(1), "").split(/\r?\n/u))
        if (line !== "") this.headerFlag(literal(line))
      return
    }
    const at = text.indexOf(":")
    if (at === -1) {
      if (text.endsWith(";")) this.header(text.slice(0, -1).trim(), [])
      return
    }
    const name = text.slice(0, at).trim()
    const content = text.slice(at + 1).trim()
    if (content === "") this.removed.add(name.toLowerCase())
    else if (name.toLowerCase() === "cookie") this.cookies.push(...cookiesOf(restore(content)))
    else this.header(name, restore(content))
  }

  /** `содержимое`, `=содержимое`, `имя=содержимое`, `@файл`, `имя@файл`. */
  private urlEncoded(value: Value): Value {
    const { text, restore } = marked(value)
    const at = text.search(/[=@]/u)
    if (at === -1) return encodedValue(value)
    const prefix = at === 0 ? "" : `${text.slice(0, at)}=`
    const content = text.slice(at + 1)
    const encoded = encodedValue(text[at] === "@" ? literal(this.readText(content, FORM)) : restore(content))
    return joined([...literal(prefix), ...encoded])
  }

  private formPart(value: Value, plain: boolean): void {
    const { text, restore } = marked(value)
    const at = text.indexOf("=")
    if (at <= 0) return this.lost("curl_flag", "--form without a name")
    const name = text.slice(0, at)
    const content = text.slice(at + 1)
    if (plain) {
      this.parts.push({ name, value: restore(content) })
      return
    }
    // Настройки части — после `;`, если он не внутри кавычек.
    const [main = "", ...settings] = content.match(/(?:"(?:[^"\\]|\\.)*"|[^;"])+/gu) ?? [""]
    const bare = (raw: string) => {
      const quoted = /^"((?:[^"\\]|\\.)*)"$/su.exec(raw.trim())
      return quoted === null ? raw : quoted[1]!.replace(/\\(.)/gsu, "$1")
    }
    const setting = (key: string) => {
      const found = settings.find((item) => item.trim().toLowerCase().startsWith(`${key}=`))
      return found === undefined ? undefined : bare(found.trim().slice(key.length + 1))
    }
    if (main.startsWith("@")) {
      const path = bare(main.slice(1))
      const bytes = this.read(path)
      if (bytes === undefined) return
      const filename = setting("filename") ?? path.split(/[/\\]/u).at(-1)!
      this.parts.push({ name, file: this.files.add(filename, setting("type") ?? typeOfFile(path), bytes) })
      return
    }
    // Незнакомый хвост после `;` curl отбрасывает: сервер его никогда не видел.
    const tail = settings.find((item) => !/^\s*(?:type|filename|headers|encoder)=/iu.test(item))
    if (tail !== undefined)
      this.input.report.add({
        code: "form_tail_dropped",
        level: "changed",
        origin: this.origin,
        element: `--form ${name}`,
        reason: "curl does not send what follows `;` in a form field, and neither does the step",
        action: "if the value should have it, write the whole value in the step",
      })
    if (setting("type") !== undefined) this.lost("curl_flag", "--form …;type= of a text part")
    this.parts.push({
      name,
      value: main.startsWith("<") ? literal(this.readText(bare(main.slice(1)), "text/plain")) : restore(bare(main)),
    })
  }

  private request(url: Value): Request {
    const { text, restore } = marked(url)
    const glob =
      this.globs &&
      /(?<!\\)(?:\[[A-Za-z0-9]+-[A-Za-z0-9]+(?::\d+)?\]|\{[^{}]*,[^{}]*\})/u.test(
        text.replace(/^[a-z]+:\/\/\[[^\]]*\]/iu, ""),
      )
    const plain = this.globs ? text.replace(/\\([[\]{}])/gu, "$1") : text
    const absolute = /^[a-z][a-z0-9+.-]*:\/\//iu.test(plain) || plain.startsWith("\uE000") ? plain : `http://${plain}`
    const address = addressOf(restore(absolute), () => undefined)
    if (address === undefined || (address.server !== "" && !/^https?:/u.test(address.server)))
      return refuse("curl_url", `${this.origin.file}:${this.origin.line}: the address is not an http(s) URL`)
    let { disabled } = this
    if (glob) {
      this.lost("curl_glob", "range in the address")
      disabled ??= "a range in the address means several requests"
    }
    if (address.unresolved !== undefined)
      this.input.report.rowOnce(this.input.table.target_unknown, this.origin, `$${address.unresolved}`)
    if (address.unnamedQuery > 0) this.lost("unsupported_element", "a query parameter whose name is a variable")
    const headers = this.headers.filter(({ name }) => !this.removed.has(name.toLowerCase()))
    if (headerOf(headers, "accept") === undefined && !this.removed.has("accept"))
      headers.push({ name: "accept", value: literal("*/*") })
    // Делится до декодирования: `%3A` в имени — не граница; испорченный процент остаётся текстом, как у curl.
    const [user = "", ...password] = (address.userinfo ?? "").split(":")
    const plainOf = (raw: string) =>
      Result.getOrElse(
        Result.try(() => decodeURIComponent(raw)),
        () => raw,
      )
    const login =
      this.login ??
      (address.userinfo === undefined
        ? undefined
        : { username: literal(plainOf(user)), secret: literal(plainOf(password.join(":"))) })
    const signs = login !== undefined && headerOf(headers, "authorization") === undefined
    if (signs && !this.digest) {
      this.needs.push({ capability: "auth_basic", detail: {}, element: "--user" })
      headers.push({ name: "authorization", value: basicAuthorization(login.username, login.secret) })
    }
    const data = this.data.reduce<Value>(
      (all, piece, index) =>
        joined([...all, ...(index === 0 || this.contentType !== FORM ? [] : literal("&")), ...piece]),
      [],
    )
    const query = [
      ...address.query,
      ...this.extraQuery.flatMap((piece) => pairsOf(piece).pairs),
      ...(this.asQuery ? pairsOf(data).pairs : []),
    ]
    const method = this.method ?? (this.asQuery && this.implied === "POST" ? "GET" : this.implied)
    const body = this.asQuery ? undefined : this.body(data, literalText(headerOf(headers, "content-type") ?? []))
    // GET с пустым `-d ''` — обычный GET.
    const sent = body !== undefined && (body.kind !== "form" || body.fields.length > 0) ? body : undefined
    // Пустое тело curl всё равно называет своим типом.
    if (sent === undefined && this.data.length > 0 && !this.asQuery && headerOf(headers, "content-type") === undefined)
      headers.push({ name: "content-type", value: literal(this.contentType) })
    const { name, stepId } = requestNames(method, address.path)
    return {
      _tag: "Request",
      name,
      stepId,
      method,
      server: address.server,
      path: address.path,
      query,
      headers,
      cookies: this.cookies,
      checks: [],
      extracts: [],
      origin: this.origin,
      needs: this.needs,
      ...(signs && this.digest ? { auth: { type: "digest", ...login } } : {}),
      ...(sent === undefined ? {} : { body: sent }),
      ...(this.follows ? { followsRedirects: true } : {}),
      ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
      ...(disabled === undefined ? {} : { disabled }),
    }
  }

  private body(data: Value, declared: string | undefined): Body | undefined {
    if (this.binary !== undefined)
      return { kind: "opaque", ...this.binary, contentType: declared || this.binary.contentType }
    if (this.parts.length > 0) return { kind: "multipart", parts: this.parts }
    return this.data.length === 0 ? undefined : bodyOf(data, declared || this.contentType)
  }
}
