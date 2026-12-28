/**
 * Команды подготовки данных папки LOAD/ (6.32). Папка бывает чужой, поэтому команда идёт только с
 * `--allow-commands` или после ответа в терминале на вопрос с её полным текстом; ни папка, ни переменная
 * окружения этого разрешения не дают. Оболочки нет, программа с «/» — только из репозитория, наших секретов в её
 * окружении нет. Третий и последний `Bun.spawn` публичного CLI: его место сверяет cli/public-bundle.ts.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { Effect, Result, Schema, Scope } from "effect"
import { type FolderCommand, loadFolderBounds } from "./contracts/index.js"
import { UsageError } from "./errors.js"
import { warning } from "./output.js"
import { readSitemap, sitemapTable } from "./sitemap.js"

type Env = Readonly<Record<string, string | undefined>>
type Shown = Pick<FolderCommand, "kind" | "name" | "words" | "timeoutMs">

/** Печатная ASCII и буквы письменностей слева направо; остальное меняло бы вид текста на экране. */
const PLAIN =
  /^(?:[ -~]|(?!\p{Default_Ignorable_Code_Point})(?=\p{L})[\p{sc=Latin}\p{sc=Cyrillic}\p{sc=Greek}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])$/u
/** Кириллица и греческие, неотличимые от латиницы: слово из одних таких букв читалось бы как другое имя. */
const TWINS = /^[асеорхуѕіјһԁԛԝӏѵАВЕКМНОРСТУХЅІЈΑΒΕΖΗΙΚΜΝΟΡΤΥΧανορικυχϲϳ]+$/u
/** Латинская буква со знаком (é, ñ, ß) видна сразу, а «ı», «ǃ» и широкие «ｓｈ» — нет. */
const ACCENTED = /^(?:[À-ÿ]|[A-Za-z]\p{M}+)$/u
const SHORT: Readonly<Record<string, string>> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" }
const coded = (text: string) => Array.from(text, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`).join("")
/** Буквы подряд: чужое письмо рядом с ASCII или целиком из двойников — кодами. */
function letters(run: string) {
  const hidden = /[A-Za-z]/u.test(run) || TWINS.test(run)
  return run.replace(/[^A-Za-z]/gu, (char) => {
    const clear = /\p{sc=Latin}/u.test(char) ? ACCENTED.test(char) || ACCENTED.test(char.normalize("NFD")) : !hidden
    return clear && PLAIN.test(char) ? char : coded(char)
  })
}
/** Длинный ряд пробелов — тоже кодами: он увёл бы конец команды за край экрана. */
const quoted = (word: string) =>
  `"${word.replace(/ {8,}|\p{L}+|[^\p{L}]/gu, (part) => SHORT[part] ?? (/^\p{L}/u.test(part) ? letters(part) : PLAIN.test(part) ? part : coded(part)))}"`

const lineOf = ({ kind, name, words, timeoutMs }: Shown) =>
  `  ${kind === "data" ? "data" : `${kind} of the profile`} ${quoted(name).slice(1, -1)}: [${words.map(quoted).join(",")}] (up to ${timeoutMs / 1000} s)`
export const commandLines = (commands: readonly Shown[]) => commands.map(lineOf)
const QUESTION_CHARACTERS = 2000

/** Вопрос с полным текстом команд; отказ — когда он так длинен, что начало ушло бы за край экрана. */
export function questionOf(dir: string, commands: readonly Shown[]): Result.Result<string, string> {
  const text = [
    `The folder ${quoted(dir)} starts programs on this computer, with your rights:`,
    ...commands.map(lineOf),
    "Start them?",
  ].join("\n")
  return text.length > QUESTION_CHARACTERS
    ? Result.fail("the commands are too long to show in a question: read them in the folder, then add --allow-commands")
    : Result.succeed(text)
}

const refused = (why: string, commands: readonly Shown[]) =>
  new UsageError({
    code: "commands_not_allowed",
    message: ["commands_not_allowed: nothing was started, " + why, ...commands.map(lineOf)].join("\n"),
  })

/** Окружение команды: без `CAPACITYLAB_*`, ключей приёмников OTLP и секретов сценария. */
export function commandEnv(env: Env, secrets: readonly string[]): Record<string, string> {
  const hidden = new Set(secrets)
  return Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) =>
      value === undefined || /^(?:capacitylab_|otel_exporter_otlp_(?:\w+_)?headers$)/iu.test(name) || hidden.has(name)
        ? []
        : [[name, value]],
    ),
  )
}

/** Ближайшая папка с `.git` над LOAD/; без неё — сама LOAD/. */
function repositoryOf(dir: string): string {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at
    if (dirname(at) === at) return dir
  }
}

/** Файл программы. Путь сверяется после раскрытия ссылок и «..», и запускается именно раскрытый. */
export function resolveProgram(word: string, dir: string, env: Env): Result.Result<string, string> {
  if (!word.includes("/") && !word.includes(sep)) {
    // Пустая часть PATH и относительный путь — это папка LOAD/: программу в неё мог положить её автор.
    const path = (env["PATH"] ?? "").split(delimiter).filter(isAbsolute).join(delimiter)
    const found = path === "" ? null : Bun.which(word, { PATH: path })
    return found === null || !isAbsolute(found) ? Result.fail(`no program ${quoted(word)} in PATH`) : runnable(found)
  }
  try {
    const home = realpathSync(dir)
    const root = repositoryOf(home)
    const file = realpathSync(resolve(home, word))
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep))
      return Result.fail(
        `${quoted(word)} is outside the repository: name a program of PATH or a file of the repository`,
      )
    return statSync(file).isFile() ? runnable(file) : Result.fail(`${quoted(word)} is not a file`)
  } catch {
    return Result.fail(`no file ${quoted(word)}`)
  }
}
/** `.bat` и `.cmd` Windows запускает через оболочку: аргументы перестали бы быть аргументами. */
const runnable = (file: string) =>
  /\.(?:bat|cmd)$/iu.test(file) ? Result.fail(`${quoted(file)} runs in a shell`) : Result.succeed(file)

/** Метка в окружении команды: по ней видны потомки, ушедшие из группы через `setsid`. */
const MARK = "LOAD_COMMAND_ID"
/** Убивает помеченных, пока они есть: между списком и сигналом потомок мог породить ещё одного. */
function killMarked(mark: string) {
  if (process.platform !== "linux") return
  for (let round = 0; round < 10; round += 1) {
    const found = readdirSync("/proc").filter((pid) => {
      try {
        return /^\d+$/u.test(pid) && readFileSync(`/proc/${pid}/environ`, "latin1").includes(`${MARK}=${mark}\0`)
      } catch {
        return false // Уже кончился или чужой.
      }
    })
    if (found.length === 0) return
    for (const pid of found)
      try {
        process.kill(Number(pid), "SIGKILL")
      } catch {
        // Уже кончился.
      }
  }
}

type Failure = Readonly<{ code: string; why: string }>

/** Вывод команды. Срок, лишний вывод, прерывание и её собственный конец убивают всю группу, вместе с потомками. */
const outputOf = (program: string, { words, timeoutMs }: Shown, cwd: string, env: Record<string, string>) =>
  Effect.callback<Buffer, Failure>((done) => {
    const mark = crypto.randomUUID()
    let child: Bun.Subprocess<"ignore", "pipe", "inherit">
    try {
      child = Bun.spawn([program, ...words.slice(1)], {
        cwd,
        env: { ...env, [MARK]: mark },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
        detached: true,
      })
    } catch {
      done(Effect.fail({ code: "command_failed", why: "it did not start" }))
      return
    }
    const kill = () => {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        // Группы уже нет.
      }
      killMarked(mark)
    }
    const reader = child.stdout.getReader()
    const stop = () => {
      clearTimeout(timer)
      process.off("SIGHUP", hangup)
      kill()
      // Уцелевший потомок держал бы вывод открытым, а с ним и CLI.
      reader.cancel().catch(() => {})
    }
    // Закрытый терминал: Effect ловит только SIGINT и SIGTERM.
    const hangup = () => {
      stop()
      process.exit(129)
    }
    process.once("SIGHUP", hangup)
    const finish = (result: Effect.Effect<Buffer, Failure>) => {
      stop()
      done(result)
    }
    const timer = setTimeout(
      () => finish(Effect.fail({ code: "command_timeout", why: `no end in ${timeoutMs / 1000} s, it was stopped` })),
      timeoutMs,
    )
    // Фоновый потомок держал бы вывод открытым и после конца команды.
    void child.exited.then(kill)
    const read = async () => {
      const chunks: Uint8Array[] = []
      let size = 0
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        size += part.value.length
        if (size > loadFolderBounds.dataFileBytes)
          return Effect.fail({
            code: "command_output_too_large",
            why: `more than ${loadFolderBounds.dataFileBytes / 2 ** 20} MiB of output`,
          })
        chunks.push(part.value)
      }
      const code = await child.exited
      if (code === 0 && child.signalCode === null) return Effect.succeed(Buffer.concat(chunks))
      return Effect.fail({
        code: "command_failed",
        why: child.signalCode === null ? `exit code ${code}` : `stopped by ${child.signalCode}`,
      })
    }
    read().then(finish, () => finish(Effect.fail({ code: "command_failed", why: "its output could not be read" })))
    return Effect.sync(stop)
  })

/** Что можно команде CLI: `ask` — вопрос в терминале; `run` — ещё `before` и `after` профиля, конец — в этой области; `left` — CLI не ждёт конца. */
export type CommandsAllowed = Readonly<{ allow: boolean; ask: boolean; run?: Scope.Scope; left?: boolean }>
/** Вывод команд одного вызова CLI: ключ — вид, имя и слова. */
export type Prepared = Readonly<{ tables: ReadonlyMap<string, Buffer>; vars?: Readonly<Record<string, unknown>> }>
export const commandKey = ({ kind, name, words }: Pick<FolderCommand, "kind" | "name" | "words">) =>
  JSON.stringify([kind, name, words])

const Printed = Schema.fromJsonString(
  Schema.Struct({ vars: Schema.Record(Schema.String, Schema.Union([Schema.Finite, Schema.String, Schema.Boolean])) }),
)
const decodePrinted = Schema.decodeUnknownResult(Printed, { onExcessProperty: "error" })

/** Уже готовый вывод: `check` читает папку по разу на окружение, а команда идёт один раз. */
const finished = new Map<string, Buffer>()

/** Спрашивает и исполняет команды папки; `before` — первой, `after` — когда закроется область прогона. */
export const prepareFolder = Effect.fnUntraced(function* (
  dir: string,
  all: readonly FolderCommand[],
  secrets: readonly string[],
  { allow, ask, run, left }: CommandsAllowed,
): Effect.fn.Return<Prepared, UsageError> {
  const wanted = all.filter(({ kind, vars }) => kind === "data" || run !== undefined || vars === true)
  if (left === true && wanted.some(({ kind }) => kind === "after"))
    return yield* new UsageError({
      message:
        "`after` of the profile runs when the run ends: drop --detach, --at, --when-window-opens and --program, or `after`",
    })
  const fresh = wanted.filter((command) => command.sitemap === undefined && !finished.has(dir + commandKey(command)))
  if (!allow && fresh.length > 0) {
    // Вопрос виден, только если терминал и на входе, и на выходе.
    if (!ask || !process.stdin.isTTY || !process.stdout.isTTY)
      return yield* refused("the folder starts programs. Read them and add --allow-commands:", fresh)
    const question = questionOf(dir, fresh)
    if (Result.isFailure(question)) return yield* refused(`${question.failure}:`, fresh)
    if (!confirm(question.success)) return yield* refused("as you answered:", fresh)
  }
  const env = commandEnv(process.env, secrets)
  const start = Effect.fnUntraced(function* (command: FolderCommand): Effect.fn.Return<Buffer, UsageError> {
    const key = dir + commandKey(command)
    const known = finished.get(key)
    if (known !== undefined) return known
    if (command.sitemap !== undefined) {
      const rows = yield* Effect.mapError(
        readSitemap(command.name, command.words[0]!, command.sitemap),
        (why) => new UsageError({ code: "sitemap_failed", message: `sitemap_failed: ${why}` }),
      )
      const table = sitemapTable(rows)
      finished.set(key, table)
      return table
    }
    const fail = ({ code, why }: Failure) => new UsageError({ code, message: `${code}: ${why}\n${lineOf(command)}` })
    const program = resolveProgram(command.words[0]!, dir, process.env)
    if (Result.isFailure(program)) return yield* fail({ code: "command_failed", why: program.failure })
    const output = yield* Effect.mapError(outputOf(program.success, command, dir, env), fail)
    finished.set(key, output)
    return output
  })
  const after = wanted.find(({ kind }) => kind === "after")
  if (run !== undefined && after !== undefined)
    yield* Scope.addFinalizer(
      run,
      Effect.matchEager(start(after), {
        onFailure: ({ message }) => console.error(`warnings: ${warning("after_failed", message)}`),
        onSuccess: (output) => void process.stderr.write(output),
      }),
    )
  let vars: Prepared["vars"]
  const tables = new Map<string, Buffer>()
  for (const command of wanted.toSorted(
    (left, right) => Number(left.kind !== "before") - Number(right.kind !== "before"),
  )) {
    if (command.kind === "after") continue
    const output = yield* start(command)
    if (command.kind === "data") tables.set(commandKey(command), output)
    else if (command.vars === true) {
      const printed = decodePrinted(output.toString("utf8"))
      if (Result.isFailure(printed))
        return yield* new UsageError({
          code: "command_failed",
          message: `command_failed: it has \`vars: true\` and must print {"vars": {"name": "value"}} and nothing else\n${lineOf(command)}`,
        })
      vars = printed.success.vars
    } else process.stderr.write(output)
  }
  return { tables, ...(vars === undefined ? {} : { vars }) }
})
