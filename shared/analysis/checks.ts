// Именованные проверки в отчёте и в Markdown: что показать первым и какими словами.
import type { CheckDetail, CheckRow, Summary } from "./summary.js"

export type CheckLine = CheckRow & Readonly<{ operation: string }>
/** Строк проверок в отчёте и в Markdown. */
const REPORT_CHECKS = 50
const MARKDOWN_CHECKS = 10

/** Проверки всех операций: сначала с провалами, больше провалов — выше. */
export function checkLinesOf(summary: Pick<Summary, "operations">): readonly CheckLine[] {
  return (summary.operations ?? [])
    .flatMap(({ operation, checks }) => (checks ?? []).map((check) => ({ ...check, operation })))
    .toSorted((a, b) => b.failed - a.failed)
}

/** Роль проверки в провалах запросов: предупреждение их не вызывает. */
export const checkNote = ({ severity, blamed }: CheckRow): string =>
  severity === "warn" ? "warning" : (blamed ?? 0) > 0 ? `caused ${blamed} failed requests` : ""

/** Таблица проверок отчёта; без проверок — пусто. */
export function renderChecks(summary: Pick<Summary, "operations">, escapeHtml: (text: unknown) => string): string {
  const all = checkLinesOf(summary)
  if (all.length === 0) return ""
  const rows = all
    .slice(0, REPORT_CHECKS)
    .map(
      (check) =>
        `<tr><td><code>${escapeHtml(check.name)}</code><br><span class="muted">${escapeHtml(check.operation)}</span></td><td>${escapeHtml(check.passed)}</td><td>${escapeHtml(check.failed)}</td><td>${escapeHtml((check.skipped ?? 0) + (check.not_run ?? 0))}</td><td>${escapeHtml(checkNote(check))}</td></tr>`,
    )
    .join("\n")
  const more =
    all.length > REPORT_CHECKS ? `<p class="muted">${all.length - REPORT_CHECKS} more checks not shown.</p>` : ""
  return `<h2>Checks</h2>
<table class="checks"><tr><th>Check</th><th>Passed</th><th>Failed</th><th>Not run</th><th></th></tr>
${rows}
</table>
${more}`
}

const WHY: Readonly<Record<CheckDetail["why"], string>> = {
  not_equal: "",
  not_found: "there is no such value",
  unparsable: "the body is not JSON",
  unread: "the body was not read or is over the limit",
  expression_failed: "the expression failed",
  extract_context: "the selector's context is not text",
  extract_transform: "the transform cannot take this value",
  extract_limit: "too many values were found",
  xml_doctype: "XML with a DOCTYPE is not read",
  xml_broken: "the body is not well-formed XML",
  body_truncated: "the body was cut, so its hash is unknown",
  not_a_hash: "the expected value is not a hash of this kind: a weak or multipart ETag is none",
  decode_malformed: "the transform cannot read its input",
  decode_limit: "the result is over the limit of the answer",
  decode_not_string: "the value is not a string",
  decode_not_text: "the result is not UTF-8 text",
}

/** «Ждали и получили» одной строкой: `"price" — /items/0/price == 990; got "990" (string)`. */
export function detailText(detail: CheckDetail): string {
  const { name, selector, condition, expected, actual, actual_type, near, why } = detail
  const expects = [selector, condition === "exists" ? undefined : condition, expected].filter(
    (part) => part !== undefined && !(selector === undefined && name.includes(part)),
  )
  const got = [
    WHY[why],
    actual === undefined ? "" : `got ${actual}${actual_type === undefined ? "" : ` (${actual_type})`}`,
    near === undefined ? "" : `near: ${near}`,
  ].filter((part) => part !== "")
  return `${name}${expects.length === 0 ? "" : ` — ${expects.join(" ")}`}${got.length === 0 ? "" : `; ${got.join("; ")}`}`
}

type FailureExample = Readonly<{ operation: string; trace_id: string; detail: CheckDetail }>
/** По одному примеру на каждую проваленную проверку операции, самые ранние. */
export function failureExamplesOf(summary: Pick<Summary, "exemplars">, limit: number): readonly FailureExample[] {
  const seen = new Set<string>()
  return (summary.exemplars ?? [])
    .toSorted((a, b) => a.at_s - b.at_s)
    .flatMap(({ operation, trace_id, check }) => {
      const key = JSON.stringify([operation, check?.name])
      if (check === undefined || seen.has(key)) return []
      seen.add(key)
      return [{ operation, trace_id, detail: check }]
    })
    .slice(0, limit)
}

/** Что ожидали и что получили; в публичный отчёт не идёт: в нём куски ответов цели. */
export function renderFailureExamples(
  summary: Pick<Summary, "exemplars">,
  escapeHtml: (text: unknown) => string,
): string {
  const examples = failureExamplesOf(summary, REPORT_CHECKS)
  if (examples.length === 0) return ""
  return `<h3>Expected and received</h3>
<ul>
${examples.map(({ operation, trace_id, detail }) => `<li>${escapeHtml(operation)}: <code>${escapeHtml(detailText(detail))}</code> <span class="muted">trace ${escapeHtml(trace_id)}</span></li>`).join("\n")}
</ul>`
}

/** Необязательные выходы, которых в ответах не было; таких нет — пусто. */
export function renderOutputMisses(
  { output_misses: rows = [] }: Pick<Summary, "output_misses">,
  escapeHtml: (text: unknown) => string,
): string {
  if (rows.length === 0) return ""
  const lines = rows
    .slice(0, REPORT_CHECKS)
    .map(
      (row) =>
        `<tr><td><code>${escapeHtml(row.output)}</code><br><span class="muted">${escapeHtml(row.operation)}</span></td><td>${escapeHtml(row.defaulted)}</td><td>${escapeHtml(row.absent)}</td></tr>`,
    )
    .join("\n")
  return `<h3>Optional outputs missing from responses</h3>
<table><tr><th>Output</th><th>Default used</th><th>Left absent</th></tr>
${lines}
</table>`
}

/** Строки Markdown: только проверки с провалами. */
export const failedCheckLines = (summary: Pick<Summary, "operations">, code: (text: string) => string): string[] =>
  checkLinesOf(summary)
    .filter(({ failed }) => failed > 0)
    .slice(0, MARKDOWN_CHECKS)
    .map((check) => {
      const note = checkNote(check)
      return `- \`${code(check.name)}\` (${code(check.operation)}): ${check.failed} failed, ${check.passed} passed${note === "" ? "" : ` — ${note}`}`
    })
