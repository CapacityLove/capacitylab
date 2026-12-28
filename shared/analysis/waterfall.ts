// Самые долгие и первые неудачные итерации полосами на общей оси: что шло, что стояло и чего ждало.
import { fillLink } from "./links.js"
import type { LinkContext } from "./examples.js"
import { escapeHtml } from "./note.js"
import type { Summary } from "./summary.js"

type Iteration = NonNullable<Summary["iterations"]>[number]
type Span = Iteration["spans"][number]

const PHASES = [
  ["blocked", "waiting for a connection", "hsl(285 35% 45%)"],
  ["dns", "DNS", "hsl(180 45% 35%)"],
  ["connect", "connect", "hsl(38 85% 45%)"],
  ["tls", "TLS", "hsl(330 55% 50%)"],
  ["send", "send", "hsl(60 60% 38%)"],
  ["wait", "wait for the answer", "hsl(210 80% 42%)"],
  ["receive", "receive", "hsl(150 50% 35%)"],
] as const
const UNMEASURED = "hsl(210 10% 62%)"
const STANDING = "hsl(0 0% 60% / 0.35)"
const WAITS: Readonly<Record<string, string>> = {
  retry: "wait before a retry",
  gather: "wait at a gather point",
  room: "wait for the room",
  login: "wait for a token",
  request_cap: "held by the request cap",
}

const time = (value: number): string =>
  value >= 1000 ? `${Number((value / 1000).toFixed(2))} s` : `${Number(value.toFixed(1))} ms`

const kindOf = ({ kind, reason = "" }: Span): string =>
  kind === "wait" ? (WAITS[reason] ?? "wait") : kind === "request" && reason === "resources" ? "resources" : kind

const [LABEL, WIDTH, ROW] = [190, 600, 16]

/** Полосы одной итерации; запрос без фаз — серый целиком: их не мерили. */
function bars({ spans, duration_ms }: Iteration): string {
  const whole = Math.max(duration_ms, ...spans.map((span) => span.start_ms + span.duration_ms), 0.001)
  const wide = (value: number) => (value / whole) * WIDTH
  const rect = (y: number, start: number, length: number, color: string) =>
    `<rect x="${(LABEL + wide(start)).toFixed(1)}" y="${y + 3}" width="${Math.max(0.5, wide(length)).toFixed(1)}" height="${ROW - 6}" fill="${color}"/>`
  const rows = spans.map((span, index) => {
    const y = index * ROW
    const measured = PHASES.flatMap(([phase, name, color]) => {
      const value = span.phases?.[phase]
      return value === undefined ? [] : [{ name, color, value }]
    })
    const standing = span.kind === "pause" || span.kind === "wait"
    let at = span.start_ms
    const parts = measured.map(({ color, value }) => {
      const part = rect(y, at, value, color)
      at += value
      return part
    })
    const note = [
      `${span.step === "" ? "" : `${span.step}: `}${kindOf(span)}, from ${time(span.start_ms)}, ${time(span.duration_ms)}`,
      ...(span.status === undefined ? [] : [`status ${span.status}`]),
      ...(span.reason === undefined || standing ? [] : [span.reason]),
      ...measured.map(({ name, value }) => `${name} ${time(value)}`),
      ...(standing || measured.length > 0 ? [] : ["phases not measured"]),
    ].join(" · ")
    const label = `${span.branch === undefined ? "" : "⑂ "}${span.step}${span.kind === "request" ? "" : ` (${span.kind})`}`
    return `<g><title>${escapeHtml(note)}</title><text x="${LABEL - 6}" y="${y + 12}" text-anchor="end" font-size="10" fill="${span.reason === undefined || standing ? "currentColor" : "hsl(8 70% 45%)"}">${escapeHtml(label.length > 34 ? `${label.slice(0, 33)}…` : label)}</text>${rect(y, span.start_ms, span.duration_ms, standing ? STANDING : UNMEASURED)}${parts.join("")}</g>`
  })
  const height = spans.length * ROW
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Steps of the iteration over time" viewBox="0 0 ${LABEL + WIDTH + 8} ${height + 16}" width="100%" style="max-width:${LABEL + WIDTH + 8}px">${rows.join("")}<text x="${LABEL}" y="${height + 12}" font-size="10" fill="currentColor">0</text><text x="${LABEL + WIDTH}" y="${height + 12}" text-anchor="end" font-size="10" fill="currentColor">${time(whole)}</text></svg>`
}

export function renderWaterfall(
  { iterations = [], exemplars = [] }: Pick<Summary, "iterations" | "exemplars">,
  { links, runId, startedAt }: LinkContext,
): string {
  if (iterations.length === 0) return ""
  const examples = new Set(exemplars.map((example) => example.trace_id))
  const one = (iteration: Iteration) => {
    const at = startedAt === undefined ? undefined : Math.round(startedAt + iteration.at_ms)
    const href = iteration.sampled
      ? fillLink(links?.trace, {
          run_id: runId,
          stage: iteration.stage,
          trace_id: iteration.trace_id,
          ...(at === undefined ? {} : { from: at - 60_000, to: at + 60_000 }),
        })
      : undefined
    const trace = `<code>${escapeHtml(iteration.trace_id)}</code>`
    return `<details${iteration === iterations[0] ? " open" : ""}><summary><code>${escapeHtml(iteration.workflow)}</code> · ${time(iteration.duration_ms)} · ${escapeHtml(iteration.outcome)} · stage ${escapeHtml(iteration.stage)}, at ${time(iteration.at_ms)}</summary>
${bars(iteration)}
<p class="muted">Trace ${href === undefined ? trace : `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${trace}</a>`}${iteration.sampled ? "" : " (not recorded)"}. ${examples.has(iteration.trace_id) ? "Its request is among the request examples." : "None of its requests is among the request examples: those are picked by the time of one request."}${iteration.truncated ? " Only the first 64 parts are kept." : ""}</p></details>`
  }
  return `<section class="waterfall"><h2>Slow and failed iterations</h2>
<p class="muted">The 3 longest iterations of a workflow, counted after the warm-up, and the first 3 that failed. ${PHASES.map(([, name, color]) => `<span style="color:${color}">■</span> ${name}`).join(" ")} <span style="color:${UNMEASURED}">■</span> phase not measured <span style="color:${STANDING}">■</span> pause or wait</p>
${iterations.map(one).join("\n")}</section>`
}
