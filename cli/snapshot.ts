// `--debug --save-responses DIR` и `--compare DIR`: ответы одного прохода файлами и отличия от сохранённых.
// Журнал уже прошёл маскировку, поэтому значений секретов в папке нет.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Option, Predicate, Result, Schema } from "effect"
import { decodeStrictResult } from "./contracts/index.js"
import { journalEntries, journalText } from "./debug-view.js"

const Saved = Schema.Struct({
  workflow: Schema.String,
  step: Schema.String,
  /** Какой по счёту ответ шага за весь проход. */
  n: Schema.Int,
  status: Schema.optionalKey(Schema.Int),
  json: Schema.optionalKey(Schema.Json),
  text: Schema.optionalKey(Schema.String),
  /** Тела в журнале нет или только начало: сверяются размер и причина. */
  bytes: Schema.optionalKey(Schema.Finite),
  omitted: Schema.optionalKey(Schema.String),
})
export type Saved = typeof Saved.Type
export type IgnoreRules = Readonly<{ pointers: readonly string[]; text: readonly RegExp[] }>

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
/** Длина спрятанного значения меняется от прохода к проходу. */
const steady = (text: string) => text.replace(/\[redacted:\d+\]/gu, "[redacted]")

export function responsesOf(journal: string): readonly Saved[] {
  const entries = journalEntries(journal)
  const workflows = new Map(
    entries.flatMap((entry) => (entry.type === "iteration_start" ? [[entry.iter, entry.workflow] as const] : [])),
  )
  const seen = new Map<string, number>()
  return entries
    .flatMap((entry) => (entry.type === "request" ? [entry] : []))
    .toSorted((a, b) => a.iter - b.iter)
    .map(({ iter, step, status, received }) => {
      const workflow = workflows.get(iter) ?? ""
      const n = (seen.get(`${workflow} ${step}`) ?? 0) + 1
      seen.set(`${workflow} ${step}`, n)
      const body = received?.body
      const text = body?.text === undefined ? undefined : steady(body.text)
      const json = text === undefined ? Option.none() : decodeJson(text)
      return {
        workflow,
        step,
        n,
        ...(status === undefined ? {} : { status }),
        ...(Option.isSome(json) ? { json: json.value } : text === undefined ? {} : { text }),
        ...(body === undefined || (text !== undefined && body.truncated !== true)
          ? {}
          : { bytes: body.bytes, omitted: body.omitted ?? "truncated" }),
      }
    })
}

const fileOf = ({ workflow, step, n }: Saved) => `${[workflow, step].join(".").replace(/[^\w.-]/gu, "_")}.${n}.json`

/** Папка для ответов: новая или пустая. Проверяется до запросов. */
export const saveRefusal = (dir: string): string | undefined =>
  existsSync(dir) && readdirSync(dir).length > 0
    ? `--save-responses: ${dir} is not empty; name a new folder`
    : undefined

export function saveResponses(dir: string, responses: readonly Saved[]): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  for (const response of responses)
    writeFileSync(join(dir, fileOf(response)), `${JSON.stringify(response, undefined, 2)}\n`, { mode: 0o600 })
}

export function readResponses(dir: string): Result.Result<readonly Saved[], string> {
  if (!existsSync(dir)) return Result.fail(`--compare: ${dir} does not exist; write it with --save-responses`)
  const files = readdirSync(dir).filter((name) => name.endsWith(".json"))
  if (files.length === 0) return Result.fail(`--compare: ${dir} has no saved responses`)
  const saved: Saved[] = []
  for (const name of files) {
    const json = decodeJson(readFileSync(join(dir, name), "utf8"))
    const row = Option.isSome(json) ? decodeStrictResult(Saved, json.value) : undefined
    if (row === undefined || Result.isFailure(row))
      return Result.fail(`--compare: ${join(dir, name)} is not a response --save-responses wrote`)
    saved.push(row.success)
  }
  return Result.succeed(saved)
}

