# Target monitoring and request correlation

An external load generator tells you **what happened** from the outside (delivered RPS, latency percentiles, error share, dropped iterations). Your own monitoring tells you **why it happened** (saturated workers, database lock waits, GC pauses, cache misses, memory pressure, or a slow third-party API).

Always watch both sides during a run.

## Minimum telemetry to capture on the target

Before starting a test, make sure you can inspect these signals over the exact UTC window of the run:

| Layer | What to watch | What it confirms or refutes |
| --- | --- | --- |
| **Web / app process** | CPU % (against container/VM limit, not host cores), RSS memory, active vs max workers/threads, request queue depth | Worker exhaustion (high latency with unused CPU), CPU saturation, memory leaks or OOM restarts |
| **Reverse proxy / edge** | Active connections, upstream queue/timeouts, cache `HIT`/`MISS`/`STALE` ratio, TLS CPU | Proxy saturation (TLS handshakes or buffering hitting CPU before the app does), cache bypass |
| **Database** | CPU %, I/O wait, active vs idle connections, lock waits (`pg_stat_activity` `wait_event`), slow queries, buffer cache hit ratio | Connection-pool exhaustion, row/event lock serialization, missing indexes, working set spilling to disk |
| **Cache / broker** | Redis/Memcached memory, evictions, hit ratio, queue backlog length (Celery/Sidekiq/BullMQ) | Cache invalidation storms, background jobs stealing CPU/RAM on web nodes, growing async backlogs |
| **Outbound dependencies** | Outbound call duration (`p50`/`p99`), timeout/error rate, retry count | Upstream bottleneck or retry storm (see [external-dependencies.md](/docs/external-dependencies.md)) |

## No monitoring yet: a minimal setup

You need two things: metrics of the target's own resources, kept with timestamps, and the run's UTC window. Pick the lightest option that covers the table above:

| Option | How | Good for |
| --- | --- | --- |
| **Your hosting's built-in graphs** | CPU, memory and network of the VM or container in the provider's console (Yandex Monitoring, Timeweb, Railway, Fly, AWS CloudWatch, …) | A first look in minutes; usually averaged over 1–5 minutes, which can hide a 60-second stage |
| **A per-host agent with local history** | Netdata, installed by its kickstart script on each host: per-second CPU, memory, disk, network, containers, PostgreSQL, Redis and Nginx out of the box | One server or a few, no metrics stack to run |
| **Prometheus + Grafana** | `node_exporter` on each host, `postgres_exporter` / `redis_exporter` / the app's own `/metrics`, Prometheus scraping every 15 s, Grafana dashboards (a managed Grafana Cloud stack works the same) | Several services, long retention, alerts |

**With nothing installed**, for a run you watch: keep these running on the target and save their output with timestamps, then line it up with the run's UTC window:

```bash
vmstat -t 1 | tee vmstat.log                      # CPU, run queue, I/O wait, memory
docker stats --format "{{.Name}} {{.CPUPerc}} {{.MemUsage}}" | while read l; do echo "$(date -u +%T) $l"; done | tee docker.log
psql -c "select state, wait_event_type, count(*) from pg_stat_activity group by 1,2" # repeat each 5-10 s: busy vs idle connections, lock waits
```

**Before, during and after a run:**

- **Before:** 10 minutes of baseline at the same time of day, so the run's rise is visible against normal traffic.
- **During:** the saturation signals from the table: CPU against the container limit, worker or connection pool exhaustion, queue depth, lock waits.
- **After:** whether queues drain and errors stop within a minute or two; work that keeps growing after the load stops is part of the limit.

