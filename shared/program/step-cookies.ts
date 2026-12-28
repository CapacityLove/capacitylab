// Cookie итерации (`x-capacitylab-load.cookies`): начальные у workflow, банка и правила у шага.
import { Schema } from "effect"
import { SECRET_LOOKING_HEADER } from "./business-expressions"
import { secretPlace } from "./http-settings"
import { isHttpHeaderName } from "./http-header-name"
import { utf8ByteLength } from "./utf8"

const cookieName = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.makeFilter((name: string) => isHttpHeaderName(name) || "A cookie name is an HTTP token"),
)
const OCTETS = /^[\u0021\u0023-\u002b\u002d-\u003a\u003c-\u005b\u005d-\u007e]*$/u
const cookieValue = Schema.Union([
  secretPlace,
  Schema.String.check(
    Schema.makeFilter(
      (value: string) =>
        value.includes("$") ||
        (OCTETS.test(value) && utf8ByteLength(value) <= 4096) ||
        "A cookie value is at most 4 KiB of ASCII without spaces, quotes, commas, semicolons and backslashes",
    ),
  ),
])
const cookieSchema = Schema.Struct({
  name: cookieName,
  value: cookieValue,
  /** Без него cookie только хоста цели. */
  domain: Schema.optionalKey(
    Schema.String.check(
      Schema.isMaxLength(253),
      Schema.isPattern(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu, {
        expected: "a host such as shop.example.com, without a dot in front",
      }),
    ),
  ),
}).check(
  Schema.makeFilter(
    ({ name, value }) =>
      typeof value !== "string" ||
      value.includes("$") ||
      !SECRET_LOOKING_HEADER.test(name) ||
      "A credential cookie takes {secret: NAME}, a secret input or the output of an earlier step",
  ),
)
const cookies = (most: number) => Schema.Array(cookieSchema).check(Schema.isMinLength(1), Schema.isMaxLength(most))

/** `workflows[].cookies` плана: с чем начинается каждая итерация. */
export const workflowCookiesSchema = Schema.Struct({ initial: cookies(32) })
/** Банок у workflow вместе с обычной. */
export const COOKIE_JARS_MAX = 4
export const stepCookiesSchema = Schema.Union([
  Schema.Literal("off"),
  Schema.Struct({
    jar: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u, { expected: "a jar name such as admin" })),
    ),
    clear: Schema.optionalKey(Schema.Literals(["all", "session"])),
    delete: Schema.optionalKey(Schema.Array(cookieName).check(Schema.isMinLength(1), Schema.isMaxLength(16))),
    set: Schema.optionalKey(cookies(16)),
  }).check(Schema.isMinProperties(1)),
])
export type StepCookies = typeof stepCookiesSchema.Type
export type PlacedCookie = typeof cookieSchema.Type
