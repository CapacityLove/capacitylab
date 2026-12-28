# Live export to your OpenTelemetry backend

A cloud run can send its load live to your user's own OTLP receiver: an OpenTelemetry Collector,
Grafana Cloud, Honeycomb, Datadog or Prometheus with OTLP ingestion. The load then sits on one time
axis with the target's own metrics and traces while the run goes, and each slow or failed request
of the generator is the parent span of the target's server span.

## Turning it on

With the standard OpenTelemetry variables of your user's environment, for one run:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp.example.com OTEL_EXPORTER_OTLP_HEADERS="api-key=…" \
  capacitylab-load run ./LOAD --target https://staging.example.com --otel
```

Or with the scenario, for every run, in `x-capacitylab-load`:

```yaml
x-capacitylab-load:
  telemetry:
    otlp:
      endpoint: https://otlp.example.com     # base address: /v1/metrics and /v1/traces are added
      headers:
        api-key: {secret: OTLP_API_KEY}      # the value is a secret, passed at run time
    traces:
      exportRatio: 0.01                      # default 1 %
      propagateSampled: 1                    # default 1
```

- **Header values are secrets.** `OTLP_API_KEY` comes from the environment or `--secrets-file`, like any
  other secret ([load-format.md §6](/docs/load-format.md#6-secrets)); with `--otel` each value of
  `OTEL_EXPORTER_OTLP_HEADERS` (`name=value` pairs, values percent-encoded) travels the same way. The
  plan names only the secret slot, and no log, report or summary shows a value.
- `--otel` replaces the document's endpoint and headers and keeps the rest of its `telemetry`. It also reads
  `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_METRIC_EXPORT_INTERVAL` (milliseconds) and
  `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` (`delta` or `cumulative`): these are stronger than the
  document, and attributes join by name.
- `telemetry` says how a run is made, not what the scenario is: it is not part of the scenario digest.
- Only `https://`, without credentials, query or fragment. Redirects are not followed (they would
  repeat the header secrets to another host): give the receiver's final address.
- Prometheus: the base is `https://<prometheus>/api/v1/otlp` (OTLP receiver enabled, native histograms
  for the duration histograms). It stores cumulative series: write `temporality: cumulative` (below).
  With delta it needs `--enable-feature=otlp-deltatocumulative` or a Collector with the
  `deltatocumulative` processor in front. It takes no traces: write `traces: {enabled: false}`, or they
  count as dropped (the Blood engine finds that out itself, see below).

## A receiver with its own certificate

A Collector inside a company usually has a certificate of the company's own authority, and may ask the
generator for one too. The PEM texts are secrets, as the header values are (Blood engine):

```yaml
x-capacitylab-load:
  telemetry:
    otlp:
      endpoint: https://otel.corp:4318
      tls:
        ca: {secret: OTEL_CA}                # added to the system roots
        cert: {secret: OTEL_CERT}            # with key: shown to the receiver (mTLS)
        key: {secret: OTEL_KEY}
      allowPrivateAddress: true              # local runs only
```

With `--otel` name the files instead: `OTEL_EXPORTER_OTLP_CERTIFICATE`, `OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE`
and `OTEL_EXPORTER_OTLP_CLIENT_KEY`; their text travels as secrets.

- Without `tls.ca` a local run trusts what `--ca-cert` names; with it, `--ca-cert` is for the target only. The
  certificate the target gets is never shown to the receiver, nor the other way round.
- The check cannot be turned off: `--insecure` is about the target.
- A cloud run refuses `allowPrivateAddress: true` before it charges anything. `false` keeps a local run off
  private addresses too. Cloud metadata addresses (169.254.0.0/16) are closed everywhere.
- The reason of a refusal is in `otlp.check`: `TLS: unknown issuer`, `TLS: name mismatch`, `TLS: the receiver
  asks for a client certificate`. The key is never printed.

## A receiver that wants an AWS signature

An address of AWS, such as the one of X-Ray for traces, takes only requests signed with Signature Version 4
(Blood engine):

```yaml
x-capacitylab-load:
  telemetry:
    otlp:
      endpoint: https://xray.eu-central-1.amazonaws.com
      auth:
        type: aws-sigv4
        region: eu-central-1
        service: xray
        accessKeyId: {secret: AWS_KEY_ID}
        secretAccessKey: {secret: AWS_SECRET}
        sessionToken: {secret: AWS_TOKEN}    # for temporary credentials
    metrics: {enabled: false}
```