**For a run nobody watches** (a scheduled night run, [test-environments.md](/docs/test-environments.md#unattended-night-runs-on-production)): the metrics must be **stored** until morning at 15-second resolution or finer, not only drawn on a live dashboard. Take the run's UTC window from `capacitylab-load status sch_…` and the stage times from the report, then read the stored metrics for exactly that window.

## Server metrics in the report

If the metrics are in Prometheus or something that answers its API (VictoriaMetrics, Mimir, Grafana Cloud), name the queries in the scenario, and the report draws them next to the load:

```yaml
x-capacitylab-load:
  serverMetrics:
    url: https://prometheus.example.com
    token: {secret: PROM_TOKEN}
    queries:
      cpu: {query: 'avg(rate(node_cpu_seconds_total{mode!="idle"}[1m])) * 100', unit: percent}
      db_connections: 'sum(pg_stat_activity_count)'
```

- `url` is the address before `/api/v1/query_range`. A way in: `token` (Bearer), `basic: {user, password}` or `headers`; the values are secrets, looked up by name as usual. They are not in the plan, the report or the logs, and the service erases them after its last request.
- 1 to 16 `queries`, named in lower case. `unit` is `percent`, `bytes`, `seconds` or `count`. A query shows its 5 series with the largest mean; the rest are counted ("and 995 more series"), so sum or `topk` a wide one.
- After the run ends the service asks for its time with a minute on both sides, a point every 5 seconds or a 300th of the run. It asks again 30 and 90 seconds later, because the last points come late, so the section fills in within about two minutes: `capacitylab-load status <run-id>` prints it too.
- **Check it before you pay for a run:** `capacitylab-load check LOAD --server-metrics` sends the same queries from your machine for the last 5 minutes and says which of them are empty.
- A query without data never changes the verdict or the exit code. The report says which and why: `unreachable`, `unauthorized`, `bad_query`, `empty`, `too_many_series` (an answer over 5 MiB).
- The report gives the median of every series at each stage. From 30 points on it also says when a series rose together with p95. That is a hint where to look, not a proof of the cause. `capacitylab-load compare` puts the medians of two runs side by side.
- If the clock of the metrics server is off by more than 2 seconds, the series are shifted by the difference and the report says so.
- A cloud run needs a public `https` address; redirects are not followed. A local run asks from your own machine, so `http://localhost:9090` and private addresses work there. A public share link shows the series without their labels.

With `--program` only the first run of the program has the section.

## Correlating test requests in logs and traces

### 1. Exact UTC window (works for every run)

Record the UTC start and end timestamps of the run (including warm-up and ramp steps) and overlay them on your Grafana, Datadog, CloudWatch, Railway or Fly metrics. Even without custom trace headers, aligning the run window against CPU, worker utilization and DB lock graphs immediately narrows down the bottleneck.

### 2. Correlation headers on every run

Every request of a CapacityLab run (`capacitylab-load run ... --cloud`) carries:

- `x-capacitylab-load-run-id`: the run id, the same one the CLI prints and the report URL ends with;
- `traceparent`: W3C Trace Context header;
- `baggage`: W3C Baggage carrying `capacitylab.load_run_id`, `capacitylab.operation_id`, and `capacitylab.stage_id`.

To make traces searchable by run ID in your tracing backend, configure your OpenTelemetry SDK or Collector with a baggage span processor (or record the `x-capacitylab-load-run-id` request header as a span attribute). Then filter directly:

- **Grafana Tempo (TraceQL):** `{ span.capacitylab.load_run_id = "<run-id>" }`
- **Jaeger:** tag `capacitylab.load_run_id=<run-id>`
- **Datadog APM:** `@capacitylab.load_run_id:<run-id>`

To see the load itself in the same backend while the run goes (request rate, latency histograms, the generator's spans as parents of your server spans), export the run there: [otel.md](/docs/otel.md).

### 3. Your own marker header

To tag test traffic with your own label (for example `X-Load-Run: release-2026-12-03-a`) so reverse-proxy access logs and APM can isolate it from normal users, declare it as a `header` parameter on the steps of your `LOAD/` scenario; see [load-format.md](/docs/load-format.md). `x-capacitylab-load-run-id` and the trace headers above are always added and cannot be overridden.

## Common measurement traps

- **Cold starts and container boot:** after restarting containers or restoring a database snapshot, wait for background workers (migrations, Celery/queue workers, JIT/caches) to finish booting and run a brief warm-up before measuring.
- **Host CPU vs container CPU limit:** check container cgroup CPU limits (`--cpus`), not total host cores. A container capped at `2 vCPU` hitting `200%` is completely saturated even on a 32-core host.
- **Background work outliving the test:** check async job queues right after the load stops. A web tier that looks fine for 30 seconds while piling up a 10-minute Celery/worker backlog will fail in a sustained run.
