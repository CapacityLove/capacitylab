// Архив zip без сжатия: несколько небольших текстовых файлов одной ссылкой.

/** Дата записи архива 1980-01-01: одинаковые таблицы дают одинаковый архив. */
const DOS_DATE = 0x21
const VERSION = 20
/** Имена в UTF-8. */
const UTF8_NAMES = 0x800

const CRC = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
  return value
})
const crc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC[(crc ^ byte) & 0xff]!
  return (crc ^ 0xffffffff) >>> 0
}

/** Поля записи подряд, little-endian: [значение, байт]. */
function record(fields: ReadonlyArray<readonly [value: number, bytes: 2 | 4]>): Uint8Array {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [, bytes]) => sum + bytes, 0)))
  let at = 0
  for (const [value, bytes] of fields) {
    if (bytes === 2) view.setUint16(at, value, true)
    else view.setUint32(at, value, true)
    at += bytes
  }
  return new Uint8Array(view.buffer)
}

export function zipOf(files: ReadonlyArray<Readonly<{ name: string; text: string }>>): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const file of files) {
    const name = encoder.encode(file.name)
    const body = encoder.encode(file.text)
    const common = [
      [VERSION, 2],
      [UTF8_NAMES, 2],
      [0, 2],
      [0, 2],
      [DOS_DATE, 2],
      [crc32(body), 4],
      [body.length, 4],
      [body.length, 4],
      [name.length, 2],
      [0, 2],
    ] as const
    const head = record([[0x04034b50, 4], ...common])
    chunks.push(head, name, body)
    central.push(record([[0x02014b50, 4], [VERSION, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]]), name)
    offset += head.length + name.length + body.length
  }
  const directory = central.reduce((sum, chunk) => sum + chunk.length, 0)
  const end = record([
    [0x06054b50, 4],
    [0, 2],
    [0, 2],
    [files.length, 2],
    [files.length, 2],
    [directory, 4],
    [offset, 4],
    [0, 2],
  ])
  const all = [...chunks, ...central, end]
  const out = new Uint8Array(all.reduce((sum, chunk) => sum + chunk.length, 0))
  let at = 0
  for (const chunk of all) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}