/** `--ignore` с указателем JSON и `--ignore-text <regex>`. */
export function ignoreRules(pointers: readonly string[], texts: readonly string[]): Result.Result<IgnoreRules, string> {
  const wrong = pointers.find((pointer) => !pointer.startsWith("/"))
  if (wrong !== undefined)
    return Result.fail(`--ignore ${wrong}: a JSON pointer starts with /, such as /items/*/updatedAt`)
  const text: RegExp[] = []
  for (const source of texts) {
    try {
      text.push(new RegExp(source, "gu"))
    } catch {
      return Result.fail(`--ignore-text ${source}: not a regular expression`)
    }
  }
  return Result.succeed({ pointers, text })
}

const ignores = (rules: IgnoreRules, path: readonly string[]): boolean =>
  rules.pointers.some((pointer) => {
    const parts = pointer.slice(1).split("/")
    return parts.length <= path.length && parts.every((part, index) => part === "*" || part === path[index])
  })
const valueText = (value: unknown): string =>
  value === undefined ? "nothing" : journalText(JSON.stringify(value) ?? "").slice(0, 120)
const escaped = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1")

/** Порядок ключей не важен, порядок списка важен. */
function jsonDifferences(
  before: unknown,
  now: unknown,
  rules: IgnoreRules,
  path: readonly string[] = [],
): readonly string[] {
  if (path.length > 0 && ignores(rules, path)) return []
  const objects = Predicate.isObjectOrArray(before) && Predicate.isObjectOrArray(now)
  if (objects && Array.isArray(before) === Array.isArray(now)) {
    const [old, fresh] = [before, now] as unknown as readonly [Record<string, unknown>, Record<string, unknown>]
    return [...new Set([...Object.keys(old), ...Object.keys(fresh)])].flatMap((key) =>
      jsonDifferences(
        Object.hasOwn(old, key) ? old[key] : undefined,
        Object.hasOwn(fresh, key) ? fresh[key] : undefined,
        rules,
        [...path, escaped(key)],
      ),
    )
  }
  return before === now
    ? []
    : [`${path.length === 0 ? "the body" : `/${path.join("/")}`}: ${valueText(before)} → ${valueText(now)}`]
}

function textDifferences(before: string, now: string, rules: IgnoreRules): readonly string[] {
  const linesOf = (text: string) => rules.text.reduce((all, rule) => all.replace(rule, ""), text).split("\n")
  const [old, fresh] = [linesOf(before), linesOf(now)]
  return Array.from({ length: Math.max(old.length, fresh.length) }, (_, index) => index).flatMap((index) =>
    old[index] === fresh[index] ? [] : [`line ${index + 1}: ${valueText(old[index])} → ${valueText(fresh[index])}`],
  )
}

function differencesOf(before: Saved, now: Saved, rules: IgnoreRules): readonly string[] {
  const status = before.status === now.status ? [] : [`status: ${valueText(before.status)} → ${valueText(now.status)}`]
  const sizes =
    before.omitted === now.omitted && before.bytes === now.bytes
      ? []
      : [`the body: ${before.bytes ?? "?"} bytes → ${now.bytes ?? "?"} bytes`]
  if (before.text !== undefined && now.text !== undefined)
    return [...status, ...textDifferences(before.text, now.text, rules)]
  if (before.text !== undefined || now.text !== undefined)
    return [...status, ...jsonDifferences(before.json ?? before.text, now.json ?? now.text, rules)]
  return [...status, ...jsonDifferences(before.json, now.json, rules), ...sizes]
}

/** `buy.pay /price: 10 → 12`; нет строк — ответы те же. */
export function compareResponses(
  before: readonly Saved[],
  now: readonly Saved[],
  rules: IgnoreRules,
): readonly string[] {
  const title = ({ workflow, step, n }: Saved) => `${workflow}.${step}${n === 1 ? "" : ` (${n})`}`
  const fresh = new Map(now.map((response) => [fileOf(response), response]))
  const old = new Set(before.map(fileOf))
  return [
    ...before
      .toSorted((a, b) => fileOf(a).localeCompare(fileOf(b)))
      .flatMap((response) => {
        const match = fresh.get(fileOf(response))
        return match === undefined
          ? [`${title(response)}: no response now`]
          : differencesOf(response, match, rules).map((line) => `${title(response)} ${line}`)
      }),
    ...now.filter((response) => !old.has(fileOf(response))).map((response) => `${title(response)}: not saved before`),
  ]
}
