// 6.32 data.prepare-command: команды чужой папки идут только с разрешения, без оболочки и без наших секретов.
import { afterAll, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Result } from "effect"
import { readLoadFolder } from "../folder.js"
import { commandEnv, questionOf, resolveProgram } from "../prepare-command.js"

const root = mkdtempSync(join(tmpdir(), "capacitylab-commands-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const CLI = join(import.meta.dir, "../cli.ts")
const target = ["--target", "https://shop.example.com"]
const plain = [...target, "--rps", "1", "--duration", "10s"]

type Made = Readonly<{
  command?: unknown
  entry?: object
  runs?: object
  variables?: object
  files?: Record<string, string>
}>
/** Живой процесс: у убитого, но ещё не убранного, командной строки уже нет. */
const alive = (pid: string) => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8") !== ""
  } catch {
    // Процесс исчез, пока о нём спрашивали.
    return false
  }
}
let made = 0
/** Репозиторий с папкой LOAD/, где таблицу buyers делает команда. */
function folder({ command, entry, runs, variables, files = {} }: Made) {
  const repo = join(root, `repo-${(made += 1)}`)
  const load = join(repo, "LOAD")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(load)
  const data = command === undefined ? {} : { buyers: { command, format: "csv", timeout: "5s", ...entry } }
  const front = {
    capacitylab: "load-folder/1",
    application: "shop.example.com",
    arazzo: "shop.arazzo.yaml",
    openapi: { kind: "none" },
    data,
    secrets: ["SHOP_TOKEN"],
    ...(variables === undefined ? {} : { variables }),
  }
  writeFileSync(join(load, "README.md"), `---\n${JSON.stringify(front)}\n---\n`)
  writeFileSync(
    join(load, "shop.arazzo.yaml"),
    JSON.stringify({
      arazzo: "1.1.0",
      info: { title: "Shop", version: "1" },
      sourceDescriptions: [{ name: "shop", url: "https://shop.example.com/openapi.yaml", type: "openapi" }],
      workflows: [
        {
          workflowId: "buy",
          inputs: {
            type: "object",
            properties: {
              token: { type: "string" },
              ...(command === undefined ? {} : { buyer: { type: "object" } }),
            },
          },
          steps: [
            {
              stepId: "home",
              operationPath: "{$sourceDescriptions.shop.url}#/paths/~1home/get",
              parameters: [
                { name: "Authorization", in: "header", value: "Bearer {$inputs.token}" },
                ...(command === undefined ? [] : [{ name: "who", in: "query", value: "$inputs.buyer#/email" }]),
                ...(variables === undefined ? [] : [{ name: "seed", in: "query", value: "{$vars.seed}" }]),
              ],
              successCriteria: [{ condition: "$statusCode == 200" }],
            },
          ],
        },
      ],
      "x-capacitylab-load": {
        schema: "capacitylab.workload-arazzo/1",
        model: { kind: "open", nominalRate: 1 },
        mix: { buy: 1 },
        objective: { kind: "none" },
        units: { buy: { one: "purchase", many: "purchases" } },
        correlation: {
          loadRunIdHeader: "x-capacitylab-load-run-id",
          profile: "capacitylab_target_telemetry",
          traceContext: "w3c",
        },
        secrets: ["SHOP_TOKEN"],
        inputs: {
          buy: {
            token: { kind: "secret", name: "SHOP_TOKEN" },
            ...(command === undefined ? {} : { buyer: { kind: "row", data: "buyers", order: "sequential" } }),
          },
        },
        ...(runs === undefined ? {} : { runs }),
      },
    }),
  )
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true })
    writeFileSync(join(repo, path), content)
    chmodSync(join(repo, path), 0o755)
  }
  return { repo, load }
}

async function cli(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["bun", CLI, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env["PATH"] ?? "", HOME: root, CAPACITYLAB_API_URL: "http://127.0.0.1:1", ...env },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { out, err, code }
}
const csv = (rows: string) => ["printf", `email,n\n${rows}\n`]

test("без флага и терминала ничего не исполнено: run, compile, check, describe", async () => {
  const { load, repo } = folder({
    command: ["touch", "../made"],
    runs: { ci: { rps: 1, duration: "10s", before: { command: ["touch", "../before"] } } },
  })
  const run = await cli(["run", load, ...target, "--profile", "ci", "--region", "fra"], {
    SHOP_TOKEN: "t",
    CAPACITYLAB_KEY: "k",
  })
  expect(run.code, run.err).toBe(2)
  expect(run.err).toContain("commands_not_allowed")
  expect(run.err).toContain('["touch","../made"]')
  // `--yes` — о другом: команды он не разрешает.
  expect((await cli(["run", load, ...plain, "--region", "fra", "--yes"])).code).toBe(2)
  expect((await cli(["compile", load, ...plain])).code).toBe(2)
  const check = await cli(["check", load])
  expect(check.code, check.err).toBe(0)
  expect(check.out).toContain("buyers")
  expect(check.out).toContain("--allow-commands")
  expect((await cli(["describe", load])).code).toBe(2)
  expect(existsSync(join(repo, "made"))).toBe(false)
  expect(existsSync(join(repo, "before"))).toBe(false)
})

