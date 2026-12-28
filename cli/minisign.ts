// Checks a minisign signature of a release: Ed25519 without prehash (legacy `Ed`) and the global signature of the
// trusted comment, which names the signed file, so an older signed release cannot pass for a newer one.
// scripts/cli-signature.ts makes the signatures; the release scripts and `update` check them with this file.
import { createPublicKey, verify } from "node:crypto"

const ALG = Buffer.from("Ed")

export interface PublicKey {
  readonly keyId: Buffer
  readonly key: ReturnType<typeof createPublicKey>
}

/** The base64 line of a minisign public key: `Ed`, the key id (8 bytes) and the key (32 bytes). */
export function publicKeyOf(line: string): PublicKey {
  const raw = Buffer.from(line, "base64")
  if (raw.length !== 42 || !raw.subarray(0, 2).equals(ALG)) throw new Error("not a minisign Ed25519 public key")
  return {
    keyId: raw.subarray(2, 10),
    key: createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: raw.subarray(10).toString("base64url") },
      format: "jwk",
    }),
  }
}

/** `signature` is by this key, over these bytes, for a file of this name. */
export function signatureHolds(pub: PublicKey, file: Uint8Array, name: string, signature: string): boolean {
  const lines = signature.split("\n")
  const raw = Buffer.from(lines[1] ?? "", "base64")
  const trusted = (lines[2] ?? "").replace(/^trusted comment: /, "")
  const global = Buffer.from(lines[3] ?? "", "base64")
  if (raw.length !== 74 || !raw.subarray(0, 2).equals(ALG) || !raw.subarray(2, 10).equals(pub.keyId)) return false
  const sig = raw.subarray(10)
  return (
    verify(null, file, pub.key, sig) &&
    verify(null, Buffer.concat([sig, Buffer.from(trusted)]), pub.key, global) &&
    trusted.split("\t").includes(`file:${name}`)
  )
}
