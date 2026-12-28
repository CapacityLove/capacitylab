// The engine of `check --live`: a file the caller names, or the build of this CLI's version kept in the user's cache.
// A download is offered once, compared with the SHA-256 built into the CLI and only then becomes executable.
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { Result } from "effect"

export type EngineBuild = Readonly<{ os: string; arch: string; url: string; sha256: string; size: number }>
export type EngineRelease = Readonly<{ version: string; files: readonly EngineBuild[] }>
/** Filled when the engine is released with the CLI (cli.distribution); until then only --engine-file works. */
export const ENGINE_RELEASE: EngineRelease | undefined = undefined

export type EngineChoice = Readonly<{
  /** `--engine-file`. */
  path: string | undefined
  /** Asks a person; `--yes` answers for them. */
  confirm: (question: string) => boolean
  release?: EngineRelease | undefined
  cache?: string
  platform?: Readonly<{ os: string; arch: string }>
}>

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
const HOW = "pass --engine-file <path of the loadgen binary>"

/** Path of an engine that may be started, or why there is none. */
export async function engineFile(choice: EngineChoice): Promise<Result.Result<string, string>> {
  if (choice.path !== undefined) return Result.succeed(resolve(choice.path))
  const { os, arch } = choice.platform ?? { os: process.platform, arch: process.arch }
  const release = choice.release ?? ENGINE_RELEASE
  const build = release?.files.find((file) => file.os === os && file.arch === arch)
  if (release === undefined || build === undefined)
    return Result.fail(`There is no published engine for ${os} ${arch} yet: ${HOW}`)
  const folder = join(choice.cache ?? join(homedir(), ".cache/capacitylab/engine"), release.version)
  const path = join(folder, "capacitylab-engine")
  if (existsSync(path)) {
    if (sha256(readFileSync(path)) === build.sha256) return Result.succeed(path)
    rmSync(path)
  }
  if (!build.url.startsWith("https://")) return Result.fail(`The engine's address is not https: ${HOW}`)
  if (!choice.confirm(`Download the engine ${release.version} (${Math.ceil(build.size / 2 ** 20)} MB) to ${folder}?`))
    return Result.fail(
      `The engine is needed to run the scenario from this machine: answer yes, pass --yes in CI, or ${HOW}`,
    )
  try {
    const answer = await fetch(build.url, { signal: AbortSignal.timeout(120_000) })
    if (!answer.ok) return Result.fail(`The engine did not download: HTTP ${answer.status} from ${build.url}`)
    const bytes = new Uint8Array(await answer.arrayBuffer())
    if (sha256(bytes) !== build.sha256)
      return Result.fail("The downloaded engine does not match its SHA-256: nothing was written")
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const part = `${path}.${process.pid}.part`
    writeFileSync(part, bytes, { mode: 0o700 })
    chmodSync(part, 0o700)
    renameSync(part, path)
    return Result.succeed(path)
  } catch (cause) {
    return Result.fail(
      `The engine did not download (${cause instanceof Error ? cause.message : String(cause)}): ${HOW}`,
    )
  }
}
