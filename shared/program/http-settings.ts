// Настройки запроса шага в плане (`steps[].http`): вход. Секрет — `{secret: ИМЯ}`; компилятор меняет имя на слот.
import { Predicate, Schema } from "effect"
import { inputNameSchema } from "./business-expressions"

/** Имя секрета в LOAD/ или его слот в плане. */
export const secretPlace = Schema.Struct({
  secret: Schema.String.check(
    Schema.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/u, { message: "A secret name has A-Z, 0-9 and _" }),
  ),
})
const inputExpression = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      (value.startsWith("$inputs.") && Schema.is(inputNameSchema)(value.slice(8).split("#")[0])) ||
      // Само значение в ошибку не попадает: это может быть пароль.
      "Write {secret: NAME} or $inputs.<name>: a literal credential does not belong in LOAD/",
  ),
)
export const secretValueSchema = Schema.Union([secretPlace, inputExpression])

const text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))
/** Имя в Basic кончается первым двоеточием; в выражении смотрим только на буквальную часть. */
const basicUsername = text(256).check(
  Schema.makeFilter(
    (value) =>
      value.startsWith("$") ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: их и ищем
      !/[:\u0000-\u001f\u007f]/u.test(value.replace(/\{\$[^}]*\}/gu, "")) ||
      "A Basic username cannot contain a colon or control characters",
  ),
)

const basicAuthSchema = Schema.Struct({
  type: Schema.Literal("basic"),
  username: basicUsername,
  password: secretValueSchema,
})
const digestAuthSchema = Schema.Struct({ ...basicAuthSchema.fields, type: Schema.Literal("digest") })

/** `800ms`, `10s`, `5m`, `24h` → миллисекунды; `undefined` — не разобрать. */
export function settingMs(text: string): number | undefined {
  const [, amount = "", unit = ""] = /^(\d+)(ms|s|m|h)$/u.exec(text) ?? []
  const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit]
  return scale === undefined ? undefined : Number(amount) * scale
}
/** Срок в LOAD/: число с единицей в пределах от `min` до `max`. */
export const settingDuration = (min: string, max: string) =>
  Schema.String.check(
    Schema.makeFilter((value) => {
      const ms = settingMs(value)
      return (
        (ms !== undefined && ms >= settingMs(min)! && ms <= settingMs(max)!) ||
        `Write a duration from ${min} to ${max}, for example 30s`
      )
    }),
  )

/** Имя заголовка (RFC 9110) и значение без переводов строки. */
export const headerName = text(128).check(
  Schema.isPattern(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u, { message: "This is not a header name" }),
)
const headerPrefix = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[\x20-\x7e]*$/u, { message: "A prefix has printable ASCII characters only" }),
)

const JWT_ALGS = ["HS256", "HS384", "HS512", "RS256", "PS256", "ES256", "EdDSA"] as const
/** Ключ всегда секрет: и общий, и закрытый. */
const jwtFields = {
  alg: Schema.Literals(JWT_ALGS),
  key: secretPlace,
  keyEncoding: Schema.optionalKey(Schema.Literals(["utf8", "base64", "hex"])),
  kid: Schema.optionalKey(text(256)),
  claims: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Json).check(
      Schema.makeFilter((claims) => Object.keys(claims).length <= 32 || "A token has at most 32 claims"),
      Schema.makeFilter((claims) => JSON.stringify(claims).length <= 8192 || "Claims take at most 8 KiB"),
    ),
  ),
}
const encodingFits = Schema.makeFilter(
  (auth: Readonly<{ alg: string; keyEncoding?: string }>) =>
    auth.keyEncoding === undefined ||
    auth.alg.startsWith("HS") ||
    "`keyEncoding` belongs to HS256, HS384 and HS512: the other keys are PEM or JWK",
)
const jwtPlace = {
  type: Schema.Literal("jwt"),
  ...jwtFields,
  header: Schema.optionalKey(headerName),
  prefix: Schema.optionalKey(headerPrefix),
  reuse: Schema.optionalKey(Schema.Literals(["iteration", "expiry"])),
}
const jwtAuthSchema = Schema.Struct({
  ...jwtPlace,
  ttlMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(10_000), Schema.isLessThanOrEqualTo(86_400_000)),
  ),
}).check(encodingFits)