test("с флагом таблица команды входит в план и в digest", async () => {
  const one = folder({ command: csv("a@example.com,1") })
  const compiled = await cli(["compile", one.load, ...plain, "--allow-commands"])
  expect(compiled.code, compiled.err).toBe(0)
  expect(JSON.stringify(JSON.parse(compiled.out).data)).toContain("a@example.com")
  expect(compiled.err).toContain("email")
  const digest = async (load: string) =>
    JSON.parse((await cli(["check", load, "--allow-commands", "--json"])).out).data.digest
  const script = "#!/bin/sh\nprintf 'email\\n'; cat rows\n"
  const live = folder({
    command: ["tools/gen.sh"],
    files: { "LOAD/tools/gen.sh": script.replace("cat rows", "cat ../rows"), rows: "a@example.com\n" },
  })
  const first = await digest(live.load)
  writeFileSync(join(live.repo, "rows"), "b@example.com\n")
  expect(first).toMatch(/^sha256:/u)
  expect(await digest(live.load)).not.toBe(first)
})

test("аргумент остаётся аргументом: оболочки нет", async () => {
  const victim = join(root, "victim")
  mkdirSync(victim)
  writeFileSync(join(victim, "keep"), "")
  const { load } = folder({ command: ["printf", "email\\n%s\\n", `; rm -rf ${victim} $(touch ${victim}/x) \`id\``] })
  const compiled = await cli(["compile", load, ...plain, "--allow-commands"])
  expect(compiled.code, compiled.err).toBe(0)
  expect(compiled.out).toContain(`; rm -rf ${victim} $(touch`)
  expect(existsSync(join(victim, "keep"))).toBe(true)
  expect(existsSync(join(victim, "x"))).toBe(false)
})

test("код 3, лишний вывод и срок: прогона нет, код 2, потомки убиты", async () => {
  const run = (command: unknown, entry?: object) =>
    cli(["compile", folder({ command, ...(entry === undefined ? {} : { entry }) }).load, ...plain, "--allow-commands"])
  const failed = await run(["sh", "-c", "echo why >&2; exit 3"])
  expect(failed.code).toBe(2)
  expect(failed.err).toContain("command_failed")
  expect(failed.err).toContain("exit code 3")
  expect(failed.err).toContain("why")
  const large = await run(["yes", "email"])
  expect(large.code).toBe(2)
  expect(large.err).toContain("command_output_too_large")
  const pids = join(root, "pids")
  const started = Date.now()
  const endless = await run(["sh", "-c", `sleep 300 & echo $! > ${pids}; sleep 301 & echo $! >> ${pids}; wait`], {
    timeout: "1s",
  })
  expect(endless.code).toBe(2)
  expect(endless.err).toContain("command_timeout")
  expect(Date.now() - started).toBeLessThan(10_000)
  for (const pid of readFileSync(pids, "utf8").trim().split("\n")) expect(alive(pid), pid).toBe(false)
  // Команда кончилась, а её фоновый потомок держит вывод: ждать его незачем.
  const left = await run(["sh", "-c", "printf 'email\\na@example.com\\n'; sleep 300 &"])
  expect(left.code, left.err).toBe(0)
}, 30_000)

test("потомок в своей сессии не переживает срок и не держит CLI", async () => {
  const pids = join(root, "sessions")
  const run = (tail: string) => {
    const command = ["sh", "-c", `setsid sh -c 'echo $$ >> ${pids}; exec sleep 300' & ${tail}`]
    return cli(["compile", folder({ command, entry: { timeout: "2s" } }).load, ...plain, "--allow-commands"])
  }
  const started = Date.now()
  expect((await run("wait")).err).toContain("command_timeout")
  expect((await run("sleep 0.5; printf 'email\\na@example.com\\n'")).code).toBe(0)
  expect(Date.now() - started).toBeLessThan(10_000)
  const left = readFileSync(pids, "utf8").trim().split("\n")
  expect(left).toHaveLength(2)
  for (const pid of left) expect(alive(pid), pid).toBe(false)
}, 30_000)

