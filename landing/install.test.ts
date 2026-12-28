import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { releaseFile } from "../cli/release"

// install.sh против поддельного сайта: `curl` в PATH отдаёт файлы из папки, сети нет.
const root = join(import.meta.dir, "..")
const sh = (dir: string, name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

function site(versions: ReadonlyArray<string>) {
  const dir = mkdtempSync(join(tmpdir(), "install-"))
  const [bin, home, files] = ["bin", "home", "files"].map((name) => join(dir, name)) as [string, string, string]
  for (const path of [bin, home, files]) mkdirSync(path)
  // Только нужные программы: на машине может стоять настоящий minisign.
  for (const tool of "sh uname head grep ls ldd mkdir mktemp rm cut awk sha256sum chmod cat mv cp".split(" "))
    symlinkSync(Bun.which(tool)!, join(bin, tool))
  sh(bin, "curl", `cp "${files}/\${4#https://capacitylab.dev/cli/}" "$3" 2>/dev/null || exit 22`)
  for (const version of versions) {
    mkdirSync(join(files, version))
    const program = `#!/bin/sh\necho '{"version":"${version}"}'\n`
    writeFileSync(join(files, version, releaseFile(version)), program)
    writeFileSync(
      join(files, version, "SHA256SUMS"),
      `${createHash("sha256").update(program).digest("hex")}  ${releaseFile(version)}\n`,
    )
  }
  const install = (args: ReadonlyArray<string>, version = versions.at(-1)!) => {
    const script = readFileSync(join(root, "landing/site/install.sh"), "utf8").replace(
      /^VERSION=.*$/m,
      `VERSION=${version}`,
    )
    const out = Bun.spawnSync(["/bin/sh", "-s", "--", ...args], {
      stdin: Buffer.from(script),
      env: { PATH: bin, HOME: home },
      stderr: "pipe",
    })
    return { code: out.exitCode, text: `${out.stdout}${out.stderr}` }
  }
  return { dir, bin, home, files, install, installed: join(home, ".local/bin/capacitylab-load") }
}

describe("install.sh", () => {
  test("ставит последнюю версию в ~/.local/bin, прежнюю — по --version и --dir", () => {
    const { dir, install, installed } = site(["1.2.2", "1.2.3"])
    expect(install([])).toMatchObject({ code: 0 })
    expect(readFileSync(installed, "utf8")).toContain("1.2.3")
    const other = join(dir, "other")
    expect(install(["--version", "1.2.2", "--dir", other])).toMatchObject({ code: 0 })
    expect(readFileSync(join(other, "capacitylab-load"), "utf8")).toContain("1.2.2")
    expect(readdirSync(other)).toEqual(["capacitylab-load"])
  })

  test("изменённый файл, нет файла для системы, нет версии: отказ, прежняя программа цела", () => {
    const { files, install, installed } = site(["1.2.2", "1.2.3"])
    expect(install(["--version", "1.2.2"]).code).toBe(0)
    writeFileSync(join(files, "1.2.3", releaseFile("1.2.3")), "#!/bin/sh\necho swapped\n")
    expect(install([])).toMatchObject({ code: 1, text: expect.stringContaining("its sum differs") })
    // Список сумм прежней версии под новым номером: имена в нём несут версию.
    writeFileSync(join(files, "1.2.3", "SHA256SUMS"), readFileSync(join(files, "1.2.2", "SHA256SUMS")))
    expect(install([])).toMatchObject({ code: 1, text: expect.stringContaining("has no file") })
    expect(install(["--version", "9.9.9"])).toMatchObject({ code: 1, text: expect.stringContaining("Not downloaded") })
    expect(readFileSync(installed, "utf8")).toContain("1.2.2")
  })

  test("minisign есть: неверная подпись — отказ; нет — установщик говорит, что подпись не сверена", () => {
    const { bin, files, install, installed } = site(["1.2.3"])
    expect(install([]).text).toContain("signature was not")
    writeFileSync(join(files, "1.2.3", "SHA256SUMS.minisig"), "x")
    sh(bin, "minisign", "exit 1")
    expect(install(["--dir", join(files, "new")])).toMatchObject({
      code: 1,
      text: expect.stringContaining("does not hold"),
    })
    expect(existsSync(join(files, "new", "capacitylab-load"))).toBe(false)
    sh(bin, "minisign", "exit 0")
    expect(install([]).text).toContain("signature and sum checked")
    expect(existsSync(installed)).toBe(true)
  })

  test("чужая версия и чужой флаг — код 2", () => {
    const { install } = site(["1.2.3"])
    expect(install(["--version", "../1"]).code).toBe(2)
    expect(install(["--prefix", "/x"]).code).toBe(2)
  })
})
