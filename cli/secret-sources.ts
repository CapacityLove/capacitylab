/**
 * `--secret-source`: откуда взять значения секретов при запуске. Команда идёт без оболочки, на диск ничего не
 * пишется, в ошибке только имя, источник и код: вывод команды и ответ хранилища сами могут быть секретом.
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Effect, Result, Schema } from "effect"
import { credentialsPath } from "./credentials.js"
import { SecretsError } from "./errors.js"
import { parseEnvFile } from "./secrets.js"

const MAX_VALUE_BYTES = 24 * 1024
const COMMAND_MS = 10_000
const URL_MS = 30_000
const URL_TRIES = 3
const RETRY_AFTER_MS = 10_000
const PARALLEL = 8
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

type Vault = Readonly<{
  kind: "url"
  label: string
  url: string
  headers: Readonly<Record<string, string>>
  jsonPath?: string
}>
export type SecretSource =
  | Readonly<{ kind: "env" | "stdin"; label: string }>
  | Readonly<{ kind: "file"; label: string; path: string }>
  | Readonly<{ kind: "cmd"; label: string; args: readonly string[] }>
  | Vault

const httpsOrLocal = (template: string) => {
  const url = URL.parse(template.replaceAll("{name}", "name"))
  return (
    url?.protocol === "https:" ||
    (url?.protocol === "http:" && /^(?:localhost|127\.0\.0\.1|\[::1\])$/u.test(url.hostname))
  )
}

/** Личные настройки CLI, рядом с ключом входа: только здесь у хранилища бывают заголовки. */
const Settings = Schema.Struct({
  secretSources: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        url: Schema.String,
        headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        jsonPath: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\$(?:\.[\w{}-]+)+$/u))),
      }),
    ),
  ),
})
const decodeSettings = Schema.decodeUnknownResult(Schema.fromJsonString(Settings))
export const settingsPath = (env: Readonly<Record<string, string | undefined>> = process.env) =>
  join(dirname(credentialsPath(env)), "settings.json")

/** Слова команды: один раз, с кавычками; подстановок и оболочки нет. */
function commandArgs(text: string): readonly string[] | undefined {
  if ((text.match(/"/gu)?.length ?? 0) % 2 === 1 || (text.match(/'/gu)?.length ?? 0) % 2 === 1) return undefined
  return (text.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/gu) ?? []).map((word) =>
    word.replace(
      /"([^"]*)"|'([^']*)'/gu,
      (_, double: string | undefined, single: string | undefined) => double ?? single ?? "",
    ),
  )
}

export function parseSecretSource(raw: string, settings = settingsPath()): Result.Result<SecretSource, string> {
  const text = raw.trim()
  if (text === "env" || text === "stdin") return Result.succeed({ kind: text, label: text })
  const [, kind, rest = ""] = /^(file|cmd|url):\s*(.+)$/su.exec(text) ?? []
  if (kind === "file") return Result.succeed({ kind, label: "file", path: resolve(rest) })
  if (kind !== undefined && !rest.includes("{name}"))
    return Result.fail(`--secret-source ${kind}: write {name} where the secret's name goes`)
  if (kind === "cmd") {
    const args = commandArgs(rest)
    if (args === undefined || args.length === 0) return Result.fail("--secret-source cmd: the quotes do not match")
    return Result.succeed({ kind, label: "cmd", args })
  }
  if (kind === "url")
    return httpsOrLocal(rest)
      ? Result.succeed({ kind, label: "url", url: rest, headers: {} })
      : Result.fail("--secret-source url: takes an https address")
  if (!/^[\w-]+$/u.test(text))
    return Result.fail(
      "--secret-source takes env, stdin, file:<path>, cmd: <command>, url: <https address> or a name from your settings",
    )
  if (!existsSync(settings)) return Result.fail(`--secret-source ${text}: there is no ${settings}`)
  const decoded = decodeSettings(readFileSync(settings, "utf8"))
  // Причина разбора цитирует файл, а в нём ключи хранилища.
  if (Result.isFailure(decoded))
    return Result.fail(`--secret-source ${text}: ${settings} does not have the expected shape`)
  const vault = decoded.success.secretSources?.[text]
  if (vault === undefined) return Result.fail(`--secret-source ${text}: ${settings} has no secretSources.${text}`)
  if (!httpsOrLocal(vault.url)) return Result.fail(`--secret-source ${text}: url takes an https address`)
  if (!`${vault.url}${vault.jsonPath ?? ""}`.includes("{name}"))
    return Result.fail(`--secret-source ${text}: write {name} in url or jsonPath`)
  return Result.succeed({
    kind: "url",
    label: text,
    url: vault.url,
    headers: vault.headers ?? {},
    ...(vault.jsonPath === undefined ? {} : { jsonPath: vault.jsonPath }),
  })
}

const oneLineEnd = (text: string) => text.replace(/\r?\n$/u, "")

/**
 * Вывод команды; висящую убивает вместе с её детьми. Один из трёх `Bun.spawn` публичного CLI (ещё
 * cli/open-browser.ts и cli/prepare-command.ts): их число и `detached` сверяет cli/public-bundle.ts.
 */
