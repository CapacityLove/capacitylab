// `query: {file: queries/x.sql}` шага `sql`: текст запроса лежит в LOAD/ рядом с документом.
import { Predicate } from "effect"
import { jsonPointer, type RefusalIssue } from "../contracts/index.js"
import type { Path } from "./arazzo-document.js"

const QUERY_FILE = /^(?:\.\/)?((?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.sql)$/u

/** Документ с текстами вместо файлов; `read` отдаёт содержимое по пути от LOAD/. */
export function inlineQueries(document: unknown, read: (path: string) => string | undefined) {
  const files = new Set<string>()
  const issues: RefusalIssue[] = []
  const walk = (value: unknown, at: Path): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, [...at, index]))
    if (!Predicate.isObject(value)) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const written =
          key === "sql" && Predicate.isObject(item) ? (item as Record<string, unknown>)["query"] : undefined
        if (!Predicate.isObject(written)) return [key, walk(item, [...at, key])]
        const issue = (message: string) => issues.push({ pointer: jsonPointer([...at, key, "query"]), message })
        const name = (written as Record<string, unknown>)["file"]
        const [, path] = typeof name === "string" ? (QUERY_FILE.exec(name) ?? []) : []
        if (path === undefined || Object.keys(written).length !== 1) {
          issue("A query is text or {file: queries/<name>.sql}, a path inside LOAD/")
          return [key, item]
        }
        files.add(path)
        const text = read(path)
        if (text === undefined) issue(`Missing file: LOAD/${path}`)
        return [key, { ...(item as Record<string, unknown>), query: text ?? "" }]
      }),
    )
  }
  return { document: walk(document, []), files: [...files], issues }
}