- Every request is signed as it is sent, after compression, with the clock of the generator. AWS profiles, `AWS_*`
  variables and machine roles are not read.
- A refusal is `refused (HTTP 403: AWS signature or token refused)` in `otlp.check`, and the export of that
  signal stops; `disabled_at_s` says when. A session token is not renewed: `check` warns when the run is longer
  than an hour.
- For signals an AWS service does not take over OTLP, put a Collector in between (see Recipes).
- Not together with an `authorization` header. `--otel` names another receiver, so the keys are not used with it.

## Events of the run

While the load runs, the receiver also gets its events as OTLP logs at `/v1/logs`, so that who is on duty sees
that a peak is a test (Blood engine):

| `event_name` | Level | Attributes beside `capacitylab.run.id`, `server.address` (host names of the target) and tags |
| --- | --- | --- |
| `capacitylab.run_started` | INFO | |
| `capacitylab.stage_started` | INFO | `capacitylab.stage`, `capacitylab.stage.start_rps`, `capacitylab.stage.target_rps` |
| `capacitylab.slo_breached` | WARN | `capacitylab.stage`, `capacitylab.slo` |
| `capacitylab.run_finished` | INFO, WARN when it did not complete | `capacitylab.outcome`, `capacitylab.run.end`, `capacitylab.requests` |

With several machines only the leading one writes them. A receiver without logs (Prometheus) gets none: the reason is
in `otlp.check.logs`, and nothing counts as dropped. `events` chooses another place:

```yaml
  telemetry:
    events: off                              # or otlp (default), or:
    # events: {grafana: {url: https://grafana.corp, token: {secret: GRAFANA_TOKEN}}}
```

With `grafana` the run is one annotation, tagged `capacitylab`, `run:<id>` and the tags of the run: a point when the
load starts, a region when it ends. The token is of a service account that may write annotations; the
address follows the rules of the OTLP one. If the generator is lost, the point stays without its end.

## A dashboard for Grafana

[grafana.json](/docs/otel/grafana.json) is a ready board: Dashboards → New → Import. It shows the delivered load and
how far it was behind the schedule, p50, p95 and p99 by step, errors by reason, the health of the generator, and marks
the stages. The variables choose the run, the stage, the step and a tag of the run. For a tag such as `branch=main`
add `capacitylab_tag_branch="main"` to `target_info` in the queries.

It reads Prometheus (3.0 or later) or a store that speaks PromQL, and needs native histograms: classic ones, with `_bucket`
series, are not supported. Series are cumulative: write `temporality: cumulative`, or put a Collector with
`deltatocumulative` in front.

The names of metrics, units and attributes are a contract, kept in [otel-names.json](/docs/otel/otel-names.json): a
renamed one is sent under both names for a release.

## Recipes

A recipe marked "not verified" is written from the vendor's documentation and was not run against the service.

**Prometheus** — verified on 2026-12-26 with 3.x and `--web.enable-otlp-receiver`:

```yaml
  telemetry:
    otlp: {endpoint: https://prometheus.corp:9090/api/v1/otlp, temporality: cumulative}
    traces: {enabled: false}
```

**Grafana Cloud** — not verified (2026-12-26). `GRAFANA_AUTH` is `Basic <base64 of instance id:token>`:

```yaml
  telemetry:
    otlp:
      endpoint: https://otlp-gateway-<zone>.grafana.net/otlp
      headers: {Authorization: {secret: GRAFANA_AUTH}}
      temporality: cumulative
```

**Datadog** — not verified (2026-12-26). The direct intake wants delta; spans go through an Agent or a Collector:

```yaml
  telemetry:
    otlp: {endpoint: https://otlp.datadoghq.com, headers: {dd-api-key: {secret: DD_API_KEY}}}
    traces: {enabled: false}
```

**New Relic** — not verified (2026-12-26). In the EU the host is `otlp.eu01.nr-data.net`:

```yaml
  telemetry:
    otlp: {endpoint: https://otlp.nr-data.net, headers: {api-key: {secret: NEW_RELIC_LICENSE_KEY}}}
```

**Dynatrace** — not verified (2026-12-26). `DT_AUTH` is `Api-Token <token>` with the scopes to ingest metrics, traces
and logs; delta only:

```yaml
  telemetry:
    otlp: {endpoint: https://<environment>.live.dynatrace.com/api/v2/otlp, headers: {Authorization: {secret: DT_AUTH}}}
```

