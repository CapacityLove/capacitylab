// Общее шагов `aws`, `pubsub` и `s3`: шаг пишет помощник, а в план идёт обычный HTTP-запрос.
import { Predicate } from "effect"
import { ARAZZO_LOAD_KEY, jsonPointer, type RefusalIssue } from "../contracts/index.js"
import { insertionsOf } from "../../shared/program/functions.js"
import type { Json, Path } from "./arazzo-document.js"

export type Fields = Readonly<Record<string, unknown>>
type Parameter = Readonly<{ name: string; in: "path" | "query" | "header"; value: Json }>
export type Written = Readonly<{
  method: "get" | "post" | "put" | "delete"
  /** Путь описания: имена в скобках заполняют `parameters`. */
  path: string
  parameters?: readonly Parameter[]
  body?: Readonly<{ contentType: string; payload: Json }>
  /** Статус успеха, если автор не назвал своих условий. */
  status: number
}>
/** Шаг, который на деле несколько: блок запишет `block` из уже собранного общего. */
export type WrittenBlock = Readonly<{
  block: (step: Fields, request: (written: Written) => Fields) => Fields
}>
/** Шаг или отказ с местом внутри настройки. */
export type Writer = (
  value: unknown,
  step: string,
) => Written | WrittenBlock | Readonly<{ at: Path; message: string }> | undefined

