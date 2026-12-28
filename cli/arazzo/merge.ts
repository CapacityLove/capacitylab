/**
 * Сценарий из нескольких файлов (`arazzo: [shop.arazzo.yaml, auth.arazzo.yaml]`): одно пространство имён, без
 * перекрытий — совпавшее имя называет оба места. Дальше документ обычный, а `origin` ведёт ошибку в свой файл.
 */
import { Result } from "effect"
import { canonicalJson } from "../contracts/canonical-json.js"
import { ARAZZO_LOAD_KEY } from "../contracts/arazzo.js"

type Fields = Readonly<Record<string, unknown>>
export type ArazzoPart = Readonly<{ path: string; document: unknown }>
type Place = Readonly<{ path: string; pointer: string }>
type Refusal = Place & Readonly<{ message: string }>
export type MergedArazzo = Readonly<{
  /** The file with `mix`. */
  main: string
  document: Fields
  origin: (pointer: string) => Place
}>

/** What a file without `mix` may say in its block: only what belongs to its workflows. */
const PART_KEYS = ["inputs", "checks", "businessRefusals", "limits", "stepOperations", "execution", "secrets"] as const
const ROOT_KEYS = ["arazzo", "$self", "info", "sourceDescriptions", "workflows", "components", ARAZZO_LOAD_KEY]

const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {}
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const token = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1")
const at = ({ path, pointer }: Place) => `${path}#${pointer}`