const tokenUrl = text(2048).check(
  Schema.makeFilter((value) => {
    const url = URL.canParse(value) ? new URL(value) : undefined
    return (
      (url !== undefined &&
        /^https?:$/u.test(url.protocol) &&
        url.username === "" &&
        url.password === "" &&
        url.hash === "") ||
      "`tokenUrl` is an http(s) address without credentials, for example https://login.example.com/oauth/token"
    )
  }),
)
const assertionFields = {
  alg: jwtFields.alg,
  key: jwtFields.key,
  keyEncoding: jwtFields.keyEncoding,
  kid: jwtFields.kid,
}
const oauthFields = {
  type: Schema.Literal("oauth2"),
  tokenUrl,
  grant: Schema.Literals(["client_credentials", "password", "refresh_token"]),
  clientId: text(512),
  clientSecret: Schema.optionalKey(secretValueSchema),
  clientAuth: Schema.optionalKey(Schema.Literals(["basic", "body", "jwt"])),
  username: Schema.optionalKey(text(512)),
  password: Schema.optionalKey(secretValueSchema),
  refreshToken: Schema.optionalKey(secretValueSchema),
  scope: Schema.optionalKey(text(2048)),
  audience: Schema.optionalKey(text(2048)),
  params: Schema.optionalKey(
    Schema.Record(text(128), Schema.String.check(Schema.isMaxLength(2048))).check(
      Schema.makeFilter((params) => Object.keys(params).length <= 8 || "`params` has at most 8 fields"),
    ),
  ),
  share: Schema.optionalKey(Schema.Literals(["run", "user"])),
}
const oauthFits = Schema.makeFilter((auth: OauthShape) => oauthIssue(auth) ?? true)
type OauthShape = Readonly<Record<string, unknown>> & Readonly<{ grant: string; clientAuth?: string; share?: string }>
/** Поля, без которых вид входа не работает, и поля чужого вида. */
function oauthIssue(auth: OauthShape): string | undefined {
  const needs = [
    ...(auth.grant === "password" ? ["username", "password"] : []),
    ...(auth.grant === "refresh_token" ? ["refreshToken"] : []),
    ...(auth.clientAuth === "jwt" ? ["assertion"] : auth.clientAuth === "body" ? ["clientSecret"] : []),
  ]
  const absent = needs.find((name) => auth[name] === undefined)
  if (absent !== undefined) return `this sign-in needs \`${absent}\``
  if (auth.grant === "client_credentials" && auth.clientAuth !== "jwt" && auth["clientSecret"] === undefined)
    return "`client_credentials` needs `clientSecret`, or `clientAuth: jwt` with `assertion`"
  const alien = (["username", "password", "refreshToken"] as const).find(
    (name) => auth[name] !== undefined && !needs.includes(name),
  )
  if (alien !== undefined) return `\`${alien}\` does not belong to grant ${auth.grant}`
  if (auth["assertion"] !== undefined && auth.clientAuth !== "jwt") return "`assertion` goes with `clientAuth: jwt`"
  if (!oauthShared(auth)) return undefined
  const varying = ["clientId", "clientSecret", "username", "password", "refreshToken"].find((name) =>
    String(auth[name] ?? "").includes("$"),
  )
  return varying === undefined
    ? undefined
    : `\`${varying}\` differs between iterations, and \`share: run\` is one token for all of them: write \`share: user\``
}
/** Один токен на поток генератора, а не на итерацию. */
export const oauthShared = (auth: Readonly<{ grant: string; share?: string }>): boolean =>
  (auth.share ?? (auth.grant === "client_credentials" ? "run" : "user")) === "run"
const oauthAuthSchema = Schema.Struct({
  ...oauthFields,
  assertion: Schema.optionalKey(
    Schema.Struct({ ...assertionFields, ttlMs: jwtAuthSchema.fields.ttlMs }).check(encodingFits),
  ),
}).check(oauthFits)

