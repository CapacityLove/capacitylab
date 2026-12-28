// Паспорт прогона (0.19): команда без секретов, источники настроек, сборка CI, строки отчёта.
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ClientInfo, passportRows } from "../../shared/analysis/client-info.js"
import { reportParts, type ReportRunInput } from "../../shared/analysis/report.js"
import { Schema } from "effect"
import { gitEdits } from "../git-edits.js"
import { PASSPORT_FLAGS, buildOf, clientInfoOf, commandLine, withoutSecrets } from "../passport.js"

const dir = mkdtempSync(join(tmpdir(), "capacitylab-passport-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("команда: известные флаги, секретные — ***, незнакомый флаг и папка не печатаются", () => {
  const argv = "run ./LOAD --profile release --rps=100 --api-key cl_live_1 --secrets-file .env --shiny 5 --smoke".split(
    " ",
  )
  expect(commandLine(argv)).toBe(
    "capacitylab-load run --profile release --rps 100 --api-key *** --secrets-file *** --smoke",
  )
  expect(commandLine(["run", "--target", "https://bob:pw@shop.example.com/api?token=1#x"])).toBe(
    "capacitylab-load run --target https://shop.example.com/api",
  )
  expect(commandLine(["run", "--target", "auth=https://auth.example.com", "--header", "Authorization: Bearer x"])).toBe(
    "capacitylab-load run --target auth=https://auth.example.com --header ***",
  )
  expect(commandLine(["run", "--slo", "p95<800ms,errors<1%"])).toBe('capacitylab-load run --slo "p95<800ms,errors<1%"')
})

test("все флаги паспорта у run есть", async () => {
  const help = Bun.spawn(["bun", join(import.meta.dir, "../cli.ts"), "run", "--help"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const text = await new Response(help.stdout).text()
  const own = PASSPORT_FLAGS.filter((name) => name !== "no-gate")
  expect(own.filter((name) => !text.includes(`--${name}`))).toEqual([])
}, 30_000)

test("CI: ссылка, коммит и ветка из GitHub, GitLab и Jenkins; пусто — строки нет", () => {
  const github = {
    GITHUB_ACTIONS: "true",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "acme/shop",
    GITHUB_RUN_ID: "812",
    GITHUB_SHA: "4be1c02aa",
    GITHUB_REF_NAME: "main",
  }
  expect(buildOf(github, dir)).toEqual({
    provider: "github",
    url: "https://github.com/acme/shop/actions/runs/812",
    commit: "4be1c02aa",
    branch: "main",
  })
  expect(
    buildOf(
      { GITLAB_CI: "true", CI_JOB_URL: "https://ci.example/jobs/7?private_token=x", CI_COMMIT_REF_NAME: "dev" },
      dir,
    ),
  ).toEqual({ provider: "gitlab", url: "https://ci.example/jobs/7", branch: "dev" })
  expect(
    buildOf({ JENKINS_URL: "https://j", BUILD_URL: "https://bob:pw@j.example/job/1/", GIT_COMMIT: "abc" }, dir),
  ).toEqual({ provider: "jenkins", url: "https://j.example/job/1/", commit: "abc" })
  expect(buildOf({}, dir)).toBeUndefined()
})

test("без CI — ветка и коммит из .git, в том числе упакованные", () => {
  const load = join(dir, "repo", "LOAD")
  mkdirSync(join(dir, "repo", ".git", "refs", "heads"), { recursive: true })
  mkdirSync(load, { recursive: true })
  writeFileSync(join(dir, "repo", ".git", "HEAD"), "ref: refs/heads/feature/x\n")
  writeFileSync(join(dir, "repo", ".git", "packed-refs"), "# pack-refs\n1234567890 refs/heads/feature/x\n")
  expect(buildOf({}, load)).toEqual({ provider: "git", commit: "1234567890", branch: "feature/x" })
})

test("правки LOAD/ после коммита видны в паспорте, чистая папка и чужие файлы — нет", () => {
  const repo = join(dir, "edited")
  const load = join(repo, "LOAD")
  const git = (...args: string[]) =>
    expect(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { cwd: repo }).status).toBe(0)
  mkdirSync(load, { recursive: true })
  writeFileSync(join(load, "README.md"), "one")
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "one", "--no-gpg-sign")
  writeFileSync(join(repo, "summary.json"), "{}")
  expect(buildOf({}, load, gitEdits)).not.toHaveProperty("dirty")
  // И отложенная правка, и новый файл — уже не коммит.
  writeFileSync(join(load, "README.md"), "two")
  git("add", "LOAD")
  const edited = buildOf({}, load, gitEdits)
  expect(edited?.dirty).toBe(true)
  git("commit", "-qm", "two", "--no-gpg-sign")
  writeFileSync(join(load, "new.csv"), "a")
  expect(buildOf({}, load, gitEdits)?.dirty).toBe(true)
  expect(gitEdits(dir)).toBeUndefined()
  const hidden = withoutSecrets(clientInfoOf({ argv: ["run"], settings: [], ci: edited }), [])
  expect(Schema.decodeUnknownSync(ClientInfo)(hidden)).toEqual(hidden)
  expect(Object.fromEntries(passportRows({ summary: null, client: hidden }))["build"]).toContain("edited")
})

