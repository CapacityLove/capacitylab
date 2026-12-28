// TLS к целям: версии, шифры, группы обмена ключами и возобновление сеанса.
import { Schema } from "effect"

const versionSchema = Schema.Literals(["1.2", "1.3"])
const TLS13_CIPHERS = ["TLS_AES_128_GCM_SHA256", "TLS_AES_256_GCM_SHA384", "TLS_CHACHA20_POLY1305_SHA256"] as const
const TLS12_CIPHERS = [
  "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
  "TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256",
  "TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384",
  "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384",
  "TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256",
  "TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256",
  "TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA",
  "TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA",
  "TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA",
  "TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA",
] as const
const cipherSchema = Schema.Literals([...TLS13_CIPHERS, ...TLS12_CIPHERS])
const groupSchema = Schema.Literals(["X25519MLKEM768", "X25519", "P-256", "P-384", "P-521"])
type Group = typeof groupSchema.Type

/** Что предлагают браузеры. */
const BROWSER_GROUPS: readonly Group[] = ["X25519MLKEM768", "X25519", "P-256", "P-384"]

const listOf = <Item extends Schema.Constraint>(item: Item) =>
  Schema.Array(item).check(
    Schema.isMinLength(1),
    Schema.makeFilter((items) => new Set(items).size === items.length || "a name is listed twice"),
  )
const fields = {
  min: Schema.optionalKey(versionSchema),
  max: Schema.optionalKey(versionSchema),
  /** Один список на обе версии: каждое имя относится к своей. */
  ciphers: Schema.optionalKey(listOf(cipherSchema)),
  resume: Schema.optionalKey(Schema.Boolean),
}
type Wish = Readonly<{
  min?: string
  max?: string
  ciphers?: readonly string[]
  groups?: "browser" | readonly string[]
}>

/** Почему блок невыполним; иначе `true`. */
export function possibleTls({ min, max, ciphers, groups }: Wish): true | string {
  if (min === "1.3" && max === "1.2") return "`min` 1.3 is above `max` 1.2"
  const versions = [
    { name: "1.2", on: min !== "1.3", ciphers: TLS12_CIPHERS as readonly string[], limit: "`min: 1.3`" },
    { name: "1.3", on: max !== "1.2", ciphers: TLS13_CIPHERS as readonly string[], limit: "`max: 1.2`" },
  ]
  for (const version of ciphers === undefined ? [] : versions) {
    const own = ciphers!.some((name) => version.ciphers.includes(name))
    if (version.on && !own) return `no cipher of TLS ${version.name} in \`ciphers\`: add one or set ${version.limit}`
    if (!version.on && own) return `\`ciphers\` names a cipher of TLS ${version.name}, which is turned off`
  }
  if (max === "1.2" && Array.isArray(groups) && groups.every((name) => name === "X25519MLKEM768"))
    return "X25519MLKEM768 works only in TLS 1.3"
  return true
}

/** Поля `tls` документа, общие на прогон. */
export const tlsFields = {
  ...fields,
  groups: Schema.optionalKey(Schema.Union([Schema.Literal("browser"), listOf(groupSchema)])),
}
const runTlsSchema = Schema.Struct(tlsFields)
/** `tls` плана: имя набора групп раскрыто. */
export const planTlsSchema = Schema.Struct({ ...fields, groups: Schema.optionalKey(listOf(groupSchema)) }).check(
  Schema.makeFilter(possibleTls),
)

/** Поле плана; настройка без отличий от обычного ничего не пишет. */
export function planTls({ groups, resume, ...tls }: typeof runTlsSchema.Type): { tls?: typeof planTlsSchema.Type } {
  const plan = {
    ...tls,
    ...(groups === undefined ? {} : { groups: groups === "browser" ? BROWSER_GROUPS : groups }),
    ...(resume === true ? { resume } : {}),
  }
  return Object.keys(plan).length === 0 ? {} : { tls: plan }
}
