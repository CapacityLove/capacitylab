// Сеть прогона: имена, адреса и TLS целей. Схемы плана и того, что пишут в LOAD/.
import { Schema } from "effect"
import { possibleTls, tlsFields } from "./tls"
import { poolFields } from "./connections"
import { secretPlace, settingMs } from "./http-settings"
import { proxyIdSchema } from "./proxy"

export const HOST_RULES_MAX = 32
export const HOST_ADDRESSES_MAX = 8
export const TARGETS_MAX = 8
export const DNS_SERVERS_MAX = 4

export const WARMUP_CONNECTIONS_MAX = 1000
const named = Schema.makeFilter(
  (value: object) => Object.keys(value).length > 0 || "`dns` without a field sets nothing: remove it",
)
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$/iu
const isIpv4 = (text: string) =>
  /^\d{1,3}(\.\d{1,3}){3}$/u.test(text) && text.split(".").every((part) => Number(part) < 256)
const isIpv6 = (text: string) => text.includes(":") && URL.canParse(`http://[${text}]`)
const isAddress = (text: string) => isIpv4(text) || isIpv6(text)
const isName = (text: string) => HOST_NAME.test(text) && !/^[\d.]+$/u.test(text)

const dnsServer = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const at = splitHost(text)
    return (
      (at !== undefined && isAddress(at.host)) ||
      "a DNS server is an IP address with an optional port: 10.0.0.53, 10.0.0.53:5353 or [fd00::53]:5353"
    )
  }),
)
const dnsFields = {
  /** Серверы имён целей по порядку вместо резолвера системы. */
  servers: Schema.optionalKey(
    Schema.Array(dnsServer).check(Schema.isMinLength(1), Schema.isMaxLength(DNS_SERVERS_MAX)),
  ),
  select: Schema.optionalKey(Schema.Literals(["random", "roundRobin", "first"])),
  /** Семья адресов: `auto` и `prefer*` пробуют обе (RFC 8305), `only*` — одну. */
  family: Schema.optionalKey(Schema.Literals(["auto", "prefer4", "prefer6", "only4", "only6"])),
  warmup: Schema.optionalKey(
    Schema.Struct({
      connections: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: WARMUP_CONNECTIONS_MAX })),
    }),
  ),
}
/** `dns` плана. */
export const dnsSchema = Schema.Struct({
  ...dnsFields,
  ttlMs: Schema.optionalKey(
    Schema.Union([
      Schema.Literal(0),
      Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 3_600_000 })),
      Schema.Literal("inf"),
      Schema.Literal("record"),
    ]),
  ),
})
const ttlText = Schema.String.check(
  Schema.makeFilter((value) => {
    const ms = settingMs(value)
    return (
      value === "inf" ||
      value === "record" ||
      (ms !== undefined && (ms === 0 || (ms >= 1000 && ms <= 3_600_000))) ||
      "`ttl` is 0, 1s to 1h, inf or record"
    )
  }),
)
/** `dns` в LOAD/. */
export const authoredDnsSchema = Schema.Struct({
  ...dnsFields,
  ttl: Schema.optionalKey(Schema.Union([Schema.Literal(0), ttlText])),
}).check(
  named,
  Schema.makeFilter(
    ({ ttl, servers }) =>
      ttl !== "record" ||
      servers !== undefined ||
      "`ttl: record` needs `servers`: the system resolver does not tell the TTL of a record",
  ),
)

export const dnsCloudRefusal = ({ dns }: { dns?: typeof dnsSchema.Type | undefined }): string | undefined =>
  dns?.servers === undefined
    ? undefined
    : "`dns.servers` works only on your own machine: a cloud run asks the resolver of its machines"

export function planDns({ ttl, ...rest }: typeof authoredDnsSchema.Type): typeof dnsSchema.Type {
  if (ttl === undefined) return rest
  return { ...rest, ttlMs: ttl === "inf" || ttl === "record" ? ttl : ttl === 0 ? 0 : settingMs(ttl)! }
}