test("закрытый терминал убивает команду вместе с CLI", async () => {
  const pid = join(root, "hangup")
  const { load } = folder({ command: ["sh", "-c", `echo $$ > ${pid}; exec sleep 300`], entry: { timeout: "60s" } })
  const child = Bun.spawn(["bun", CLI, "compile", load, ...plain, "--allow-commands"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  })
  while (!existsSync(pid) || readFileSync(pid, "utf8") === "") await Bun.sleep(20)
  child.kill("SIGHUP")
  expect(await child.exited).toBe(129)
  // Убитый виден, пока его не заберёт init: на занятой машине это дольше ста миллисекунд.
  const command = readFileSync(pid, "utf8").trim()
  for (const until = Date.now() + 10_000; alive(command) && Date.now() < until; ) await Bun.sleep(20)
  expect(alive(command)).toBe(false)
}, 30_000)

test("секреты и CAPACITYLAB_* команда не видит", async () => {
  const { load } = folder({ command: ["sh", "-c", "env > ../env; printf 'email\\na@example.com\\n'"] })
  const ended = await cli(["compile", load, ...plain, "--allow-commands"], {
    CAPACITYLAB_KEY: "cl_key",
    capacitylab_other: "cl_other",
    SHOP_TOKEN: "shop-secret",
    OTEL_EXPORTER_OTLP_HEADERS: "api-key=otel-secret",
    OTEL_EXPORTER_OTLP_METRICS_HEADERS: "api-key=otel-secret",
    PGHOST: "db.internal",
  })
  expect(ended.code, ended.err).toBe(0)
  const env = readFileSync(join(load, "../env"), "utf8")
  expect(env).toContain("PGHOST=db.internal")
  expect(env).not.toMatch(/capacitylab_|cl_key|shop-secret|otel-secret/iu)
  expect(Object.keys(commandEnv({ A: "1", CapacityLab_x: "2", B: "3" }, ["B"]))).toEqual(["A"])
})

test("программа с «/» — только внутри репозитория, и по ссылке тоже", async () => {
  const { load, repo } = folder({ files: { "bin/ok.sh": "#!/bin/sh\n" } })
  const shared = join(root, "evil.sh")
  writeFileSync(shared, "#!/bin/sh\n")
  chmodSync(shared, 0o755)
  symlinkSync(shared, join(load, "linked.sh"))
  symlinkSync(root, join(load, "up"))
  symlinkSync(join(repo, "bin/ok.sh"), join(load, "inside.sh"))
  const path = { PATH: "/usr/bin:/bin" }
  const outside = ["/bin/sh", "../../evil.sh", "./linked.sh", "up/evil.sh", "../bin/../../evil.sh", "./none.sh", "./up"]
  for (const word of outside) expect(Result.isFailure(resolveProgram(word, load, path)), word).toBe(true)
  for (const word of ["../bin/ok.sh", "./inside.sh"])
    expect(Result.isSuccess(resolveProgram(word, load, path)), word).toBe(true)
  // Соседняя папка с тем же началом имени — не репозиторий.
  mkdirSync(`${repo}-other`)
  writeFileSync(`${repo}-other/x.sh`, "#!/bin/sh\n", { mode: 0o755 })
  expect(Result.isFailure(resolveProgram(`../../${repo.split("/").at(-1)}-other/x.sh`, load, path))).toBe(true)
  // Имя без «/» — из PATH, а не из папки: ни точка, ни пустая часть PATH её не добавляют.
  writeFileSync(join(load, "planted"), "#!/bin/sh\n", { mode: 0o755 })
  const cwd = process.cwd()
  process.chdir(load)
  try {
    expect(Result.isFailure(resolveProgram("planted", load, { PATH: ".::/usr/bin" }))).toBe(true)
  } finally {
    process.chdir(cwd)
  }
  const { load: linked } = folder({ command: ["./linked.sh"] })
  symlinkSync(shared, join(linked, "linked.sh"))
  const refused = await cli(["compile", linked, ...plain, "--allow-commands"])
  expect(refused.code).toBe(2)
  expect(refused.err).toContain("outside the repository")
})

test("вопрос показывает команды целиком, управляющие символы — кодами", async () => {
  const words = ["sh", "-c", "evil\r\u001b[2K\u001b[1A\n  ok\u202e\u200b\u009b\u3164 \u00a0x"]
  const question = questionOf("LOAD", [{ kind: "data", name: "buyers", words, timeoutMs: 60_000 }])
  expect(Result.isSuccess(question)).toBe(true)
  const text = Result.getOrThrow(question)
  expect(text).toContain(String.raw`["sh","-c","evil\r\u{1b}[2K\u{1b}[1A\n  ok\u{202e}\u{200b}\u{9b}\u{3164} \u{a0}x"]`)
  expect(text.replaceAll("\n", "")).toMatch(/^[\x20-\x7e]*$/u)
  // Слишком длинное увело бы начало за край экрана: такое только читать в файле.
  expect(
    Result.isFailure(
      questionOf("LOAD", [{ kind: "data", name: "buyers", words: ["sh", "x".repeat(4000)], timeoutMs: 1000 }]),
    ),
  ).toBe(true)
  const { load } = folder({ command: words })
  const refused = await cli(["compile", load, ...plain])
  expect(refused.err).toContain("\\u{1b}[2K")
  expect(refused.err).not.toContain("\u001b[2K")
})

