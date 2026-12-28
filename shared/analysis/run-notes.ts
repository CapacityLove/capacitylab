// Строки итога, одинаковые в отчёте, терминале и Markdown: разогрев, исходы итераций, предупреждения, что убрано из
// сводки, данные потерянной машины. Чистые функции, текст английский.
import { notStartedText } from "./stages"
import type { CustomMetric, MetricCell, Summary, StageSummary, Reduced, RunWarning } from "./summary"

/** 12000 → «12 000». */
export const spaced = (value: number): string => String(Math.round(value)).replace(/\B(?=(\d{3})+$)/gu, " ")
const plural = (count: number, one: string): string => `${spaced(count)} ${one}${count === 1 ? "" : "s"}`
const ms = (value: number): string => `${Math.round(value)} ms`

/** 300 → «5m00s», 30 → «30 s». */
export function spanText(seconds: number): string {
  const whole = Math.round(seconds)
  if (whole < 60) return `${whole} s`
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60]
  const two = (n: number) => String(n).padStart(2, "0")
  return h > 0 ? `${h}h${two(m)}m${two(s)}s` : `${m}m${two(s)}s`
}

/** 3004 → «50:04». */
const clock = (seconds: number): string => {
  const whole = Math.max(0, Math.round(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`
}

/** «measured 5m00s; warm-up excluded: 30 s, 3 000 requests»: какой отрезок стоит за главными числами. */
export function measuredLine(summary: Pick<Summary, "measured">): string | undefined {
  if (summary.measured === undefined) return undefined
  const { seconds, excluded } = summary.measured
  return `measured ${spanText(seconds)}; warm-up excluded: ${spanText(excluded.seconds)}, ${plural(excluded.requests, "request")}`
}

/** Ступень, где больше половины стартов ждали потолка частоты, а не пользователей. */
export function rateCapped(stage: Pick<StageSummary, "rate_capped" | "business_operations" | "outcomes">): boolean {
  const { outcomes } = stage
  const started =
    outcomes === undefined
      ? stage.business_operations
      : outcomes.completed + outcomes.failed + outcomes.refused + outcomes.interrupted + (outcomes.helper_failed ?? 0)
  return (stage.rate_capped ?? 0) * 2 > started
}
export const RATE_CAPPED_TEXT = "the rate ceiling set the pace, not the target"

/**
 * Чем кончились итерации: строка на workflow, где хоть одна не прошла до конца, с шагами обрыва и длительностью
 * прошедших; затем повторы `client.retry`. Прогон без потерь ничего не печатает.
 */
export function outcomeLines(summary: Pick<Summary, "workflows" | "client_retry">): string[] {
  const out = (summary.workflows ?? []).flatMap((row) => {
    if (row.outcomes === undefined) return []
    const { completed, failed, refused, interrupted, helper_failed = 0 } = row.outcomes
    const started = completed + failed + refused + interrupted + helper_failed
    if (completed === started) return []
    const steps = (row.failed_at ?? [])
      .map(({ step, count, code }) => `${step} ${spaced(count)}${code === undefined ? "" : ` ${code}`}`)
      .join(", ")
    const parts = [
      `${spaced(started)} started`,
      `${spaced(completed)} completed`,
      ...(failed === 0 ? [] : [`${spaced(failed)} failed${steps === "" ? "" : ` (${steps})`}`]),
      ...(refused === 0 ? [] : [`${spaced(refused)} refused`]),
      ...(helper_failed === 0 ? [] : [`${spaced(helper_failed)} failed by a helper`]),
      ...(interrupted === 0 ? [] : [`${spaced(interrupted)} cut by the end of the run`]),
    ]
    const took =
      row.completed_ms === undefined || completed === 0
        ? []
        : [`  completed in ${ms(row.completed_ms.med)} median, ${ms(row.completed_ms.p95)} p95`]
    return [`${row.workflow}  ${parts.join(" · ")}`, ...took]
  })
  const retry = summary.client_retry
  return retry === undefined || retry.retried === 0
    ? out
    : [
        ...out,
        `client retries: ${spaced(retry.retried)} retried, ${spaced(retry.recovered)} recovered, ${spaced(retry.exhausted)} exhausted`,
      ]
}

/** «92% of iterations were returning visitors»: сколько итераций продолжили прежнего пользователя. */
export function visitorLines(summary: Pick<Summary, "workflows">): string[] {
  return (summary.workflows ?? []).flatMap(({ workflow, users }) => {
    const total = users === undefined ? 0 : users.started + users.returned
    if (users === undefined || total === 0) return []
    return [
      `${workflow}  ${Math.round((users.returned / total) * 100)}% of iterations were returning visitors (${spaced(users.started)} new)`,
    ]
  })
}

/** «buyers: 1 000 of 1 000 rows used, ran out at 5 s»: расход таблиц, где строка не должна повториться. */
export function dataLines(summary: Pick<Summary, "data">): string[] {
  return (summary.data ?? []).map((row) => {
    const parts = [
      `${spaced(row.used)} of ${plural(row.rows, "row")} used`,
      ...(row.rounds > 1 ? [`${row.rounds} rounds`] : []),
      ...(row.exhausted_at_s === undefined ? [] : [`ran out at ${spanText(row.exhausted_at_s)}`]),
      ...(row.skipped === 0 ? [] : [`${plural(row.skipped, "iteration")} skipped`]),
    ]
    return `${row.workflow}.${row.input}  ${parts.join(" · ")}`
  })
}

/** «orders  3 000 put · 3 000 taken · 12 iterations waited for nothing»: очереди и карты сценариев. */
export function storeLines(summary: Pick<Summary, "stores">): string[] {
  return (summary.stores ?? []).map((row) => {
    const parts = [
      ...(row.seeded === 0 ? [] : [`${spaced(row.seeded)} at the start`]),
      `${spaced(row.put)} put`,
      ...(row.kind === "map" ? [`${spaced(row.hits ?? 0)} found`, `${spaced(row.misses ?? 0)} missing`] : []),
      ...(row.kind === "queue" ? [`${spaced(row.taken)} taken`] : []),
      ...(row.dropped === 0 ? [] : [`${spaced(row.dropped)} dropped (full)`]),
      `${spaced(row.left)} left`,
      ...(row.waiting === 0 ? [] : [`up to ${spaced(row.waiting)} waiting for a value`]),
      ...(row.waited_out === 0 || row.kind === "map" ? [] : [`${spaced(row.waited_out)} found it empty`]),
      ...(row.wait_ms === undefined ? [] : [`wait ${ms(row.wait_ms.med)} median, ${ms(row.wait_ms.p95)} p95`]),
    ]
    return `${row.name}  ${parts.join(" · ")}`
  })
}

/** Шаг `aws.lambda` зовёт функцию сам: шлюз с его ограничениями в замер не вошёл. */
export const directCallLines = ({ operations = [] }: Pick<Summary, "operations">): string[] => {
  const direct = operations.filter(({ path }) => path?.startsWith("/2015-03-31/functions/"))
  return direct.length === 0
    ? []
    : [`${direct.map(({ operation }) => operation).join(", ")}: a direct call, past the API gateway and its limits`]
}
/** «order  10 000 sent · 9 900 delivered · 100 lost · 204 ms median, 209 ms p95»: дошло ли отправленное. */
export const deliveryLines = (summary: Pick<Summary, "deliveries">): string[] =>
  (summary.deliveries ?? []).map((row) => {
    const some = (n: number | undefined, words: string) => (n === undefined || n === 0 ? [] : [`${spaced(n)} ${words}`])
    const parts = [
      `${spaced(row.sent)} sent`,
      `${spaced(row.delivered)} delivered`,
      `${spaced(row.lost)} lost`,
      ...some(row.late, "of them came late"),
      ...(row.latency_ms === undefined ? [] : [`${ms(row.latency_ms.med)} median, ${ms(row.latency_ms.p95)} p95`]),
      ...some(row.duplicates, "came again"),
      ...some(row.duplicate_keys, "not counted: the key was still on its way"),
      ...some(row.foreign, "with a key nobody sent"),
      ...some(row.evicted, "forgotten before the step reported them"),
      ...some(row.pending, "still on their way when the run was cut"),
    ]
    return `${row.name}  ${parts.join(" · ")}`
  })

/** «orders.csv  3 000 rows · 120 KB»: файлы из полученных значений. */
/** «signer  1 200 requests · 3 failed · 205 ms median, 230 ms p95 · busy 41 %»: свои сервисы сценария. */
export const helperLines = (summary: Pick<Summary, "helpers">): string[] =>
  (summary.helpers ?? []).map((row) => {
    const parts = [
      plural(row.requests, "request"),
      ...(row.failed === 0 ? [] : [`${spaced(row.failed)} failed`]),
      ...(row.latency_ms === undefined ? [] : [`${ms(row.latency_ms.med)} median, ${ms(row.latency_ms.p95)} p95`]),
      ...(row.wait_ms === undefined ? [] : [`waited for a place ${ms(row.wait_ms.p95)} p95`]),
      `busy ${Math.round(row.busy_share * 100)} %`,
    ]
    return `${row.name}  ${parts.join(" · ")}`
  })

const SAMPLES_STOPPED: Readonly<Record<string, string>> = {
  max_bytes: "the limit was reached",
  disk_full: "the disk is full",
}

/** «out.jsonl.zst  41 230 rows · 1 034 112 bytes»; пропавшие строки и ранний конец — последней строкой. */
export const sampleFileLines = (summary: Pick<Summary, "samples">): string[] => {
  const { samples } = summary
  if (samples === undefined) return []
  const notes = [
    ...(samples.share === 1
      ? []
      : [`${samples.share * 100} % of the iterations: percentiles of the file are not those of the run`]),
    ...(samples.dropped === 0 ? [] : [`${spaced(samples.dropped)} rows are not in the files`]),
    ...(samples.stopped === undefined
      ? []
      : [`the writing stopped early: ${SAMPLES_STOPPED[samples.stopped] ?? "the disk failed"}`]),
  ]
  return [
    ...samples.files.map((file) => `${file.path ?? "a file"}  ${spaced(file.rows)} rows · ${spaced(file.bytes)} bytes`),
    ...(notes.length === 0 ? [] : [`in all  ${notes.join(" · ")}`]),
  ]
}

/** «s.json.detail.jsonl.gz  12 000 rows · 830 412 bytes»; неполный файл назван таким. */
export const detailLines = (summary: Pick<Summary, "detail">): string[] => {
  const { detail } = summary
  if (detail === undefined) return []
  return (detail.parts ?? [detail]).map((file) =>
    [
      `${file.path ?? "a part of the run"}  ${spaced(file.rows)} rows`,
      `${spaced(file.bytes)} bytes`,
      ...(file.complete ? [] : ["incomplete: seconds are missing, the numbers here are not taken from it"]),
    ].join(" · "),
  )
}

export const captureLines = (summary: Pick<Summary, "captures">): string[] =>
  (summary.captures ?? []).map((file) =>
    [
      `${file.name}.${file.format}  ${spaced(file.rows)} rows`,
      `${spaced(file.bytes)} bytes`,
      ...(file.dropped === 0 ? [] : [`${spaced(file.dropped)} rows over the limit were not written`]),
      ...(file.error === undefined ? [] : [`the file was not saved: ${file.error}`]),
    ].join(" · "),
  )

/** «browse.item  10 rows of 1 000 make 39 % of the choices»: неравные таблицы. */
export const skewLines = (summary: Pick<Summary, "data_skew">): string[] =>
  (summary.data_skew ?? []).map(
    ({ workflow, input, rows, top10_share }) =>
      `${workflow}.${input}  the 10 most frequent of ${plural(rows, "row")} make ${Math.round(top10_share * 100)}% of the choices`,
  )
const NAUGHTY_SHOWN = 10
/** «search.q  string 17 failed 5 times»: номер строки в списке справки. */
export function naughtyLines(summary: Pick<Summary, "naughty">): string[] {
  const rows = summary.naughty ?? []
  return [
    ...rows
      .slice(0, NAUGHTY_SHOWN)
      .map(({ step, input, string, failed }) => `${step}  ${input} string ${string}: ${spaced(failed)} failed`),
    ...(rows.length > NAUGHTY_SHOWN ? [`${rows.length - NAUGHTY_SHOWN} more strings failed`] : []),
  ]
}

/** «buy.order  executed 97 of 100»: шаги с `maxTotal`. */
export const limitLines = (summary: Pick<Summary, "flow_nodes">): string[] =>
  (summary.flow_nodes ?? []).flatMap(({ workflow, step, executed = 0, allowed }) =>
    allowed === undefined ? [] : [`${workflow}.${step}  executed ${spaced(executed)} of ${spaced(allowed)}`],
  )

/** «buy.sale  3 full batches, 1 partial, 300 to 500 at once, waited 1 200 ms (median), within 4 ms»: точки сбора. */
export const gatherLines = (summary: Pick<Summary, "gathers">): string[] =>
  (summary.gathers ?? []).map(({ workflow, step, full, partial, size_min, size_max, wait_ms, spread_ms }) =>
    full + partial === 0
      ? `${workflow}.${step}  nobody came`
      : `${workflow}.${step}  ${spaced(full)} full batches, ${spaced(partial)} partial, ${size_min === size_max ? "" : `${spaced(size_min)} to `}${spaced(size_max)} at once, waited ${spaced(Math.round(wait_ms.med))} ms (median), went on within ${spread_ms} ms`,
  )

/** «shop https://b.example.com  500 iterations, 1 500 requests, …»: адрес, который только падал, назван сломанным. */
export const targetAddressLines = (summary: Pick<Summary, "target_addresses">): string[] =>
  (summary.target_addresses ?? []).map(({ target, url, iterations, requests, failed, latency_ms }) => {
    const head = `${target} ${url}  `
    if (requests === 0) return `${head}no requests`
    const errors = failed === requests ? "every request failed" : `errors ${((failed / requests) * 100).toFixed(2)}%`
    return `${head}${plural(iterations, "iteration")}, ${plural(requests, "request")}, ${errors}, p95 ${spaced(Math.round(latency_ms.p95))} ms`
  })

/** «p1.corp:3128  1 000 requests, 12 did not get through»: прокси перед целями. */
export const proxyLines = (summary: Pick<Summary, "proxies">): string[] =>
  (summary.proxies ?? []).map(
    ({ proxy, requests, failed }) =>
      `${proxy}  ${plural(requests, "request")}, ${failed === 0 ? "all got through" : `${spaced(failed)} did not get through`}`,
  )

/** «run  the cap held the load back: …»: потолок назван, только если ждало больше 1 % запросов или что-то не ушло. */
export const throttleLines = (summary: Pick<Summary, "throttle" | "requests">): string[] =>
  (summary.throttle ?? []).map(({ scope, waited, throttled, wait_ms, queue_max }) => {
    const share = waited / Math.max(1, summary.requests + throttled)
    const lost = throttled === 0 ? "" : `, ${spaced(throttled)} not sent: the queue was full`
    if (throttled === 0 && share <= 0.01) return `${scope}  the cap did not hold the load back`
    return `${scope}  the cap held the load back: ${plural(waited, "request")} waited (${Math.round(share * 100)}%), ${spaced(Math.round(wait_ms.med))} ms in the middle and ${spaced(Math.round(wait_ms.p95))} ms at p95, up to ${spaced(queue_max)} at once${lost}`
  })

/** «500 requests/s asked, 430 sent; 1 200 starts found no free slot»: нагрузка в запросах, если ушло не столько. */
export function requestRateLine(
  summary: Pick<Summary, "request_rate" | "requests" | "business_operations" | "unsent_slot" | "unsent_dispatch">,
): string | undefined {
  const { request_rate: rate, unsent_slot, unsent_dispatch } = summary
  if (rate === undefined) return undefined
  const retried =
    rate.retries === 0 ? "" : `, and ${plural(rate.retries, "client retry").replace(/retrys$/u, "retries")} on top`
  const head = `${rate.target} requests/s asked, ${rate.actual} sent${retried}`
  if (Math.abs(rate.actual - rate.target) <= rate.target * 0.05) return head
  const iterations = summary.business_operations ?? 0
  const unsent = unsent_slot + unsent_dispatch
  const why =
    unsent > 0
      ? `${plural(unsent, "iteration")} not sent: ${unsent_slot > 0 ? "no free slot, the target is slower than the load" : "the generator was late"}`
      : iterations === 0
        ? "no iteration ended"
        : `an iteration sent ${+((summary.requests - rate.retries) / iterations).toFixed(2)} requests on average: check requestsPerIteration`
  return `${head}: ${why}`
}

/** «buy.play  10 000 simulated, 203 failed»: шаги, которые в сеть не ходили. */
export const simulatedLines = (summary: Pick<Summary, "flow_nodes">): string[] =>
  (summary.flow_nodes ?? []).flatMap(({ workflow, step, simulated, simulated_failed = 0 }) =>
    simulated === undefined
      ? []
      : [`${workflow}.${step}  ${spaced(simulated)} simulated, ${spaced(simulated_failed)} failed`],
  )

function warningText({ code, count }: RunWarning): string {
  const n = count === undefined ? "" : spaced(count)
  switch (code) {
    case "no_iterations":
      return "no iteration finished: the run measured nothing"
    case "step_never_ran":
      return count === undefined ? "no iteration reached it" : `0 of ${n} iterations reached it`
    case "requests_identical":
      return `${n === "" ? "all" : n} equal requests, a cache may be answering`
    case "check_never_passed":
      return `its check failed on every one of ${n === "" ? "its" : n} answers`
    case "certificate_expires":
      return `the certificate of the target expires in ${n} days`
    case "through_proxy":
      return `${n} requests went through a proxy: the times include it, and a 502 of its own on an http:// target counts as the target's answer`
    case "clock_skew":
      return `the clock of the machine is ${n} s away from the target's: one-time codes and AWS signatures may be refused`
    case "header_ignored":
      return "a header of LOAD/ was not sent: the engine writes traceparent, tracestate, baggage and the run id itself"
    case "charset_unknown":
      return `${n === "" ? "some" : n} answers name a charset the engine does not know and were read as UTF-8: set charset on the step`
    case "answers_abandoned":
      return `${n === "" ? "many" : n} iterations were cut by the end of the run: their answers are not measured`
    case "helper_busy":
      return `its places were busy ${n} % of the time: the run was held up by the helper, not by the target`
    case "helper_failed":
      return `a helper failed ${n} iterations: not all of the load reached the target`
    case "machines_shared":
      return `${n} parts ran on a machine with another part: they shared its processor, and the load may have been late for that reason`
    case "labels_folded":
      return `about ${n} label combinations are counted together as _other: list the values that matter in labelValues`
  }
}

/**
 * Предупреждения о том, чего прогон не проверил, под заголовком `warnings:`. Шаг, о котором уже говорит находка
 * `cache`, в `requests_identical` не повторяется.
 */
export function warningLines(summary: Pick<Summary, "warnings" | "cache_hits">): string[] {
  const cached = new Set((summary.cache_hits ?? []).filter((row) => row.hits > 0).map((row) => row.operation))
  return (summary.warnings ?? [])
    .filter((row) => row.code !== "requests_identical" || !cached.has(row.step ?? ""))
    .map((row) => {
      const where = [row.workflow, row.step].filter((name) => name !== undefined).join(".")
      return `${row.code.padEnd(20)} ${where === "" ? "" : `${where}: `}${warningText(row)}`
    })
}

/** «Not in totals: wait-ready (4 120 requests, 12 errors: status_503)»: шаги с `measure: off`. */
export function unmeasuredLine(summary: Pick<Summary, "unmeasured_steps">): string | undefined {
  const rows = (summary.unmeasured_steps ?? []).map(({ step, requests, failed, reasons }) => {
    const errors = failed === 0 ? "" : `, ${plural(failed, "error")}: ${Object.keys(reasons ?? {}).join(", ")}`
    return `${step} (${plural(requests, "request")}${errors})`
  })
  return rows.length === 0 ? undefined : `Not in totals: ${rows.join("; ")}`
}

/** Ширина корзины гистограммы scale — погрешность перцентиля: ±(2^(2^-scale) − 1) / 2. */
const precision = (scale: number) => `±${(((2 ** (2 ** -scale) - 1) / 2) * 100).toFixed(1)}%`
const REDUCED: Readonly<Record<string, string>> = {
  series: "series per second",
  timing_hist: "HTTP phases",
  timeline_more: "codes, phases and bytes per second",
  timeline_hist: "latency per second",
  server_timing: "rows of Server-Timing",
  server_timing_hist: "Server-Timing",
  hops: "rows of redirects",
  hops_hist: "redirects",
  workflow_hist: "workflow durations",
  stage_step_hist: "steps of a stage",
  stage_hist: "stages",
  scopes_hist: "conditions",
  run_hist: "the whole run",
  exemplars: "request examples",
  iterations: "examples of iterations",
  labels: "rows of labels",
  labels_hist: "labels",
  custom_hist: "own metrics",
  custom_points: "own metrics per second",
  custom_stages: "rows of own metrics in stages",
  timeline: "timeline points",
  parts: "machines",
  reasons: "failure reasons",
  stage_rows: "rows of steps in stages",
}
const LISTS: ReadonlySet<string> = new Set([
  ...[
    "server_timing",
    "hops",
    "iterations",
    "exemplars",
    "timeline",
    "parts",
    "reasons",
    "stage_rows",
    "labels",
    "custom_stages",
  ],
])

function reducedText({ what, level, was }: Reduced): string {
  const name = REDUCED[what] ?? what
  if (LISTS.has(what)) return level === 0 ? `no ${name}` : `${name}: ${level}${was === undefined ? "" : ` of ${was}`}`
  const whole = ["series", "timeline_more", "custom_points"].includes(what)
  return whole || level < 0
    ? `no ${whole ? name : `histograms of ${name}`}`
    : `percentiles of ${name} ${precision(level)}`
}

/** «Summary cut to fit its limit: …»: чего в сводке нет или что стало грубее. */
export function reducedLine(summary: Pick<Summary, "reduced">): string | undefined {
  const rows = summary.reduced ?? []
  if (rows.length === 0) return undefined
  if (rows.some((row) => row.what === "minimal"))
    return "Summary cut to fit its size limit: only the run's totals and the stage rows are left."
  return `Summary cut to fit its size limit: ${rows.map(reducedText).join(", ")}.`
}

type Region = NonNullable<Summary["regions"]>[number]

/** «lost at 50:04   180 240 requests until then, errors 0.2%, p95 143 ms (partial, not in the totals)». */
export function lostRegionText(region: Region): string {
  const { partial } = region
  if (partial === undefined) return "no result: not in the totals"
  const errors = partial.requests === 0 ? 0 : (partial.failed / partial.requests) * 100
  return `lost at ${clock(partial.until_s)}: ${plural(partial.requests, "request")} until then, errors ${errors.toFixed(1)}%, p95 ${ms(partial.latency_ms.p95)} (partial, not in the totals)`
}

/** 1500 → «1.5 KB». */
export function bytesText(value: number): string {
  const step = value < 1000 ? 0 : Math.min(4, Math.floor(Math.log10(value) / 3))
  return `${step === 0 ? value : (value / 1000 ** step).toFixed(1)} ${["B", "KB", "MB", "GB", "TB"][step]!}`
}

/** «sent 10.3 MB (bodies 10.0 MB, 5.2 MB/s) · received …»: байты сокетов, тела и средний размер ответа. */
export function trafficLine(
  summary: Pick<Summary, "traffic"> & { readonly requests: number; readonly duration_s: number },
): string | undefined {
  const { traffic, requests, duration_s } = summary
  if (traffic === undefined) return undefined
  const way = (verb: string, wire: number, body: number) =>
    `${verb} ${bytesText(wire)} (bodies ${bytesText(body)}${duration_s > 0 ? `, ${bytesText(Math.round(wire / duration_s))}/s` : ""})`
  const media = (traffic.media_in ?? 0) + (traffic.media_out ?? 0)
  return [
    way("sent", traffic.wire_out ?? traffic.body_out, traffic.body_out),
    way("received", traffic.wire_in ?? traffic.body_in, traffic.body_in),
    ...(requests > 0 ? [`average answer ${bytesText(Math.round(traffic.body_in / requests))}`] : []),
    ...(media > 0 ? [`calls ${bytesText(traffic.media_out ?? 0)} out, ${bytesText(traffic.media_in ?? 0)} in`] : []),
  ].join(" · ")
}

/** Соединения с целью: сколько было, кто закрывал, отказы; второй строкой — TLS и DNS. */
export function connectionLines(summary: Pick<Summary, "connections"> & { readonly requests: number }): string[] {
  const c = summary.connections
  if (c === undefined) return []
  const used = c.reused_requests + c.opened
  const share = used === 0 ? 0 : (c.reused_requests / Math.max(used, summary.requests)) * 100
  const names = [
    ...(c.tls_full + c.tls_resumed === 0
      ? []
      : [
          `TLS ${plural(c.tls_full + c.tls_resumed, "handshake")} (${spaced(c.tls_resumed)} resumed)${c.tls_ms === undefined ? "" : `, p95 ${ms(c.tls_ms.p95)}`}`,
        ]),
    ...(c.dns === 0
      ? []
      : [
          `DNS ${plural(c.dns, "lookup")}${c.dns_failed === 0 ? "" : `, ${spaced(c.dns_failed)} failed`}${c.dns_ms === undefined ? "" : `, p95 ${ms(c.dns_ms.p95)}`}`,
        ]),
  ]
  return [
    `open ${spaced(c.open_max)} at peak, ${spaced(c.opened)} opened, reused by ${share.toFixed(1)}% of requests; closed by server ${spaced(c.closed_remote)}, by us ${spaced(c.closed_local)}${closedWhy(c)}; reset ${spaced(c.reset)}, refused ${spaced(c.refused)}${c.timeout === 0 ? "" : `, timed out ${spaced(c.timeout)}`}`,
    ...(c.stream_waited === undefined && c.goaway === undefined
      ? []
      : [
          [
            ...(c.stream_waited === undefined ? [] : [`${plural(c.stream_waited, "call")} waited for a free stream`]),
            ...(c.goaway === undefined ? [] : [`GOAWAY ${spaced(c.goaway)}`]),
          ].join(", "),
        ]),
    ...(names.length === 0 ? [] : [names.join("; ")]),
  ]
}

/** Почему закрыли мы сами, если план ограничил простой или возраст. */
const closedWhy = (c: { readonly closed_idle?: number; readonly closed_age?: number }): string => {
  const why = [
    ...(c.closed_idle === undefined ? [] : [`${spaced(c.closed_idle)} idle`]),
    ...(c.closed_age === undefined ? [] : [`${spaced(c.closed_age)} at maxAge`]),
  ]
  return why.length === 0 ? "" : ` (${why.join(", ")})`
}

const CLOSE_CODES: Readonly<Record<string, string>> = {
  "1000": "normal",
  "1001": "going away",
  "1005": "no code",
  "1006": "connection lost",
  "1008": "policy",
  "1009": "too big",
  "1011": "server error",
  "1012": "restart",
  "1013": "try later",
}
/** «received 1011 (server error) ×10, sent 1000 (normal) ×5»: чем закрывались сокеты. */
export const closeCodesText = (closed: Readonly<Record<string, number>>): string =>
  Object.entries(closed)
    .toSorted(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .map(([key, n]) => {
      if (key === "other") return `other ×${spaced(n)}`
      const [side, code] = [key.startsWith("s") ? "sent" : "received", key.slice(1)]
      return `${side} ${code}${CLOSE_CODES[code] === undefined ? "" : ` (${CLOSE_CODES[code]})`} ×${spaced(n)}`
    })
    .join(", ")

/** Чем стеснён генератор: предел контейнера и секунды, когда процесс держали по квоте. */
export function machineLine(summary: Pick<Summary, "generator">): string | undefined {
  const { cpus, memory_mb, throttled_seconds = 0, throttled_ms_max } = summary.generator ?? {}
  if (cpus === undefined || throttled_seconds === 0) return undefined
  return `Generator: ${cpus} CPU${memory_mb === undefined ? "" : `, ${Math.round(memory_mb)} MB`}; the container's CPU quota held it back in ${throttled_seconds} s, at most ${Math.round(throttled_ms_max ?? 0)} ms in one second`
}

/** «The scenario's own pool set the limit»: соединение ждали дольше, чем у каждой десятой итерации. */
export function poolLines(summary: Pick<Summary, "pools">): string[] {
  return (summary.pools ?? []).flatMap(({ target, size, taken, waited, wait_timeouts, wait_ms }) => {
    const asked = taken + wait_timeouts
    const late = waited + wait_timeouts
    if (asked === 0 || late / asked < 0.1) return []
    return [
      `The pool of ${size} connections to ${target} set the limit, not ${target} itself: ${Math.round((late / asked) * 100)}% of steps waited for a connection, ${ms(wait_ms / late)} on average${wait_timeouts === 0 ? "" : `, and ${spaced(wait_timeouts)} gave up (pool_wait)`}. Raise pool.size to what the application has`,
    ]
  })
}

/** Посредник перед базой раздаёт подготовленные запросы чужим соединениям. */
export function preparedLines(summary: Pick<Summary, "operations">): string[] {
  const steps = (summary.operations ?? []).filter(
    ({ wire }) => (wire?.codes?.["26000"] ?? wire?.codes?.["42P05"] ?? 0) > 0,
  )
  if (steps.length === 0) return []
  return [
    `Prepared statements got lost between connections (${steps.map(({ operation }) => operation).join(", ")}): a pooler such as PgBouncer in transaction mode does that. Write prepare: unnamed in these sql steps`,
  ]
}

/** «sum 500500», «42.0% of 1000», «last 7, 1…1000», «p50 500, p95 950, p99 990, 1…1000»: своя метрика по виду. */
export function metricText(kind: CustomMetric["kind"], cell: MetricCell, unit?: string): string {
  const tail = unit === undefined || unit === "1" ? "" : ` ${unit}`
  const number = (value: number | undefined) => (value === undefined ? "—" : String(Number(value.toPrecision(6))))
  const wrong = cell.invalid === undefined ? "" : `, ${plural(cell.invalid, "value")} not usable`
  if (cell.count === 0) return `no records${wrong}`
  const range = `${number(cell.min)}…${number(cell.max)}${tail}`
  const text = {
    counter: `sum ${number(cell.sum)}${tail}`,
    gauge: `last ${number(cell.last)}, ${range}`,
    rate: `${(((cell.true ?? 0) / cell.count) * 100).toFixed(1)}% true`,
    histogram: `p50 ${number(cell.p50)}, p95 ${number(cell.p95)}, p99 ${number(cell.p99)}, ${range}`,
  }[kind]
  return `${text} (${plural(cell.count, "record")}${wrong})`
}

/** Итерации, которых не дождались после расписания, и темп, который цель не дала выдержать. */
export function endLines(summary: Pick<Summary, "workflows" | "iterations_cut">): string[] {
  const cut = summary.iterations_cut ?? 0
  return [
    ...(cut === 0
      ? []
      : [
          `${plural(cut, "iteration")} still ran when \`drain\` ended and ${cut === 1 ? "was" : "were"} cut: neither an error nor a success`,
        ]),
    ...(summary.workflows ?? []).flatMap(({ workflow, started_at_s: at, not_started: why }) =>
      why !== undefined ? [notStartedText(workflow, why)] : at === undefined ? [] : [`${workflow}  started at ${at} s`],
    ),
    ...(summary.workflows ?? []).flatMap(({ workflow, iterations, pace_missed: missed = 0 }) =>
      missed === 0
        ? []
        : [
            `${workflow}  ${spaced(missed)} of ${plural(iterations, "iteration")} took longer than \`pace\`: the next one started at once`,
          ],
    ),
  ]
}

/** Подготовка и прощание пользователей: стоят отдельно, в числах нагрузки их нет. */
export function userSetupLines(summary: Pick<Summary, "workflows">): string[] {
  return (summary.workflows ?? []).flatMap(({ workflow, user_setup: setup, user_teardown: teardown }) => {
    const failedAt = setup?.failed_at?.[0]
    return [
      ...(setup === undefined
        ? []
        : [
            [
              `${workflow}  user setup: ${plural(setup.runs, "run")}`,
              `${ms(setup.duration_ms.med)} median, ${ms(setup.duration_ms.p95)} p95`,
              ...(setup.renewed === 0 ? [] : [`${spaced(setup.renewed)} renewed`]),
              ...(setup.failed === 0
                ? []
                : [`${spaced(setup.failed)} failed${failedAt === undefined ? "" : ` (most at ${failedAt.step})`}`]),
              ...(setup.users_lost === 0 ? [] : [`${plural(setup.users_lost, "user")} gave up`]),
              `${plural(setup.requests, "request")} not counted in the load`,
            ].join(" · "),
          ]),
      ...(teardown === undefined
        ? []
        : [
            [
              `${workflow}  user teardown: ${plural(teardown.runs, "run")}`,
              ...(teardown.failed === 0 ? [] : [`${spaced(teardown.failed)} failed`]),
              ...(teardown.missed === 0 ? [] : [`${spaced(teardown.missed)} not reached before the run ended`]),
            ].join(" · "),
          ]),
    ]
  })
}