const port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))
/** `имя`, `имя:порт`, `[v6]:порт` или голый адрес. */
function splitHost(text: string): { host: string; port?: number } | undefined {
  if (isIpv6(text)) return { host: text }
  const found = /^(?:\[([^\]]+)\]|([^:[\]]+))(?::(\d{1,5}))?$/u.exec(text)
  if (found === null) return undefined
  const at = found[3] === undefined ? undefined : Number(found[3])
  if (at !== undefined && (at < 1 || at > 65_535)) return undefined
  const host = found[1] ?? found[2]!
  if (found[1] !== undefined && !isIpv6(host)) return undefined
  return at === undefined ? { host } : { host, port: at }
}

const HostMatch = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const at = splitHost(text.startsWith("*.") ? text.slice(2) : text)
    return (
      (at !== undefined && isName(at.host)) ||
      "a key of `hosts` is a name, name:port or *.name, e.g. shop.example.com or *.shop.example.com"
    )
  }),
)
const HostTarget = Schema.Union([
  Schema.Struct({
    address: Schema.String.check(Schema.makeFilter((text: string) => isAddress(text) || "an IP address")),
    port: Schema.optionalKey(port),
  }),
  Schema.Struct({
    name: Schema.String.check(Schema.makeFilter((text: string) => isName(text) || "a host name")),
    port: Schema.optionalKey(port),
  }),
])
const ONE_NAME = "several places are all addresses: a name stands alone"
/** `hosts` плана: `match` — `имя`, `имя:порт` или `*.имя`. */
export const hostsSchema = Schema.Array(
  Schema.Struct({
    match: HostMatch,
    to: Schema.Array(HostTarget).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HOST_ADDRESSES_MAX),
      Schema.makeFilter((to: readonly object[]) => to.length === 1 || to.every((one) => "address" in one) || ONE_NAME),
    ),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(HOST_RULES_MAX))
export type HostRules = typeof hostsSchema.Type

const placeText = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const at = splitHost(text)
    return (
      (at !== undefined && (isAddress(at.host) || isName(at.host))) ||
      "a place is an address or a name with an optional port, e.g. 203.0.113.7, 203.0.113.7:8443, [2001:db8::1]:443 or canary.example.com"
    )
  }),
)
/** `hosts` в LOAD/: `{shop.example.com: 203.0.113.7}`. */
export const authoredHostsSchema = Schema.Record(
  HostMatch,
  Schema.Union([
    placeText,
    Schema.Array(placeText).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HOST_ADDRESSES_MAX),
      Schema.makeFilter(
        (places: readonly string[]) =>
          places.length === 1 || places.every((text) => isAddress(splitHost(text)?.host ?? "")) || ONE_NAME,
      ),
    ),
  ]),
).check(Schema.isMinProperties(1), Schema.isMaxProperties(HOST_RULES_MAX))

function hostRule(match: string, places: readonly string[]): HostRules[number] {
  return {
    match: match.toLowerCase(),
    to: places.map((text) => {
      const { host, ...rest } = splitHost(text)!
      return isAddress(host) ? { address: host, ...rest } : { name: host.toLowerCase(), ...rest }
    }),
  }
}
export const planHosts = (hosts: typeof authoredHostsSchema.Type): HostRules =>
  Object.entries(hosts).map(([match, to]) => hostRule(match, typeof to === "string" ? [to] : to))

/** `--resolve host:port:address[,address]`, как у curl; строка вместо правила — отказ. */
export function resolveRule(text: string): HostRules[number] | string {
  const refused = `--resolve takes <host>:<port>:<address>[,<address>], e.g. shop.example.com:443:203.0.113.7; got "${text}"`
  const found = /^([^:]+):(\d{1,5}):(.+)$/u.exec(text)
  if (found === null) return refused
  const addresses = found[3]!.split(",").map((one) => one.trim().replace(/^\[(.+)\]$/u, "$1"))
  const ok =
    isName(found[1]!) && Number(found[2]) >= 1 && Number(found[2]) <= 65_535 && addresses.length <= HOST_ADDRESSES_MAX
  return ok && addresses.every(isAddress) ? hostRule(`${found[1]}:${found[2]}`, addresses) : refused
}