**CloudWatch** — not verified (2026-12-26), through an OpenTelemetry Collector (contrib) that holds the AWS role:

```yaml
receivers:
  otlp: {protocols: {http: {endpoint: 0.0.0.0:4318, tls: {cert_file: /etc/otel/cert.pem, key_file: /etc/otel/key.pem}}}}
exporters:
  awsemf: {namespace: CapacityLab, region: eu-central-1}
  awsxray: {region: eu-central-1}
service:
  pipelines:
    metrics: {receivers: [otlp], exporters: [awsemf]}
    traces: {receivers: [otlp], exporters: [awsxray]}
```

## Several receivers

`telemetry` may be a list of up to three receivers, for metrics in Prometheus and spans in Tempo without a
Collector (Blood engine):

```yaml
x-capacitylab-load:
  telemetry:
    - name: prom
      otlp: {endpoint: https://prom.example.com/api/v1/otlp, temporality: cumulative}
      traces: {enabled: false}
    - name: tempo
      otlp: {endpoint: https://tempo.example.com}
      metrics: {enabled: false}
      traces: {exportRatio: 0.05}
```

- Each has its own choice, interval, queue, connection, certificates and counters: one that is silent does not
  hold up the others. The summary keeps the first in `otlp` and all of them in `otlp_by_receiver`, by name.
- `traces.propagateSampled` is the same for all, and at most 16 headers go to all of them together. Two receivers
  with one address and the same signals are an error.
- `required` is about the receiver that has it. `--otel` replaces the first one.
- Memory and CPU of the export grow with the number of receivers.

## Choosing what is sent

These settings need the Blood engine:

```yaml
x-capacitylab-load:
  telemetry:
    otlp:
      endpoint: https://prom.example.com/api/v1/otlp
      temporality: cumulative                # default delta
      interval: 15s                          # 1s to 60s, default 1s
    serviceName: shop-load                   # default capacitylab-generator
    attributes: {team: checkout}             # up to 16 attributes of the resource
    metricPrefix: shop.                      # your own metrics: shop.orders instead of custom.orders
    partAttribute: true                      # capacitylab.part: the number of the machine, from 0
    metrics:
      include: [http.client.request.duration, custom.*]
      exclude: ["*.intended_duration"]
      steps: {exclude: [wait-ready]}
      detail: totals                         # default steps
    traces: {enabled: false}
```

- **`temporality: cumulative`** sends each series as its sum since the start of the run. A series that did not
  change is repeated once a minute, and at the end of the run each one gets a point without a value, so its
  line ends there. A lost send does not spoil the sums. At most 2,000 series a machine over the whole run:
  requests past that are in no series and are counted in `otlp.series_dropped`. A histogram keeps up to 160
  buckets and halves its precision when it needs more.
- **`interval`** joins the seconds and sends them at multiples of the interval of Unix time, the same moments on
  every machine; the first send is shorter. Traces still leave once a second. The gauges are the last value,
  `capacitylab.in_flight` the largest one.
- **`include` and `exclude`** are names of metrics, with `*` only at the start or the end, up to 32 rules a list;
  `exclude` is stronger. Your own metrics are named `custom.<name>` here, whatever `metricPrefix` says. `steps`
  selects by step. `detail: totals` leaves out the step, the URL template and the stage. The selection
  changes only the export: the summary and the SLO see everything. `check` advises `telemetry_rule_unused` on a rule
  that fits nothing.
- **`partAttribute: true`** adds `capacitylab.part`, the number of the machine in a run on several (the same as
  `$run.machine`), to the resource. It multiplies the series by the number of machines, so it is off by default.
- **Tags of the run** (`--tag`) arrive as attributes of the resource: `branch=main` as `capacitylab.tag.branch = main`,
  a tag without `=` in the list `capacitylab.run.tags`.
- **`required: true`** makes the export a condition of the run, for a network where the receiver is the only place the
  result survives. A receiver that fails the check below cancels the run before its first request to the target. When
  no send of a signal succeeds for `maxLoss` (`5s` to `600s`, default `30s`; two sends in a row at least), the load
  stops and the summary is kept. Both end with exit code 1 and the reason `export_unavailable` or `export_lost`.
- `service.instance.id`, `cloud.region` and names that start with `capacitylab.` are ours and refused in `attributes`.

## The check before the load

The Blood engine sends an empty request of metrics and one of traces before setup, both at once, and waits up to 5 s.
What it heard is in the summary, `otlp.check`, and in one line of the log when something is wrong:

    OTLP receiver otlp.example.com: metrics ok, traces refused (HTTP 404) — the run goes on without traces

