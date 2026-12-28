import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Result } from "effect"
import { DEFAULT_TEMPLATE, render, TEMPLATES } from "./templates.js"

export type InitLoadFolderOptions = Readonly<{
  application?: string
  /** A name from `TEMPLATES`. */
  template?: string
  force?: boolean
}>

export type InitLoadFolderResult = Readonly<{
  dir: string
  readmePath: string
  arazzoPath: string
}>

/** The application label of a new LOAD/ folder when --app is left out. */
export const DEFAULT_APPLICATION = "my-app.example.com"

/** Create a runnable LOAD/ folder (README.md + scenario.arazzo.yaml). */
export function initLoadFolder(
  dirPath: string,
  options: InitLoadFolderOptions = {},
): Result.Result<InitLoadFolderResult, string> {
  const name = options.template ?? DEFAULT_TEMPLATE
  const template = TEMPLATES[name]
  if (template === undefined) return Result.fail(`No template "${name}"`)
  const dir = resolve(dirPath)
  const readmePath = join(dir, "README.md")
  const arazzoPath = join(dir, "scenario.arazzo.yaml")

  if (!options.force && (existsSync(readmePath) || existsSync(arazzoPath))) {
    return Result.fail(
      `Target directory already contains README.md or scenario.arazzo.yaml (${dir}). Pass --force to overwrite.`,
    )
  }

  const app = (options.application ?? DEFAULT_APPLICATION).trim()
  if (!app || /[\r\n"]/u.test(app)) {
    return Result.fail(`Invalid --app value: "${options.application ?? ""}"`)
  }

  mkdirSync(dir, { recursive: true })

  writeFileSync(readmePath, render(template.readme, app))
  writeFileSync(arazzoPath, render(template.scenario, app))

  return Result.succeed({ dir, readmePath, arazzoPath })
}

/** The env file the docs keep the key and the scenario's secrets in, at the root of the project. */
export const CLIENT_ENV = ".client.env"

/**
 * Adds `.client.env` to the `.gitignore` next to LOAD/ (created when there is none), so the key does not get
 * committed. Returns the path written, or undefined when the file already ignores it.
 */
export const ignoreClientEnv = (loadDir: string): string | undefined =>
  ignoreFile(dirname(resolve(loadDir)), CLIENT_ENV)

/** Adds a file name to the `.gitignore` of its directory (created when there is none); undefined: already there. */
export function ignoreFile(dir: string, name: string): string | undefined {
  const path = join(dir, ".gitignore")
  const text = existsSync(path) ? readFileSync(path, "utf8") : ""
  const lines = text.split("\n").map((line) => line.trim())
  if (lines.includes(name) || lines.includes(`/${name}`)) return undefined
  appendFileSync(path, `${text === "" || text.endsWith("\n") ? "" : "\n"}${name}\n`)
  return path
}
