// `import`: чужой сценарий → LOAD/ и отчёт о том, что не перенеслось. Сети нет, чужой код не запускается.
import { fstatSync, readSync, existsSync } from "node:fs"
import { basename, join, relative, resolve } from "node:path"
import { Effect, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { UsageError } from "../errors.js"
import { capabilityTable } from "../import/capabilities.js"
import { parseRules } from "../import/correlate.js"
import { detectFormat } from "../import/detect.js"
import { FORMATS, type FormatOptions } from "../import/format.js"
import { formats } from "../import/formats.js"
import { importLimits, importResult, refuse } from "../import/limits.js"
import { parseReplacement, replacementLines } from "../import/parametrize.js"
import { runImport, type Imported } from "../import/pipeline.js"
import type { ImportReport, ReportItem } from "../import/report.js"
import { IMPORT_REPORT_FILE, importStatus } from "../import/status.js"
import {
  checkOut,
  neighboursOf,
  readSources,
  writeFolder,
  writeSecrets,
  type Checked,
  type OutMode,
} from "../import/write.js"
import { jsonText, writeResultFile } from "../result-file.js"
import { addData, endWith } from "../output.js"
import { optional, parsed, repeated, text, toggle } from "../run-options.js"

const PRINTED_ITEMS = 20
const PRINTED_LINKS = 6
const READ_CHUNK = 64 * 1024

/** Весь stdin в пределах одного файла. */
function readStdin(): Uint8Array {
  if (fstatSync(0).isCharacterDevice()) refuse("stdin_empty", "`-` reads the source from stdin: pipe it in")
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const chunk = Buffer.alloc(READ_CHUNK)
    const size = readSync(0, chunk, 0, READ_CHUNK, null)
    if (size === 0) return Buffer.concat(chunks)
    total += size
    if (total > importLimits.fileBytes) refuse("file_too_large", "stdin holds more than one file may")
    chunks.push(chunk.subarray(0, size))
  }
}

function parsePauses(raw: string): Result.Result<FormatOptions["pauses"], string> {
  if (raw === "none" || raw === "recorded") return Result.succeed(raw)
  const match = /^(\d+(?:\.\d+)?)(ms|s)?-(\d+(?:\.\d+)?)(ms|s)$/u.exec(raw)
  const toMs = (value: string, unit: string | undefined) => Math.round(Number(value) * (unit === "ms" ? 1 : 1000))
  if (match !== null) {
    const minMs = toMs(match[1]!, match[2] ?? match[4])
    const maxMs = toMs(match[3]!, match[4])
    if (minMs <= maxMs) return Result.succeed({ minMs, maxMs })
  }
  return Result.fail("none, recorded or a range such as 1s-3s")
}

/** `ИМЯ=значение` повторяемого флага. */
function pairs(flag: string, values: readonly string[]): Readonly<Record<string, string>> {
  return Object.fromEntries(
    values.map((value) => {
      const at = value.indexOf("=")
      if (at <= 0) refuse("flag_syntax", `--${flag}: write <name>=<value>`)
      return [value.slice(0, at), value.slice(at + 1)]
    }),
  )
}

