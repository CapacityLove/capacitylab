// Страница `--live`: одна строка HTML без внешних адресов. Данные приходят из /events, конец прогона заменяет её отчётом.
import { escapeHtml } from "../shared/analysis/note.js"

/** Код страницы. Всё от движка попадает в неё через textContent: имена шагов — чужой текст. */
const SCRIPT = `
const $ = (id) => document.getElementById(id), NS = "http://www.w3.org/2000/svg";
let points = [];
const n = (v) => v === undefined || v === null ? "—" : Math.round(v).toLocaleString("en").replaceAll(",", "\\u202f");
const ms = (v) => v === undefined || v === null ? "—" : v < 10 ? v.toFixed(1) : n(v);
const clock = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
const el = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text !== undefined) e.textContent = text; return e; };
const top_ = (v) => { const p = 10 ** Math.floor(Math.log10(v || 1)); return [1, 2, 5, 10].map((x) => x * p).find((x) => x >= v) ?? 10 * p; };
function chart(id, series) {
  const svg = $(id), W = svg.clientWidth || 600, H = 150, L = 48, B = 18;
  svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.replaceChildren();
  const from = points[0]?.elapsed_s ?? 0, to = Math.max(from + 1, points.at(-1)?.elapsed_s ?? 1);
  const max = top_(Math.max(0, ...series.flatMap((s) => s.of.map((p) => p[1]))));
  const x = (t) => L + (t - from) / (to - from) * (W - L - 8), y = (v) => 8 + (1 - v / max) * (H - B - 8);
  for (const f of [0, 0.5, 1]) { svg.append(el("line", { x1: L, x2: W - 8, y1: y(max * f), y2: y(max * f), class: "grid" }), el("text", { x: L - 6, y: y(max * f) + 4, "text-anchor": "end" }, n(max * f))); }
  svg.append(el("text", { x: L, y: H - 3 }, clock(from)), el("text", { x: W - 8, y: H - 3, "text-anchor": "end" }, clock(to)));
  for (const s of series) svg.append(el("polyline", { class: s.name, points: s.of.map((p) => x(p[0]).toFixed(1) + "," + y(p[1]).toFixed(1)).join(" ") }));
}
function draw(now) {
  const rate = (k) => points.slice(1).map((p, i) => [p.elapsed_s, Math.max(0, p[k] - points[i][k]) / Math.max(1, p.elapsed_s - points[i].elapsed_s)]);
  chart("rate", [{ name: "sent", of: rate("sent") }, { name: "failed", of: rate("failed") }]);
  chart("p99", [{ name: "sent", of: points.map((p) => [p.elapsed_s, p.p99_ms]) }]);
  chart("flight", [{ name: "sent", of: points.map((p) => [p.elapsed_s, p.in_flight]) }]);
  if (!now) return;
  $("time").textContent = clock(now.elapsed_s ?? 0); $("total").textContent = n(now.sent); $("bad").textContent = n(now.failed);
  $("share").textContent = now.sent > 0 ? (100 * now.failed / now.sent).toFixed(2) + " %" : "—";
  $("state").textContent = now.stopping ? "Stopping" : "Running";
  $("steps").replaceChildren(...(now.operations ?? []).map((o) => { const r = document.createElement("tr"); for (const v of [o.operation, n(o.sent), n(o.failed), ms(o.p50_ms), ms(o.recent_p95_ms ?? o.p95_ms), ms(o.p99_ms)]) { const c = document.createElement("td"); c.textContent = v; r.append(c); } return r; }));
}
const on = new EventSource("/events");
on.addEventListener("history", (e) => { points = JSON.parse(e.data); draw(); });
on.addEventListener("progress", (e) => { const now = JSON.parse(e.data), p = points.at(-1); if (!p || now.elapsed_s > p.elapsed_s) points.push(now); draw(now); });
on.addEventListener("report", (e) => { on.close(); const html = JSON.parse(e.data); document.open(); document.write(html); document.close(); });
on.onerror = () => { $("state").textContent = "No connection to the run"; };
`

const STYLE = `
:root{color-scheme:light dark;--line:#8884;--main:#2563eb;--bad:#dc2626}
body{font:14px/1.5 system-ui,sans-serif;max-width:960px;margin:24px auto;padding:0 16px}
h1{font-size:18px;overflow-wrap:anywhere}h2{font-size:14px;margin:20px 0 4px}
dl{display:flex;flex-wrap:wrap;gap:8px 32px;margin:0}dt{opacity:.7}dd{margin:0;font-size:20px;font-variant-numeric:tabular-nums}
svg{display:block;width:100%;height:150px;font-size:11px;fill:currentColor}.grid{stroke:var(--line)}
polyline{fill:none;stroke-width:1.5}.sent{stroke:var(--main)}.failed{stroke:var(--bad)}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%}td,th{padding:4px 8px;text-align:right;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
td:first-child,th:first-child{text-align:left}.key::before{content:"";display:inline-block;width:12px;height:2px;margin:0 6px 4px 0;background:var(--main)}.key.bad::before{background:var(--bad)}
`

export const LIVE_PAGE = (title: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>
<h1>${escapeHtml(title)}</h1>
<dl><div><dt>State</dt><dd id="state" aria-live="polite">Waiting for the first second</dd></div><div><dt>Time</dt><dd id="time">—</dd></div>
<div><dt>Requests</dt><dd id="total">—</dd></div><div><dt>Failed</dt><dd id="bad">—</dd></div><div><dt>Share of failed</dt><dd id="share">—</dd></div></dl>
<h2>Requests a second</h2><div><span class="key">sent</span> &nbsp; <span class="key bad">failed</span></div><svg id="rate" role="img" aria-label="Requests a second"></svg>
<h2>p99 since the start, ms</h2><svg id="p99" role="img" aria-label="p99 since the start in milliseconds"></svg>
<h2>In flight</h2><svg id="flight" role="img" aria-label="Iterations in flight"></svg>
<h2>Steps</h2><div class="table"><table><thead><tr><th>Step</th><th>Requests</th><th>Failed</th><th>p50, ms</th><th>p95 now, ms</th><th>p99, ms</th></tr></thead><tbody id="steps"></tbody></table></div>
<script>${SCRIPT}</script></body></html>
`