- 404, 405 or 501 to traces from a receiver of metrics: it takes no traces, and none are sent or counted as dropped.
- 401 or 403, at the start or later: the key is wrong, and that signal is not sent again; `otlp.disabled_at_s` is the
  second of the load it happened at.
- 400 to an empty request means the address and the key are right.
- A timeout, a 5xx or a broken connection turns nothing off: the run starts and keeps sending.

## What arrives

OTLP/HTTP with protobuf and gzip, once a second, delta temporality, unless the settings above say otherwise.
Resource: `service.name = capacitylab-generator`, `capacitylab.run.id`, `cloud.region`, `service.instance.id` (the machine).
A run from several regions exports from each machine.

<!-- otel-names: generated from otel/otel-names.json by `bun run site:docs` -->

| Metric | Kind, unit | In Prometheus | Attributes | What |
|---|---|---|---|---|
| `http.client.request.duration` | histogram, `s` | `http_client_request_duration_seconds` | `http.request.method`, `server.address`, `url.template`, `http.response.status_code`, `error.type`, `capacitylab.workflow`, `capacitylab.step`, `capacitylab.stage` | requests, from sending to the last byte; `error.type` is the summary's failure reason: a status, `check`, `timeout`, `no_response`; the Blood engine puts the network code there instead of `timeout` and `no_response`: `connect_refused`, `dns_timeout`, `body_cut`, …; each point's exemplar is the slowest request of that second, with its trace id |
| `capacitylab.request.intended_duration` | histogram, `s` | `capacitylab_request_intended_duration_seconds` | `capacitylab.workflow`, `capacitylab.step`, `capacitylab.stage` | from the moment the schedule planned the request (a first step includes the wait for a free slot): what a user would have waited |
| `capacitylab.group.duration` | histogram, `s` | `capacitylab_group_duration_seconds` | `capacitylab.workflow`, `capacitylab.group`, `capacitylab.outcome` | one finished pass of a group of steps (load-format.md, `group`), pauses included; `capacitylab.group` is the path, e.g. `checkout/pay`, `capacitylab.outcome` is `completed`, `failed`, `refused` or `cut`. The Blood engine only |
| `capacitylab.group.response` | histogram, `s` | `capacitylab_group_response_seconds` | `capacitylab.workflow`, `capacitylab.group`, `capacitylab.outcome` | the part of that pass spent waiting for answers |
| `dns.lookup.duration` | histogram, `s` | `dns_lookup_duration_seconds` | `server.address` | DNS lookups of new connections |
| `http.client.connection.duration` | histogram, `s` | `http_client_connection_duration_seconds` | `server.address` | connect plus TLS of new connections |
| `capacitylab.iterations` | sum, `{iteration}` | `capacitylab_iterations_total` | `capacitylab.stage` | iterations started: the stage's delivered rate |
| `capacitylab.dispatch.delay` | histogram, `s` | `capacitylab_dispatch_delay_seconds` | — | how late the generator sent a planned iteration |
| `capacitylab.slot.wait` | histogram, `s` | `capacitylab_slot_wait_seconds` | — | the wait for a free slot (`--max-vus`) |
| `capacitylab.in_flight` | gauge, `{iteration}` | `capacitylab_in_flight` | — | iterations in flight |
| `capacitylab.generator.cpu` | gauge, `1` | `capacitylab_generator_cpu_ratio` | — | CPU utilization of the generator's machine, a share 0…1 |
| `capacitylab.generator.memory` | gauge, `MiBy` | `capacitylab_generator_memory_mebibytes` | — | resident memory of the generator |
| `capacitylab.generator.sched_p99` | gauge, `ms` | `capacitylab_generator_sched_p99_milliseconds` | — | p99 of the generator's own delay in running what is due |

<!-- /otel-names -->

Spans:

- **A client span per exported request** (`GET /items/{id}`): the same attributes, events `dns`,
  `connect`, `tls`, `first_byte`, status Error on a failure. Its trace id and span id are the ones the
  request carried in `traceparent`, so the target's server span is its child. All requests of one
  workflow iteration share one trace.
- **`capacitylab run`** with `stage <id>` children, sent when the run ends: rate, requests, failed
  share, p99, how an adaptive hold ended, the SLO breach as status Error, and for a search
  `capacitylab.search.last_pass_rps` and `first_fail_rps`. In Grafana these are ready stage markers.

