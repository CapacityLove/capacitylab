import { expect, test } from "bun:test"
import { createHash, generateKeyPairSync } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { signatureOf } from "../../scripts/cli-signature.js"
import { replaceProgram } from "../commands/update.js"
import { downloadRelease, isStandalone, latestRelease, releaseFile } from "../release.js"

const keyId = Buffer.from("0123456789abcdef", "hex")
const pair = generateKeyPairSync("ed25519")
const secret = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString()
const key = Buffer.concat([
  Buffer.from("Ed"),
  keyId,
  Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url"),
]).toString("base64")

const bytes = Buffer.from("the program")
const sumsOf = (version: string) =>
  Buffer.from(`${createHash("sha256").update(bytes).digest("hex")}  ${releaseFile(version)}\n`)
const release = (version: string, change: Record<string, Buffer | string> = {}) => {
  const files: Record<string, Buffer | string> = {
    SHA256SUMS: sumsOf(version),
    "SHA256SUMS.minisig": signatureOf(secret, keyId, sumsOf(version), `capacitylab-load-${version}.SHA256SUMS`),
    [releaseFile(version)]: bytes,
    ...change,
  }
  return async (url: string) => {
    const file = files[url.replace(`https://capacitylab.dev/cli/${version}/`, "")]
    return file === undefined ? new Response("no", { status: 404 }) : new Response(new Uint8Array(Buffer.from(file)))
  }
}

test("a published program is taken only with the owner's signature, its version and its sum", async () => {
  expect(Buffer.from(await downloadRelease("1.2.3", release("1.2.3"), key)).equals(bytes)).toBe(true)
  const refused = (change: Record<string, Buffer | string>, reason: string) =>
    expect(downloadRelease("1.2.3", release("1.2.3", change), key)).rejects.toThrow(reason)
  await refused({ [releaseFile("1.2.3")]: "another program" }, "its sum differs")
  await refused({ SHA256SUMS: "changed" }, "does not hold")
  // The list of an older release, signed by the same key.
  const older = signatureOf(secret, keyId, sumsOf("1.2.2"), "capacitylab-load-1.2.2.SHA256SUMS")
  await refused({ SHA256SUMS: sumsOf("1.2.2"), "SHA256SUMS.minisig": older }, "does not hold")
  await expect(downloadRelease("1.2.3", release("1.2.3"))).rejects.toThrow("does not hold")
  await expect(downloadRelease("9.9.9", release("1.2.3"), key)).rejects.toThrow("answered 404")
})

test("latest.json names the version", async () => {
  expect(await latestRelease(async () => Response.json({ version: "1.2.3", files: [] }))).toBe("1.2.3")
  await expect(latestRelease(async () => Response.json({ version: "../x" }))).rejects.toThrow("names no version")
})

test("the program is replaced at once and stays when the new one cannot be written", () => {
  const dir = mkdtempSync(join(tmpdir(), "update-"))
  const path = join(dir, "capacitylab-load")
  writeFileSync(path, "old", { mode: 0o755 })
  replaceProgram(path, bytes, false)
  expect(readFileSync(path, "utf8")).toBe("the program")
  expect(statSync(path).mode & 0o777).toBe(0o755)
  expect(readdirSync(dir)).toEqual(["capacitylab-load"])
  replaceProgram(path, Buffer.from("newer"), true)
  expect([readFileSync(path, "utf8"), readFileSync(`${path}.old`, "utf8")]).toEqual(["newer", "the program"])
  expect(() => replaceProgram(join(dir, "none/capacitylab-load"), bytes)).toThrow()
})

test("a compiled program knows itself; the archive under the machine's Bun does not replace itself", () => {
  expect(
    ["/$bunfs/root/capacitylab-load", "B:\\~BUN\\root\\capacitylab-load.exe"].map((main) => isStandalone(main)),
  ).toEqual([true, true])
  expect(isStandalone("/home/me/.bun/install/global/node_modules/capacitylab-load/capacitylab-load.js")).toBe(false)
  const cli = (...args: string[]) =>
    Bun.spawnSync(["bun", "--no-env-file", new URL("../cli.ts", import.meta.url).pathname, ...args], { stderr: "pipe" })
  const version = JSON.parse(cli("version", "--json").stdout.toString())
  expect(version.data).toEqual({
    version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    commit: null,
    os: expect.any(String),
    arch: expect.any(String),
  })
  const update = cli("update")
  expect(update.exitCode).toBe(2)
  expect(update.stderr.toString()).toContain("install.sh")
})
