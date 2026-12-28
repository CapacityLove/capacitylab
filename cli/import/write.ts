/** Диск импорта: чтение исходников в пределах, запись папки одним переименованием и файл секретов. */
import { constants } from "node:fs"
import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { Result } from "effect"
import { ignoreFile } from "../init.js"
import { readLoadFolder, formatLoadFolderRefusal, type ParsedLoadFolder } from "../folder.js"
import { planRefusals } from "../spec.js"
import { splitExisting, type ExistingFolder, type FolderFiles } from "./emit.js"
import type { Neighbours, SourceFile } from "./format.js"
import { get, importLimits, parseYamlFile, refuse, textOf } from "./limits.js"

const megabytes = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MiB`

/** Файл читается, только если он обычный и в пределах: размер спрашивается до чтения. */
function readBounded(path: string, name: string): Uint8Array {
  let handle: number
  try {
    handle = openSync(path, constants.O_RDONLY)
  } catch {
    return refuse("file_unreadable", `Cannot read ${name}`)
  }
  try {
    const stats = fstatSync(handle)
    if (!stats.isFile()) refuse("file_unreadable", `${name} is not a file`)
    if (stats.size > importLimits.fileBytes)
      refuse("file_too_large", `${name} is ${megabytes(stats.size)}, at most ${megabytes(importLimits.fileBytes)}`)
    return readFileSync(handle)
  } finally {
    closeSync(handle)
  }
}

const decoded = (name: string, bytes: Uint8Array): SourceFile => ({
  name,
  bytes,
  text: new TextDecoder().decode(bytes),
})

/** Исходники команды; `-` — содержимое stdin, прочитанное вызывающим. */
export function readSources(
  paths: readonly string[],
  stdin?: Uint8Array,
): readonly Readonly<{ file: SourceFile; path?: string }>[] {
  if (paths.length > importLimits.files) refuse("too_many_files", `At most ${importLimits.files} files at once`)
  let total = 0
  return paths.map((path) => {
    const bytes = path === "-" ? (stdin ?? new Uint8Array()) : readBounded(resolve(path), basename(path))
    total += bytes.length
    if (bytes.length > importLimits.fileBytes || total > importLimits.totalBytes)
      refuse("file_too_large", `The files take more than ${megabytes(importLimits.totalBytes)}`)
    return path === "-"
      ? { file: decoded("stdin", bytes) }
      : { file: decoded(basename(path), bytes), path: resolve(path) }
  })
}

/** Файлы рядом с исходником или ниже: ссылка наружу, в том числе через symlink, файлом не становится. */
export function neighboursOf(path: string | undefined): Neighbours {
  if (path === undefined) return { read: () => undefined }
  const root = realpathSync(dirname(path))
  let total = 0
  return {
    read: (reference) => {
      if (reference === "" || reference.includes("\0") || isAbsolute(reference)) return undefined
      let real: string
      try {
        real = realpathSync(resolve(root, reference))
      } catch {
        return undefined
      }
      if (!real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`) || !statSync(real).isFile()) return undefined
      const bytes = readBounded(real, basename(real))
      total += bytes.length
      if (total > importLimits.totalBytes)
        refuse("file_too_large", `Neighbouring files take more than ${megabytes(importLimits.totalBytes)}`)
      return bytes
    },
  }
}

export type OutMode = "new" | "merge" | "force"

