// Файлы сертификатов папки LOAD/: `tls.ca` и `tls.client.cert` называют файл, план несёт его текст.
import { X509Certificate } from "node:crypto"
import { Predicate } from "effect"
import { CA_BYTES_MAX, CA_CERTIFICATES_MAX } from "../shared/program/network-settings.js"
import { ARAZZO_LOAD_KEY } from "./contracts/arazzo.js"

const CERTIFICATE_FILE = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/u
const BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/gu

type Place = Readonly<{ pointer: string; tls: Record<string, unknown>; client: Record<string, unknown> | undefined }>
type Issue = Readonly<{ pointer: string; message: string }>

/** Объекты `tls` документа и источников, как они записаны. */
function tlsPlaces(document: unknown): Place[] {
  const settings = Predicate.isObject(document) ? (document as Record<string, unknown>)[ARAZZO_LOAD_KEY] : undefined
  if (!Predicate.isObject(settings)) return []
  const { tls, sources } = settings as Record<string, unknown>
  const found: [string, unknown][] = [[`/${ARAZZO_LOAD_KEY}/tls`, tls]]
  if (Predicate.isObject(sources))
    for (const [name, source] of Object.entries(sources))
      if (Predicate.isObject(source))
        found.push([`/${ARAZZO_LOAD_KEY}/sources/${name}/tls`, (source as Record<string, unknown>)["tls"]])
  return found.flatMap(([pointer, value]) => {
    if (!Predicate.isObject(value)) return []
    const own = value as Record<string, unknown>
    const client = own["client"]
    return [{ pointer, tls: own, client: Predicate.isObject(client) ? (client as Record<string, unknown>) : undefined }]
  })
}

/** Файлы, которые называет документ, путём от папки. */
export const certificateFiles = (document: unknown): string[] =>
  tlsPlaces(document)
    .flatMap(({ tls, client }) => [tls["ca"], client?.["cert"]])
    .filter((name): name is string => typeof name === "string" && CERTIFICATE_FILE.test(name))

/** Ставит на место путей текст файлов; `document` меняется на месте. */
export function embedCertificates(
  document: unknown,
  read: (path: string) => Uint8Array | undefined,
): Readonly<{ issues: readonly Issue[] }> {
  const issues: Issue[] = []
  const embed = (owner: Record<string, unknown>, key: string, pointer: string) => {
    const name = owner[key]
    if (name === undefined) return
    const text = typeof name === "string" && CERTIFICATE_FILE.test(name) ? pemOf(name, read(name)) : NOT_A_FILE
    if ("message" in text) issues.push({ pointer: `${pointer}/${key}`, message: text.message })
    else owner[key] = text.pem
  }
  for (const { pointer, tls, client } of tlsPlaces(document)) {
    embed(tls, "ca", pointer)
    if (client === undefined) continue
    embed(client, "cert", `${pointer}/client`)
    for (const key of ["key", "password"])
      if (typeof client[key] === "string")
        issues.push({
          pointer: `${pointer}/client/${key}`,
          message: `The ${key} does not belong in LOAD/: write {secret: NAME}, name it in \`secrets\` and give the value in the environment or a secret source`,
        })
  }
  return { issues }
}

const NOT_A_FILE = { message: "Write the path of a PEM file in the folder, e.g. certs/corp-ca.pem" }

function pemOf(name: string, bytes: Uint8Array | undefined): Readonly<{ pem: string }> | Readonly<{ message: string }> {
  if (bytes === undefined) return { message: `There is no file LOAD/${name}` }
  const text = new TextDecoder().decode(bytes)
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(text))
    return {
      message: `LOAD/${name} holds a private key: move the key to a secret ({secret: NAME}) and leave the certificates`,
    }
  const blocks = text.match(BLOCK) ?? []
  if (blocks.length === 0)
    return {
      message: /\.(?:p12|pfx|jks|keystore)$/iu.test(name)
        ? `LOAD/${name} is a key store, not PEM: \`openssl pkcs12 -in ${name} -nokeys -out cert.pem\` takes the certificates out (first \`keytool -importkeystore -srckeystore ${name} -destkeystore store.p12 -deststoretype pkcs12\` for JKS), and -nocerts the key, which goes into a secret`
        : `LOAD/${name} holds no PEM certificate (\`openssl x509 -inform der -in ${name} -out cert.pem\` converts DER)`,
    }
  // Подписи к блокам и `Bag Attributes` движку не нужны.
  const pem = `${blocks.join("\n")}\n`
  if (blocks.length > CA_CERTIFICATES_MAX || pem.length > CA_BYTES_MAX)
    return {
      message: `LOAD/${name} holds more than ${CA_CERTIFICATES_MAX} certificates or ${CA_BYTES_MAX / 1024} KiB: leave the ones the target needs`,
    }
  const broken = blocks.findIndex((block) => !readable(block))
  return broken === -1 ? { pem } : { message: `Certificate ${broken + 1} in LOAD/${name} does not parse` }
}

function readable(pem: string): boolean {
  try {
    return new X509Certificate(pem).raw.length > 0
  } catch {
    return false
  }
}
