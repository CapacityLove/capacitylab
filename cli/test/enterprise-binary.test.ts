import { expect, test } from "bun:test"
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CLI_VERSION } from "../version.js"

const root = new URL("../..", import.meta.url).pathname
const lines = (path: string) => readFileSync(join(root, path), "utf8").split("\n")

/** What enterprise/Dockerfile copies from the build context (the repository root), stage copies aside. */
const copied = lines("enterprise/Dockerfile")
  .filter((line) => line.startsWith("COPY ") && !line.includes("--from="))
  .flatMap((line) => line.split(/\s+/u).slice(1, -1))
  .map((path) => path.replace(/\/$/u, ""))

test("#300: the root .dockerignore lets in exactly what enterprise/Dockerfile copies", () => {
  const ignore = lines(".dockerignore").filter((line) => line !== "" && !line.startsWith("#"))
  expect(ignore[0]).toBe("*")
  const allowed = ignore.filter((line) => line.startsWith("!")).map((line) => line.slice(1))
  expect(allowed.sort()).toEqual([...copied].sort())
})

// enterprise/Dockerfile ships the offline runner as a `bun build --compile` binary. Such a binary has
// no files beside it (no cli/package.json), so a module that reads one at run time crashes at startup.
// It is built here from the files the Dockerfile copies: an import outside them breaks the image build.
test("the Enterprise offline runner compiles from the image's build context, starts and prints help", () => {
  const dir = mkdtempSync(join(tmpdir(), "cl-enterprise-bin-"))
  try {
    const context = join(dir, "context")
    for (const path of copied.filter((path) => !path.startsWith("generator/")))
      cpSync(join(root, path), join(context, path), {
        recursive: true,
        filter: (source) => !/\/(?:node_modules|cli\/(?:dist|test|e2e))$/u.test(source),
      })
    symlinkSync(join(root, "node_modules"), join(context, "node_modules"))
    const binary = join(dir, "capacitylab-load-enterprise")
    const build = Bun.spawnSync(["bun", "build", "cli/enterprise-cli.ts", "--compile", `--outfile=${binary}`], {
      cwd: context,
      stderr: "pipe",
    })
    expect(build.stderr.toString()).not.toContain("error")
    expect(build.exitCode).toBe(0)

    const help = Bun.spawnSync([binary, "--help"], { cwd: dir, stdout: "pipe", stderr: "pipe" })
    expect(help.stderr.toString()).toBe("")
    expect(help.exitCode).toBe(0)
    expect(help.stdout.toString()).toContain(`capacitylab-load-enterprise ${CLI_VERSION}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
