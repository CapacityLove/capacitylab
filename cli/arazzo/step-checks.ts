// Проверки шага, как их пишут в LOAD/ (`when` текстом, `800ms`, `2MiB`), → проверки плана.
import { Predicate, Result } from "effect"
import { regexSelectorRefusal } from "../../shared/program/engine-regex.js"
import { parseWorkflowCondition } from "../contracts/index.js"
import { isCheckExpression } from "../../shared/program/response-checks.js"
import { durationMs } from "../duration.js"
import type { PlacedCheck } from "./default-checks.js"
import type { Json, JsonObject, Path } from "./arazzo-document.js"

const UNIT_BYTES: Readonly<Record<string, number>> = { "": 1, B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }
/** Целое число единиц: `1.5s` → 1500; `undefined` — не разобрать. */
function measured(value: Json, unit: RegExp, units: Readonly<Record<string, number>>): number | undefined {
  const [, amount = "", name = ""] = unit.exec(String(value)) ?? []
  const total = Number(amount) * (units[name] ?? Number.NaN)
  return amount !== "" && Number.isSafeInteger(total) ? total : undefined
}
export const parseBytes = (value: Json) => measured(value, /^(\d+(?:\.\d+)?)(B|KiB|MiB|GiB)?$/u, UNIT_BYTES)

type Refuse = (path: Path, message: string) => void

/** Что проверка `json_schema` несёт в плане вместо написанного `schema`. */
export type SchemaOf = (written: string, sampled: boolean) => Result.Result<JsonObject, string>

function planCheck(check: Json, at: Path, refuse: Refuse, schemaOf: SchemaOf): Json {
  if (!Predicate.isObject(check) || Array.isArray(check)) return check
  const out: Record<string, Json> = { ...(check as JsonObject) }
  if (Array.isArray(out["any"]))
    out["any"] = out["any"].map((branch: Json, index) => planCheck(branch, [...at, "any", index], refuse, schemaOf))
  const { when, max, pattern } = out
  if (typeof when === "string") {
    const condition = parseWorkflowCondition(when)
    if (Result.isSuccess(condition)) out["when"] = condition.success as unknown as Json
    else {
      refuse([...at, "when"], condition.failure)
      delete out["when"]
    }
  } else if (when !== undefined) refuse([...at, "when"], "`when` is a condition written as text")
  if (typeof pattern === "string" && !isCheckExpression(pattern)) {
    const refusal = regexSelectorRefusal(pattern, undefined)
    if (refusal !== undefined) refuse([...at, "pattern"], refusal.message)
  }
  if (out["kind"] === "json_schema" && out["responses"] !== undefined)
    refuse([...at, "responses"], "Write `schema`: `openapi` or a file such as ./schemas/order.json")
  if (out["kind"] === "json_schema" && typeof out["schema"] === "string") {
    const known = schemaOf(out["schema"], out["sample"] !== undefined)
    if (Result.isFailure(known)) refuse([...at, "schema"], known.failure)
    else {
      delete out["schema"]
      Object.assign(out, known.success)
    }
  }
  if (out["kind"] === "duration" && max !== undefined) {
    const parsed = durationMs(max)
    if (parsed === undefined || parsed < 1 || parsed > 600_000)
      refuse([...at, "max"], "`max` is a duration from 1ms to 10m, such as 800ms or 1.5s")
    delete out["max"]
    out["maxMs"] = parsed ?? 1
  }
  if (out["kind"] === "bytes") Object.assign(out, planBytes(out, at, refuse))
  if ((out["kind"] === "xml" || out["kind"] === "hash") && out["equals"] !== undefined) {
    const { equals } = out
    delete out["equals"]
    const header = Predicate.isObject(equals) && !Array.isArray(equals) ? Reflect.get(equals, "header") : undefined
    const literal = typeof equals === "string" ? equals.toLowerCase().replace(/^(?:sha256|sha1|md5):/u, "") : ""
    if (out["kind"] === "xml") out["expected"] = equals
    else if (typeof header === "string") out["expected"] = `$response.header.${header}`
    else out["expected"] = /^[0-9a-f]+$/u.test(literal) ? literal : equals
  }
  if (out["kind"] === "body_size")
    for (const key of ["min", "max", "equals"]) {
      const bound = out[key]
      if (bound === undefined) continue
      const parsed = parseBytes(bound)
      if (parsed === undefined)
        refuse([...at, key], `\`${key}\` is a size in bytes or with a unit, such as 512, 1KiB or 2MiB`)
      out[key] = parsed ?? 0
    }
  return out
}

/** `contains`, `startsWith` или `at: {offset, hex}` → `hex` и `offset`. */
function planBytes(out: Record<string, Json>, at: Path, refuse: Refuse): JsonObject {
  const { contains, startsWith, at: place } = out
  for (const key of ["contains", "startsWith", "at"]) delete out[key]
  const placed = Predicate.isObject(place) && !Array.isArray(place) ? (place as JsonObject) : undefined
  const given = [contains, startsWith, placed?.["hex"]].filter((value) => value !== undefined)
  const hex = typeof given[0] === "string" ? given[0].replaceAll(" ", "").toLowerCase() : ""
  if (
    given.length !== 1 ||
    !/^(?:[0-9a-f]{2}){1,4096}$/u.test(hex) ||
    (placed !== undefined && !Number.isSafeInteger(placed["offset"]))
  )
    refuse(
      at,
      "A bytes check needs one of `contains`, `startsWith` or `at: {offset, hex}`: 1-4096 bytes in hex, such as '89 50 4e 47'",
    )
  const offset = startsWith === undefined ? placed?.["offset"] : 0
  return { hex: hex === "" ? "00" : hex, ...(offset === undefined ? {} : { offset }) }
}

/** Проверки одного шага в форме плана; ошибки — с местом в документе. */
export const planChecks = (
  checks: Json,
  at: Path | readonly PlacedCheck[],
  refuse: Refuse,
  schemaOf: SchemaOf,
): Json =>
  Array.isArray(checks)
    ? checks.map((check: Json, index) => {
        const place = at[index]
        return planCheck(check, typeof place === "object" ? place.at : [...(at as Path), index], refuse, schemaOf)
      })
    : checks
