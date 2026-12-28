/** Ссылки `$ref` внутри файла и на соседние файлы. По сети не ходит никогда. */
import { posix } from "node:path"
import type { Neighbours, SourceFile } from "./format.js"
import { get, importLimits, isFields, parseJsonFile, parseYamlFile, refuse, textOf } from "./limits.js"

const REF_FILES_MAX = 100

export const parseTree = (text: string, name: string): unknown =>
  /^\uFEFF?\s*[[{]/u.test(text) ? parseJsonFile(text, name) : parseYamlFile(text, name)

/** Значение и файл, в котором оно стоит: от него считаются его собственные ссылки. */
export type Located = Readonly<{ value: unknown; file: string; at: string }>

export class References {
  private readonly trees = new Map<string, unknown>()
  private readonly name: string

  constructor(
    root: SourceFile,
    readonly tree: unknown,
    private readonly neighbours: Neighbours,
  ) {
    this.trees.set("", tree)
    this.name = root.name
  }

  readonly located = (value: unknown, at: string): Located => ({ value, file: "", at })

  /** Идёт по `$ref`, пока не дойдёт до самого значения; `at` — его адрес, по нему узнаётся рекурсия. */
  follow(start: Located): Located {
    let current = start
    for (let hop = 0; isFields(current.value) && typeof current.value["$ref"] === "string"; hop++) {
      if (hop > importLimits.depth) refuse("ref_cycle", `${this.name}: ${start.at}: $ref refers to itself`)
      current = this.resolve(current.value["$ref"], current.file)
    }
    return current
  }

  child({ value, file, at }: Located, ...path: readonly (string | number)[]): Located {
    return { value: get(value, ...path), file, at: `${at}/${path.join("/")}` }
  }

  private resolve(reference: string, from: string): Located {
    const [path = "", fragment = ""] = reference.split("#")
    if (/^[a-z][a-z0-9+.-]*:|^\/\//iu.test(path))
      refuse(
        "remote_ref",
        `${this.name}: $ref to ${path}: network references are not followed; save the file next to the source`,
      )
    const file = path === "" ? from : posix.normalize(posix.join(posix.dirname(from), decode(path)))
    const tree = this.load(file, reference)
    const keys = fragment
      .split("/")
      .slice(1)
      .map((key) => decode(key).replaceAll("~1", "/").replaceAll("~0", "~"))
    const value = get(tree, ...keys)
    if (value === undefined) refuse("ref_not_found", `${this.name}: $ref ${reference.slice(0, 200)} leads nowhere`)
    return { value, file, at: `${file}#${fragment}` }
  }

  private load(file: string, reference: string): unknown {
    if (this.trees.has(file)) return this.trees.get(file)
    if (this.trees.size > REF_FILES_MAX)
      refuse("too_many_files", `${this.name}: more than ${REF_FILES_MAX} files by $ref`)
    const bytes = this.neighbours.read(file)
    if (bytes === undefined)
      return refuse(
        "ref_not_found",
        `${this.name}: $ref ${reference.slice(0, 200)}: no such file next to the source or below it`,
      )
    const tree = parseTree(new TextDecoder().decode(bytes), file)
    this.trees.set(file, tree)
    return tree
  }
}

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}
export const textAt = (value: unknown, key: string) => textOf(get(value, key))