/** Можно ли писать в папку; до разбора исходника, чтобы отказать сразу. */
export function checkOut(out: string, mode: OutMode): ExistingFolder | undefined {
  const dir = resolve(out)
  if (!existsSync(dir)) return undefined
  if (!lstatSync(dir).isDirectory() && !statSync(dir).isDirectory()) refuse("out_not_folder", `${out} is not a folder`)
  if (readdirSync(dir).length === 0) return undefined
  if (mode === "new") refuse("out_not_empty", `${out} is not empty: add to it with --merge or replace it with --force`)
  const readmePath = join(dir, "README.md")
  const readme = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : ""
  // Чужая папка не заменяется даже с --force.
  if (!/^capacitylab:\s*["']?load-folder\//mu.test(readme))
    refuse("out_not_load_folder", `${out} is not a LOAD/ folder: choose another --out`)
  if (mode === "force") return undefined
  const arazzoFile = textOf(get(parseYamlFile(splitExisting(readme).front, "README.md"), "arazzo")) ?? ""
  if (basename(arazzoFile) !== arazzoFile || !existsSync(join(dir, arazzoFile)))
    refuse("merge_unreadable", "README.md of the existing folder names no Arazzo file")
  return { readme, arazzoFile, arazzo: readFileSync(join(dir, arazzoFile), "utf8") }
}

export type Checked = Readonly<{ folder?: ParsedLoadFolder; problem?: string; cloud?: string; allDisabled: boolean }>

function checkFolder(dir: string): Checked {
  const parsed = readLoadFolder(dir)
  if (Result.isFailure(parsed)) {
    const problem = formatLoadFolderRefusal(parsed.failure)
    // Исходник без единого переносимого шага — не наша ошибка: папка с причинами полезна.
    return { problem, allDisabled: parsed.failure.code !== "secret_missing" && problem.includes("disabled_everything") }
  }
  // Циклы, условия и группы есть только у нового движка: для него папка и пишется, об облаке говорится отдельно.
  const refusals = planRefusals(parsed.success, "blood")
  const [cloud] = planRefusals(parsed.success).filter((line) => line.startsWith("unsupported_capability"))
  return refusals.length === 0
    ? { folder: parsed.success, allDisabled: false, ...(cloud === undefined ? {} : { cloud }) }
    : { folder: parsed.success, problem: refusals.join("\n"), allDisabled: false }
}

/**
 * Пишет папку рядом, проверяет её как `check` и переименовывает: прерванный импорт не оставляет половины. Папка,
 * которую `check` не принял, на место не встаёт.
 */
export function writeFolder(out: string, files: FolderFiles, mode: OutMode): Checked {
  const dir = resolve(out)
  mkdirSync(dirname(dir), { recursive: true })
  const temporary = join(dirname(dir), `.${basename(dir)}.import-${process.pid}`)
  const before = `${temporary}.before`
  rmSync(temporary, { recursive: true, force: true })
  try {
    if (mode === "merge" && existsSync(dir)) cpSync(dir, temporary, { recursive: true })
    for (const [path, content] of Object.entries(files)) {
      const target = join(temporary, path)
      // Имена файлов приходят из чужого исходника.
      if (!target.startsWith(`${temporary}${sep}`)) throw new Error(`${path}: outside the folder`)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    const checked = checkFolder(temporary)
    if (checked.problem !== undefined && !checked.allDisabled) return checked
    // Результаты прогонов — не сценарий: замена папки их не трогает.
    if (mode === "force" && existsSync(join(dir, "results")))
      cpSync(join(dir, "results"), join(temporary, "results"), { recursive: true })
    if (existsSync(dir)) renameSync(dir, before)
    try {
      renameSync(temporary, dir)
    } catch (error) {
      if (existsSync(before)) renameSync(before, dir)
      throw error
    }
    rmSync(before, { recursive: true, force: true })
    return checked
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

/** Файл секретов: 0600, существующий не перезаписывается. Возвращает имена, которые в .env не помещаются. */
export function writeSecrets(path: string, values: ReadonlyMap<string, string>): readonly string[] {
  const target = resolve(path)
  const multiline = [...values].filter(([, value]) => /[\r\n]/u.test(value)).map(([name]) => name)
  const text = [...values]
    .map(([name, value]) =>
      multiline.includes(name)
        ? `# ${name}: the value has several lines, set it in the environment\n`
        : `${name}=${/^\s|\s$|^(["']).*\1$/u.test(value) ? `"${value}"` : value}\n`,
    )
    .join("")
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text, { mode: 0o600, flag: "wx" })
  ignoreFile(dirname(target), basename(target))
  return multiline
}