const runCommand = (args: readonly string[]) =>
  Effect.callback<string, string>((resume) => {
    let child: Bun.Subprocess<"ignore", "pipe", "ignore">
    try {
      child = Bun.spawn([...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true })
    } catch {
      resume(Effect.fail("the command did not start"))
      return
    }
    const kill = () => {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
    }
    const finish = (result: Effect.Effect<string, string>) => {
      clearTimeout(timer)
      resume(result)
    }
    const timer = setTimeout(() => {
      kill()
      finish(Effect.fail(`no answer in ${COMMAND_MS / 1000} s`))
    }, COMMAND_MS)
    const read = async () => {
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of child.stdout) {
        size += chunk.length
        if (size <= MAX_VALUE_BYTES + 2) chunks.push(chunk)
      }
      const code = await child.exited
      if (code !== 0) return Effect.fail(`exit code ${child.signalCode === null ? code : "none"}`)
      return size > MAX_VALUE_BYTES + 2
        ? Effect.fail(TOO_LONG)
        : Effect.succeed(oneLineEnd(Buffer.concat(chunks).toString("utf8")))
    }
    read().then(finish, () => finish(Effect.fail("the output of the command could not be read")))
    return Effect.sync(() => {
      clearTimeout(timer)
      kill()
    })
  })
const TOO_LONG = "the value is longer than 24 KiB"

function atPath(body: string, path: string): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return undefined
  }
  for (const key of path.slice(2).split("."))
    value = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined
  return typeof value === "string" ? value : undefined
}

const readUrl = (source: Vault, name: string): Effect.Effect<string | undefined, string> => {
  const attempt = (left: number): Effect.Effect<string | undefined, string> =>
    Effect.tryPromise({
      // Перенаправление увело бы заголовки с ключом на другой адрес.
      try: (signal) =>
        fetch(source.url.replaceAll("{name}", encodeURIComponent(name)), {
          headers: source.headers,
          redirect: "error",
          signal,
        }),
      catch: () => "no answer",
    }).pipe(
      Effect.flatMap((response): Effect.Effect<string | undefined, string> => {
        if ((response.status === 429 || response.status >= 500) && left > 1) {
          const asked = Number(response.headers.get("retry-after") ?? "0.5") * 1000
          return Effect.andThen(Effect.sleep(Math.min(RETRY_AFTER_MS, asked >= 0 ? asked : 500)), attempt(left - 1))
        }
        if (response.status === 404) return Effect.succeed(undefined)
        if (!response.ok) return Effect.fail(`HTTP ${response.status}`)
        return Effect.tryPromise({ try: () => response.text(), catch: () => "the answer broke off" }).pipe(
          Effect.flatMap((body) => {
            if (source.jsonPath === undefined) return Effect.succeed(body)
            const value = atPath(body, source.jsonPath.replaceAll("{name}", name))
            return value === undefined ? Effect.fail("the answer has no text at jsonPath") : Effect.succeed(value)
          }),
        )
      }),
    )
  return Effect.timeoutOrElse(attempt(URL_TRIES), {
    duration: URL_MS,
    orElse: () => Effect.fail(`no answer in ${URL_MS / 1000} s`),
  })
}

/** Значения stdin: объект JSON «имя → строка», читается один раз. */
const readStdin = Effect.gen(function* () {
  if (process.stdin.isTTY)
    return yield* Effect.fail("nothing is piped in: printf '%s' \"$JSON\" | capacitylab-load ...")
  const text = yield* Effect.tryPromise({ try: () => stdinText(), catch: () => "stdin cannot be read" })
  const values = decodeValues(text)
  return Result.isSuccess(values) ? values.success : yield* Effect.fail('stdin takes a JSON object {"NAME": "value"}')
})
const decodeValues = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))
export async function stdinText(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString("utf8")
}

export type FoundSecret = Readonly<{ value: string; source: string }>

/** Значения имён по порядку источников; пустое — смотрим дальше, сбой источника — отказ. */
export const findSecrets = Effect.fnUntraced(function* (
  names: readonly string[],
  sources: readonly SecretSource[],
  env: Readonly<Record<string, string | undefined>>,
): Effect.fn.Return<ReadonlyMap<string, FoundSecret>, SecretsError> {
  if (sources.filter(({ kind }) => kind === "stdin").length > 1)
    return yield* new SecretsError({ message: "--secret-source stdin is given twice" })
  const fail = (source: SecretSource, name: string) => (why: string) =>
    new SecretsError({ message: `Secret ${name} from ${source.label}: ${why}` })
  const piped = sources.find(({ kind }) => kind === "stdin")
  const fromStdin =
    piped === undefined
      ? {}
      : yield* Effect.mapError(readStdin, (why) => new SecretsError({ message: `stdin: ${why}` }))
  const read = (source: SecretSource, name: string): Effect.Effect<string | undefined, string> => {
    switch (source.kind) {
      case "env":
        return Effect.succeed(env[name])
      case "stdin":
        return Effect.succeed(fromStdin[name])
      case "file":
        return Effect.try({
          try: () => {
            const own = source.path.includes("{name}")
            const path = source.path.replaceAll("{name}", name)
            if (own && !existsSync(path)) return undefined
            const text = readFileSync(path, "utf8")
            return own ? oneLineEnd(text) : parseEnvFile(text)[name]
          },
          catch: () => "the file cannot be read",
        })
      case "cmd":
        return runCommand(source.args.map((arg) => arg.replaceAll("{name}", name)))
      case "url":
        return readUrl(source, name)
    }
  }
  const one = Effect.fnUntraced(function* (
    name: string,
  ): Effect.fn.Return<readonly [string, FoundSecret] | undefined, SecretsError> {
    if (!NAME.test(name)) return yield* new SecretsError({ message: `"${name}" is not a secret name` })
    for (const source of sources) {
      const value = yield* Effect.mapError(read(source, name), fail(source, name))
      if (value === undefined || value === "") continue
      if (Buffer.byteLength(value) > MAX_VALUE_BYTES) return yield* fail(source, name)(TOO_LONG)
      return [name, { value, source: source.label }] as const
    }
    return undefined
  })
  const found = yield* Effect.forEach(names, one, { concurrency: PARALLEL })
  return new Map(found.filter((entry) => entry !== undefined))
})
