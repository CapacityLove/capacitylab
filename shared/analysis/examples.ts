// Примеры запросов в отчёте: самые медленные и первые ошибки, со ссылкой на трассу, если она записана.
import { fillLink, type ReportLinks } from "./links.js"
import { escapeHtml } from "./note.js"
import type { Summary } from "./summary.js"

const EXAMPLES_MAX = 50
/** Журналы примера — за минуту до и после него. */
const AROUND_MS = 60_000

type Example = NonNullable<Summary["exemplars"]>[number]
export type LinkContext = Readonly<{ links: ReportLinks | undefined; runId: string; startedAt: number | undefined }>

const anchor = (href: string | undefined, text: string): string =>
  href === undefined
    ? escapeHtml(text)
    : `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`

/** Ссылка на журналы всего прогона; шаблон про шаг или трассу к прогону не подходит. */
export function runLogsLink({ links, runId, startedAt }: LinkContext, durationSeconds: number): string {
  const href = fillLink(links?.logs, {
    run_id: runId,
    ...(startedAt === undefined ? {} : { from: startedAt, to: Math.round(startedAt + durationSeconds * 1000) }),
  })
  return href === undefined ? "" : `<p>${anchor(href, "Logs of the run")}</p>`
}

export function renderExamples({ exemplars = [] }: Pick<Summary, "exemplars">, context: LinkContext): string {
  if (exemplars.length === 0) return ""
  const { links, runId, startedAt } = context
  const byMachine = exemplars.some(({ part }) => part !== undefined)
  const row = (example: Example) => {
    const at = startedAt === undefined ? undefined : Math.round(startedAt + example.at_s * 1000)
    const values = {
      run_id: runId,
      step: example.operation,
      ...(example.stage_id === undefined ? {} : { stage: example.stage_id }),
      ...(at === undefined ? {} : { from: at - AROUND_MS, to: at + AROUND_MS }),
    }
    const trace = example.sampled
      ? anchor(fillLink(links?.trace, { ...values, trace_id: example.trace_id }), example.trace_id)
      : "not recorded"
    const logs = fillLink(links?.logs, { ...values, trace_id: example.trace_id })
    const status = example.error?.code ?? (example.status === 0 ? "" : String(example.status))
    return `<tr><td><code>${escapeHtml(example.operation)}</code></td>${byMachine ? `<td>${example.part === undefined ? "" : example.part + 1}</td>` : ""}<td>${escapeHtml(example.kind === "slow" ? "slow" : "failed")}</td><td>${escapeHtml(example.stage_id ?? "")}</td><td data-at="${example.at_s}">${escapeHtml(Number(example.at_s.toFixed(1)))} s</td><td>${escapeHtml(status)}</td><td>${escapeHtml(Number(example.ms.toFixed(1)))} ms</td><td>${trace}${logs === undefined ? "" : ` · ${anchor(logs, "logs")}`}</td></tr>`
  }
  const more = exemplars.length - EXAMPLES_MAX
  return `<h2>Examples of requests</h2>
<div class="table-scroll"><table class="examples"><tr><th>Step</th>${byMachine ? "<th>Machine</th>" : ""}<th>Kind</th><th>Stage</th><th>At</th><th>Status</th><th>Time</th><th>Trace</th></tr>
${exemplars.slice(0, EXAMPLES_MAX).map(row).join("\n")}
</table></div>${more > 0 ? `<p class="muted">${more} more examples are in the summary.</p>` : ""}`
}
