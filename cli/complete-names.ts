// `capacitylab-load __complete <flag> <words…>`: names of the folder for the completion scripts. It runs at every Tab, so
// it loads neither the command tree nor Effect, asks no network and says nothing when the folder is wrong.
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { parse } from "yaml"

const FILE_BYTES_MAX = 4 * 1024 * 1024

type Named = Record<string, unknown>
const record = (value: unknown): Named => (typeof value === "object" && value !== null ? (value as Named) : {})
const read = (path: string) => (statSync(path).size > FILE_BYTES_MAX ? "" : readFileSync(path, "utf8"))
const yaml = (text: string) => record(parse(text, { schema: "core", maxAliasCount: 0, logLevel: "silent" }))

/** The folder on the command line, else ./LOAD. */
const folderOf = (words: readonly string[]): string | undefined =>
  [...words.filter((word) => !word.startsWith("-")), "LOAD"].find((word) => {
    try {
      return statSync(join(word, "README.md")).isFile()
    } catch {
      return false
    }
  })

export function completeNames(flag: string, words: readonly string[]): string[] {
  const dir = folderOf(words)
  if (dir === undefined) return []
  try {
    const front = yaml(/^---\r?\n([\s\S]*?)\r?\n---/u.exec(read(join(dir, "README.md")))?.[1] ?? "")
    const document = yaml(read(join(dir, String(front["arazzo"]))))
    if (flag === "profile") return Object.keys(record(record(document["x-capacitylab-load"])["runs"]))
    if (flag === "env") return Object.keys(record(record(document["x-capacitylab-load"])["environments"]))
    if (flag !== "workflow" || !Array.isArray(document["workflows"])) return []
    return document["workflows"].map((workflow) => String(record(workflow)["workflowId"]))
  } catch {
    return []
  }
}
