import { expect, test } from "bun:test"

test("version names this build; update names the installer and does not claim to have updated", () => {
  const cli = (...args: string[]) =>
    Bun.spawnSync(["bun", "--no-env-file", new URL("../cli.ts", import.meta.url).pathname, ...args], { stderr: "pipe" })
  const version = JSON.parse(cli("version", "--json").stdout.toString())
  expect(version.data).toEqual({
    version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    commit: null,
    os: expect.any(String),
    arch: expect.any(String),
  })
  const update = cli("update")
  expect(update.exitCode).toBe(2)
  expect(update.stderr.toString()).toContain("install.sh")
})
