// 6.17 cli.docs, cli.completion: sections of the guides as they are written, the names for the shell, one typo rule.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { completionScript } from "../commands/completion.js"
import { completeNames } from "../complete-names.js"
import { loadFolderRefusalSchema } from "../contracts/load-folder.js"
import { findSection, searchDocs, sectionsOf } from "../docs.js"
import { DOCS } from "../docs-text.js"
import { CODE_DOCS, PLACE_SECTIONS } from "../errors.js"
import { cli as program } from "../program.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-docs-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const CLI = join(import.meta.dir, "../cli.ts")
const GUIDES = join(import.meta.dir, "../../landing/site/docs")
const cli = (args: readonly string[]) => {
  const { stdout, stderr, exitCode } = Bun.spawnSync([process.execPath, CLI, ...args], { cwd: dir })
  return { out: stdout.toString(), err: stderr.toString(), code: exitCode }
}

test("every guide of the site is built in", () => {
  const files = readdirSync(GUIDES).filter((file) => file.endsWith(".md") && file !== "index.md")
  expect(Object.keys(DOCS).toSorted()).toEqual(files.map((file) => file.slice(0, -3)).toSorted())
})

test("a section is the bytes of the file", () => {
  const file = readFileSync(join(GUIDES, "load-format.md"), "utf8")
  const from = file.indexOf("### 3.6 ")
  const { out, code } = cli(["docs", "load-format", "3.6", "--json"])
  expect(code).toBe(0)
  const { markdown, url } = JSON.parse(out).data
  expect(markdown).toBe(file.slice(from, file.indexOf("\n### 3.7 ") + 1))
  expect(url).toBe("https://capacitylab.dev/docs/load-format.md#36-outputs-and-chaining")
  expect(cli(["docs", "load-format", "3.6"]).out).toContain(markdown.trimEnd())
})

test("every code and place of check has its section", () => {
  const refusals = JSON.stringify(loadFolderRefusalSchema.ast)
  const codes = [...refusals.matchAll(/"literal":"([a-z_]+)"/gu)].map(([, code]) => code!)
  expect(codes).toContain("load_folder_ambiguous")
  for (const code of codes) expect(Object.keys(CODE_DOCS)).toContain(code)
  for (const place of [...Object.values(CODE_DOCS), ...PLACE_SECTIONS]) {
    const [doc, section] = place.split(" ")
    expect([place, findSection(DOCS, doc!, section)._tag]).toEqual([place, "Success"])
  }
})

test("a wrong section names the nearest; search takes all the words", () => {
  const wrong = cli(["docs", "load-fromat"])
  expect([wrong.code, wrong.err.includes("did you mean load-format")]).toEqual([2, true])
  expect(cli(["docs", "import-codes"]).out).toContain("status_assumed")
  const found = searchDocs(DOCS, "REDIRECT step")
  expect(found.length).toBeGreaterThan(0)
  expect(found.length).toBeLessThanOrEqual(20)
  expect(searchDocs(DOCS, "nosuchwordatall")).toEqual([])
  expect(sectionsOf("x", "# A\n```\n# not a heading\n```\n## B\n").map((row) => row.title)).toEqual(["A", "B"])
})

test("names of a folder of 50 workflows; a wrong folder is an empty list", () => {
  const load = join(dir, "LOAD")
  expect(cli(["init", load]).code).toBe(0)
  const path = join(load, "scenario.arazzo.yaml")
  const names = Array.from({ length: 50 }, (_, at) => `flow-${at}`)
  const text = readFileSync(path, "utf8")
  const workflow = text.slice(text.indexOf('  - workflowId: "browse"'), text.indexOf("x-capacitylab-load:"))
  writeFileSync(path, text.replace(workflow, names.map((name) => workflow.replace("browse", name)).join("")))
  expect(completeNames("workflow", ["run", load, "--workflow"])).toEqual(names)
  const started = performance.now()
  const { out, code } = cli(["__complete", "workflow", "run", "--workflow"])
  console.log(`__complete: ${Math.round(performance.now() - started)} ms`)
  expect([code, out.trim().split("\n")]).toEqual([0, names])
  writeFileSync(path, "a: [")
  expect(cli(["__complete", "workflow", "run"])).toEqual({ out: "", err: "", code: 0 })
  expect(completeNames("nope", [load])).toEqual([])
})

test("bash completes a command, a flag and a profile", () => {
  const script = join(dir, "completion.bash")
  writeFileSync(script, completionScript(program, "bash"))
  const complete = (line: string) => {
    const words = line.split(" ")
    const run = `
      capacitylab-load() { shift; echo "release"; echo "smoke"; }
      source ${script}
      COMP_WORDS=(${words.map((word) => `'${word}'`).join(" ")}); COMP_CWORD=${words.length - 1}
      COMP_LINE='${line}'; COMP_POINT=${line.length}
      _capacitylab_load capacitylab-load '${words.at(-1)}' '${words.at(-2)}'
      echo "\${COMPREPLY[@]}"`
    return Bun.spawnSync(["bash", "-c", run]).stdout.toString().trim()
  }
  expect(complete("capacitylab-load chec")).toBe("check")
  expect(complete("capacitylab-load run --idem")).toBe("--idempotency-key")
  expect(complete("capacitylab-load run ./LOAD --profile re")).toBe("release")
  for (const shell of ["bash", "zsh", "fish", "powershell"] as const)
    expect(completionScript(program, shell)).not.toContain("__names_")
})

test("a misspelt profile and region", () => {
  const load = join(dir, "PROFILES")
  cli(["init", load])
  const profile = cli(["run", load, "--target", "https://shop.example.com", "--profile", "serach"])
  expect([profile.code, profile.err]).toEqual([2, expect.stringContaining("did you mean search")])
  const region = cli(["run", load, "--target", "https://shop.example.com", "--region", "frankfurt"])
  expect([region.code, region.err]).toEqual([2, expect.stringContaining("did you mean fra")])
})