Iterations of setup and teardown, and background workflows, are not exported.

## What you see at which share

Two shares of traces, decided per trace (a whole iteration):

- `propagateSampled` — the share of requests whose `traceparent` carries the sampled flag (`-01`). The
  default 1 is what every run sends without telemetry: the target's APM keeps its server spans as before.
- `exportRatio` — the share of traces whose client spans the generator sends to your receiver. Requests
  at least as slow as the p99 of the last 5 seconds, and failed ones, are sent always (failed ones
  outside the share: at most 1,000 a second, the rest counted as dropped). A metric point's exemplar
  is always a request whose span was sent.

`slowerThan` replaces the floating p99 by limits of your own, and then a whole iteration goes, not a lone
request (Blood engine):

```yaml
    traces:
      exportRatio: 0.01
      slowerThan: {total: 2s, ttfb: 1s, connect: 200ms, tls: 300ms}   # any of the four, 1ms to 600s
```

An iteration with a request over a limit, or a failed one, is sent with all its requests; `exportRatio` still picks
its share of the rest. The spans of an iteration wait in memory until one passes a limit: then the earlier ones go at
once and the later ones as they end, so long sessions do not wait either. At most 64 spans of an iteration and 5 MB of
a machine wait; past that only the slow request, the failed one and what follows are sent. In the summary
`otlp.kept_traces` counts the iterations sent for a limit or a failure, `otlp.trace_buffer_dropped` the spans that found
no room. At most 1,000 iterations a second go for a failure alone.

| Setting | Generator's client spans | Target's server spans (parent-based sampler) |
|---|---|---|
| defaults (`0.01`, `1`) | 1 % plus slow and failed | all requests |
| `exportRatio: 1` | every request (heavy at high rates: see below) | all requests |
| `propagateSampled: 0.1` | 1 % plus slow and failed | 10 % of traces; slow ones outside it only through tail sampling |
| `propagateSampled: 0` | 1 % plus slow and failed | none (APM sees no load traces) |

Both shares use one hash of the trace id: with `exportRatio ≤ propagateSampled` every exported trace
also has its server half.

When 100 % of server spans is too expensive, lower `propagateSampled`, let the target's SDK record
every span (`always_on` rather than `parentbased_*`) and keep the interesting traces in the Collector
with tail sampling: our slow and failed client spans arrive in the same trace.

```yaml
processors:
  tail_sampling:
    decision_wait: 10s
    policies:
      - {name: errors, type: status_code, status_code: {status_codes: [ERROR]}}
      - {name: slow, type: latency, latency: {threshold_ms: 800}}
      - {name: some, type: probabilistic, probabilistic: {sampling_percentage: 1}}
```

## Cost and limits

- Export never changes the load and, without `required`, never fails the run. Spans wait in a bounded queue (4,096), at
  most 2,000 metric series a second; each second of metrics is taken on time and waits in a queue of
  10 seconds while an earlier send is still out. What does not fit, and what the receiver refuses or
  does not answer within 5 s, is dropped and counted. There are no retries.
- When the run ends, the last second is sent too: up to 3 s for the rest (1 s after `stop`), traces at
  most half of it.
- The summary's `otlp` says what happened: `exported` and `dropped` (`points`, `spans`, and `seconds`
  of metrics: with a receiver that is down, `dropped.seconds` is about the run's length) and the
  `last_error` — why the last send failed (`HTTP 401 Unauthorized`, `timeout`, `connection refused`,
  `DNS`, `TLS`), without header values ([results.md](/docs/results.md#summary-fields)). `run` and
  `status` print it as one `OTLP export: ...` line, the HTML report as a row.
- Traffic: metrics are tens of KB/s per machine; spans grow with `exportRatio` and the error rate.
- Private, loopback and reserved addresses are refused, as for the target: a receiver inside your
  user's network is not reached from the cloud (the error is in `otlp.last_error`). For one, run on your own
  machine with `allowPrivateAddress`, expose a public HTTPS
  endpoint of the Collector, or ask support@capacitylab.dev about Enterprise options.

## Why the OTLP address is not in allowedHosts

A key's `allowedHosts` and host proofs keep a run from loading a host your user does not own. The
export is different: tens of KB/s of your user's own run data going to the receiver your user
named, not load. So the OTLP endpoint needs no proof and does not have to be listed. What keeps the
data from going to someone else's public address is only that your user wrote that address, so
check it before a run.
