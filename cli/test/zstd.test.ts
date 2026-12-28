// Файл `.zst` из нескольких кадров. Команда CLI живёт на Node.js, а его распаковщик встаёт на конце первого кадра: проверка
// идёт и под ним, если он есть на машине.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { constants, zstdCompressSync } from "node:zlib"
import { zstdChunks, zstdUnpack } from "../zstd.js"

const texts = ["one\n".repeat(5000), "", "two", Buffer.from(Bun.hash("x").toString()).toString("hex").repeat(9000)]
const sums = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
// Служебный кадр между данными читатель обязан пропустить.
const skipped = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3])
const packed = Buffer.concat([
  zstdCompressSync(texts[0]!),
  skipped,
  ...texts.slice(1).map((text) => zstdCompressSync(text, sums)),
])
const whole = texts.join("")

const cut = async (size: number) => {
  async function* source() {
    for (let at = 0; at < packed.length; at += size) yield packed.subarray(at, at + size)
  }
  const out: Buffer[] = []
  for await (const chunk of zstdChunks(source())) out.push(chunk)
  return out
}

test("the cuts lose nothing and stand at the ends of frames, however the file is read", async () => {
  for (const size of [1, 7, 1000, packed.length]) expect(Buffer.concat(await cut(size)).equals(packed)).toBe(true)
  expect((await cut(packed.length)).length).toBe(5)
})

test("all frames are unpacked and the limit is for all of them", () => {
  expect(zstdUnpack(packed, whole.length).toString()).toBe(whole)
  expect(() => zstdUnpack(packed, whole.length - 1)).toThrow()
})

test.skipIf(Bun.which("node") === null)("Node.js reads every frame too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capacitylab-zstd-"))
  try {
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "../zstd.ts")], target: "node", outdir: dir })
    expect(built.success).toBe(true)
    writeFileSync(join(dir, "in.zst"), packed)
    writeFileSync(
      join(dir, "read.mjs"),
      `import { createReadStream, readFileSync } from "node:fs"
import { Readable } from "node:stream"
import zlib from "node:zlib"
import { zstdChunks, zstdUnpack } from "./zstd.js"
let size = 0
for await (const part of Readable.from(zstdChunks(createReadStream("in.zst", { highWaterMark: 100 }))).pipe(zlib.createZstdDecompress())) size += part.length
console.log(size, zstdUnpack(readFileSync("in.zst"), 1e9).length)`,
    )
    const run = Bun.spawnSync(["node", "read.mjs"], { cwd: dir })
    expect(run.stderr.toString()).toBe("")
    expect(run.stdout.toString().trim()).toBe(`${whole.length} ${whole.length}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
