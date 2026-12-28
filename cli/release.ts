// The CLI's own releases on capacitylab.dev: which file fits this system, and is it the published one. The CLI looks
// here only when it is asked to (`update`), never by itself.
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { isVersion } from "../shared/cli-version.js"
import { publicKeyOf, signatureHolds } from "./minisign.js"

export const RELEASES_URL = "https://capacitylab.dev/cli"
/** landing/site/cli-release.pub: the secret half is only with the owner. */
export const RELEASE_KEY = "RWRWjFBJDRSLNZk8zYXHTVWR1bLMU+tUtCcZOp/B97dBfT2TxC61zBnw"

declare const CAPACITYLAB_CLI_COMMIT: string | undefined
/** The commit of the last change of the CLI's sources, set by cli/build-cli.mjs; null when run from sources. */
export const CLI_COMMIT: string | null =
  typeof CAPACITYLAB_CLI_COMMIT === "string" && CAPACITYLAB_CLI_COMMIT !== "" ? CAPACITYLAB_CLI_COMMIT : null

const SYSTEMS: Readonly<Record<string, string>> = { darwin: "macos", win32: "windows" }
export const systemOf = () => ({ os: SYSTEMS[process.platform] ?? process.platform, arch: process.arch })

/** One file with Bun inside, not the npm archive that the machine's own Bun runs. */
export const isStandalone = (main = process.argv[1] ?? ""): boolean =>
  /^(?:\/\$bunfs\/|[A-Z]:[\\/]~BUN[\\/])/u.test(main)

/** As install.sh: the musl package puts its loader on a glibc system too, and there ldd names glibc. */
const isMusl = () =>
  ["x86_64", "aarch64"].some((arch) => existsSync(`/lib/ld-musl-${arch}.so.1`)) &&
  !(existsSync("/usr/bin/ldd") && /glibc|gnu/iu.test(readFileSync("/usr/bin/ldd", "utf8")))

export function releaseFile(version: string): string {
  const { os, arch } = systemOf()
  const libc = os === "linux" && isMusl() ? "-musl" : ""
  return `capacitylab-load-${version}-${os}-${arch}${libc}${os === "windows" ? ".exe" : ""}`
}

type Download = (url: string) => Promise<Response>

async function download(get: Download, url: string): Promise<Uint8Array> {
  const response = await get(url)
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** The version `latest.json` names. */
export async function latestRelease(get: Download = fetch): Promise<string> {
  const latest: { version?: unknown } = JSON.parse(textOf(await download(get, `${RELEASES_URL}/latest.json`)))
  if (typeof latest.version !== "string" || !isVersion(latest.version)) throw new Error("latest.json names no version")
  return latest.version
}

/** This system's file of the version: the owner's signature holds for the list of sums, and the sum for the file. */
export async function downloadRelease(version: string, get: Download = fetch, key = RELEASE_KEY): Promise<Uint8Array> {
  const base = `${RELEASES_URL}/${version}`
  const sums = await download(get, `${base}/SHA256SUMS`)
  const signature = textOf(await download(get, `${base}/SHA256SUMS.minisig`))
  if (!signatureHolds(publicKeyOf(key), sums, `capacitylab-load-${version}.SHA256SUMS`, signature))
    throw new Error(`the signature of capacitylab-load ${version} does not hold: tell support@capacitylab.dev`)
  const name = releaseFile(version)
  const line = textOf(sums)
    .split("\n")
    .find((row) => row.slice(66) === name)
  if (line === undefined) throw new Error(`capacitylab-load ${version} has no file for this system (${name})`)
  const bytes = await download(get, `${base}/${name}`)
  if (createHash("sha256").update(bytes).digest("hex") !== line.slice(0, 64))
    throw new Error(`${name} is not the published file: its sum differs`)
  return bytes
}
