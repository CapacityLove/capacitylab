// `sign`: подпись запроса последним проходом перед сетью. Одна схема для LOAD/ и плана: секрет меняется на слот.
import { Schema } from "effect"
import { headerName, secretPlace } from "./http-settings"
import { jsonPointerSchema } from "./ids"

export const SIGN_PARTS_MAX = 64
export const SIGN_INTO_MAX = 4
const signText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192))
const valueField = { value: Schema.optionalKey(signText) }

export const stepSignSchema = Schema.Struct({
  algorithm: Schema.Literals(["hmac-sha256", "hmac-sha512", "hmac-sha1"]),
  key: secretPlace,
  keyEncoding: Schema.optionalKey(Schema.Literals(["utf8", "hex", "base64"])),
  message: signText,
  encoding: Schema.Literals(["hex", "base64", "base64url"]),
  into: Schema.Array(
    Schema.Union([
      Schema.Struct({ header: headerName, ...valueField }),
      Schema.Struct({ query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)), ...valueField }),
      Schema.Struct({ body: jsonPointerSchema.check(Schema.isMinLength(1)), ...valueField }),
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(SIGN_INTO_MAX)),
  bodyBytes: Schema.optionalKey(Schema.Literals(["sent", "uncompressed"])),
  onRetry: Schema.optionalKey(Schema.Literals(["resign", "reuse"])),
})
export type StepSign = typeof stepSignSchema.Type

const OWN = /\$(?:request|sign)\.[A-Za-z0-9_.!#%&'*+^`|~-]+/gu
const KNOWN =
  /^\$(?:request\.(?:method|path|query|url|body|body_sha256|header\.[!#%&'*+.^_`|~0-9A-Za-z-]+)|sign\.(?:unix|unix_ms|datetime|nonce|signature))$/u

/** Ссылки фазы подписи и остаток текста, который разбирает обычный разбор выражений. */
export function signReferences(text: string): Readonly<{ own: readonly string[]; rest: string; unknown?: string }> {
  const whole = text.startsWith("$") && !text.startsWith("$$") && !text.includes("{$")
  const own: string[] = []
  const take = (reference: string) => {
    own.push(reference)
    return "-"
  }
  const rest = whole
    ? text.replace(/^\$(?:request|sign)\..*$/su, take)
    : text.replace(/(?<!\{\$)\{(\$(?:request|sign)\.[^{}]*)\}/gu, (_, reference: string) => take(reference))
  // Внутри вызова функции запроса ещё нет.
  const unknown = own.find((reference) => !KNOWN.test(reference)) ?? OWN.exec(rest.replaceAll("{$$", ""))?.[0]
  OWN.lastIndex = 0
  return { own, rest, ...(unknown === undefined ? {} : { unknown }) }
}
