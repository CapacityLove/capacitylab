/**
 * Формы и ссылки со страницы: `form.from: $steps.page` просит у шага `page` скрытый выход с готовой формой, а
 * `$steps.page.outputs.f.action` — выход-соседа. Движок знает только выходы.
 */
import { Predicate } from "effect"
import { ARAZZO_LOAD_KEY as L } from "../contracts/arazzo.js"
import { FORM_PARTS } from "../../shared/program/json-selection.js"
import type { JsonObject } from "./arazzo-document.js"
import { type RefusalIssue, jsonPointer } from "../contracts/index.js"

type Fields = Readonly<Record<string, unknown>>
const objectOf = (value: unknown): Fields => (Predicate.isObject(value) ? value : {})
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const WHOLE_STEP = /^\$steps\.([A-Za-z0-9_-]+)$/u

const AFTER_NAME = "(?![A-Za-z0-9_-])"
const mentions = (value: unknown, written: string): boolean =>
  typeof value === "string"
    ? new RegExp(RegExp.escape(written) + AFTER_NAME, "u").test(value)
    : Predicate.isObjectOrArray(value) && Object.values(value).some((item) => mentions(item, written))
/** `…outputs.f.action` → `…outputs.f--action`: точки в имени выхода движок не знает. */
function withNames(value: unknown, names: readonly string[]): unknown {
  if (names.length === 0) return value
  if (typeof value === "string")
    return names.reduce(
      (text, name) =>
        text.replaceAll(new RegExp(RegExp.escape(name) + AFTER_NAME, "gu"), () => name.replace(/\.(?=[a-z]+$)/u, "--")),
      value,
    )
  if (Array.isArray(value)) return value.map((item) => withNames(item, names))
  return Predicate.isObject(value)
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withNames(item, names)]))
    : value
}

export function pageForms(document: JsonObject): Readonly<{
  issues: readonly RefusalIssue[]
  document: JsonObject
  /** Место в документе до правки: скрытый выход — это `form` того шага, который его попросил. */
  place: (pointer: string) => string
}> {
  const issues: RefusalIssue[] = []
  const places = new Map<string, string>()
  const workflows = listOf(document["workflows"]).map((workflow, w) => {
    const steps = listOf(objectOf(workflow)["steps"]).map(objectOf)
    const added = steps.map((): Record<string, unknown> => ({}))
    const renamed: string[] = []
    const next = steps.map((step, s) => {
      for (const [name, output] of Object.entries(objectOf(step["outputs"]))) {
        const { default: _, ...form } = objectOf(output)
        if (form["type"] !== "form" || form["part"] !== undefined) continue
        for (const part of FORM_PARTS) {
          const written = `$steps.${String(step["stepId"])}.outputs.${name}.${part}`
          if (!mentions(workflow, written)) continue
          renamed.push(written)
          added[s]![`${name}--${part}`] = { ...form, part }
          places.set(
            jsonPointer(["workflows", w, "steps", s, "outputs", `${name}--${part}`]),
            jsonPointer(["workflows", w, "steps", s, "outputs", name]),
          )
        }
      }
      const block = objectOf(step[L])
      const lowered = Object.fromEntries(
        (["form", "follow"] as const).flatMap((key) => {
          const wish = objectOf(block[key])
          const from = typeof wish["from"] === "string" ? WHOLE_STEP.exec(wish["from"])?.[1] : undefined
          if (from === undefined) return []
          const at = steps.findIndex(({ stepId }) => stepId === from)
          const path = ["workflows", w, "steps", s, L, key]
          if (at < 0 || steps[at]!["workflowId"] !== undefined) {
            issues.push({
              pointer: jsonPointer([...path, "from"]),
              message: `\`${from}\` is no step of this workflow that loads a page`,
            })
            return []
          }
          const name = `${key}-${String(step["stepId"])}`
          const { selector, submit, choose } = wish
          added[at]![name] = {
            context: "$response.body",
            type: key === "form" ? "form" : "links",
            ...(selector === undefined ? {} : { selector }),
            ...(key === "form"
              ? {
                  part: "whole",
                  ...(submit === undefined ? {} : { submit }),
                  ...(choose === undefined ? {} : { choose }),
                }
              : {}),
          }
          places.set(jsonPointer(["workflows", w, "steps", at, "outputs", name]), jsonPointer(path))
          return [[key, { ...wish, from: `$steps.${from}.outputs.${name}` }]]
        }),
      )
      return Object.keys(lowered).length === 0 ? step : { ...step, [L]: { ...block, ...lowered } }
    })
    return added.every((outputs) => Object.keys(outputs).length === 0)
      ? workflow
      : withNames(
          {
            ...objectOf(workflow),
            steps: next.map((step, s) =>
              Object.keys(added[s]!).length === 0
                ? step
                : { ...step, outputs: { ...objectOf(step["outputs"]), ...added[s] } },
            ),
          },
          renamed,
        )
  })
  return {
    issues,
    document: places.size === 0 ? document : ({ ...document, workflows } as JsonObject),
    place: (pointer) => {
      const found = [...places].find(([made]) => pointer === made || pointer.startsWith(`${made}/`))
      return found === undefined ? pointer : found[1] + pointer.slice(found[0].length)
    },
  }
}
