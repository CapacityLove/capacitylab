// The licences of the code inside the released programs: bun scripts/third-party.ts <file>
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dirname, "..")
const textsOf = (dir: string) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^(?:licen[cs]e|copying|notice)/iu.test(entry.name))
    .map(({ name }) => readFileSync(join(dir, name), "utf8").trim())

const go = (...args: string[]) => {
  const ran = Bun.spawnSync(["go", ...args], { cwd: join(root, "generator/engine"), stderr: "inherit" })
  if (ran.exitCode !== 0) throw new Error(`go ${args.join(" ")} failed`)
  return ran.stdout.toString().trim()
}

type Part = Readonly<{ name: string; license: string; texts: readonly string[] }>
const modules: Part[] = [
  ...new Set(
    go(
      "list",
      "-deps",
      "-f",
      "{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}}\t{{.Dir}}{{end}}{{end}}",
      "./cmd/capacitylab-engine",
    ).split("\n"),
  ),
]
  .filter((line) => line !== "")
  .map((line) => {
    const [name, dir] = line.split("\t") as [string, string]
    return { name, license: "", texts: textsOf(dir) }
  })

/** The packages of `dependencies` and what they need, found as Bun installs them: nested first, then the root. */
const packages = new Map<string, Part>()
function add(name: string, from: string) {
  const dir = [join(from, "node_modules", name), join(root, "node_modules", name)].find((path) => existsSync(path))
  if (dir === undefined || packages.has(dir)) return
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
  packages.set(dir, { name: `${name} ${pkg.version}`, license: pkg.license ?? "", texts: textsOf(dir) })
  for (const dependency of Object.keys(pkg.dependencies ?? {})) add(dependency, dir)
}
for (const name of Object.keys(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies))
  add(name, root)

const runtimes: Part[] = [
  { name: `Go ${go("env", "GOVERSION")}`, license: "BSD-3-Clause", texts: textsOf(go("env", "GOROOT")) },
  {
    name: `Bun ${Bun.version}`,
    license: "MIT; it links JavaScriptCore (LGPL-2) and other libraries",
    texts: [`https://github.com/oven-sh/bun/blob/bun-v${Bun.version}/LICENSE.md`],
  },
]

const parts = [...runtimes, ...modules, ...packages.values()]
const bare = parts.filter(({ license, texts }) => license === "" && texts.length === 0)
if (bare.length > 0) throw new Error(`no licence found: ${bare.map(({ name }) => name).join(", ")}`)
writeFileSync(
  process.argv[2]!,
  parts
    .map(({ name, license, texts }) => [`==== ${name}${license === "" ? "" : ` (${license})`}`, ...texts].join("\n\n"))
    .join("\n\n"),
)
console.log(`${parts.length} licences`)
