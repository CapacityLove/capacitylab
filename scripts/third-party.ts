// The licences of the code inside the released programs: bun scripts/third-party.ts <file>
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dirname, "..")
const textsOf = (dir: string) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^(?:licen[cs]e|copying|notice)/iu.test(entry.name))
    .map(({ name }) => readFileSync(join(dir, name), "utf8").trim())

type Part = Readonly<{ name: string; license: string; texts: readonly string[] }>
/** The engine's own notices, from the commit its release was built of (generator/fetch-engine.sh). */
const ENGINE = "https://raw.githubusercontent.com/CapacityLove/blood-loadgen/7c61af04f5f1a95f04e4f6bb5a6688a22308fadf"
const engineTexts = await Promise.all(
  ["NOTICE", "LICENSE", "vendor/LICENSE", "vendor/vtls/LICENSE", "vendor/opus/COPYING"].map(async (path) => {
    const answer = await fetch(`${ENGINE}/${path}`)
    if (!answer.ok) throw new Error(`${path} of the engine: HTTP ${answer.status}`)
    return `---- ${path}\n\n${(await answer.text()).trim()}`
  }),
)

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
  { name: "The engine, blood-loadgen", license: "Apache-2.0 and the parts named in its NOTICE", texts: engineTexts },
  {
    name: `Bun ${Bun.version}`,
    license: "MIT; it links JavaScriptCore (LGPL-2) and other libraries",
    texts: [`https://github.com/oven-sh/bun/blob/bun-v${Bun.version}/LICENSE.md`],
  },
]

const parts = [...runtimes, ...packages.values()]
const bare = parts.filter(({ license, texts }) => license === "" && texts.length === 0)
if (bare.length > 0) throw new Error(`no licence found: ${bare.map(({ name }) => name).join(", ")}`)
writeFileSync(
  process.argv[2]!,
  parts
    .map(({ name, license, texts }) => [`==== ${name}${license === "" ? "" : ` (${license})`}`, ...texts].join("\n\n"))
    .join("\n\n"),
)
console.log(`${parts.length} licences`)
