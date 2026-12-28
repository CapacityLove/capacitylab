// `--debug --html FILE`: журнал одной страницей без внешних ссылок и сценариев. Тело ответа — текст внутри
// `iframe sandbox`: чужая разметка не исполняется, даже если экранирование когда-нибудь подведёт.
import { Option, Predicate, Schema } from "effect"
import { escapeHtml } from "../shared/analysis/note.js"

type Fields = Readonly<Record<string, unknown>>
const objectOf = (value: unknown): Fields => (Predicate.isObject(value) ? (value as Fields) : {})
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const recordsOf = (journal: string): readonly Fields[] =>
  journal.split("\n").flatMap((line) => Option.toArray(decodeLine(line)).map(objectOf))

const STYLE = `body{font:14px/1.5 system-ui,sans-serif;max-width:70rem;margin:2rem auto;padding:0 1rem}
h2{margin:2rem 0 .5rem;font-size:1.1rem}details{border:1px solid #8886;border-radius:6px;margin:.4rem 0;padding:.4rem .8rem}
summary{cursor:pointer;overflow-wrap:anywhere}.failed>summary{color:#c22}table{border-spacing:0}
th{text-align:left;padding-right:1rem;vertical-align:top;font-weight:500}td{overflow-wrap:anywhere}
iframe{width:100%;height:14rem;border:1px solid #8886;background:#fff}code{font-size:.9em}`

const body = (label: string, value: unknown): string => {
  const { text, bytes, truncated, omitted } = objectOf(value)
  if (typeof text !== "string")
    return bytes === undefined || bytes === 0
      ? ""
      : `<p>${label}: ${escapeHtml(bytes)} bytes, ${escapeHtml(omitted === "mode" ? "not kept (use --debug=full)" : (omitted ?? "not kept"))}</p>`
  // Дважды: первый раз — для документа внутри рамки, второй — для самого атрибута.
  const inside = escapeHtml(`<pre style="white-space:pre-wrap;font-size:12px">${escapeHtml(text)}</pre>`)
  return `<p>${label}: ${escapeHtml(bytes)} bytes${truncated === true ? ", the first part" : ""}</p><iframe sandbox title="${label}" srcdoc="${inside}"></iframe>`
}
const headers = (value: unknown): string =>
  !Array.isArray(value) || value.length === 0
    ? ""
    : `<table>${value.map((pair: unknown) => (Array.isArray(pair) ? `<tr><th>${escapeHtml(pair[0])}</th><td>${escapeHtml(pair[1])}</td></tr>` : "")).join("")}</table>`
const side = (label: string, value: unknown): string => {
  const { headers: list, body: content } = objectOf(value)
  const inside = headers(list) + body(`${label} body`, content)
  return inside === "" ? "" : `<h3>${label}</h3>${inside}`
}
const json = (value: unknown): string => `<pre>${escapeHtml(JSON.stringify(value, undefined, 2))}</pre>`

function recordHtml(record: Fields): string {
  const { type, seq: _seq, t_ms, iter: _iter, ...rest } = record
  if (type === "request") {
    const { step, method, url, status, outcome, timing, sent, received, ...other } = rest
    return `<details${outcome === "failed" ? ' class="failed" open' : ""}><summary><b>${escapeHtml(step)}</b> ${escapeHtml(method)} <code>${escapeHtml(url)}</code> ${escapeHtml(status ?? "no answer")} · ${escapeHtml(Math.round(Number(objectOf(timing)["total"]) || 0))} ms</summary>${side("Sent", sent)}${side("Received", received)}<h3>Details</h3>${json({ timing, ...other })}</details>`
  }
  const { step, outcome, ...other } = rest
  const failed = outcome !== undefined && outcome !== "ok" && outcome !== "completed" && outcome !== "skipped"
  return `<details${failed ? ' class="failed"' : ""}><summary>${escapeHtml(type)} ${escapeHtml(step ?? "")} ${escapeHtml(outcome ?? "")} · at ${escapeHtml(t_ms)} ms</summary>${json(other)}</details>`
}

/** Записанные провалы (`capture`) разделом отчёта `report --html --with-bodies`; тела уже замаскированы движком. */
export function failuresHtml(samples: string): string {
  const requests = recordsOf(samples).filter(({ type }) => type === "request")
  return `
<style>.bodies iframe{width:100%;height:14rem;border:1px solid #8886;background:#fff}.bodies summary{cursor:pointer;overflow-wrap:anywhere}</style>
<section class="bodies"><h2>Failed requests with their bodies</h2><p class="muted">${requests.length} captured. This file holds answers of the target: share it with care.</p>
${requests.map(recordHtml).join("\n")}</section>`
}

/** Журнал страницей; записи незнакомого вида остаются как есть. */
export function journalHtml(journal: string): string {
  const records = recordsOf(journal)
  const starts = new Map(records.flatMap((row) => (row["type"] === "iteration_start" ? [[row["iter"], row]] : [])))
  const iterations = Map.groupBy(
    records.filter(({ iter }) => iter !== undefined),
    ({ iter }) => iter,
  )
  const { run_id: run, started_at: started } = objectOf(records.find(({ type }) => type === "journal"))
  const sections = [...iterations].map(
    ([iter, rows]) =>
      `<section><h2>${escapeHtml(objectOf(starts.get(iter))["workflow"] ?? "")} #${escapeHtml(iter)}</h2>${rows
        .filter(({ type }) => type !== "iteration_start")
        .map(recordHtml)
        .join("\n")}</section>`,
  )
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="script-src 'none'; connect-src 'none'; img-src 'none'; object-src 'none'; form-action 'none'">
<title>Debug journal ${escapeHtml(run ?? "")}</title><style>${STYLE}</style></head>
<body><h1>Debug journal</h1><p>${escapeHtml(run ?? "")} ${escapeHtml(started ?? "")}</p>
${sections.join("\n")}
</body></html>
`
}