const flags = {
  files: Argument.String("file").pipe(
    Argument.withDescription("1-20 files; `-` reads stdin (with --from)"),
    Argument.variadic({ min: 1, max: importLimits.files }),
  ),
  from: optional(
    Flag.Literals("from", FORMATS).pipe(
      Flag.withDescription("The format; without it the content decides, not the extension"),
    ),
  ),
  out: Flag.String("out").pipe(
    Flag.withMetavar("<dir>"),
    Flag.withDescription("The LOAD/ folder to write; one that is not empty needs --merge or --force"),
  ),
  merge: toggle("merge", "Add to the folder in --out: workflows of the same name are replaced, everything else stays"),
  force: toggle("force", "Replace the LOAD/ folder in --out (its results/ stay)"),
  strict: toggle("strict", "Exit with code 2 when anything was lost; the folder is written all the same"),
  secretsOut: text(
    "secrets-out",
    "<path>",
    "Write the secret values found in the source to this new file (mode 0600, added to .gitignore)",
  ),
  report: text("report", "<path>", "Write the report (capacitylab.import-report/1) to this file"),
  host: repeated("host", "<name>", "Keep the requests to this host only (repeatable)"),
  include: repeated(
    "include",
    "<mask>",
    "Keep the requests whose path matches: * within a segment, ** across segments (repeatable)",
  ),
  exclude: repeated("exclude", "<mask>", "Drop the requests whose path matches (repeatable)"),
  withStatic: toggle("with-static", "Keep images, styles, scripts and fonts of a recording"),
  keepUserAgent: toggle("keep-user-agent", "Keep the User-Agent header of the source"),
  replace: repeated(
    "replace",
    "<value>=<table>.<column>",
    "Put the value in data/<table> and read it from there in every step (repeatable); @<file> reads such pairs from a file",
  ),
  with: repeated("with", "<path>", "Postman: an environment or globals file (repeatable)"),
  folder: text("folder", "<path>", "Postman: only this folder of the collection, e.g. Shop/Checkout"),
  tag: repeated("tag", "<name>", "OpenAPI: only operations with this tag (repeatable)"),
  operation: repeated("operation", "<operationId>", "OpenAPI: only this operation (repeatable)"),
  path: repeated("path", "<mask>", "OpenAPI: only paths that match, e.g. /orders/** (repeatable)"),
  pauses: parsed(
    "pauses",
    "<none|recorded|A-B>",
    "HAR: pauses between actions: as recorded (default), none, or a range such as 1s-3s",
    parsePauses,
  ),
  splitPage: toggle("split-page", "HAR: a workflow for each page instead of one for the file"),
  parallel: toggle("parallel", "HAR: send the requests that overlap in the recording together"),
  collapseRedirects: toggle(
    "collapse-redirects",
    "HAR: a redirect and the request it led to become one step that follows it",
  ),
  correlate: text(
    "correlate",
    "<rules.yaml>",
    "Values that a request takes from an earlier answer, by your rules: [{name, from: {step?, pointer|header|css|regex}, to: {header|query|field|path}}]; a rule wins over a guess",
  ),
  noCorrelate: toggle("no-correlate", "Do not look for values that a request takes from an earlier answer"),
  pair: text(
    "pair",
    "<second.har>",
    "HAR: a second recording of the same path: what is equal in both is a constant, what differs is a link or a question",
  ),
  collapseRepeats: toggle("collapse-repeats", "HAR: keep one of several equal requests in a row (polling)"),
  options: text("options", "<path>", "k6: the output of `k6 inspect script.js` or metadata.json of an archive"),
  requests: text("requests", "<har>", "k6: take the requests from this recording, and the load from the k6 settings"),
  env: repeated("env", "<NAME=value>", "k6: the value of __ENV.NAME for load settings and conditions (repeatable)"),
  property: repeated("property", "<name=value>", "JMeter: a property as with jmeter -J (repeatable)"),
}

/** Одна строка записи отчёта. */
const itemLine = ({ code, level, origin, element, reason, action, dependents }: ReportItem) => {
  const place = `${origin.file}${origin.line === undefined ? (origin.pointer === "" ? "" : `#${origin.pointer}`) : `:${origin.line}`}`
  const what = element.split("\n")[0]!.slice(0, 80)
  const steps =
    dependents === undefined
      ? ""
      : ` [${dependents.slice(0, 3).join(", ")}${dependents.length > 3 ? `, +${dependents.length - 3}` : ""}]`
  return `${level.padEnd(7)} ${code}  ${place}  ${what}: ${reason} → ${action}${steps}`
}

/** `token of post_login → header authorization in 14 steps (sure)`. */
function linkLines({ correlations, unsourced = [] }: ImportReport): readonly string[] {
  const steps = (count: number) => `${count} step${count === 1 ? "" : "s"}`
  const more = (count: number) => (count > PRINTED_LINKS ? ` · +${count - PRINTED_LINKS} more in the report` : "")
  const links = correlations
    .toSorted((left, right) => Number(right.confidence === "sure") - Number(left.confidence === "sure"))
    .slice(0, PRINTED_LINKS)
    .map(({ from, to, confidence, needs }) => {
      const places = [...new Set(to.map(({ place }) => place))]
      const verdict = needs !== undefined ? `not moved: ${needs}` : confidence === "sure" ? "sure" : "a question"
      return `${from.step}: ${from.selector} → ${places.slice(0, 2).join(", ")}${places.length > 2 ? `, +${places.length - 2}` : ""} in ${steps(new Set(to.map(({ step }) => step)).size)} (${verdict})`
    })
  return [
    ...(links.length === 0 ? [] : [`links: ${links.join(" · ")}${more(correlations.length)}`]),
    ...(unsourced.length === 0
      ? []
      : [
          `without a source: ${unsourced
            .slice(0, PRINTED_LINKS)
            .map(({ place, steps: count }) => `${place} in ${steps(count)}`)
            .join(" · ")}${more(unsourced.length)}`,
        ]),
  ]
}

