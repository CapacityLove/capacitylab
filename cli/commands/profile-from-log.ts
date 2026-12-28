// `profile-from-log` (6.16): журнал доступа → доли запросов, пик и профили нагрузки; сети нет, строки не хранятся.
import { closeSync, createReadStream, existsSync, openSync, readSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { pipeline } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { createGunzip } from "node:zlib"
import { Effect, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.js"
import {
  folderOperations,
  LOG_FORMATS,
  lineParser,
  logLimits,
  LogStats,
  mergeLog,
  timeOf,
  type AccessLogReport,
} from "../import/access-log.js"
import { ImportError, importResult, refuse } from "../import/limits.js"
import { checkOut, writeFolder } from "../import/write.js"
import { jsonText, writeResultFile } from "../result-file.js"
import { addData, endWith, warning } from "../output.js"
import { parsed, text } from "../run-options.js"

const GZIP = Buffer.from([0x1f, 0x8b])

function isGzip(path: string): boolean {
  const file = openSync(path, "r")
  try {
    const head = Buffer.alloc(GZIP.length)
    return readSync(file, head) === GZIP.length && head.equals(GZIP)
  } finally {
    closeSync(file)
  }
}

/** Файл целиком через строки; `.gz` узнаётся по первым байтам, строка длиннее предела не копится. */
async function readLog(path: string, stats: LogStats): Promise<void> {
  const source = createReadStream(path, { highWaterMark: 1 << 20 })
  const decoder = new StringDecoder("utf8")
  let tail = ""
  let cut = false
  const take = (chunk: Buffer) => {
    const lines = (tail + decoder.write(chunk)).split("\n")
    tail = lines.pop()!
    for (const [index, line] of lines.entries()) {
      // Конец строки, начало которой уже сосчитано неразобранным.
      if (index === 0 && cut) cut = false
      else stats.add(line.endsWith("\r") ? line.slice(0, -1) : line)
    }
    if (tail.length > logLimits.lineCharacters) {
      if (!cut) stats.add(tail)
      cut = true
      tail = ""
    }
  }
  const stream = isGzip(path) ? pipeline(source, createGunzip(), () => undefined) : source
  for await (const chunk of stream) take(chunk as Buffer)
  if (!cut) stats.add(tail + decoder.end())
}

const percent = (share: number) => `${+(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`
const rate = (value: number) => `${+value.toFixed(value < 10 ? 2 : 0)} requests/s`

function lines(report: AccessLogReport): readonly string[] {
  const { dropped, unparsed, templates, rest, peak } = report
  const parsedLines = Math.max(1, report.lines - unparsed.lines)
  const days = report.minutes / 1440
  return [
    `${days >= 2 ? `${Math.round(days)} days` : `${report.minutes} min`} · ${report.lines} lines · left out: static ${percent(dropped.static / parsedLines)}, bots ${percent(dropped.bots / parsedLines)}, health checks ${percent(dropped.health / parsedLines)}`,
    `peak minute ${rate(peak.rps)} (${peak.minute}) · p95 of minutes ${rate(report.p95.rps)}`,
    ...templates.slice(0, 10).map(({ method, path, share }) => `  ${percent(share).padStart(6)}  ${method} ${path}`),
    ...(templates.length > 10 || rest.requests > 0
      ? [
          `  … ${Math.max(0, templates.length - 10) + rest.templates} more templates, ${percent(templates.slice(10).reduce((sum, { share }) => sum + share, 0) + rest.share)}`,
        ]
      : []),
    ...(report.chains ?? []).slice(0, 5).map(({ steps, sessions }) => `  ${sessions} sessions: ${steps.join(" → ")}`),
    "a log does not see what a CDN answered, nor bodies; a share of requests is not a share of user paths",
  ]
}

const when = (raw: string): Result.Result<number, string> => {
  const time = timeOf(/^\d{4}-\d{2}-\d{2}$/u.test(raw) ? `${raw}T00:00` : raw)
  return time === undefined ? Result.fail("a time such as 2026-10-05T20:00+03:00") : Result.succeed(time.ms)
}
const fieldPairs = (raw: string): Result.Result<Readonly<Record<string, string>>, string> => {
  const pairs = raw.split(",").map((pair) => pair.split("="))
  return pairs.every((pair) => pair.length === 2 && pair[0] !== "" && pair[1] !== "")
    ? Result.succeed(Object.fromEntries(pairs) as Record<string, string>)
    : Result.fail("pairs such as time=ts,method=m,path=p")
}
const count = (raw: string): Result.Result<number, string> =>
  /^[1-9]\d{0,3}$/u.test(raw) ? Result.succeed(Number(raw)) : Result.fail("a whole number from 1 to 9999")

export const profileFromLog = Command.make(
  "profile-from-log",
  {
    file: Argument.String("file").pipe(Argument.withDescription("The access log, plain or .gz")),
    format: Flag.Literals("format", LOG_FORMATS).pipe(
      Flag.withDescription("nginx and apache: the combined or common format, or --log-format"),
      Flag.withDefault("nginx" as const),
    ),
    logFormat: text("log-format", "<string>", "The log_format string of nginx, in single quotes"),
    fields: parsed(
      "fields",
      "<name=field,…>",
      "json: which field is time, method, path (or request), ua, session, e.g. time=ts,method=m,path=p",
      fieldPairs,
    ),
    out: text("out", "<path>", "Write the report (capacitylab.access-log-report/1) to this file"),
    merge: text(
      "merge",
      "<LOAD/>",
      "Set the mix of the workflows the log knows and add the profiles peak-1x, peak-2x, peak-3x",
    ),
    session: text(
      "session",
      "<field>",
      "Show the most frequent chains of requests of one session; its values are not kept",
    ),
    top: parsed("top", "<n>", "Templates in the report (default: 50)", count),
    from: parsed("from", "<time>", "Only lines from this time", when),
    to: parsed("to", "<time>", "Only lines before this time", when),
  },
  Effect.fnUntraced(function* (options) {
    const attempt = <A>(run: () => A) =>
      Effect.mapError(
        Effect.suspend(() => Effect.fromResult(importResult(run))),
        ({ code, message }) => new UsageError({ code, message: `${code}: ${message}` }),
      )
    const { existing, folder, stats } = yield* attempt(() => {
      if (!existsSync(options.file) || !statSync(options.file).isFile())
        refuse("file_unreadable", `Cannot read ${options.file}`)
      if (options.merge !== undefined && !existsSync(options.merge))
        refuse("merge_unreadable", `${options.merge} does not exist`)
      const current = options.merge === undefined ? undefined : checkOut(options.merge, "merge")
      const known = current === undefined ? undefined : folderOperations(current)
      const parse = lineParser({
        format: options.format,
        fields: options.fields ?? {},
        ...(options.logFormat === undefined ? {} : { logFormat: options.logFormat }),
        ...(options.session === undefined ? {} : { session: options.session }),
      })
      return {
        existing: current,
        folder: known,
        stats: new LogStats(parse, known?.operations, {
          ...(options.from === undefined ? {} : { from: options.from }),
          ...(options.to === undefined ? {} : { to: options.to }),
        }),
      }
    })
    // Отказ из середины потока (`log_range`) — тоже ошибка использования.
    yield* Effect.tryPromise({
      try: () => readLog(options.file, stats),
      catch: (error) =>
        new UsageError({
          message:
            error instanceof ImportError
              ? `${error.code}: ${error.message}`
              : `file_unreadable: ${options.file} cannot be read to its end`,
        }),
    })
    const share = stats.lines === 0 ? 1 : stats.bad / stats.lines
    if (share > logLimits.refuseShare)
      return yield* new UsageError({
        message: `log_format: ${stats.bad} of ${stats.lines} lines do not match the format ${options.format} (lines ${stats.badLines.join(", ")}): choose --format or give --log-format`,
      })
    if (stats.requests === 0)
      return yield* new UsageError({
        message: "log_empty: no request is left after static files, bots and health checks",
      })
    if (share > logLimits.warnShare)
      console.error(
        `warning: ${warning("lines_not_understood", `${stats.bad} of ${stats.lines} lines were not understood, e.g. lines ${stats.badLines.join(", ")}`)}`,
      )
    const report = stats.report(options.top ?? 50)
    addData({ profile: report })
    for (const line of lines(report)) console.log(line)
    if (stats.sessionsDropped > 0)
      console.error(`warning: ${warning("sessions_cut", `only the first ${logLimits.sessions} sessions are followed`)}`)
    if (options.out !== undefined) yield* writeResultFile(options.out, `${yield* jsonText(report)}\n`)
    if (existing === undefined || folder === undefined || options.merge === undefined) return
    const dir = options.merge
    const { merged, checked } = yield* attempt(() => {
      const result = mergeLog(existing, folder, stats)
      return { merged: result, checked: writeFolder(resolve(dir), result.files, "merge") }
    })
    if (checked.problem !== undefined) {
      console.error(checked.problem)
      return yield* endWith({ reason: "no_result" })
    }
    console.log(
      `mix: ${merged.matched.join(", ")} from the log${merged.unmatched.length === 0 ? "" : `; not in the log: ${merged.unmatched.join(", ")}`}`,
    )
    console.log(
      folder.closed
        ? "profiles: none, the folder has a closed model and a log gives a rate"
        : `profiles: peak-1x ${+merged.peak.toFixed(3)} iterations/s, peak-2x, peak-3x → capacitylab-load run ${dir} --target <url> --profile peak-1x`,
    )
  }),
).pipe(
  Command.withDescription(
    "Read an access log (nginx, Apache, ALB, CloudFront, JSON) into shares of requests and a peak rate, and put them into a LOAD/ folder",
  ),
)