/** Правила флагов сильнее правил файла с тем же именем и портом. */
export const mergeHosts = (flags: HostRules, file: HostRules): HostRules => [
  ...flags,
  ...file.filter(({ match }) => !flags.some((rule) => rule.match === match)),
]

export const CA_CERTIFICATES_MAX = 16
export const CA_BYTES_MAX = 64 * 1024
/** Текст файла уже на месте пути: его ставит чтение папки (cli/certificates.ts). */
const certificates = Schema.String.check(
  Schema.isMaxLength(CA_BYTES_MAX),
  Schema.makeFilter(
    (text: string) =>
      (text.startsWith("-----BEGIN CERTIFICATE-----") && !text.includes("PRIVATE KEY")) ||
      "the path of a PEM file in the folder, e.g. certs/corp-ca.pem",
  ),
)
/** TLS одной цели; `serverName: false` — в ClientHello имени нет, сертификат судится по имени адреса. */
const targetFields = {
  serverName: Schema.optionalKey(
    Schema.Union([
      Schema.Literal(false),
      Schema.String.check(Schema.makeFilter((text: string) => isName(text) || "`serverName` is a host name or false")),
    ]),
  ),
  caOnly: Schema.optionalKey(Schema.Boolean),
  client: Schema.optionalKey(
    Schema.Struct({ cert: certificates, key: secretPlace, password: Schema.optionalKey(secretPlace) }),
  ),
}
const caRule = Schema.makeFilter(
  (tls: Readonly<{ ca?: unknown; caOnly?: boolean }>) =>
    tls.caOnly !== true || tls.ca !== undefined || "`caOnly` needs `ca`: without it no certificate would be accepted",
)
const notEmpty = Schema.makeFilter(
  (value: object) => Object.keys(value).length > 0 || "`tls` without a field sets nothing: remove it",
)
/** `tls` источника в LOAD/. */
export const sourceTlsSchema = Schema.Struct({ ...targetFields, ca: Schema.optionalKey(certificates) }).check(
  notEmpty,
  caRule,
)
/** `tls` документа: имя, корни и сертификат клиента — для всех целей, остальное — для прогона. */
export const documentTlsSchema = Schema.Struct({
  ...tlsFields,
  ...targetFields,
  ca: Schema.optionalKey(certificates),
}).check(notEmpty, caRule, Schema.makeFilter(possibleTls))
/** Версия HTTP к цели; `auto` в план не пишется. */
export const httpVersionSchema = Schema.Literals(["1.1", "2"])
const targetTlsSchema = Schema.Struct({
  ...targetFields,
  /** Корни в PEM: к системным, с `caOnly` — вместо них. */
  ca: Schema.optionalKey(
    Schema.Array(certificates).check(Schema.isMinLength(1), Schema.isMaxLength(CA_CERTIFICATES_MAX)),
  ),
}).check(notEmpty, caRule)

/** Что из `tls` относится к цели, а что — к прогону. */
export function splitTls({ serverName, ca, caOnly, client, ...run }: typeof documentTlsSchema.Type) {
  const target: typeof targetTlsSchema.Type = {
    ...(serverName === undefined ? {} : { serverName }),
    ...(ca === undefined ? {} : { ca: [ca] }),
    ...(caOnly === undefined ? {} : { caOnly }),
    ...(client === undefined ? {} : { client }),
  }
  return { run, target }
}
/** `targetOptions` плана: по имени цели. */
export const targetOptionsSchema = Schema.Record(
  Schema.String,
  Schema.Struct({
    tls: Schema.optionalKey(targetTlsSchema),
    httpVersion: Schema.optionalKey(httpVersionSchema),
    pool: Schema.optionalKey(Schema.Struct(poolFields)),
    /** Имя из `proxies` или `none` — напрямую. */
    proxy: Schema.optionalKey(proxyIdSchema),
  }),
).check(Schema.isMaxProperties(TARGETS_MAX))

/** `host` шага: имя виртуального хоста, с портом или без. */
export const stepHostSchema = Schema.String.check(
  Schema.makeFilter((text: string) => {
    const at = splitHost(text)
    return (at !== undefined && isName(at.host)) || "`host` is a name with an optional port, e.g. tenant.example.com"
  }),
)