/** `$inputs.id` целиком; `$5` — текст. */
const isExpression = (text: string) => /^\$[a-z]/iu.test(text)
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`
const CONCAT_MAX = 16

type Piece = Readonly<{ text: string } | { value: string }>
function piecesOf(text: string): readonly Piece[] {
  if (isExpression(text)) return [{ value: text }]
  const out: Piece[] = []
  let from = 0
  for (const { index, length, expression } of insertionsOf(text)) {
    out.push({ text: text.slice(from, index) }, { value: expression })
    from = index + length
  }
  return [...out, { text: text.slice(from) }].filter((piece) => "value" in piece || piece.text !== "")
}

function concat(parts: readonly string[]): string {
  if (parts.length <= CONCAT_MAX) return `$fn.concat(${parts.join(", ")})`
  const groups = Array.from({ length: Math.ceil(parts.length / CONCAT_MAX) }, (_, at) =>
    concat(parts.slice(at * CONCAT_MAX, (at + 1) * CONCAT_MAX)),
  )
  return concat(groups)
}

/** Куски текста JSON: значения в нём уже записаны по правилам JSON. */
function jsonPieces(value: unknown): readonly Piece[] {
  if (typeof value === "string") {
    const pieces = piecesOf(value)
    if (pieces.every((piece) => "text" in piece)) return [{ text: JSON.stringify(value) }]
    const only = pieces.length === 1 ? pieces[0] : undefined
    return [{ value: `$fn.json(${only !== undefined && "value" in only ? only.value : textOf(pieces)})` }]
  }
  if (Array.isArray(value))
    return [
      { text: "[" },
      ...value.flatMap((item, at) => [...(at === 0 ? [] : [{ text: "," }]), ...jsonPieces(item)]),
      { text: "]" },
    ]
  if (!Predicate.isObject(value)) return [{ text: JSON.stringify(value) }]
  return [
    { text: "{" },
    ...Object.entries(value).flatMap(([key, item], at) => [
      { text: `${at === 0 ? "" : ","}${JSON.stringify(key)}:` },
      ...jsonPieces(item),
    ]),
    { text: "}" },
  ]
}

const joined = (pieces: readonly Piece[]): readonly Piece[] =>
  pieces.reduce<Piece[]>((out, piece) => {
    const last = out.at(-1)
    if (last !== undefined && "text" in last && "text" in piece) out[out.length - 1] = { text: last.text + piece.text }
    else out.push(piece)
    return out
  }, [])
const textOf = (pieces: readonly Piece[]) =>
  concat(joined(pieces).map((piece) => ("text" in piece ? quoted(piece.text) : piece.value)))

/** Текст одним выражением: его считают один раз, а читают много. */
export const textExpression = (text: string): string => {
  const pieces = piecesOf(text)
  return pieces.length === 1 && "value" in pieces[0]! ? pieces[0].value : textOf(pieces)
}

/** Тело сообщения: текст как есть, остальное — его JSON. */
const messagePieces = (value: Json) => joined(typeof value === "string" ? piecesOf(value) : jsonPieces(value))
export function messageText(value: Json): string {
  const pieces = messagePieces(value)
  return pieces.every((piece) => "text" in piece) ? pieces.map(({ text }) => text).join("") : textOf(pieces)
}
export function messageBase64(value: Json): string {
  const pieces = messagePieces(value)
  return pieces.every((piece) => "text" in piece)
    ? Buffer.from(pieces.map(({ text }) => text).join("")).toString("base64")
    : `$fn.base64(${textOf(pieces)})`
}

/** Имя последнего запроса блока. */
export const lastOf = (step: string) => `${step}_complete`

/** Документ, где шаги `key` уже написаны запросами. */
export function writeCloudSteps(document: unknown, writers: Readonly<Record<string, Writer>>) {
  const issues: RefusalIssue[] = []
  const written = new Map<string, string>()
  /** Шаги-блоки текущего workflow: их выходы — выходы последнего запроса. */
  const blocks: string[] = []
  const named = Predicate.isObject(document) ? (document as Fields)["sourceDescriptions"] : undefined
  const sources = Array.isArray(named) ? named.map((one: unknown) => (one as Fields | null)?.["name"]) : []
  const step = (value: Fields, at: Path): Fields => {
    const block = value[ARAZZO_LOAD_KEY]
    const key = Predicate.isObject(block)
      ? Object.keys(writers).find((name) => (block as Fields)[name] !== undefined)
      : undefined
    if (key === undefined) return value
    const authored = (block as Fields)[key]
    const refuse = (path: Path, message: string) => {
      issues.push({ pointer: jsonPointer([...at, ...path]), message })
      return value
    }
    const request = writers[key]!(authored, String(value["stepId"]))
    // Форму блока назовёт схема настроек.
    if (request === undefined) return value
    if ("message" in request) return refuse([ARAZZO_LOAD_KEY, key, ...request.at], request.message)
    const own = ["operationPath", "operationId", "requestBody"].find((name) => value[name] !== undefined)
    if (own !== undefined) return refuse([own], `A step with \`${key}\` writes its request itself: drop \`${own}\``)
    const target = (authored as Fields)["target"]
    if (target === undefined && sources.length !== 1)
      return refuse([ARAZZO_LOAD_KEY, key], `Name the source in \`target\`: ${sources.join(", ")}`)
    if (target !== undefined && !sources.includes(target))
      return refuse(
        [ARAZZO_LOAD_KEY, key, "target"],
        `No sourceDescriptions named "${String(target)}"; there are ${sources.join(", ")}`,
      )
    written.set(jsonPointer(at), key)
    const operationPath = ({ path, method }: Written) =>
      `{$sourceDescriptions.${String(target ?? sources[0])}.url}#/paths/${path.replaceAll("~", "~0").replaceAll("/", "~1")}/${method}`
    if ("block" in request) {
      blocks.push(String(value["stepId"]))
      return request.block(value, (one) => ({
        operationPath: operationPath(one),
        parameters: one.parameters ?? [],
        ...(one.body === undefined ? {} : { requestBody: one.body }),
        successCriteria: [{ condition: `$statusCode == ${one.status}` }],
      }))
    }
    const parameters = Array.isArray(value["parameters"]) ? (value["parameters"] as readonly Json[]) : []
    const judged = value["successCriteria"] !== undefined || (block as Fields)["expectedStatuses"] !== undefined
    return {
      ...value,
      operationPath: operationPath(request),
      ...(parameters.length + (request.parameters?.length ?? 0) === 0
        ? {}
        : { parameters: [...parameters, ...(request.parameters ?? [])] }),
      ...(request.body === undefined ? {} : { requestBody: request.body }),
      ...(judged ? {} : { successCriteria: [{ condition: `$statusCode == ${request.status}` }] }),
    }
  }
  /** `$steps.<блок>.outputs.x` — выход его последнего запроса. */
  const readBlocks = (workflow: Fields, ids: readonly string[]): Fields =>
    ids.reduce<Fields>(
      (out, id) =>
        JSON.parse(
          JSON.stringify(out).replaceAll(`$steps.${id}.outputs.`, () => `$steps.${lastOf(id)}.outputs.`),
        ) as Fields,
      workflow,
    )
  const walk = (value: unknown, at: Path): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, [...at, index]))
    if (!Predicate.isObject(value)) return value
    const inner = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, [...at, key])]))
    if (typeof inner["stepId"] === "string") return step(inner, at)
    return typeof inner["workflowId"] === "string" ? readBlocks(inner, blocks.splice(0)) : inner
  }
  return {
    document: walk(document, []),
    issues,
    /** Место в документе автора: запроса, который написал помощник, там нет. */
    origin: (pointer: string): string => {
      const at =
        /^(.*?)\/(?:x-capacitylab-load\/steps|requestBody|parameters|operationPath|successCriteria)(?:\/.*)?$/u.exec(
          pointer,
        )?.[1]
      const key = at === undefined ? undefined : written.get(at)
      return key === undefined ? pointer : `${at}/${ARAZZO_LOAD_KEY}/${key}`
    },
  }
}
