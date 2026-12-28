// `import-status` (6.19): что в отчёте импорта ещё ждёт решения; `--resolve` записывает решение человека.
import { join, resolve } from "node:path"
import { Clock, DateTime, Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { FileWriteError, UsageError } from "../errors.js"
import { quotedData } from "../import/foreign-text.js"
import { importResult } from "../import/limits.js"
import { IMPORT_REPORT_FILE, importStatus, type OpenItem, resolveItem } from "../import/status.js"
import { addData, endWith } from "../output.js"
import { jsonText, writeResultFile } from "../result-file.js"
import { optional, text } from "../run-options.js"
import { loadDir } from "./flags.js"

const REASON_CHARACTERS = 500

function itemText({ number, item, disabled }: OpenItem): readonly string[] {
  const { level, code, origin, element, reason, action, ask } = item
  const place = `${origin.file}${origin.line === undefined ? (origin.pointer === "" ? "" : `#${origin.pointer}`) : `:${origin.line}`}`
  return [
    `${number}. ${ask ? "decide " : ""}${level} ${code}  ${place}: ${reason} → ${action}`,
    ...(disabled.length > 0 ? [`   switched off: ${disabled.join(", ")}`] : []),
    ...quotedData(element).map((line) => `   ${line}`),
  ]
}

export const importStatusCommand = Command.make(
  "import-status",
  {
    dir: loadDir,
    resolve: optional(
      Flag.Int("resolve").pipe(
        Flag.withMetavar("<number>"),
        Flag.withDescription(
          "Record the decision about this item, with --reason. Refused while a step of the item is switched off: enable the step or delete it first",
        ),
      ),
    ),
    reason: text(
      "reason",
      "<text>",
      `(--resolve) What was decided, by whom and why, up to ${REASON_CHARACTERS} characters`,
    ),
  },
  Effect.fnUntraced(function* ({ dir, resolve: number, reason }) {
    const folder = resolve(dir)
    const attempt = <A>(run: () => A) =>
      Effect.mapError(
        Effect.suspend(() => Effect.fromResult(importResult(run))),
        ({ code, message }) => new UsageError({ message: `${code}: ${message}` }),
      )
    if ((number === undefined) !== (reason === undefined))
      return yield* new UsageError({ message: "--resolve <number> and --reason <text> go together" })
    let status = yield* attempt(() => importStatus(folder))
    if (number !== undefined && reason !== undefined) {
      const why = reason.trim()
      if (why === "" || why.length > REASON_CHARACTERS)
        return yield* new UsageError({ message: `--reason: 1 to ${REASON_CHARACTERS} characters` })
      const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis))
      const report = yield* attempt(() => resolveItem(status, number, why, at))
      const path = join(folder, IMPORT_REPORT_FILE)
      if (!(yield* writeResultFile(path, `${yield* jsonText(report)}\n`)))
        return yield* new FileWriteError({ message: `Could not write ${path}` })
      status = yield* attempt(() => importStatus(folder))
    }
    const { open, resolved, parts, report } = status
    const asked = open.filter(({ item }) => item.ask).length
    addData({
      open: open.map(({ number: index, item, disabled }) => ({ number: index, ...item, disabled })),
      asked,
      resolved,
      disabled: parts,
      ...(Object.keys(report.omitted).length === 0 ? {} : { omitted: report.omitted }),
    })
    // Сначала то, что решает человек.
    for (const row of open.toSorted((left, right) => Number(right.item.ask) - Number(left.item.ask)))
      for (const line of itemText(row)) console.log(line)
    console.log(`open ${open.length}, of them for a person to decide ${asked} · resolved ${resolved}`)
    if (parts.length > 0)
      console.log(
        `switched off in ${dir}: ${parts.map(({ workflow, step }) => (step === undefined ? workflow : `${workflow}/${step}`)).join(", ")}`,
      )
    if (asked === 0) return
    console.error(
      `import_unresolved: ${asked} item${asked === 1 ? " needs" : "s need"} a person's answer: capacitylab-load import-status ${dir} --resolve <number> --reason "…"`,
    )
    return yield* endWith({ reason: "usage" })
  }),
).pipe(
  Command.withDescription(
    `Say what of an import is still to be decided (exit 2 while something is), from the report in LOAD/${IMPORT_REPORT_FILE}; --resolve records a decision`,
  ),
)
