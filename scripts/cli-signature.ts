// Подпись релиза CLI (#274) в формате minisign: Ed25519, подпись без prehash (legacy `Ed`) и глобальная подпись
// доверенного комментария `file:<имя архива>`, чтобы старый подписанный архив не выдать за новую версию.
// Секретный ключ живёт только у владельца (~/.config/capacitylab/cli-release.key, вне репозитория и CI); в
// репозитории — публичный `landing/site/cli-release.pub`. Архив собирается побайтно одинаково у владельца и в CI
// (`scripts/deploy-release.sh`), поэтому подпись локальной сборки подходит к архиву, который публикует деплой.
//
//   bun scripts/cli-signature.ts keygen <секретный ключ> <публичный ключ>
//   bun scripts/cli-signature.ts sign <секретный ключ> <архив>      пишет <архив>.minisig
//   bun scripts/cli-signature.ts verify <публичный ключ> <архив>    сверяет <архив>.minisig
// Программы подписаны через список сумм `capacitylab-load-<версия>.SHA256SUMS`: его подпись сверяют `minisign` в
// `landing/site/install.sh` и `capacitylab-load update` (cli/minisign.ts).
import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename } from "node:path"
import { type PublicKey, publicKeyOf, signatureHolds } from "../cli/minisign"

export { signatureHolds }

const ALG = Buffer.from("Ed")

/** Публичный ключ minisign: вторая строка файла. */
export const readPublicKey = (text: string): PublicKey => publicKeyOf(text.trim().split("\n")[1] ?? "")

/** Подпись архива `file` для `name`: подпись minisign с доверенным комментарием `timestamp:… file:<name>`. */
export function signatureOf(secretPem: string, keyId: Buffer, file: Buffer, name: string, now = Date.now()): string {
  const key = createPrivateKey(secretPem)
  const sig = sign(null, file, key)
  const trusted = `timestamp:${Math.floor(now / 1000)}\tfile:${name}`
  const global = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), key)
  return [
    `untrusted comment: signature from capacitylab cli-release key ${keyId.toString("hex").toUpperCase()}`,
    Buffer.concat([ALG, keyId, sig]).toString("base64"),
    `trusted comment: ${trusted}`,
    global.toString("base64"),
    "",
  ].join("\n")
}

function keygen(secretPath: string, publicPath: string) {
  if (existsSync(secretPath))
    throw new Error(`${secretPath} exists: a new key would orphan every signature made with it`)
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const keyId = randomBytes(8)
  const pk = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url")
  // Секрет — PKCS8 PEM и id ключа, только владельцу (0600); на экран не выводится.
  writeFileSync(secretPath, `${keyId.toString("hex")}\n${privateKey.export({ format: "pem", type: "pkcs8" })}`, {
    mode: 0o600,
    flag: "wx",
  })
  writeFileSync(
    publicPath,
    `untrusted comment: capacitylab cli-release public key ${keyId.toString("hex").toUpperCase()}\n${Buffer.concat([ALG, keyId, pk]).toString("base64")}\n`,
  )
  console.log(`public key ${keyId.toString("hex").toUpperCase()} -> ${publicPath}`)
}

function signFile(secretPath: string, file: string) {
  const [idHex, ...pem] = readFileSync(secretPath, "utf8").split("\n")
  writeFileSync(
    `${file}.minisig`,
    signatureOf(pem.join("\n"), Buffer.from(idHex!, "hex"), readFileSync(file), basename(file)),
  )
  console.log(`signed ${basename(file)} -> ${file}.minisig`)
}

function verifyFile(publicPath: string, file: string) {
  const holds = signatureHolds(
    readPublicKey(readFileSync(publicPath, "utf8")),
    readFileSync(file),
    basename(file),
    readFileSync(`${file}.minisig`, "utf8"),
  )
  if (!holds) throw new Error(`the signature of ${basename(file)} does not hold`)
  console.log(`signature of ${basename(file)}: ok`)
}

if (import.meta.main) {
  const [command, a, b] = process.argv.slice(2)
  if (command === "keygen" && a && b) keygen(a, b)
  else if (command === "sign" && a && b) signFile(a, b)
  else if (command === "verify" && a && b) verifyFile(a, b)
  else {
    console.error("usage: cli-signature.ts keygen <secret> <public> | sign <secret> <file> | verify <public> <file>")
    process.exit(2)
  }
}