function reportLines(report: ImportReport, imported: Imported): readonly string[] {
  const { totals, items, hosts, secrets, literals, source } = report
  const steps = imported.lowered.workflows.length
  // Потери и то, что решает человек, — первыми.
  const rank = (item: ReportItem) => (item.level === "lost" ? 0 : 2) + (item.ask ? 0 : 1)
  const ordered = [...items].sort((left, right) => rank(left) - rank(right))
  return [
    `${source.format}: ${totals.moved} step${totals.moved === 1 ? "" : "s"} in ${steps} workflow${steps === 1 ? "" : "s"}`,
    `moved ${totals.moved} · changed ${totals.changed} · lost ${totals.lost} · secrets ${secrets.length}`,
    ...(hosts.length > 1 || hosts.some(({ decision }) => decision !== "kept")
      ? [
          `hosts: ${hosts.map(({ host, requests, decision, source: name }) => `${host} ${requests} ${decision === "kept" ? `kept${name === undefined ? "" : ` (${name})`}` : `removed: ${decision.replace("_", " ")}`}`).join(" · ")}`,
        ]
      : []),
    ...linkLines(report),
    ...ordered.slice(0, PRINTED_ITEMS).map(itemLine),
    ...(ordered.length > PRINTED_ITEMS ? [`… ${ordered.length - PRINTED_ITEMS} more: --report <path> or --json`] : []),
    ...(literals.length > 0
      ? [
          `the same in every iteration: ${literals
            .slice(0, 5)
            .map(({ step, place }) => `${step} ${place}`)
            .join(", ")}${literals.length > 5 ? `, +${literals.length - 5}` : ""} (--replace <value>=<table>.<column>)`,
        ]
      : []),
  ]
}

