/** Узнаёт формат по содержимому: расширение у выгрузок бывает любым. */
import { fieldsOf, get, isFields, parseJsonFile, parseYamlFile, refuse, withoutBom } from "./limits.js"
import { FORMATS, type FormatName, type SourceFile } from "./format.js"

const TAR_MAGIC_OFFSET = 257
const HOW = `name it with --from ${FORMATS.join("|")}`

function ofDocument(value: unknown): readonly FormatName[] {
  if (!isFields(value)) return []
  const found: FormatName[] = []
  if (Array.isArray(get(value, "log", "entries"))) found.push("har")
  const schema = get(value, "info", "schema")
  if (
    (typeof schema === "string" && schema.includes("getpostman.com")) ||
    Array.isArray(value["item"]) ||
    (Array.isArray(value["requests"]) && value["order"] !== undefined)
  )
    found.push("postman")
  if (value["openapi"] !== undefined || value["swagger"] !== undefined) found.push("openapi")
  // `k6 inspect` печатает настройки, `metadata.json` держит их в `options`.
  const k6 = get(value, "options", "scenarios") ?? value["scenarios"]
  if (Object.values(fieldsOf(k6)).some((scenario) => get(scenario, "executor") !== undefined)) return ["k6"]
  if (value["scenarios"] !== undefined && (Array.isArray(value["scenarios"]) || isFields(value["config"])))
    found.push("artillery")
  else if (get(value, "config", "phases") !== undefined || fieldsOf(value["config"])["target"] !== undefined)
    found.push("artillery")
  return found
}

function candidates(file: SourceFile): readonly FormatName[] {
  const { bytes } = file
  if (new TextDecoder().decode(bytes.subarray(TAR_MAGIC_OFFSET, TAR_MAGIC_OFFSET + 5)) === "ustar") return ["k6"]
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return ["k6"]
  const text = withoutBom(file.text).trimStart()
  if (text.startsWith("<")) return /<jmeterTestPlan\b/u.test(text.slice(0, 4096)) ? ["jmeter"] : []
  if (text.startsWith("{")) return ofDocument(parseJsonFile(text, file.name))
  // Комментарии оболочки и приглашение перед командой.
  if (/^(?:(?:#|rem\b).*\n|\s|\$ )*curl(?:\.exe)?\s/iu.test(text)) return ["curl"]
  if (/\bfrom\s*["']k6(?:\/[a-z/-]+)?["']/u.test(text) || /\brequire\(\s*["']k6(?:\/[a-z/-]+)?["']\s*\)/u.test(text))
    return ["k6"]
  if (/^(?:openapi|swagger|config|scenarios|before|after)\s*:/mu.test(text))
    return ofDocument(parseYamlFile(text, file.name))
  return []
}

export function detectFormat(file: SourceFile): FormatName {
  const found = candidates(file)
  if (found.length === 1) return found[0]!
  return refuse(
    "format_unknown",
    found.length === 0
      ? `${file.name}: the format is not recognized; ${HOW}`
      : `${file.name}: it looks like ${found.join(" and ")}; ${HOW}`,
  )
}
