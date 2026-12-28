/** Пределы чужих файлов и ошибка импорта. Ошибка говорит место и ожидание и никогда не цитирует исходник. */
import { Predicate, Result, Schema } from "effect"
import { isAlias, LineCounter, parseAllDocuments, visit } from "yaml"

export const importLimits = {
  files: 20,
  fileBytes: 100 * 2 ** 20,
  totalBytes: 200 * 2 ** 20,
  /** Вложенность JSON, YAML, XML и дерева сценария. */
  depth: 64,
  /** Узлы сценария и элементы XML. */
  nodes: 100_000,
  /** Объекты и массивы одного файла JSON или YAML: у записи браузера их тысячи на сотню запросов. */
  containers: 2_000_000,
  yamlAliases: 100,
  items: 5000,
  literals: 200,
  elementCharacters: 2000,
  replacements: 100,
  /** Развёрнутый цикл: столько проходов и столько шагов вместе. */
  unrolledPasses: 10,
  /** Ссылка внутри значения переменной раскрывается не глубже. */
  variableDepth: 10,
  /** Во сколько раз архив может быть больше своего сжатого вида. */
  archiveRatio: 100,
} as const

/** Исходник или флаги не подошли: код устойчив, слова — для человека. */
export class ImportError extends Schema.TaggedError<ImportError>()("ImportError", {
  code: Schema.String,
  message: Schema.String,
}) {}

/** Разбор прерывается исключением; одно место, `importResult`, превращает его в `Result`. */
export function refuse(code: string, message: string): never {
  throw new ImportError({ code, message })
}

/** Чистый разбор, который отказывает через `refuse`, как `Result`. Прочие ошибки — наши: они летят дальше. */
export function importResult<A>(run: () => A): Result.Result<A, ImportError> {
  try {
    return Result.succeed(run())
  } catch (error) {
    if (error instanceof ImportError) return Result.fail(error)
    if (error instanceof RangeError)
      return Result.fail(new ImportError({ code: "too_deep", message: "The file is nested too deeply" }))
    throw error
  }
}

/** Вложенность и размер разобранного дерева. */
export function checkTree(root: unknown, file: string): void {
  let containers = 0
  let level: unknown[] = [root]
  for (let depth = 0; level.length > 0; depth++) {
    const next: unknown[] = []
    for (const value of level) {
      if (typeof value !== "object" || value === null) continue
      if (++containers > importLimits.containers)
        refuse("too_many_nodes", `${file}: more than ${importLimits.containers} objects and arrays`)
      if (depth >= importLimits.depth) refuse("too_deep", `${file}: nested deeper than ${importLimits.depth} levels`)
      for (const item of Array.isArray(value) ? value : Object.values(value))
        if (typeof item === "object" && item !== null) next.push(item)
    }
    level = next
  }
}

/** BOM в начале не считается. */
export const withoutBom = (text: string): string => text.replace(/^\uFEFF/u, "")

export function parseJsonFile(text: string, file: string): unknown {
  let value: unknown
  try {
    value = JSON.parse(withoutBom(text))
  } catch {
    // Слова движка цитируют исходник, а в нём бывают секреты: называется только файл.
    return refuse("not_json", `${file}: not valid JSON`)
  }
  checkTree(value, file)
  return value
}

/** YAML чужого файла: псевдонимов не больше предела и без раскрытия вложенных «бомб». */
export function parseYamlFile(text: string, file: string): unknown {
  const lines = new LineCounter()
  const documents = parseAllDocuments(withoutBom(text), { prettyErrors: false, uniqueKeys: true, lineCounter: lines })
  const [document] = "empty" in documents ? [] : documents
  if (document === undefined) return undefined
  const [error] = document.errors
  if (error !== undefined)
    refuse("not_yaml", `${file}: not valid YAML at line ${lines.linePos(error.pos[0]).line} (${error.code})`)
  let aliases = 0
  visit(document, (_key, node) => {
    if (isAlias(node) && ++aliases > importLimits.yamlAliases)
      refuse("yaml_aliases", `${file}: more than ${importLimits.yamlAliases} YAML aliases`)
  })
  let value: unknown
  try {
    value = document.toJS({ maxAliasCount: importLimits.yamlAliases })
  } catch {
    return refuse("yaml_aliases", `${file}: YAML aliases expand to too many nodes`)
  }
  checkTree(value, file)
  return value
}

// ---- Терпимое чтение чужих полей: чего нет или что другого вида, то undefined ----

export type Fields = Readonly<Record<string, unknown>>
export const isFields = (value: unknown): value is Fields => Predicate.isObject(value) && !Array.isArray(value)
export const fieldsOf = (value: unknown): Fields => (isFields(value) ? value : {})
export const get = (value: unknown, ...path: readonly (string | number)[]): unknown => {
  let current = value
  for (const key of path) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, key)) return undefined
    current = (current as Record<string | number, unknown>)[key]
  }
  return current
}
export const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
export const textOf = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value
    : typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : undefined
export const numberOf = (value: unknown): number | undefined => {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value
  return typeof number === "number" && Number.isFinite(number) ? number : undefined
}