/** Путь, который README принимает как адрес описания: не выше одного `../`. */
const README_PATH = /^(?!.*\/\.\.\/)(?:\.\.\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u

const fromImport = <A>(run: () => A) =>
  Effect.mapError(
    Effect.suspend(() => Effect.fromResult(importResult(run))),
    ({ code, message }) => new UsageError({ code, message: `${code}: ${message}` }),
  )

export const importCommand = Command.make(
  "import",
  flags,
  Effect.fnUntraced(function* (options) {
    const { out } = options
    const stdinOnly = options.files.includes("-")
    if (stdinOnly && options.from === undefined)
      return yield* new UsageError({ message: "`-` needs --from: stdin has no name to tell the format by" })
    if (options.merge && options.force)
      return yield* new UsageError({ message: "--merge and --force exclude each other" })
    if (options.secretsOut !== undefined && existsSync(resolve(options.secretsOut)))
      return yield* new UsageError({
        message: `--secrets-out ${options.secretsOut} already exists and is not overwritten: name a new file`,
      })
    if (options.noCorrelate && (options.correlate !== undefined || options.pair !== undefined))
      return yield* new UsageError({ message: "--no-correlate excludes --correlate and --pair" })
    const mode: OutMode = options.merge ? "merge" : options.force ? "force" : "new"
    const imported = yield* fromImport(() => {
      const existing = checkOut(out, mode)
      const sources = readSources(options.files, stdinOnly ? readStdin() : undefined)
      const [only] = sources
      const beside = sources.length === 1 && only?.path !== undefined ? relative(resolve(out), resolve(only.path)) : ""
      return runImport(
        sources.map(({ file, path }) => ({
          file,
          format: options.from ?? detectFormat(file),
          neighbours: neighboursOf(path),
        })),
        {
          formats,
          table: capabilityTable,
          format: {
            environments: readSources(options.with).map(({ file }) => file),
            ...(options.folder === undefined ? {} : { folder: options.folder }),
            ...(README_PATH.test(beside) ? { descriptionPath: beside } : {}),
            tags: options.tag,
            operations: options.operation,
            paths: options.path,
            pauses: options.pauses ?? "recorded",
            splitPage: options.splitPage,
            collapseRepeats: options.collapseRepeats,
            collapseRedirects: options.collapseRedirects,
            parallel: options.parallel,
            ...(options.options === undefined ? {} : { k6Options: readSources([options.options])[0]!.file }),
            ...(options.requests === undefined ? {} : { requests: readSources([options.requests])[0]!.file }),
            env: pairs("env", options.env),
            properties: pairs("property", options.property),
          },
          filter: {
            hosts: options.host,
            include: options.include,
            exclude: options.exclude,
            withStatic: options.withStatic,
          },
          keepUserAgent: options.keepUserAgent,
          correlation: {
            off: options.noCorrelate,
            ...(options.correlate === undefined
              ? {}
              : { rules: readSources([options.correlate]).flatMap(({ file }) => parseRules(file.text, file.name)) }),
            ...(options.pair === undefined
              ? {}
              : {
                  pair: {
                    file: readSources([options.pair])[0]!.file,
                    format: "har",
                    neighbours: neighboursOf(options.pair),
                  },
                }),
          },
          replacements: options.replace
            .flatMap((pair) =>
              pair.startsWith("@")
                ? readSources([pair.slice(1)]).flatMap(({ file }) => replacementLines(file.text))
                : [pair],
            )
            .map(parseReplacement),
          ...(existing === undefined ? {} : { existing }),
        },
      )
    })
    const { report, secrets, files } = imported
    const followed = join(resolve(out), IMPORT_REPORT_FILE)
    // Новый отчёт стёр бы нерешённое прежнего импорта.
    if (options.merge && options.report !== undefined && resolve(options.report) === followed && existsSync(followed)) {
      const { open } = yield* fromImport(() => importStatus(resolve(out)))
      if (open.some(({ item }) => item.ask))
        return yield* new UsageError({
          message: `import_unresolved: ${followed} still has items to decide: finish them (capacitylab-load import-status ${out}) or write this report to another --report`,
        })
    }
    const checked: Checked = writeFolder(out, files, mode)
    addData(report)
    const reportText = `${yield* jsonText(report)}\n`
    if (options.report !== undefined) yield* writeResultFile(options.report, reportText)
    const say = (line: string) => console.log(line)
    if (checked.problem !== undefined && !checked.allDisabled) {
      const beside = `${resolve(out)}.import-report.json`
      yield* writeResultFile(beside, reportText)
      console.error(
        `import_output_invalid: the imported folder does not pass check, so it is not written. This is a bug of the import, not of your file; the report is in ${beside}`,
      )
      console.error(checked.problem)
      return yield* endWith({ reason: "no_result" })
    }
    for (const line of reportLines(report, imported)) say(line)
    if (secrets.size > 0) {
      if (options.secretsOut === undefined)
        say(
          `secrets: ${[...secrets.keys()].join(", ")} (their values are not written anywhere: --secrets-out <file> keeps them)`,
        )
      else {
        const missed = writeSecrets(options.secretsOut, secrets)
        const empty = [...secrets].filter(([, value]) => value === "").map(([name]) => name)
        say(`secrets: ${[...secrets.keys()].join(", ")} → ${options.secretsOut} (0600)`)
        if (empty.length > 0) say(`  without a value in the source: ${empty.join(", ")}`)
        if (missed.length > 0) say(`  several lines, set them in the environment: ${missed.join(", ")}`)
      }
    }
    if (checked.allDisabled) {
      console.error(
        `every step is switched off, so there is nothing to run yet: read the reasons in ${out} and enable what the test needs`,
      )
      return yield* endWith({ reason: "usage" })
    }
    const engine = checked.cloud === undefined ? "" : " --engine blood"
    say(`check: OK → capacitylab-load check ${basename(out) === out ? `./${out}` : out}${engine}`)
    if (checked.cloud !== undefined) say(`  runs only locally on the new engine: ${checked.cloud}`)
    if (options.report !== undefined && resolve(options.report) === followed && report.items.length > 0)
      say(`what is left to decide → capacitylab-load import-status ${out}`)
    if (options.strict && report.totals.lost > 0) {
      console.error(`--strict: ${report.totals.lost} lost`)
      return yield* endWith({ reason: "usage" })
    }
  }),
).pipe(
  Command.withDescription(
    "Turn a HAR recording, a Postman collection, an OpenAPI description, curl commands, a JMeter plan, a k6 script or an Artillery scenario into a LOAD/ folder, with a report of what did not fit; no network, nothing is executed",
  ),
)
