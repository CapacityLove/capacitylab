/** Форматы импорта: имя → разбор. */
import { artilleryFormat } from "./artillery.js"
import { curlFormat } from "./curl.js"
import type { Format, FormatName } from "./format.js"
import { harFormat } from "./har.js"
import { jmeterFormat } from "./jmeter.js"
import { k6Format } from "./k6.js"
import { openapiFormat } from "./openapi.js"
import { postmanFormat } from "./postman.js"

export const formats: Readonly<Record<FormatName, Format>> = {
  har: harFormat,
  postman: postmanFormat,
  openapi: openapiFormat,
  curl: curlFormat,
  jmeter: jmeterFormat,
  k6: k6Format,
  artillery: artilleryFormat,
}
