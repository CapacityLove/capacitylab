// `samples convert --to jtl`: файл сырых запросов (`capacitylab.samples/1`) строками CSV JMeter 5. Чего в файле нет, то
// пусто; кроме чисел, без которых JMeter 5.6 файл не открывает: там 0, как пишет он сам.
import { createReadStream, createWriteStream, existsSync } from "node:fs"
import { once } from "node:events"
import { Readable } from "node:stream"
import zlib from "node:zlib"
import { Option, Schema } from "effect"
import { zstdChunks } from "./zstd.js"

export const JTL_HEADER =
  "timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect"

type Row = Readonly<Record<string, unknown>>
const Head = Schema.fromJsonString(
  Schema.Struct({ schema: Schema.Literal("capacitylab.samples/1"), fields: Schema.Array(Schema.String) }),
)
const decodeHead = Schema.decodeUnknownOption(Head)
const decodeRow = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

/** Ячейки строки CSV; кавычки удвоены, переводов строки внутри движок не пишет. */
export const csvCells = (line: string): string[] =>
  [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/gu)].map(([, quoted, plain]) =>
    quoted === undefined ? (plain ?? "") : quoted.replaceAll('""', '"'),
  )
const cell = (value: unknown): string => {
  const text = value === undefined || value === null ? "" : String(value)
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}
const whole = (value: unknown): number | string =>
  value === undefined || value === "" || !Number.isFinite(Number(value)) ? "" : Math.round(Number(value))
/** bytes, sentBytes, grpThreads, allThreads, Latency и Connect: пустая ячейка здесь — ошибка чтения у JMeter. */
const needed = (value: unknown) => whole(value) || 0

/** Строка JTL; запросы вне нагрузки (подготовка, фон) — `undefined`: в итогах прогона их тоже нет. */
export function jtlLine(row: Row): string | undefined {
  if (row["role"] !== undefined && row["role"] !== "") return undefined
  const failed = row["reason"] !== undefined && row["reason"] !== ""
  const phases = ["dns_ms", "connect_ms", "tls_ms"].flatMap((name) =>
    row[name] === undefined || row[name] === "" ? [] : [Number(row[name])],
  )
  return [
    Date.parse(String(row["t"])),
    whole(row["ms"]),
    row["step"],
    row["status"],
    "",
    row["workflow"],
    "",
    !failed,
    failed ? row["reason"] : "",
    needed(row["body_in"]),
    0,
    needed(row["in_flight"]),
    needed(row["in_flight"]),
    "",
    needed(row["ttfb_ms"]),
    "",
    needed(phases.reduce((sum, ms) => sum + ms, 0)),
  ]
    .map(cell)
    .join(",")
}

const NEEDED = ["t", "ms", "step"]

/** Файл и следующие его части: `out.jsonl.zst`, `out.0002.jsonl.zst`… */
export function partsOf(path: string): string[] {
  const [, stem = path, ending = ""] = /^(.*?)((?:\.(?:jsonl|csv))(?:\.(?:gz|zst))?)$/u.exec(path) ?? []
  const parts = [path]
  while (existsSync(`${stem}.${String(parts.length + 1).padStart(4, "0")}${ending}`))
    parts.push(`${stem}.${String(parts.length + 1).padStart(4, "0")}${ending}`)
  return parts
}

/** Строки файла. Только по `\n`: `readline` рвёт строку и на U+2028, который в JSON и CSV стоит как есть. */
async function* linesOf(path: string) {
  const zstd = path.endsWith(".zst")
  const file = zstd ? Readable.from(zstdChunks(createReadStream(path))) : createReadStream(path)
  const unpack = path.endsWith(".gz")
    ? zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH })
    : zstd
      ? // Node.js has zstd since 22.15.
        zlib.createZstdDecompress()
      : undefined
  const stream = unpack === undefined ? file : file.on("error", (error) => unpack.destroy(error)).pipe(unpack)
  let tail = ""
  for await (const text of stream.setEncoding("utf8")) {
    const lines = `${tail}${text}`.split("\n")
    tail = lines.pop()!
    for (const line of lines) yield line.replace(/\r$/u, "")
  }
  if (tail !== "") yield tail
}

export type Converted = Readonly<{ rows: number; outside: number; parts: number }>

export async function samplesToJtl(from: string, to: string): Promise<Converted> {
  const out = createWriteStream(to, { flags: "wx" })
  await once(out, "open")
  const write = async (line: string) => {
    if (!out.write(`${line}\n`)) await once(out, "drain")
  }
  await write(JTL_HEADER)
  let rows = 0
  let outside = 0
  const parts = partsOf(from)
  for (const path of parts) {
    const csv = /\.csv(?:\.(?:gz|zst))?$/u.test(path)
    let fields: readonly string[] | undefined
    let names = false
    for await (const line of linesOf(path)) {
      if (fields === undefined) {
        const head = Option.getOrUndefined(decodeHead(csv ? line.replace(/^# /u, "") : line))
        if (head === undefined) throw new Error(`${path} is not a file of raw requests (run --samples)`)
        const missing = NEEDED.filter((name) => !head.fields.includes(name))
        if (missing.length > 0) throw new Error(`${path} was written without ${missing.join(", ")} (samples.fields)`)
        fields = head.fields
        continue
      }
      // После заголовка у CSV — строка имён.
      if (csv && !names) {
        names = true
        continue
      }
      if (line === "" || line.startsWith("# ") || line.startsWith('{"end"')) continue
      const cells = csv ? csvCells(line) : []
      const row = csv
        ? Object.fromEntries(fields.map((name, i) => [name, cells[i]]))
        : Option.getOrUndefined(decodeRow(line))
      const text = row === undefined ? undefined : jtlLine(row)
      if (text === undefined) outside += 1
      else {
        rows += 1
        await write(text)
      }
    }
  }
  out.end()
  await once(out, "close")
  return { rows, outside, parts: parts.length }
}