export const awsNameSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u, { message: "A name of AWS, for example execute-api or eu-central-1" }),
)
const awsKeyId = Schema.Union([
  secretPlace,
  text(256).check(
    Schema.makeFilter(
      (value) => value.startsWith("$inputs.") || /^\w+$/u.test(value) || "An access key id has letters and digits",
    ),
  ),
])
/** Ключи AWS берутся только из секретов прогона: файл профиля, переменные и метаданные машины движок не читает. */
const awsSecret = Schema.Union([
  secretPlace,
  Schema.String.check(
    Schema.makeFilter(
      (value) =>
        (value.startsWith("$inputs.") && Schema.is(inputNameSchema)(value.slice(8).split("#")[0])) ||
        "Write {secret: NAME}, list NAME in `secrets` and set it in the environment of the run (NAME=... capacitylab-load run): AWS profiles, AWS_* variables and machine roles are not read, and a literal key does not belong in LOAD/",
    ),
  ),
])
const awsFields = {
  type: Schema.Literal("aws-sigv4"),
  service: awsNameSchema,
  region: awsNameSchema,
  accessKeyId: awsKeyId,
  secretAccessKey: awsSecret,
  sessionToken: Schema.optionalKey(awsSecret),
  payload: Schema.optionalKey(Schema.Literals(["signed", "unsigned"])),
}
const awsAuthSchema = Schema.Struct({
  ...awsFields,
  presignSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 604_800 }))),
})
const presignTime = Schema.String.check(
  Schema.makeFilter(
    (value) => presignSeconds(value) !== undefined || "`presign` is 1s to 7d in whole seconds, e.g. 15m",
  ),
)
function presignSeconds(value: string): number | undefined {
  const days = /^(\d+)d$/u.exec(value)?.[1]
  const seconds = days === undefined ? (settingMs(value) ?? 0) / 1000 : Number(days) * 86_400
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 604_800 ? seconds : undefined
}

/** `auth` в LOAD/: сроки текстом. */
export const authoredAuthSchema = Schema.Union([
  basicAuthSchema,
  digestAuthSchema,
  Schema.Struct({ ...jwtPlace, ttl: Schema.optionalKey(settingDuration("10s", "24h")) }).check(encodingFits),
  Schema.Struct({
    ...oauthFields,
    assertion: Schema.optionalKey(
      Schema.Struct({ ...assertionFields, ttl: Schema.optionalKey(settingDuration("10s", "24h")) }).check(encodingFits),
    ),
  }).check(oauthFits),
  Schema.Struct({ ...awsFields, presign: Schema.optionalKey(presignTime) }),
])
/** `steps[].http.auth` плана. */
export const authSchema = Schema.Union([
  basicAuthSchema,
  digestAuthSchema,
  jwtAuthSchema,
  oauthAuthSchema,
  awsAuthSchema,
])
export type Auth = typeof authSchema.Type

export function planAuth(auth: typeof authoredAuthSchema.Type): Auth {
  if (auth.type === "oauth2") {
    const { assertion, ...rest } = auth
    return assertion === undefined ? rest : { ...rest, assertion: lifetime(assertion) }
  }
  if (auth.type === "aws-sigv4") {
    const { presign, ...rest } = auth
    return presign === undefined ? rest : { ...rest, presignSeconds: presignSeconds(presign)! }
  }
  return auth.type === "jwt" ? lifetime(auth) : auth
}
function lifetime<A extends Readonly<{ ttl?: string }>>(token: A): Omit<A, "ttl"> & Readonly<{ ttlMs?: number }> {
  const { ttl, ...rest } = token
  return ttl === undefined ? rest : { ...rest, ttlMs: settingMs(ttl)! }
}

/** Заголовок, который пишет вход. */
export const authHeader = (auth: Auth): string => (auth.type === "jwt" ? auth.header : undefined) ?? "Authorization"

type Fields = Readonly<Record<string, unknown>>
const secretName = (value: unknown): string | undefined =>
  Predicate.isObject(value) && Object.keys(value).length === 1 && typeof (value as Fields)["secret"] === "string"
    ? ((value as Fields)["secret"] as string)
    : undefined

/** Имена секретов внутри настроек. */
export function settingSecrets(value: unknown): readonly string[] {
  const name = secretName(value)
  if (name !== undefined) return [name]
  return Predicate.isObjectOrArray(value) ? Object.values(value).flatMap(settingSecrets) : []
}

/** Те же настройки со слотами вместо имён. */
export function slotSecrets(value: unknown, slots: Readonly<Record<string, string>>): unknown {
  const name = secretName(value)
  if (name !== undefined) return { secret: slots[name] ?? name }
  if (Array.isArray(value)) return value.map((item) => slotSecrets(item, slots))
  return Predicate.isObject(value)
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, slotSecrets(item, slots)]))
    : value
}
