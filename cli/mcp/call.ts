// Вызов инструмента MCP — та же команда этого CLI с `--json`, своим процессом: итог, предупреждения и stdout
// у команды одни на процесс, а сервер отвечает на несколько вызовов сразу и в stdout пишет только протокол.
import { Effect, Schema } from "effect"
import { COMMAND_DATA } from "../output-schema.js"

export type Envelope = Readonly<{
  reason: string
  exit_code: number
  error?: Readonly<{ code: string; message: string }>
  warnings: readonly unknown[]
  data?: Readonly<Record<string, unknown>>
}>
const envelopeOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** Программа одним файлом зовёт себя; пакет — свой файл через Bun, без .env и bunfig.toml чужой папки, как его первая строка. */
const self = () =>
  /^(?:\/\$bunfs\/|[A-Z]:[\\/]~BUN)/u.test(Bun.main)
    ? [process.execPath]
    : [process.execPath, "--no-env-file", "--config=/dev/null", Bun.main]

/** `detached` — запуск прогона: отмена вызова его не трогает, ответ сервиса уже может быть в пути. */
export const callCli = (command: keyof typeof COMMAND_DATA, args: readonly string[], root: string, detached: boolean) =>
  Effect.callback<Envelope>((resume) => {
    const child = Bun.spawn([...self(), ...command.split(" "), ...args, "--json"], {
      cwd: root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    void Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(
      ([out, err, code]) => {
        const line = envelopeOf(out.trim().split("\n").at(-1) ?? "")
        resume(
          Effect.succeed(
            line._tag === "Some" && typeof line.value === "object" && line.value !== null
              ? (line.value as Envelope)
              : {
                  reason: "internal",
                  exit_code: code,
                  error: { code: "no_answer", message: `The command printed no answer: ${err.trim().slice(-500)}` },
                  warnings: [],
                },
          ),
        )
      },
    )
    return detached ? Effect.void : Effect.sync(() => child.kill())
  })
