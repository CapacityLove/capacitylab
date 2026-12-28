// Файл `.zst` из нескольких кадров подряд: движок пишет каждый блок своим кадром, так же делает `pzstd`. Распаковщик Node.js
// останавливается на конце первого кадра и остальное молча теряет, поэтому данные режутся на границах кадров (RFC 8878, 3.1).
import zlib from "node:zlib"

const MAGIC = 0xfd2fb528
const DICTIONARY = [0, 1, 2, 4] as const
const CONTENT = [0, 2, 4, 8] as const

/** Режет поток: каждый кусок кончается не дальше конца своего кадра. Недочитанный заголовок ждёт следующих данных. */
function frameCutter() {
  let held: Buffer = Buffer.alloc(0)
  let at: "frame" | "block" | "end" | "unknown" = "frame"
  // Байты, которые пройдут без разбора, и контрольная сумма после последнего блока.
  let pass = 0
  let sum = 0
  /** Разбирает следующий заголовок; `false` — его байтов ещё не хватает. */
  const header = (bytes: Buffer): boolean => {
    if (at === "block") {
      if (bytes.length < 3) return false
      const head = bytes.readUIntLE(0, 3)
      const last = (head & 1) === 1
      pass = 3 + (((head >> 1) & 3) === 1 ? 1 : head >> 3) + (last ? sum : 0)
      if (last) at = "end"
      return true
    }
    if (bytes.length < 8) return false
    const magic = bytes.readUInt32LE(0)
    if (magic >>> 4 === 0x184d2a5) {
      pass = 8 + bytes.readUInt32LE(4)
      at = "end"
      return true
    }
    if (magic !== MAGIC) {
      at = "unknown"
      return true
    }
    const flags = bytes[4]!
    const single = (flags >> 5) & 1
    pass =
      5 + (1 - single) + DICTIONARY[(flags & 3) as 0 | 1 | 2 | 3] + (CONTENT[(flags >> 6) as 0 | 1 | 2 | 3] || single)
    sum = (flags & 4) === 0 ? 0 : 4
    at = "block"
    return true
  }
  return {
    push(chunk: Buffer): Buffer[] {
      const bytes = held.length === 0 ? chunk : Buffer.concat([held, chunk])
      const out: Buffer[] = []
      let from = 0
      let to = 0
      for (;;) {
        const step = at === "unknown" ? bytes.length - to : Math.min(pass, bytes.length - to)
        to += step
        pass -= Math.min(pass, step)
        if (pass > 0 || at === "unknown") break
        if (at === "end") {
          out.push(bytes.subarray(from, to))
          from = to
          at = "frame"
        }
        if (!header(bytes.subarray(to))) break
      }
      held = bytes.subarray(to)
      if (to > from) out.push(bytes.subarray(from, to))
      return out
    },
    /** Хвост, который кадром не стал: что с ним не так, скажет распаковщик. */
    rest: () => held,
  }
}

/** Поток `.zst` кусками, которые распаковщик читает до конца файла. */
export async function* zstdChunks(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const cutter = frameCutter()
  for await (const chunk of source) yield* cutter.push(chunk)
  if (cutter.rest().length > 0) yield cutter.rest()
}

/** Все кадры разом; больше `maxOutputLength` — `RangeError`. */
export function zstdUnpack(packed: Buffer, maxOutputLength: number): Buffer {
  const cutter = frameCutter()
  const frames = [...cutter.push(packed), cutter.rest()].filter((frame) => frame.length > 0)
  if (frames.length < 2) return zlib.zstdDecompressSync(packed, { maxOutputLength })
  let left = maxOutputLength
  return Buffer.concat(
    frames.map((frame) => {
      const text = zlib.zstdDecompressSync(frame, { maxOutputLength: Math.max(1, left) })
      left -= text.length
      if (left < 0) throw new RangeError("too large")
      return text
    }),
  )
}
