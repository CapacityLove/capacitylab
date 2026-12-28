// Рецепты CI и действие GitHub: файлы, что кладёт `init --ci`, и их шаги, исполненные настоящим bash с настоящим CLI.
import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "yaml"
import { CI_RECIPES, CI_SYSTEMS } from "../ci.js"
import { CLI_VERSION } from "../version.js"
import { me } from "./cloud-service.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-ci-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const CLI = join(import.meta.dir, "..", "cli.ts")
const KEY = "cl_test_key_never_printed"

/** A project with LOAD/ whose profile `release` has a gate. */
const project = join(root, "project")
mkdirSync(project)
const cli = (...args: string[]) => Bun.spawnSync(["bun", CLI, ...args], { cwd: project })
expect(cli("init", "LOAD", "--app", "shop.example.com").exitCode).toBe(0)
const scenario = join(project, "LOAD", "scenario.arazzo.yaml")
writeFileSync(
  scenario,
  readFileSync(scenario, "utf8")
    .replace(/^ {2}(?:region|runs):.*\n(?: {4,}.*\n)*/gmu, "")
    .replace(
      "x-capacitylab-load:\n",
      "x-capacitylab-load:\n  region: fra\n  runs:\n    release: {rps: 5, duration: 1m, gate: true}\n",
    ),
)

// `curl … | sh` of a step: the installer puts this CLI where --dir or $HOME says, and says which version was asked.
const bin = join(root, "bin")
mkdirSync(bin)
const script = (path: string, text: string) => {
  writeFileSync(path, text)
  chmodSync(path, 0o755)
}
script(join(bin, "capacitylab-load"), `#!/bin/sh\nexec bun ${CLI} "$@"\n`)
script(
  join(bin, "curl"),
  `#!/bin/sh\ncat <<'X'\ndir="$HOME/.local/bin"; while [ $# -gt 0 ]; do case "$1" in --version) echo "installed $2";; --dir) dir="$2";; esac; shift 2; done\nmkdir -p "$dir"; cp ${join(bin, "capacitylab-load")} "$dir/"\nX\n`,
)

const summary = (extra: object = {}) => ({
  schema: "capacitylab.summary/2",
  precision: "exact",
  requests: 10_000,
  statuses: { "2xx": 10_000 },
  failed_rate: 0,
  rps_actual: 10,
  duration_s: 100,
  latency_ms: { avg: 50, min: 1, med: 40, p90: 100, p95: 912, p99: 912, max: 912 },
  unsent_dispatch: 0,
  unsent_slot: 0,
  ...extra,
})
/** The service: the run ends at once with `result`, or goes until it is stopped. */
function service(result: object | undefined) {
  let stopped = false
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname, origin } = new URL(request.url)
      if (pathname === "/me") return Response.json(me("blood"))
      if (pathname.endsWith("/stop")) stopped = true
      const over = result !== undefined || stopped
      const starting = request.method === "POST" && pathname === "/runs"
      return Response.json(
        {
          id: "run_1",
          status: starting ? "starting" : stopped ? "stopped" : over ? "done" : "running",
          price: 1,
          refunded: 0,
          tags: [],
          summary: starting || !over ? null : (result ?? summary()),
          error: null,
          status_url: `${origin}/runs/run_1`,
          report_url: "https://app.example.com/reports/run_1",
        },
        { status: starting ? 202 : 200 },
      )
    },
  })
  return { server, stopped: () => stopped }
}

const environment = (server: { port?: number }, name: string) => {
  const home = join(root, name)
  mkdirSync(join(home, "tmp"), { recursive: true })
  for (const file of ["output", "summary", "path"]) writeFileSync(join(home, file), "")
  return {
    home,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      CAPACITYLAB_API_URL: `http://localhost:${server.port}`,
      CAPACITYLAB_KEY: KEY,
      RUNNER_TEMP: join(home, "tmp"),
      GITHUB_SHA: "abc123",
      GITHUB_OUTPUT: join(home, "output"),
      GITHUB_STEP_SUMMARY: join(home, "summary"),
      GITHUB_PATH: join(home, "path"),
      CI_COMMIT_SHA: "abc123",
      CI_JOB_STATUS: "running",
    } as Record<string, string>,
  }
}
const outputsOf = (path: string) => {
  const outputs: Record<string, string> = {}
  for (const [, name, , value] of readFileSync(path, "utf8").matchAll(/^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gmu))
    outputs[name!] = value!
  return outputs
}

