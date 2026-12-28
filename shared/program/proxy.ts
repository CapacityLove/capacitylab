// Прокси перед целями: что пишут в LOAD/ и что уходит в план.
import { Schema } from "effect"
import { secretPlace } from "./http-settings"

const URLS_MAX = 256
const PROXIES_MAX = 16

const address = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.makeFilter((text: string) => {
    if (/^[a-z0-9]+:\/\/[^/]*@/iu.test(text)) return "the login goes to `auth`, not into the address"
    const found = /^(?:https?|socks5h?):\/\/([^/?#\s]+)\/?$/iu.exec(text)
    return (
      (found !== null && URL.canParse(`http://${found[1]}`)) ||
      "write http://host:port, https://host:port, socks5://host:port or socks5h://host:port"
    )
  }),
)
/** `{data: "people.proxy"}`: столбец строки, которую взяла итерация. */
const cell = Schema.Struct({
  data: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_.-]{1,64}$/u, { message: "`data` is <table>.<column>" }),
  ),
})
const planCell = Schema.Struct({ table: Schema.String, column: Schema.String })
const username = Schema.String.check(
  Schema.makeFilter(
    (text: string) =>
      (/^[\u0020-\u0039\u003b-\u007e]+$/u.test(text) && text.length <= 255) ||
      "`username` is 1 to 255 printable characters without a colon",
  ),
)
const bypass = Schema.Array(
  Schema.String.check(
    Schema.isPattern(/^(?:\*\.)?[A-Za-z0-9_.:[\]/-]{1,253}$/u, {
      message: "a row of `bypass` is a name, *.domain, an address or a network, e.g. 10.0.0.0/8",
    }),
    Schema.makeFilter((row: string) => {
      const bits = /\/(\d+)$/u.exec(row)?.[1]
      const top = row.includes("::") || row.startsWith("[") ? 128 : 32
      return (
        !row.includes("/") ||
        (bits !== undefined && Number(bits) <= top) ||
        `\`${row}\`: a network ends with /0 to /${top}`
      )
    }),
  ),
).check(Schema.isMinLength(1), Schema.isMaxLength(64))
const OWN_HEADERS = ["host", "content-length", "transfer-encoding", "connection", "proxy-authorization"]
const headers = Schema.Record(
  Schema.String.check(
    Schema.makeFilter(
      (name: string) =>
        (/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u.test(name) && !OWN_HEADERS.includes(name.toLowerCase())) ||
        `\`${name}\` cannot be a header for the proxy`,
    ),
  ),
  Schema.String.check(Schema.isPattern(/^[\u0020-\u007e]{0,1024}$/u, { message: "a header value is printable text" })),
).check(Schema.isMinProperties(1), Schema.isMaxProperties(8))
const urls = Schema.Array(address).check(Schema.isMinLength(1), Schema.isMaxLength(URLS_MAX))

/** `proxy` в LOAD/. */
export const authoredProxySchema = Schema.Struct({
  url: Schema.optionalKey(Schema.Union([address, cell])),
  urls: Schema.optionalKey(urls),
  bypass: Schema.optionalKey(bypass),
  auth: Schema.optionalKey(
    Schema.Struct({ username: Schema.Union([username, cell]), password: Schema.Union([secretPlace, cell]) }),
  ),
  headers: Schema.optionalKey(headers),
}).check(
  Schema.makeFilter(
    (proxy: { readonly url?: unknown; readonly urls?: unknown }) =>
      (proxy.url === undefined) !== (proxy.urls === undefined) || "`proxy` has either `url` or `urls`",
  ),
  Schema.makeFilter(
    ({
      url,
      urls: list = [],
      headers: own,
    }: Readonly<{ url?: unknown; urls?: readonly string[]; headers?: unknown }>) =>
      own === undefined ||
      ![url, ...list].some((one) => typeof one === "string" && /^socks/iu.test(one)) ||
      "SOCKS has no headers: remove `headers`",
  ),
)
type AuthoredProxy = typeof authoredProxySchema.Type
/** `sources.<имя>.proxy`: свой прокси или `none` — напрямую. */
export const sourceProxySchema = Schema.Union([Schema.Literal("none"), authoredProxySchema])

/** `proxies` плана; какой из них чей — `proxy` плана и `targetOptions.<цель>.proxy`. */
export const planProxiesSchema = Schema.Array(
  Schema.Struct({
    id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    url: Schema.optionalKey(planCell),
    urls: Schema.optionalKey(urls),
    bypass: Schema.optionalKey(bypass),
    auth: Schema.optionalKey(
      Schema.Struct({ username: Schema.Union([username, planCell]), password: Schema.Union([secretPlace, planCell]) }),
    ),
    headers: Schema.optionalKey(headers),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(PROXIES_MAX))
export type PlanProxies = typeof planProxiesSchema.Type
export const proxyIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

const place = ({ data }: typeof cell.Type) => {
  const dot = data.indexOf(".")
  return { table: data.slice(0, dot), column: data.slice(dot + 1) }
}
const orPlace = <A>(value: A | typeof cell.Type) =>
  typeof value === "object" && value !== null && "data" in value ? place(value) : value

export const planProxy = (id: string, { url, auth, ...rest }: AuthoredProxy) => ({
  id,
  ...rest,
  ...(url === undefined ? {} : typeof url === "string" ? { urls: [url] } : { url: place(url) }),
  ...(auth === undefined ? {} : { auth: { username: orPlace(auth.username), password: orPlace(auth.password) } }),
})

type Proxied = Readonly<{
  proxies?: PlanProxies
  proxy?: string
  targetOptions?: Readonly<Record<string, Readonly<{ proxy?: string }>>>
}>
/** Прокси цели; `undefined` — напрямую. */
export function proxyOf(plan: Proxied, target: string): PlanProxies[number] | undefined {
  const id = plan.targetOptions?.[target]?.proxy ?? plan.proxy
  return plan.proxies?.find((one) => one.id === id)
}

/** Облако к чужим прокси не ходит. */
export const proxyCloudRefusal = (plan: Proxied): string | undefined =>
  plan.proxies === undefined ? undefined : "`proxy` works only on your own machine, with the local engine"