export function mergeArazzo(given: readonly ArazzoPart[]): Result.Result<MergedArazzo, readonly Refusal[]> {
  const parts = given.toSorted((left, right) => (left.path < right.path ? -1 : 1))
  const refusals: Refusal[] = []
  const refuse = (place: Place, message: string) => void refusals.push({ ...place, message })
  const withMix = parts.filter(({ document }) => Object.hasOwn(fields(fields(document)[ARAZZO_LOAD_KEY]), "mix"))
  const main = withMix[0]
  if (main === undefined || withMix.length > 1)
    return Result.fail([
      {
        path: (withMix[1] ?? parts[0]!).path,
        pointer: `/${ARAZZO_LOAD_KEY}${main === undefined ? "" : "/mix"}`,
        message:
          main === undefined
            ? `No file has ${ARAZZO_LOAD_KEY}.mix: exactly one of ${parts.map(({ path }) => path).join(", ")} is the main one`
            : `mix is in ${withMix.map(({ path }) => path).join(" and ")}: only one file is the main one`,
      },
    ])

  /** Где в своём файле лежит место склеенного документа; ключ — указатель склеенного. */
  const places = new Map<string, Place>()
  /** Ключи `part` в общую таблицу; одно имя в двух файлах — отказ. */
  const collect = (into: Record<string, unknown>, part: unknown, merged: string, place: Place, what: string) => {
    for (const [key, value] of Object.entries(fields(part))) {
      const own = { path: place.path, pointer: `${place.pointer}/${token(key)}` }
      const before = places.get(`${merged}/${token(key)}`)
      if (before !== undefined) refuse(own, `${what} ${key} is declared in ${at(before)} and ${at(own)}`)
      else {
        places.set(`${merged}/${token(key)}`, own)
        into[key] = value
      }
    }
  }

  const sources = new Map<string, Readonly<{ value: Fields; place: Place }>>()
  /** Имя файла сценария в `sourceDescriptions`: `$sourceDescriptions.auth.login` — это `login`. */
  const files = new Map<string, ReadonlySet<string>>()
  for (const { path, document } of parts) {
    for (const key of Object.keys(fields(document)))
      if (!ROOT_KEYS.includes(key)) refuse({ path, pointer: `/${token(key)}` }, `Unknown key ${key}`)
    for (const [index, raw] of list(fields(document)["sourceDescriptions"]).entries()) {
      const value = fields(raw)
      const name = String(value["name"])
      const place = { path, pointer: `/sourceDescriptions/${index}` }
      if (value["type"] === "arazzo") {
        const url = String(value["url"])
        const file = parts.find((part) => part.path === url.replace(/^\.\//u, ""))
        if (file === undefined)
          refuse(
            { path, pointer: `${place.pointer}/url` },
            `${url} is not a file of README.md arazzo: only ${parts.map((part) => `./${part.path}`).join(", ")} are read`,
          )
        else
          files.set(
            name,
            new Set(list(fields(file.document)["workflows"]).map((workflow) => String(fields(workflow)["workflowId"]))),
          )
      }
      const before = sources.get(name)
      if (before !== undefined && canonicalJson(before.value) !== canonicalJson(value))
        refuse(place, `sourceDescriptions ${name} differs in ${at(before.place)} and ${at(place)}`)
      else if (before === undefined) sources.set(name, { value, place })
    }
  }

  const workflows: unknown[] = []
  const workflowPlaces = new Map<string, Place>()
  const components: Record<string, Record<string, unknown>> = {}
  const mainBlock = fields(fields(main.document)[ARAZZO_LOAD_KEY])
  const block: Record<string, unknown> = { ...mainBlock }
  const tables: Record<string, Record<string, unknown>> = {}
  const secrets = new Set<unknown>()
  for (const { path, document } of parts) {
    const root = fields(document)
    for (const [index, workflow] of list(root["workflows"]).entries()) {
      const id = String(fields(workflow)["workflowId"])
      const place = { path, pointer: `/workflows/${index}` }
      const before = workflowPlaces.get(id)
      if (before !== undefined) refuse(place, `workflow ${id} is declared in ${at(before)} and ${at(place)}`)
      workflowPlaces.set(id, before ?? place)
      places.set(`/workflows/${workflows.length}`, place)
      workflows.push(localCalls(workflow, files))
    }
    for (const [section, entries] of Object.entries(fields(root["components"])))
      collect(
        (components[section] ??= {}),
        localCalls(entries, files),
        `/components/${token(section)}`,
        { path, pointer: `/components/${token(section)}` },
        `components.${section}`,
      )
    const own = fields(root[ARAZZO_LOAD_KEY])
    const base = `/${ARAZZO_LOAD_KEY}`
    if (path !== main.path)
      for (const key of Object.keys(own))
        if (key !== "schema" && !(PART_KEYS as readonly string[]).includes(key))
          refuse(
            { path, pointer: `${base}/${token(key)}` },
            `${key} belongs to the main file ${main.path}: ${path} may have only ${PART_KEYS.join(", ")}`,
          )
    for (const name of list(own["secrets"])) secrets.add(name)
    for (const key of PART_KEYS) {
      if (key === "secrets" || own[key] === undefined) continue
      if (key !== "execution") {
        collect((tables[key] ??= {}), own[key], `${base}/${key}`, { path, pointer: `${base}/${key}` }, key)
        continue
      }
      for (const [half, entries] of Object.entries(fields(own[key])))
        collect(
          (tables[`execution/${half}`] ??= {}),
          entries,
          `${base}/execution/${token(half)}`,
          { path, pointer: `${base}/execution/${token(half)}` },
          `execution.${half}`,
        )
    }
  }
  for (const [key, table] of Object.entries(tables)) {
    const half = key.startsWith("execution/") ? key.slice("execution/".length) : undefined
    if (half === undefined) block[key] = table
    else block["execution"] = { ...(key in tables ? fields(block["execution"]) : {}), [half]: table }
  }
  if (secrets.size > 0) block["secrets"] = [...secrets]
  if (refusals.length > 0) return Result.fail(refusals)

  const kept = [...sources.values()].filter(({ value }) => value["type"] !== "arazzo")
  for (const [index, { place }] of kept.entries()) places.set(`/sourceDescriptions/${index}`, place)
  return Result.succeed({
    main: main.path,
    document: {
      ...fields(main.document),
      sourceDescriptions: kept.map(({ value }) => value),
      workflows,
      ...(Object.keys(components).length === 0 ? {} : { components }),
      [ARAZZO_LOAD_KEY]: block,
    },
    origin: (pointer) => {
      for (let end = pointer.length; end > 0; end = pointer.lastIndexOf("/", end - 1)) {
        const place = places.get(pointer.slice(0, end))
        if (place !== undefined) return { path: place.path, pointer: place.pointer + pointer.slice(end) }
      }
      return { path: main.path, pointer }
    },
  })
}

/** `$sourceDescriptions.<файл>.<workflow>` — тот же `workflow` общего пространства имён. */
function localCalls(value: unknown, files: ReadonlyMap<string, ReadonlySet<string>>): unknown {
  if (files.size === 0) return value
  if (Array.isArray(value)) return value.map((item) => localCalls(item, files))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const call = key === "workflowId" && typeof item === "string" ? CALL.exec(item) : null
      return [key, call !== null && files.get(call[1]!)?.has(call[2]!) ? call[2] : localCalls(item, files)]
    }),
  )
}
const CALL = /^\$sourceDescriptions\.([A-Za-z0-9_-]+)\.(.+)$/u
