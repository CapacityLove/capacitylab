/** Чтение tar без распаковки: заголовки по 512 байт и содержимое названных файлов. */
import { gunzipSync } from "node:zlib"
import { importLimits, refuse } from "./limits.js"

const BLOCK = 512
const ENTRIES_MAX = 10_000

const textAt = (bytes: Uint8Array, from: number, length: number) =>
  new TextDecoder()
    .decode(bytes.subarray(from, from + length))
    .split("\0")[0]!
    .trim()

/** Содержимое файлов с этими именами; прочие пропускаются непрочитанными. */
export function readTar(source: Uint8Array, name: string, wanted: readonly string[]): ReadonlyMap<string, Uint8Array> {
  const bytes = source[0] === 0x1f && source[1] === 0x8b ? inflated(source, name) : source
  const found = new Map<string, Uint8Array>()
  for (let offset = 0, count = 0; offset + BLOCK <= bytes.length; count++) {
    const entry = textAt(bytes, offset, 100)
    if (entry === "") break
    const size = Number.parseInt(textAt(bytes, offset + 124, 12), 8)
    if (count > ENTRIES_MAX || !Number.isSafeInteger(size) || size < 0 || offset + BLOCK + size > bytes.length)
      refuse("bad_archive", `${name}: a damaged tar archive`)
    const isFile = bytes[offset + 156] === 0x30 || bytes[offset + 156] === 0
    if (isFile && wanted.includes(entry)) found.set(entry, bytes.subarray(offset + BLOCK, offset + BLOCK + size))
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK
  }
  return found
}

function inflated(source: Uint8Array, name: string): Uint8Array {
  const most = Math.min(importLimits.totalBytes, source.length * importLimits.archiveRatio)
  try {
    return gunzipSync(source, { maxOutputLength: most })
  } catch {
    return refuse(
      "bad_archive",
      `${name}: not a gzip archive, or it grows more than ${importLimits.archiveRatio} times`,
    )
  }
}
