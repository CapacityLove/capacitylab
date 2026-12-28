# Diagnose a load test result

CapacityLab measures a target as a black box from the load generator and returns verifiable numbers. It shows how the application answered, not why. Turning those numbers into an engineering decision requires separating observed facts from hypotheses.

## Three separate sections for every write-up

1. **Observed facts.** Planned rate vs delivered rate, iterations not started (`unsent_slot`, `unsent_dispatch`), request count, error share and status classes (2xx/3xx/4xx/5xx/timeouts), latency percentiles (p50/p95/p99), and the exact target URL, timestamp window and workload used.
2. **Hypotheses.** Suspected bottlenecks (worker count, database locks, cache invalidation, connection pool, upstream rate limit). For every hypothesis, name the observed fact that supports it and **one concrete falsifier** from your own telemetry.
3. **Limitations and gaps.** What was *not* measured (for example: external payment gateway stubbed, small staging dataset, single generator region, no server telemetry). A missing signal is an evidence gap, never a proven cause.

## Check these before blaming the application

- **Was the generator the bottleneck?** If `unsent_slot` > 0 while the target's latency stayed flat and low, the run ran out of in-flight slots: re-run with a higher `--max-vus` (up to 10,000) before drawing conclusions. A stage the generator did not deliver (`unsent_dispatch`, [results.md](/docs/results.md#stage-verdict-against-the-slo)) proves nothing about the target: run again.
- **In a stepped run, read the stage rows.** The summary has one row per stage (`stages[]` in the API): planned and started iterations/s, p50/p95/p99 and error share. A stage whose started rate falls below its planned rate while errors stay low means the target slowed down so much that every in-flight slot was busy at that rate; check `unsent_slot` and `--max-vus` before calling it the target's limit.
- **Were errors functional rather than load-induced?** Read the failures by step ([results.md](/docs/results.md)). A wave of 401/403/404/422/429 or 3xx responses usually means an expired token, WAF/rate-limit block, missing redirect handling, or exhausted test quota — not server overload. Above the last stage the target held, the same statuses can come from load (409 under contention, a 200 with an error body).
- **Did a cache answer instead of the backend?** Read `cache_hits` ([results.md](/docs/results.md)): when a CDN or proxy answered most responses, the run measured the cache. A cache inside the application leaves no header, so a flat p95 on repeating requests is still worth a look.
- **Did `0% errors` hide a meltdown?** Systems with large queues often return `0%` 5xx while p95 climbs to 5–15 seconds and throughput plateaus or drops under lock contention. Always check delivered throughput and p95 alongside error rate.
- **Remember what latency measures.** A response time is from sending the request to reading the whole body, at the generator's location. Connections are reused, so DNS, TCP connect and the TLS handshake count only in the request that opened one; the slow-request examples (`exemplars[]`, [results.md](/docs/results.md#summary-fields)) show them apart. It is neither pure server processing time nor a user's browser render time.

## Correlating with your own telemetry

Without server metrics, logs or traces, the root cause stays unproven.

- Record the exact UTC start and end timestamps of the run and align them with CPU, RAM, database connections/locks, queue depth and error logs. See [monitoring-setup.md](/docs/monitoring-setup.md).
- When running multi-step `LOAD/` scenarios, every request carries `x-capacitylab-load-run-id`, W3C `traceparent`, and W3C `baggage` so you can filter slow traces directly in Grafana Tempo, Jaeger or Datadog.
- Pair observed numbers with architectural patterns in [optimize-by-archetype.md](/docs/optimize-by-archetype.md) and [cache-layers.md](/docs/cache-layers.md).

## Server load vs how a page feels in a browser

An HTTP load test does not execute JavaScript, apply CSS, or load subresources. If the question is how a page *feels* to a real user on a phone, measure browser performance separately with tools you run yourself:

- **Lab run:** `npx lighthouse <url> --output=json` (LCP, CLS, TBT, FCP, TTFB from one synthetic browser visit).
- **Field data:** PageSpeed Insights or the Chrome UX Report (CrUX) API for 28-day real-user p75 (requires sufficient real traffic; absent data means no sample, not a fast page).

Keep browser metrics in their own section labelled with source, form factor and throttling — never mix them into HTTP load-test verdicts.