const client = clientInfoOf({
  argv: ["run", "--rps", "100", "--tag", "s3cret-value"],
  settings: [
    { name: "rps", value: "100", source: "flag" },
    { name: "duration", value: "10m", source: "profile" },
  ],
  secrets: ["API_KEY"],
  ci: { provider: "git", branch: "fix-s3cret-value", commit: "4be1c02aa" },
})

test("значение секрета не остаётся ни в команде, ни в ветке", () => {
  const hidden = withoutSecrets(client, ["s3cret-value", "1"])
  expect(JSON.stringify(hidden)).not.toContain("s3cret-value")
  expect(hidden.command).toBe("capacitylab-load run --rps 100 --tag ***")
  expect(hidden.ci?.branch).toBe("fix-***")
  expect(Schema.decodeUnknownSync(ClientInfo)(hidden)).toEqual(hidden)
})

test("секрет скрыт и на границе обрезки, и в адресе сборки, и в кавычках команды", () => {
  const secret = 'pa ss"@word'
  const env = { JENKINS_URL: "https://ci.example/", BUILD_URL: `https://ci.example/job/${secret}/7/` }
  const argv = ["run", "--tag", secret, "--region", `${"r".repeat(430)}${"longsecret".repeat(4)}`]
  const long = clientInfoOf({
    argv,
    settings: [],
    ci: buildOf({ ...env, GIT_BRANCH: `${"b".repeat(250)}${secret}` }, dir),
  })
  const hidden = withoutSecrets(long, [secret, "longsecret".repeat(4)])
  expect(hidden.command).toBe(`capacitylab-load run --tag "***" --region ${"r".repeat(430)}***`.slice(0, 512))
  expect(hidden.ci).toEqual({
    provider: "jenkins",
    url: "https://ci.example/job/***/7/",
    branch: `${"b".repeat(250)}***`,
  })
  expect(Schema.decodeUnknownSync(ClientInfo)(hidden)).toEqual(hidden)
})

test("отчёт владельца показывает паспорт, публичный — только движок и время", () => {
  const stairs = JSON.parse(readFileSync(join(import.meta.dir, "../../test/fixtures/stairs-summary.json"), "utf8"))
  const summary = {
    ...stairs,
    engine: { name: "blood", version: "0.4.0", commit: "d90ea21c77" },
    started_at: "2026-12-24T21:04:10Z",
    ended_at: "2026-12-24T21:14:12Z",
  }
  const spec = { target_origin: "https://shop.example.com", digest: "sha256:1", workflows: [], rps: 1, duration_s: 1 }
  const run: ReportRunInput = {
    id: "r",
    status: "done",
    error: null,
    price: 1,
    refunded: 0,
    createdAt: 0,
    spec: JSON.stringify({ ...spec, planned_iterations: 1, smoke: false, client }),
    summary: null,
  }
  const own = reportParts(run, JSON.stringify(summary)).header
  expect(own).toContain("blood 0.4.0 (d90ea21c)")
  expect(own).toContain("2026-12-24 21:04:10–21:14:12 UTC")
  expect(own).toContain("rps 100 (flag) · duration 10m (profile)")
  expect(own).toContain("API_KEY (names only)")
  const shared = reportParts(run, JSON.stringify(summary), { shared: true }).header
  expect(shared).toContain("blood 0.4.0")
  for (const text of ["capacitylab-load run", "rps 100", "API_KEY", "4be1c02"]) expect(shared).not.toContain(text)
  expect(passportRows({ summary: null })).toEqual([])
})