type Step = Readonly<{
  id?: string
  run?: string
  if?: string
  env?: Record<string, string>
  "continue-on-error"?: boolean
}>
/** Runs the `run` steps as a GitHub runner does: `bash -eo pipefail`, the expressions of `env` filled in. */
async function runSteps(
  steps: ReadonlyArray<Step>,
  { home, env }: ReturnType<typeof environment>,
  values: Record<string, string>,
  during?: (child: Bun.Subprocess) => Promise<void>,
) {
  let log = ""
  let code = 0
  for (const [index, step] of steps.entries()) {
    if (step.run === undefined || (code !== 0 && step.if !== "always()")) continue
    const found = (text: string) =>
      text.replace(/\$\{\{ *(.*?) *\}\}/gu, (_, name: string) => {
        const output = /^steps\.\w+\.outputs\.(\w+)$/u.exec(name)
        if (output !== null) return outputsOf(env["GITHUB_OUTPUT"]!)[output[1]!] ?? ""
        if (values[name] === undefined) throw new Error(`no value for ${name}`)
        return values[name]
      })
    const file = join(home, `step-${index}.sh`)
    writeFileSync(file, step.run)
    const child = Bun.spawn(["bash", "--noprofile", "--norc", "-eo", "pipefail", file], {
      cwd: project,
      env: {
        ...env,
        PATH: `${readFileSync(env["GITHUB_PATH"]!, "utf8").trim().replaceAll("\n", ":")}:${env["PATH"]}`,
        ...Object.fromEntries(Object.entries(step.env ?? {}).map(([name, text]) => [name, found(text)])),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    if (step.id !== undefined) await during?.(child)
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    log += out + err
    if (exit !== 0 && step["continue-on-error"] !== true) code = exit
  }
  return { log, code }
}

const action = parse(readFileSync(join(import.meta.dir, "../ci/github/action.yml"), "utf8")) as {
  inputs: Record<string, { default: string }>
  outputs: Record<string, { value: string }>
  runs: { steps: Step[] }
}
const inputs = (given: Record<string, string> = {}) =>
  Object.fromEntries(
    Object.entries(action.inputs).map(([name, input]) => [`inputs.${name}`, given[name] ?? input.default]),
  )
const TARGET = { targets: "https://shop.example.com" }

test("init --ci кладёт один файл в принятое место и не трогает того, что там есть", () => {
  for (const system of CI_SYSTEMS) {
    const { path } = CI_RECIPES[system]
    const first = cli("init", "--ci", system)
    expect(first.exitCode, first.stderr.toString()).toBe(0)
    expect(first.stdout.toString()).toContain("Every run is charged, so turn it on yourself")
    const text = readFileSync(join(project, path), "utf8")
    expect(text).not.toMatch(/\{\{(?:folder|version)\}\}/u)
    expect(text).toContain(`--version`)
    expect(text).toContain(CLI_VERSION)
    expect(text).toMatch(/charged/u)
    expect(text).toMatch(/fork/u)
    writeFileSync(join(project, path), "mine")
    const second = cli("init", "LOAD", "--ci", system)
    expect(second.exitCode).toBe(2)
    expect(second.stderr.toString()).toContain("is there already")
    expect(readFileSync(join(project, path), "utf8")).toBe("mine")
  }
  expect(cli("init", "../LOAD", "--ci", "gitlab").exitCode).toBe(2)
}, 60_000)

test("рецепт не запускается на каждый push, держит одну сборку на стенд и срок больше прогона", () => {
  const github = parse(CI_RECIPES.github.text.replaceAll("{{version}}", "1.0.0"))
  expect(github.on.push).toEqual({ tags: ["v*"] })
  expect(github.concurrency["cancel-in-progress"]).toBe(false)
  const gitlab = parse(CI_RECIPES.gitlab.text.replaceAll("{{folder}}", "LOAD"))["capacitylab-load"]
  expect(gitlab.resource_group).toBe("load-test")
  expect(gitlab.rules.at(-1)).toEqual({ when: "manual", allow_failure: true })
  for (const system of ["azure", "circleci", "codebuild"] as const)
    expect(parse(CI_RECIPES[system].text.replaceAll("{{folder}}", "LOAD")), system).toBeObject()
})

const CASES = [
  [0, "passed", {}, {}],
  [2, "usage", {}, { folder: "NONE" }],
  [3, "gate_failed", { failed_rate: 0.5, statuses: { "2xx": 5000, "5xx": 5000 } }, {}],
  [6, "target_down", { target_stop: { reason: "unreachable", at_s: 3 } }, {}],
  [10, "not_measured", { control: [{ at_s: 5, command: "pause" }] }, {}],
] as const

for (const [code, reason, extra, given] of CASES)
  test(`действие GitHub: код ${code}, reason ${reason}, ключа в журнале нет`, async () => {
    const { server } = service(summary(extra))
    const at = environment(server, `action-${code}`)
    const values = inputs({ ...TARGET, ...given })
    try {
      const { log, code: exit } = await runSteps(action.runs.steps, at, values)
      const outputs = outputsOf(at.env["GITHUB_OUTPUT"]!)
      expect(outputs, log).toMatchObject({ exit_code: String(code), reason })
      expect(exit).toBe(code)
      expect(Object.keys(outputs).toSorted()).toEqual(Object.keys(action.outputs).toSorted())
      const verdict = JSON.parse(readFileSync(join(at.home, "tmp/capacitylab-result/verdict.json"), "utf8"))
      expect(outputs["outcome"]).toBe(verdict.outcome)
      expect(log).toContain(`installed ${action.inputs["cli-version"]!.default}`)
      for (const text of [log, readFileSync(at.env["GITHUB_OUTPUT"]!, "utf8")]) expect(text).not.toContain(KEY)
      if (code === 0) {
        expect(outputs).toMatchObject({ run_id: "run_1", p95_ms: "912", error_ratio: "0" })
        expect(JSON.parse(readFileSync(outputs["summary_path"]!, "utf8")).requests).toBe(10_000)
        expect(readFileSync(at.env["GITHUB_STEP_SUMMARY"]!, "utf8")).toContain("run_1")
      }
      // fail-on: прогон есть — breakage зелёный; never зелёный всегда.
      const last = [action.runs.steps.at(-1)!]
      const breakage = await runSteps(last, at, { ...values, "inputs.fail-on": "breakage" })
      expect(breakage.code).toBe([0, 3, 10].includes(code) ? 0 : code)
      expect((await runSteps(last, at, { ...values, "inputs.fail-on": "never" })).code).toBe(0)
    } finally {
      server.stop(true)
    }
  }, 60_000)

test("отменённое задание GitHub останавливает прогон", async () => {
  const { server, stopped } = service(undefined)
  const at = environment(server, "cancelled")
  try {
    const asked = Date.now()
    await runSteps(action.runs.steps, at, inputs(TARGET), async (child) => {
      await Bun.sleep(5_000)
      expect(stopped()).toBe(false)
      child.kill("SIGINT")
    })
    expect(stopped()).toBe(true)
    expect(Date.now() - asked).toBeLessThan(30_000)
  } finally {
    server.stop(true)
  }
}, 60_000)

test("рецепт GitHub исполняется: check, compile и прогон с итогом в сводке задания", async () => {
  const { server } = service(summary())
  const at = environment(server, "workflow")
  const recipe = parse(
    CI_RECIPES.github.text.replaceAll("{{folder}}", "LOAD").replaceAll("{{version}}", CLI_VERSION),
  ) as { jobs: { "load-test": { steps: Step[] } } }
  const steps = recipe.jobs["load-test"].steps.map((step) =>
    step.id === "load"
      ? { ...step, run: step.run!.replace("--cloud", "--cloud --target https://shop.example.com") }
      : step,
  )
  const before: Step[] = [
    { run: "capacitylab-load check ./LOAD" },
    {
      run: `capacitylab-load compile ./LOAD --profile release --target https://shop.example.com --out ${at.home}/plan.json`,
    },
  ]
  try {
    const { log, code } = await runSteps([steps[1]!, ...before, ...steps.slice(2)], at, {
      "secrets.CAPACITYLAB_KEY": KEY,
      "inputs.profile || 'release'": "release",
    })
    expect(code, log).toBe(0)
    expect(readFileSync(at.env["GITHUB_STEP_SUMMARY"]!, "utf8")).toContain("run_1")
    expect(log).not.toContain(KEY)
  } finally {
    server.stop(true)
  }
}, 60_000)

for (const [code, reason, extra] of CASES.filter(([code]) => code !== 2))
  test(`рецепт GitLab: код ${code}, dotenv несёт ${reason}`, async () => {
    const { server } = service(summary(extra))
    const at = environment(server, `gitlab-${code}`)
    const recipe = parse(CI_RECIPES.gitlab.text.replaceAll("{{folder}}", "LOAD").replaceAll("{{version}}", CLI_VERSION))
    const job = recipe["capacitylab-load"]
    const run = (failOn: string, extraEnv: Record<string, string> = {}) =>
      Bun.spawn(["bash", "-eo", "pipefail", "-c", [...job.before_script, ...job.script].join("\n")], {
        cwd: project,
        env: { ...at.env, ...recipe.variables, LOAD_TARGETS: TARGET.targets, LOAD_FAIL_ON: failOn, ...extraEnv },
        stdout: "pipe",
        stderr: "pipe",
      })
    try {
      const child = run("verdict")
      const log = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text())
      expect(await child.exited, log).toBe(code)
      const dotenv = readFileSync(join(project, "capacitylab.env"), "utf8")
      expect(dotenv).toContain(`LOAD_REASON=${reason}\n`)
      expect(dotenv).toContain("LOAD_RUN_ID=run_1\n")
      expect(
        dotenv
          .trim()
          .split("\n")
          .every((line) => /^LOAD_\w+=.*$/u.test(line)),
      ).toBe(true)
      expect(readFileSync(join(project, "capacitylab.xml"), "utf8")).toContain("<testsuite")
      expect(log + dotenv).not.toContain(KEY)
      rmSync(join(project, "capacitylab-events.jsonl"))
    } finally {
      server.stop(true)
    }
  }, 60_000)

test("отменённое задание GitLab: after_script останавливает прогон по событиям", async () => {
  const { server, stopped } = service(undefined)
  const at = environment(server, "gitlab-cancelled")
  const job = parse(CI_RECIPES.gitlab.text.replaceAll("{{folder}}", "LOAD"))["capacitylab-load"]
  mkdirSync(join(at.home, ".local/bin"), { recursive: true })
  script(join(at.home, ".local/bin/capacitylab-load"), `#!/bin/sh\nexec bun ${CLI} "$@"\n`)
  writeFileSync(join(project, "capacitylab-events.jsonl"), '{"type":"accepted","seq":2,"run_id":"run_1"}\n')
  const after = async (status: string) => {
    const child = Bun.spawn(["bash", "-c", job.after_script.join("\n")], {
      cwd: project,
      env: { ...at.env, CI_JOB_STATUS: status },
      stdout: "ignore",
      stderr: "ignore",
    })
    await child.exited
  }
  try {
    await after("success")
    expect(stopped()).toBe(false)
    await after("canceled")
    expect(stopped()).toBe(true)
  } finally {
    server.stop(true)
  }
}, 60_000)