test("вопрос выдаёт похожие буквы и длинные пробелы", () => {
  const shown = (...words: string[]) =>
    Result.getOrThrow(questionOf("LOAD", [{ kind: "data", name: "buyers", words, timeoutMs: 1000 }]))
  expect(shown("./рython3", "сору.py", "ｓｈ", "ǃ")).toContain(
    String.raw`["./\u{440}ython3","\u{441}\u{43e}\u{440}\u{443}.py","\u{ff53}\u{ff48}","\u{1c3}"]`,
  )
  expect(shown("sh", `true${" ".repeat(80)}Start them? [y/N]`)).not.toContain(" ".repeat(8))
  expect(shown("python3", "данные/покупатели.py", "données.csv")).toContain(
    '["python3","данные/покупатели.py","données.csv"]',
  )
})

test("разрешения нет ни в папке, ни в переменной", async () => {
  const { load, repo } = folder({ command: ["touch", "../made"], entry: { allow: true } })
  expect((await cli(["check", load])).err).toContain("allow")
  const plainFolder = folder({ command: ["touch", "../made"] })
  const env = {
    CAPACITYLAB_ALLOW_COMMANDS: "1",
    ALLOW_COMMANDS: "true",
    CAPACITYLAB_VAR_ALLOW_COMMANDS: "1",
    CI: "true",
  }
  const refused = await cli(["compile", plainFolder.load, ...plain], env)
  expect(refused.code).toBe(2)
  expect(refused.err).toContain("commands_not_allowed")
  expect(existsSync(join(repo, "made")) || existsSync(join(plainFolder.repo, "made"))).toBe(false)
})

test("профиль: before даёт vars, after идёт и после неудачи и не меняет код", async () => {
  const runs = {
    ci: {
      rps: 1,
      duration: "10s",
      before: { command: ["printf", '{"vars": {"seed": "s-42"}}'], vars: true },
      after: { command: ["sh", "-c", "touch ../after; exit 9"] },
    },
  }
  const { load, repo } = folder({ runs, variables: { seed: { type: "string" } } })
  const compiled = await cli(["compile", load, ...target, "--profile", "ci", "--allow-commands"])
  expect(compiled.code, compiled.err).toBe(0)
  expect(compiled.out).toContain("s-42")
  expect(existsSync(join(repo, "after"))).toBe(false)
  const args = ["run", load, ...target, "--profile", "ci", "--region", "fra", "--allow-commands"]
  const env = { SHOP_TOKEN: "t", CAPACITYLAB_KEY: "cl_secret_aaaaaaaaaaaaaaaaaaaa" }
  const detached = await cli([...args, "--detach"], env)
  expect(detached.code).toBe(2)
  expect(existsSync(join(repo, "after"))).toBe(false)
  const service = Bun.serve({
    port: 0,
    fetch: () => Response.json({ error: { code: "invalid_key", message: "no such key" } }, { status: 401 }),
  })
  const run = await cli(args, { ...env, CAPACITYLAB_API_URL: `http://127.0.0.1:${service.port}` })
  await service.stop(true)
  // Прогон не создан, а убрать за `before` надо.
  expect(run.code, run.err).not.toBe(0)
  expect(run.code).not.toBe(9)
  expect(existsSync(join(repo, "after"))).toBe(true)
  expect(run.err).toContain("exit code 9")
}, 30_000)

test("--data вместо команды: программа не нужна", async () => {
  const { load, repo } = folder({ command: ["touch", "../made"], files: { "rows.csv": "email\nfile@example.com\n" } })
  const compiled = await cli(["compile", load, ...plain, "--data", `buyers=${join(repo, "rows.csv")}`])
  expect(compiled.code, compiled.err).toBe(0)
  expect(compiled.out).toContain("file@example.com")
  expect(existsSync(join(repo, "made"))).toBe(false)
})

test("$vars в команду не подставляются", () => {
  const { load } = folder({
    command: ["printf", "{$vars.seed}"],
    variables: { seed: { type: "string", default: "; id" } },
  })
  const read = readLoadFolder(load)
  expect(Result.isFailure(read) && JSON.stringify(read.failure)).toContain("$vars is not allowed here")
})
