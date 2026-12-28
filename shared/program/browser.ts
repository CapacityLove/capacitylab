// Запросы, как их слал бы скрипт страницы: `Referer`, `Origin` и разрешение CORS (`http.browser-headers`, `http.cors-preflight`).
import { Schema } from "effect"

const originSchema = Schema.String.check(
  Schema.makeFilter<string>((value) => {
    const url = URL.canParse(value) ? new URL(value) : undefined
    return (
      (url !== undefined && /^https?:$/u.test(url.protocol) && url.origin === value) ||
      "Expected the origin of the page: a scheme, a host and a port that is not the default, such as https://shop.example.com"
    )
  }),
)
export const corsSchema = Schema.Struct({
  origin: originSchema,
  credentials: Schema.optionalKey(Schema.Literals(["omit", "same-origin", "include"])),
})
export const browserSchema = Schema.Struct({
  headers: Schema.optionalKey(Schema.Literal(true)),
  cors: Schema.optionalKey(corsSchema),
})
/** В LOAD/: `headers: on`; у workflow `off` снимает значение документа. */
export const authoredBrowserSchema = Schema.Struct({
  headers: Schema.optionalKey(Schema.Union([Schema.Literals(["on", "off"]), Schema.Boolean])),
  cors: Schema.optionalKey(corsSchema),
}).check(
  Schema.makeFilter((value) => value.headers !== undefined || value.cors !== undefined || "Name `headers` or `cors`"),
)
export const planBrowser = ({ headers, cors }: typeof authoredBrowserSchema.Type): typeof browserSchema.Type => ({
  ...(headers === true || headers === "on" ? { headers: true as const } : {}),
  ...(cors === undefined ? {} : { cors }),
})
