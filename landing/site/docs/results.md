# Reading a result

## What a run gives you

| Where | What |
|---|---|
| CLI | a `Done:` line; one line per stage for a run of two or more stages; `Failed requests by step`; `Responses a cache answered`; a comparison with the previous run; `Report:`; and `Next step:`, the testing program's next step with a ready command |
| Report | `report_url` (`GET /reports/<id>`): an HTML report only for the run's owner: in a browser it opens after signing in to the account the key is linked to (https://app.capacitylab.dev/account), with the key it opens as `GET /reports/<id>` with `Authorization: Bearer <key>`. On a key with `private_reports` it is `null` and the service serves no report: render the report locally with `--report report.html` (on `run` or `status <id>`) |
| Shared link | `capacitylab-load share <run_id>` (or `--share` on `run`, or **Share** in the cabinet): an unlisted read-only URL `https://app.capacitylab.dev/s/<token>` (and `/s/<token>/report`) that anyone can view without an account, live while the run is in progress and as a final report once it ends; hides account navigation, actions, price/credits and comparison with other runs. Rotate with `--rotate` or close at any time with `--revoke`; not available for `private_reports` |
| API | `GET /runs/<id>` returns `summary`, a `capacitylab.summary/2` document (fields below), and `shared` (`true`/`false`, without the secret link) |

What to tell your user after every run: the rules in https://capacitylab.dev/llms.txt.

## Stage verdict against the SLO

A run with a stop condition (`stop.when`, [load-format.md](/docs/load-format.md)) gets a verdict per stage in the report (column "Against the SLO"), in the CLI (`verdict=` on each stage line, then `Against the SLO:`) and in the gate ([ci.md](/docs/ci.md#the-gate)). A bound such as p95 < 800 ms is the claim "at least 95 % of answers took at most 800 ms"; the stage's histogram gives how many did, and a 95 % Wilson interval for that share decides. Error limits are judged the same way on the share of answers without an error.

| Verdict | Meaning | What to do |
|---|---|---|
| generator did not deliver | checked first: more than 5 % (and at least 3) of the stage's seconds had the generator's scheduler or dispatch delay above 5 ms, or more than 1 % of planned iterations were not started although an in-flight slot was free (`unsent_dispatch`), or the generator itself ran short (`causes`, below). The stage measured something other than planned and is not judged — unless a latency or `first_event` bound fails even when raised by the generator's own lateness on that stage (`lateness_ms`): then the target is the bottleneck and the stage is a **fail**, if late starts are the only cause. In a search and with `--adaptive-hold` the seconds in which the generator kept up are judged on their own too: a target that is slow in them fails the stage. When the generator stalls so often that hardly any such second is left, the stage stays "did not deliver" even if the target is slow: there is nothing to prove it with. A slow target never causes it: waiting for a slot is the target's | Run again; send feedback if it repeats |
| pass | the whole interval is at or above the percentile | The last stage that passed below the first that failed is the limit within the SLO |
| fail | the whole interval is below it | The first stage that failed is above the limit |
| inconclusive | the interval straddles it: the limit is near | Does not move the limit. Run that rate longer |
| not measured | the run has no data for this condition: no WebSocket reply, voice turn, stream event or named step on that stage | Does not move the limit and never passes. Check that the scenario sends the steps the SLO is about |
| too few answers | fewer answers than any pass needs: 73 for a p95, 381 for a p99 (35 for a p90, 381 for a 1 % error limit) | Does not move the limit. Run longer or at a higher rate |

An iteration that never got an in-flight slot (`unsent_slot`) counts as one answer outside the bound for all requests and for its workflow's first step, not for later steps, and not as an error. Steps named in a condition's `operations` are judged on their own histograms (`latency_hist` / `intended_hist` for latency, `stream.first_event_hist` and `stream.no_first_event` for `first_event`, `stream.reply_hist` and `stream.reply_unanswered` for two-channel SSE `reply`); `first_event` counts streams without a first output event (`no_first_event`) and applicable `unsent_slot` ticks as violations, and `reply` counts WebSocket moves left without a reply — an `answer` or a scenario message whose reply timed out, a scenario message whose session the server closed first, and a move still waiting past the `reply` bound when its session ended — (`answer_unanswered`) or unanswered two-channel SSE commands (`reply_unanswered`) as violations (with the same minimum sample as latency percentiles: 73 for p95, 381 for p99; `reply` is excluded from generator-lateness overrides). Conditions scoped to `workflows`, a `group` or `labels`, and those with other bounds (`p99.9`, `avg`, counts, any metric), are judged on their own rows, `stages[].scopes`; a summary of an older engine has no such rows, and there a condition on `workflows` is not judged per stage. Inside the bucket that holds the bound, answers are counted on the log scale and rounded down. A run measured by the previous generator has coarse histograms (buckets of 21 %): its count within a bound is approximate and the report says so. Error limits need as many answers as their share: 381 requests for 1 %, 73 for 5 %; a short or smoke run with stop conditions therefore usually gets "too few answers" (exit 10 in the gate). Without a stop condition the old rule below decides.

`stages[].causes` (Blood engine) says what the generator lacked: `{code, seconds, worst}`, up to 8 rows. CPU, thread, quota and memory count only in stretches of 5 or more seconds in a row; the first 5 s of a hold do not count.

| Code | A second is bad when | `worst` |
|---|---|---|
| `dispatch` | iterations started more than 5 ms late (p99) | ms |
| `cpu`, `thread` | all threads took over 85 % of the machine's cores; the busiest thread took over 85 % of one core | % |
| `cpu_quota` | the container's quota held the process for over 50 ms | ms per second |
| `memory` | the process took over 85 % of its memory limit | % |
| `files`, `ports` | a request did not leave for lack of file descriptors or local ports; over 1 % of the plan and the stage is not delivered | % of the plan |
| `below_plan` | under 95 % of the planned iterations started, and neither `unsent_slot` nor `rate_capped` explains it | % started |
| `network` | over 2 % of the machine's TCP segments were sent again: a hint only, the verdict does not change | % |

## Signals and what to do

| Signal | Meaning | What to do |
|---|---|---|
| A stage is held | errors below 1 % and at least 95 % of its planned iterations started (two iterations of slack for the stage boundary). The report names the last stage held before the first one that was not, at a rate below the one that broke: a held ramp up to a rate whose hold then failed is not the limit. A stage that was not held is a one-off dip, not the limit, when a stage was held before it, the next stage is held again and no stop condition fired; the report lists such dips. When the run has an SLO (`stop`), a hold that failed it is the limit, even if the run went on to the end; a ramp that failed it is a dip when the hold after it met the SLO; without one latency is not part of the rule. |  Compare that stage's p95/p99 with your user's SLO. Confirm at 70–80 % of it. |
| `failures`: mostly 4xx, redirects or failed checks | The scenario or the target's protection failed (an expired token, a wrong id, a rate limiter), not the load. The report warns about it unless a stage of the staircase held. | The run shows no capacity: tell your user, fix `LOAD/` or the staging setup, smoke again. |
| `failures`: mostly 5xx, timeouts, no response | The target fails under load. | That is the limit, if a smoke run was clean. |
| `cache_hits`: more than half of all responses | A CDN or proxy answered them (its own response header says so), so the run measured the cache, not the backend; its limit is the cache's. The report and `Next step` say so. | Vary the URLs (`capacitylab-load check` lists the steps that repeat, [load-format.md](/docs/load-format.md#81-advice-on-the-scenario)) or test an address the cache does not serve, then smoke again. The CLI says so after a smoke run too. |
| Online signals | During a run `signals` in `GET /runs/{id}` and the cabinet reports `queue_buildup` (p95 and in-flight growing over hold windows), cross-region `attribution` (`origin` or a single `region`) and `generator_degraded`; stable attribution is kept in `summary.attribution`. | Among the held stages, the first whose p95 is at least twice the first held stage's and at least 50 ms higher (and the next held stage stays near it). The report and the CLI name it: the target still answers, but queues have started. | Confirm below the knee if your user's SLO is about latency, not only errors. |
| Limiting step | The step with the most failed requests, or, without failures, the slowest step by p95. The report and the CLI name it. | Start the diagnosis there ([diagnose-result.md](/docs/diagnose-result.md)). |
| Soak latency drift | A constant run of 10 minutes or more is split into four time quarters (`soak_quarters`). With at least 20 requests in each, p95 growing from the first quarter to the last by 25 % and 20 ms or more, and staying up in the second half, is reported as drift. With timeline histograms the CLI and report also distinguish a smooth drift (`drift`, ms/min and ETA to the SLO), a step (`changepoint`, KS and jump) and periodic spikes (`periodic_spikes`, GC/checkpoint/cron period). | A leak, a filling queue or pool, a growing table: see [diagnose-result.md](/docs/diagnose-result.md). Re-run the soak after the fix. |
| Distribution and timing diagnoses | The report's Diagnostics block, the cabinet insights and the CLI add only triggered findings: bimodal per-operation latency (`bimodal`), tail-only vs uniform degradation across stages (`tail_shape`), coordinated omission (`intended_hist` vs `latency_hist` p95 gap), regional tail over RTT (`regional_tail_spread`), low connection reuse after pool warm-up (`low_connection_reuse`), fast-fail/timeout error-latency distortion (`fast_fail_distortion` / `timeout_distortion`), stage carryover after a search pause (`stage_carryover`), retrograde goodput (`retrograde_throughput`), failure onset inside a shelf (`failure_onset`), timing-phase growth (`timing_phase`, only new connections for dial), and response-size anomalies (`payload_anomaly`). | Follow the diagnosis: separate OK and Error latency, check keep-alive/proxy, pool/GC or cache hit/miss, drain queues before the next stage, or profile the named bottleneck. |
| HTTP timing and payload | With the current engine the report and cabinet show Blocked (waiting for a connection), DNS/Connect/TLS/Dial (new connections only), send (request body), wait (TTFB) and receive phases, `Connection reuse` after warm-up, `OK vs Error latency` when requests failed, payload `MB/s`, and average response bytes. A Latency Heatmap SVG (bounded to 120 columns × 32 rows) renders from `timeline[].latency_hist` when at least 5 points carry histograms. | Use it to tell network/dial from server wait or body transfer, and to catch a broken keep-alive or a changed payload. |
| Response time and load | One point per stage: started iterations per second against p95 (or the percentile of your latency limit, drawn as a dashed line), and the iterations in flight below. The last held stage and the knee are marked. Hollow points are a warm-up or a stage the generator did not deliver. Fewer than three stages: a line of text instead. | Read where the line leaves the floor: a queue starts there, before the limit. |
| Distribution of response times | For the run and for each of the 50 busiest steps: a percentile curve from 0 to 99.99 that ends where the answers end, and the distribution, with failed answers in a row of their own. A ledge or two humps mean two kinds of answers (a cache hit and a miss, two code paths). | Split the step by what differs before tuning it. |
| Slow and failed iterations | The 3 longest iterations of a workflow, counted after the warm-up, and the first 3 that failed, each as bars on one time axis: what every request spent on waiting for a connection, DNS, connect, TLS, send, wait and receive, and the pauses, retries and parallel branches between them. A long step may be fine by itself and still start two seconds late |
| Examples of requests | The slowest requests and the first failed ones with their trace ids, linked to your tracing and logs when `x-capacitylab-load.links` says where they are ([load-format.md](/docs/load-format.md)). A trace sent without the sampled flag is "not recorded" and has no link. | Open the trace of a slow request; raise `telemetry.traces.propagateSampled` when most are not recorded. |
| Notes | At the end of the report: findings that did not fit into Diagnostics, what weakens the measurement (`no_slo`, `few_samples`, `old_engine`), each with the numbers and the fix, and the ones turned off with their reasons. There is no overall score. | Fix or turn off with a reason ([load-format.md §8.1](/docs/load-format.md#81-advice-on-the-scenario)). |
| `overlapped` in `GET /runs/<id>` (`target.overlapped`) | Another run of the key loaded the same host at the same time (`allowOverlap` / `--allow-overlap`). The report warns about it. | Its numbers include the other run's load: it is not compared with a baseline automatically and not counted in `noise`; compare it only with a `--baseline` you name. |
| `unsent_slot > 0` | A scheduled iteration found no free in-flight slot: all of them were waiting for responses. | If that stage's p95 jumped, the target slowed down and it is part of its limit. If latency stayed flat, `--max-vus` was too low (slots needed ≈ rate × iteration time): raise it and run again. |
| `slo_stop` | The run stopped itself at a stage that broke a stop condition. | The report names the last stage that held the SLO: that is the limit within the SLO. The run pays only for the minutes it ran. |
| `target_stop` | The run stopped itself because there was no target to measure: `no_response` (the target address stopped answering) `certificate` (wrong certificates or private addresses) or `not_ready` (a service of `ready` did not come up, `detail` says which; no load was sent); the thresholds are in [access.md](/docs/access.md#hosts). | The results prove no limit, unless earlier stages of a staircase held: then the target fell over above them. Check that the target is up and that its name, port and certificate are your service's, then smoke again. The run pays only for the minutes it ran. |
| `generator_abort` | The generator cut the run short. | The results are incomplete and prove no limit. The run pays only for the minutes it ran and the operator is notified. Run again; send feedback if it repeats. A `reason` that starts with `files_limit` means the machine allows fewer open files than the run needs connections (the run did not start): raise `ulimit -n`, or `LimitNOFILE` of the systemd unit. |
| Comparison marked approximate | The previous run used another `LOAD/` or another schedule. | Compare the limit, not latency. After a profile change the first search is the new baseline. |

## Comparison with the previous run

The report is one file that opens without a network. Click a column to sort a table, search for a step, and choose the time from the start, local or UTC; a printed report says what the search hid. The report also lists p50/p95/p99 per step and per workflow, next to the baseline's p95 and each one's spread.

Every run is compared with the key's pinned baseline for that target (`capacitylab-load baseline <run_id>` or `--pin-baseline`), else with the last finished run of the same key on the same target from the same generator region ([access.md](/docs/access.md#regions)), preferring the same `LOAD/`: p50/p95/p99, errors, the actual rate and, for stepped runs, the limit (the last stage that held). `--baseline <run_id>` picks another run for one comparison, for example the last one before a release. The scenario is the same while `LOAD/` keeps its workflows, data and settings: editing run profiles (`runs`) or the README text does not change it. Pin the release you accepted so slower releases do not become the comparison one by one ([ci.md](/docs/ci.md#the-baseline)).

A capacity search in which no stage failed (it held up to `to`) gives only a lower bound: the limit row shows it as `≥ 100 it/s (lower bound, not compared)`, with no percentage, on either side of the comparison. Search higher for a limit you can compare.

### What changed and why

After the table the report, the cabinet run page and the CLI (after "Compared with run …") list what changed against the baseline, worst first: `worse`, `check` or `better`. Up to six are shown, each with a chart in the report (the run page draws only the first and links to the compare page, which lists all of them); `capacitylab-load compare <base_run_id> <run_id>` prints all of them for any two finished runs of the key, `--json` the API answer ([api.md](/docs/api.md)). The gate fails on the same `worse` findings ([ci.md](/docs/ci.md#the-gate)). When nothing changed and nothing forbade the comparison, the cabinet shows no block at all.

| Finding | When |
|---|---|
| limit | the intervals "held rate – first rate that failed" do not overlap: this run failed at a rate the baseline held, or held no rate at all and failed at or below the baseline's limit (worse), or held a rate at which the baseline failed (better). An inconclusive stage is not a failure. A baseline without that upper end: the held rate moved by more than max(search precision, 10 %) |
| p95 overall, of a step or workflow | a constant-rate pair: worse or better than the baseline by more than 20 % (`--gate-p95` under the gate) plus its own spread; needs 73 answers on each side and both samples must confirm it. The baseline's p95 is itself an estimate from its answers, so worse means the share of this run's answers within baseline × (1 + allowance) is surely below the share the baseline's own sample allows (both 95 % Wilson intervals, as for the SLO verdict). A run without a histogram (an older generator) is not compared |
| p95 at one held rate | a staircase or search: a hold of the same rate (±5 %) that both runs held moved, confirmed the same way; not shown when the limit dropped |
| new error reason | a constant-rate pair: a step fails with a reason the baseline never had (at least 3 times and 0.5 % of its requests, and the baseline had enough requests to see it 3 times at that share) |
| error share of a step | a constant-rate pair: moved by a percentage point or more, and the two shares' Wilson intervals do not overlap |
| latency shape | with a worse p95: the distribution at the same rate changed — only the tail, the whole curve, or both differently |
| where the time went | with a worse p95 of a constant-rate run: the request phase (connecting, waiting for the service, receiving the body) that took at least half the growth |
| cache hits | a step's hit share moved by 30 points (both runs counted cache hits) |
| first text, TPOT, WebSocket reply | their p95 as above, constant-rate pairs only; a baseline without a first text compares its first event with this run's first event |
| cut at the length limit | the share of LLM answers with `finish: length` grew by 10 points |
| voice | the turn pause p95 as above, or turns without audio or timed out up by 5 points (at least 3 of them and 20 turns on each side) |

A staircase or a search mixes overloaded stages into its whole-run numbers, so when either run is one, only the holds both runs held and the limit are compared. A changed response size stays among the run's own diagnoses (`payload_anomaly`).

Above the findings stand the differences between the two runs that explain or forbid them. A different `key=value` tag (`version=1.4.1 → 1.4.2`), plain tags only one run has, or 6+ hours apart in time of day are context. Another generator region means latency is not compared; another schedule means only the limit and holds are; another `LOAD/` means neither latency nor the limit is; a smoke, overlapping, unfinished or broken baseline, another address, a constant-rate baseline whose generator did not deliver its load, a run whose generator did not deliver its load, or — in a pair you pick (`compare`, the cabinet's compare page) — a run that is itself smoke or overlapping, means nothing is compared. A baseline you named (`--baseline`) or pinned is used even then, and the comparison says why it has no findings. A baseline stopped by its SLO is compared as usual: that is how a staircase finds its limit. Tag releases `version=<x>` (and `branch=`, `env=`) so the first thing a comparison names is what you changed.

When the scenario itself changed, `compare` also lists how: a step added or removed, another method, address, body, wait or weight. A secret stands as its name, and a data table as its row count and fingerprint. Runs made before this was kept say only that the scenario is another.

### Trends

`capacitylab-load trends --metric p95 --tag nightly` prints one number of the last runs, one line a run: `p50`, `p95`, `p99`, `errors`, `rate` or `limit`, of the whole run or of one `--step`. A run with another scenario, schedule or region is shown and marked, and does not count.

From 8 comparable runs on, the command names the run after which the number changed for good: the split that leaves the least spread on both sides, if the medians differ by more than twice the noise of the series. Slow drift is not a shift, and a single odd run is not either.

## Summary fields

| Field | Meaning |
|---|---|
| `requests`, `rps_actual`, `duration_s` | HTTP requests sent, their rate, the run's length |
| `business_operations` | workflow iterations completed |
| `schema`, `precision` | `schema` is `capacitylab.summary/2`. `precision` is `exact`, or `coarse` for a run measured by the previous generator, whose histograms have 21 % buckets: its percentiles in `latency_ms` are exact for one region, while a run from several regions reads them from the merged coarse histograms (a few percent off) |
| `latency_hist` | the load's response times as an OpenTelemetry base-2 exponential histogram in microseconds: `scale`, `offset`, `counts` (bucket `offset + i` holds times in (2^(j/2^scale), 2^((j+1)/2^scale)] µs, j = offset + i) and `zero`. `stages[]`, `stages[].steps[]`, `soak_quarters[]` and `operations[]` rows may carry their own. Histograms of several generators add up after lowering them to the smaller scale |
| `err_latency_hist` | histogram of failed requests only, on the run, stages and operations; omitted when `failed == 0`. `err_latency_hist` is subtracted from `latency_hist` to read OK latency separately |
| `timing_ms`, `timing_hist`, `timing_version`, `new_conns` | HTTP timing phases `blocked/dns/connect/tls/dial/send/wait/receive` (ms, p50/p95/p99), which add up to the full time of the request. A phase nobody had is omitted: `blocked` is waiting for a ready connection and counts only requests that had to wait (a request sent again counts from its first attempt); `dns/connect/tls/dial` count only new connections; `send` runs from the first to the last byte of a request with a body, including waiting for the HTTP/2 window, and ends early if the answer starts first, in which case the request has no `wait`. `wait` starts after the last byte sent. Sent means accepted by the socket: the last bytes may still be on their way, and that time is in `wait`. `timing_version: 2` marks this meaning; phases are not compared with a run that has another one), compact phase histograms for region merges, and the count of newly opened connections. `bytes_in` totals response body bytes read (run, stage, operation, `stages[].steps[]`) and `timeline[].in_flight_avg` is the time-weighted load-only average in flight |
| `setup`, `teardown` | `setup: {ok, step?, status?}`, `teardown: {ok, step?}`; a failed setup means the load and background did not run, and then there is no `teardown` or `background` |
| `background[]`, `background_iterations` | each background workflow beside the load: `workflow`, `iterations`, `requests`, `failed_rate`, `latency_ms.med/p95/p99`, and all their iterations. None of the other fields count background, setup or teardown requests, and `duration_s` excludes setup and teardown time |
| `failed_rate` | failed requests, 0…1 |
| `planned`, `unsent_dispatch`, `unsent_slot` | iterations the schedule planned (when known), those the generator did not start although a slot was free (it fell behind: the run did not deliver the load), and those that found no free slot (a slow target or the `--max-vus` limit of iterations in flight). `stages[]` rows carry their own when known |
| `latency_ms` | `avg`, `min`, `med`, `p90`, `p95`, `p99`, `max` |
| `statuses` | responses by class: `2xx`, `3xx`, `4xx`, `5xx`, `no_response` |
| `response_check_passed` | share of responses whose checks passed |
| `soak_quarters[]` | for a constant run of 10 minutes or more: four time quarters `q1`…`q4`, each with `requests`, `failed_rate`, `latency_ms.med/p95/p99` |
| `stages[]` | for stepped runs: `id`, `duration_s`, `start_rps`, `target_rps`, `requests`, `business_operations`, `failed_rate`, `latency_ms.med/p95/p99`; `share` when the numbers cover only that share of the plan (a run from several regions that one region stopped). `steps[]` has the numbers per operation; when a plan has too many stages and operations for one summary, it keeps only the operations named in the SLO |
| `generator_errors` | requests that never left the generator because its machine ran out: `{code, count, first_s}`, codes `generator_files`, `generator_ports`, `generator_memory`, and on your own machines `target_not_allowed`, `target_limit` (the machine's owner forbids the address or more connections). They are not in `requests`, `failed_rate`, the SLO or `target_stop`, and their seconds are not reliable. Blood engine only |
| `addresses` | written when the target's name has more than one address: `{host, address, connections, requests}`, at most 32 rows, the rest in a row with `address: other`. `requests` counts sendings, `resent` included. Blood engine only |
| `labels[]` | only with `labels` or labelled records ([load-format.md §4.3](/docs/load-format.md#43-settings-by-level)): `{of, kind, names, limit, rows, other, folded}`, a set for each step (`kind: step`) and metric (`kind: metric`). A row is `{v, requests, failed, p50_ms, p95_ms, p99_ms, max_ms, hist}`, `v` in the order of `names`; `pinned` when `labelValues` lists all its values. A row of a metric counts its records in `requests` and has `value`, as in `custom[]`, instead of times. What did not fit is in `other`, and `folded.values` estimates how many combinations that is (±13%) |
| `custom[]` | the metrics of `x-capacitylab-load.metrics`: `{name, kind, unit, value, stages}`. `value` has `count`, `invalid` and by kind: `sum` (counter), `last`, `last_at_s`, `min`, `max` (gauge), `true` (rate), `sum`, `min`, `max`, `p50`, `p95`, `p99`, `hist` (histogram; its buckets hold thousandths of the value). `timeline[].metric_n` and `metric_sum` are the records of each second and their sum, for the metrics in `timeline_series.metrics` (the first 8); for a rate the sum is the number of `true`, for a gauge `metric_sum / metric_n` is its mean. A gauge is not added up over machines |
| `iterations[]` | up to 20 iterations: `workflow`, `stage`, `at_ms`, `duration_ms`, `outcome`, `trace_id`, `sampled` and `spans[]` (up to 64, then `truncated`): `step`, `kind` `request`, `retry`, `pause` or `wait`, `branch` of a parallel one, `start_ms` from the start of the iteration, `duration_ms`, `status`, `reason` and `phases`; without `phases` they were not measured. First to go when the summary is too large |
| `exemplars[].metadata` | the step's `metadata`, with `iteration` and, in the closed model, `user` |
| `server_timing[]` | only with `serverTiming: true` ([load-format.md §4.3](/docs/load-format.md#43-settings-by-level)): what the answers' `Server-Timing` header says, `{step, name, n, med_ms, p95_ms, p99_ms, hist}`. Names are in lower case, at most 32 characters, at most 8 for a step (always the same ones) and 64 rows in all. A metric without `dur` is skipped; one whose `dur` is no number, negative or over an hour counts in `server_timing_invalid`. The report adds "answer minus total" when the server sends `total`: the difference of the percentiles, so an estimate |
| `hops[]` | only when a step followed redirects or repeated a request to sign in: each answer of the chain apart, `{step, hop, kind, requests, statuses, med_ms, p95_ms, p99_ms, hist}`, at most 64 rows, the rest in the last row of the step. `hop: 1` is the first answer; `kind: auth` is an answer that asked to sign in. The step's own row counts the whole chain as one request |
| `traffic` | bytes in both directions, for the run, `stages[]` and `operations[]`: `body_in`/`body_out` are bodies (received ones before unpacking), `wire_in`/`wire_out` everything that went through the sockets: headers, framing, TLS. `overhead_in`/`overhead_out` of the run are the bytes that belong to no step: handshakes, HTTP/2 service frames, setup and requests the generator added itself. Interrupted requests count with what went through. `stages[].steps[]` have the bodies only. Calls (UDP) are apart, in `media_in`/`media_out`. TLS handshakes are counted by a typical size, so `wire_*` is within about 1% of the network interface without TCP/IP headers. Blood engine only |
| `connections` | connections to the target, for the run and `stages[]`: `open_max` (most open at once; for a stage of several machines the sum of their peaks), `opened`, `closed_remote` (by the server: an idle one, `Connection: close`, GOAWAY), `closed_local`, `reset` (broken in the middle of a request; the request has its own reason in `failures[]`, so do not add the two), `refused`, `timeout`, `reused_requests`, `tls_full`, `tls_resumed` (the engine never resumes a session: 0), `tls_ms`, `dns`, `dns_failed`, `dns_ms` (med/p95) and `by_address[]`, at most 16 rows, the rest in `_other` (`p95_ms` when the name has several addresses). A public report does not show the addresses. Blood engine only |
| `browser_cache` | only when a workflow has `cache`: `{hits, revalidated, stored, evicted}`: answers taken from the cache without a request, stored answers confirmed by `304`, answers stored, and those dropped over the limit of 200 answers or 8 MiB for a user. Hits are not in `requests`. Not to be confused with `cache_hits`, the cache of the server or CDN |
| `resources` | only when a step loads the files of its page: `{loaded, skipped: {foreign, filtered, over_limit}}`: files that came, and those not asked for because their host is no target, the step excludes them, or the page is over 200 files or 50 MiB. Failed files are in `auxiliary[]` |
| `auxiliary[]` | requests the generator sent without a step of their own, at most 64 rows: `{purpose, operation, requests, failed, bytes_in, duration, reasons}`. `purpose: hop` is an answer that redirected the step (`redirects`), `purpose: resource` the files of a page (`resources`): they load the target, but are not in `requests`, `failed_rate` or the SLO. `duration` is p50/p95/p99 in ms, of the slowest machine when there are several. Blood engine only |
| `dns[]` | with `dns.ttl` or `dns.warmup`: `host`, how many times the generator asked for it (`lookups`, all threads together), `failures`, and up to 16 `changes` of the answer: `at_s` of the load and the new `addresses` |
| `families` | with `dns.family`, or when IPv6 was used: opened connections to the targets by the family of the address, `{v4, v6}` |
| `overrides[]` | with `hosts` or `--resolve`: `host` and the `address` its connections went to instead of the one from DNS |
| `dns_select` | the rule that chose the address of each new connection (`dns.select`); a comparison names it when it differs from the baseline's |
| `resent` | also in `operations[]`: sendings beyond `requests` that the scenario does not see. `stale`: a kept connection closed before the answer began and the request was safe to repeat; `refused`: the server said it never started the request (HTTP/2 GOAWAY or REFUSED_STREAM). The server's own count is `requests` plus these. Blood engine only |
| `failures[]` | failed requests per step: `operation`, `method`, `path`, `requests`, `failed`, `reasons`. A reason is an exact status (`401`, `404`, `429`, `502`, …), the class of a rarer one, `check` (the status was expected but a response check or stream `expect`/`output` failed, or a step output is missing or too large), `timeout`, `no_response`, `stream_error` (a stream reported an error after it started), `closed_early` (the server closed a WebSocket session or two-channel stream before the scenario finished), or `refused` (client refused a two-channel `commands[].send` due to SSRF path rules or an uncaptured `$session.*`). `stream_output_limit` is an output of a streaming step over its size limit. On the Blood engine `transport[]` says what is behind `no_response` and `timeout`, up to 32 rows: `code` (`dns_not_found`, `dns_failed`, `dns_timeout`, `connect_refused`, `connect_timeout`, `unreachable`, `tls`, `tls_timeout`, `certificate`, `forbidden_address`, `closed`, `reset`, `body_cut`, `bad_response`, `timeout`, `first_byte_timeout`, `idle_timeout`, `h2_reset`, `h2_goaway`, `h2_protocol`, `http_version`, …), `phase` where it happened (`dns`, `connect`, `tls`, `send`, `wait`, `receive`), `side` (`target` or `generator`), `count` and `sample`: the first case with its address and the system's words, never a path, a header or a body. A `certificate` row has `certificate`: `code` (`expired`, `not_yet_valid`, `name_mismatch`, `unknown_issuer`, `incomplete_chain`: the server did not send the intermediate certificate, `self_signed`, or `invalid`), `subject`, `issuer` and `not_after` of the certificate that failed. When an output over 4 KB failed the step, `output_limit` names the largest one: `step`, `output`, `bytes`, `limit` (`setup.output_limit` for the setup workflow). With `errorText` ([load-format.md §7.8](/docs/load-format.md#78-what-the-server-said)) `texts[]` has up to five messages of the failed answers, `{reason, text, count}`, and `texts_other` counts the failed answers with other messages. The report's "Errors by step" table and the CLI say what each usually means. |
| `cache_hits[]` | responses a cache answered per step, by its own header: `operation`, `method`, `path`, `requests`, `hits`, `sources` (`cloudflare` for `cf-cache-status` HIT/STALE/UPDATING, `vercel` for `x-vercel-cache` HIT/STALE/PRERENDER, `cache_status` for an RFC 9211 `Cache-Status` with `hit`, `x_cache` for an `x-cache` with HIT or `TCP_HIT`, `age` for `Age` above 0). Any one of them counts, in this order, since caches stack (Cloudflare in front of Vercel). A step whose cache was seen but never answered (`cf-cache-status: MISS`, `x-cache: MISS`, `Cache-Status` with `fwd=`, `Age: 0`) has a row with `hits: 0` and empty `sources`, so a comparison notices a cache that stopped answering; a step without any cache header has no row. A cache inside the application (Redis, memoization) sends no such header and is not seen. |
| `slo_stop` | `stage_id`, `breached` |
| `room_members_max` | only with rooms: the most room members in flight at once; with several machines, the sum of their peaks |
| `websocket` | only with WebSocket steps ([load-format.md §3.13](/docs/load-format.md#313-websocket-steps)): `sessions`, `dropped` (closed by the server before the scenario closed them), `messages` (received), `connect_ms.med/p95/p99` (handshake), `undecoded` (frames the codec could not decode), `send_queue` (`max_bytes`, `avg_bytes`, `delayed`: unsent bytes of sessions with `sendQueue`), `answer_skipped` and `answer_unanswered` (answers not sent; answers and scenario messages left without their reply), `tally` (counts of server messages by the names of `tally`), `socketio` (`emitted`, `events`, `acks`, `ack_missing`: events sent and received, acknowledgements that came and did not), `closed` (closing codes, at most 16: `r1011` came from the server, `s1000` is ours, `r1006` is a connection lost without a closing frame, `r1005` a frame without a code), `ping_ms.med/p95/p99` and `ping_lost` (from a ping to its pong, when pings are sent), `moves` (moves named by `name`, by name: `step`, `sent`, `replies`, `unanswered`, `reply_ms.med/p95/p99` and, for the run, `reply_hist`), `reply_ms.med/p95/p99` (from a message to its reply), `session_ms.avg/med/p95`, and `endings` — sessions by how they ended: `done`, `closed_early`, `timeout`, `refused`, `cancelled` (stopped because another member of its room failed: not a failure), `room_wait` (a barrier or room value did not come in time), `media` (the session's LiveKit media failed: the reason is in `media.failed`), and `aborted` (still open when the run stopped at its time limit or on stop: not counted in `sessions` and not the server's fault). `stages[]` rows carry their own |
| `media` | only with media in a WebSocket session ([load-format.md §3.14](/docs/load-format.md#314-media-in-a-websocket-session-livekit)): `step`, `participants`, `cancelled` (closed by the end of the room: not a failure), `connect_ms` and `first_ms` (med/p95/p99: joining, and the first packet from a neighbour), `packets` (received from the neighbours) and `loss` (share of the neighbours' packets lost), `jitter_ms` and `rtt_ms` (p95), `in_kbps`/`out_kbps` (mean per participant), `tracks.expected/received`, `failed` by reason: `token`, `connect`, `ice`, `disconnected`, `no_media`, and with `video: camera` `video` (`packets`, `loss`, `in_kbps` of the neighbours' cameras; `packets`, `loss`, `jitter_ms` above are of the audio). `stages[]` rows carry their own |
| `stream` | only with streaming steps ([load-format.md §3.12](/docs/load-format.md#312-streaming-steps-llm-sse-ndjson)): `requests` (streams), `events`, `output_tokens` (as the stream reported them, else 0), `first_event_ms.med/p95/p99` (time to the first data event, an LLM's first token), `first_event_hist` (microsecond histogram for exact merging and stage verdicts), `no_first_event` (streams without a first output event, including overdue aborted streams), `first_text_ms`/`first_tool_ms`/`first_text_hist`/`first_tool_hist`/`no_first_text`/`no_first_tool`/`tool_calls`/`input_tokens` (ai-agent-sse), `itl_ms.med/p95/p99` and `itl_gaps` (inter-output-event gaps), `tpot_ms.med/p95/p99`, `tpot_hist` (run/stage/stage-step) and `no_tpot` (streams without measurable time per output token), `finish` (normalized finish reasons, at most 16 keys), `cost_micros`/`priced_streams`/`no_cost` (estimated token cost from `pricing` and provider usage), `usage` (prompt cache and reasoning tokens, lengths of input and output, the first event on a cache hit and on a miss; see [llm-inference.md](/docs/llm-inference.md)), `duration_ms.avg/med/p95` (whole streams), `tally` (event counts by `tally` names), `reconnects` / `reconnect_failed`, `http1_streams` / `http2_streams`, `buffered_streams`, `requested_transport`, `hold_ms`, `broken_duration_ms.p10/med/p90` (and `broken_duration_hist` on `operations[].stream`), two-channel command metrics (`reply_ms.med/p95/p99`, `reply_hist`, `reply_unanswered`, and `moves` on `summary.stream` and `stages[].stream`), and `endings` — streams by how they ended: `done`, `held`, `timeout`, `broken`, `error`, `closed_early`, `refused`, and `aborted` (still open when the run stopped or a failed search stage was cancelled: not counted in `requests`). `stages[]`, `operations[]` and `stages[].steps[]` rows carry their own |
| `operations[]` | response times per step: `operation`, `method`, `path`, `requests`, `latency_ms.med/p95/p99`, `stream` for streaming steps, and `checks[]`: every named check with `name`, `severity`, `passed`, `failed`, `skipped`, `not_run` and `blamed` (failed requests it caused); `stages[].checks` repeats those that failed in the stage |
| `operations[].connection` | which connections the step used: `tls`, the requests by «version cipher group» (`1.3 TLS_AES_128_GCM_SHA256 X25519`; none over plain HTTP), and `addresses[]`: `address`, `requests`, `failed`, `p95_ms`; at most 16 of each, the rest in `other`. A request that never got a connection is only in `failures[]`; for machines whose addresses are the same, `p95_ms` is the worst machine's. It goes together with `timing_hist` when the summary is over its limit. A public report does not show the addresses. Blood engine only |
| `operations[].mcp` | a step of `mcp`: `results`, answers that came; `tool_errors`, with `isError: true`; `errors`, JSON-RPC errors by code, `invalid` for an answer against the protocol; `json` and `sse`, how the answers came; `notifications` and `first_notification_ms`; `sessions`, `sessions_lost`, `resumed` of the versions with a session |
| `operations[].encodings`, `bytes_decoded`, `decode_partial` | with `compression`: compressed responses by `Content-Encoding`, the bytes that came out of those the step read (`bytes_in` stays the size on the wire), and the responses decompressed only in part (`lenient`). Blood engine only |
| `workflows[]` | iteration durations per workflow: `workflow`, `iterations`, `duration_ms.med/p95/p99` |
| `previous` | the run this one is compared with and its numbers, including `operations_p95`, `workflows_p95`, `latency_hist` (scale 4), `operations_avg_bytes`, and for the findings above `requests`, `operations_requests`, `operations_failed`, `failure_reasons`, `cache_share`, `timing_p95`, its held `stages`, `stepped` (a staircase or search), `workflows_iterations`, `limit_fail_rps` (the lowest rate it failed at), `search_precision`, `stream`, `websocket`, `voice`, `reasons` (why a baseline you named is not comparable) and `differs` (tags and time of day that differ); on single-stage constant runs the report also classifies the distribution shift (`uniform_shift`, `tail_only`, `mixed`, `similar`) with KS distance; `explicit` for `--baseline`, `pinned` for the pinned baseline, `other_region` when that baseline ran from another generator region (its latency is not comparable), `held_rps` its limit and `held_lower_bound` when that limit is only a lower bound (a search in which no stage failed) |
| `noise` | run-to-run spread of p95 over the last comparable runs (at least 3): `runs`, `p95`, `operations`, `workflows`, and of LLM, WebSocket and voice runs `first_text`, `tpot`, `reply`, `turn` ([ci.md](/docs/ci.md#noise)) |
| `target_stop` | `reason`: `no_response`, `certificate` or `not_ready` with `detail` |
| `regions[]` | only for a run from several regions ([access.md](/docs/access.md#several-regions-at-once)): per region `region`, `weight`, `share`, `requests`, `failed_rate`, `rps_actual`, `latency_ms.med/p95/p99`; `lost: true` when that region's machine sent no result, and then its numbers are missing from the totals. Such a summary has no `operations[]` and `workflows[]` |
| `parts[]` | only for a run on several machines, one row each: `part` (from 0, the same as `$run.machine`), `name`, `region` (cloud), `share`, `requests`, `failed_rate`, `latency_ms.med/p95/p99`, `cpu_peak_pct`, `lost_at_s`. `outlier` names what a machine is worse in than the others: `latency` or `errors`, over 1.5 times the median of the others and by more than 10 ms or 1 percentage point; from three machines of 200 requests each, latency only within a region. It is a hint, the verdict does not change. `exemplars[].part` is the machine of a request |
| `generator_abort` | `exit_code`, `reason` |
| `otlp`, `otlp_by_receiver` | only with live export ([otel.md](/docs/otel.md)); with several receivers `otlp` is the first and `otlp_by_receiver` lists all of them by `name`: `exported` and `dropped` metric `points`, `spans` and `seconds` (seconds of metrics that arrived, or were lost whole), and `last_error`: why the last export failed (`HTTP 401 Unauthorized`, `timeout`, `connection refused`, `DNS`, `TLS`), without header values; from the Blood engine also `check` (what the receiver said to an empty request before the load, per signal), `disabled_at_s` (the second it refused the key and the sending ended), and with `slowerThan` `kept_traces` (iterations sent for a limit or a failure) and `trace_buffer_dropped` (spans that found no room to wait); a run from several regions adds up its machines |
| `timeline[]`, `generator`, `exemplars[]` | up to 300 time points (`t_s`, `seconds`, `sent`, `failed`, `rps`, `med_ms`, `p99_ms`, `in_flight`, `open_conns`, `invalid_seconds`, …) and in `more` the point in detail: `status` (answers 2xx, 3xx, 4xx, 5xx and requests without an answer), `reasons` (the two most frequent and `other`), `phases` (`connect`, `wait`, `receive`: median and p95), `bytes_in`, `bytes_out` of the sockets. `more` is the first thing to go when the summary is over its limit; the generator's self-check over the run (`lag_p99_ms`, `sched_p99_max_ms`, `cpu_pct_max`, `rss_max_mb`, `invalid_seconds`: seconds whose scheduler or dispatch delay was over 5 ms); up to 600 slow or failed requests (`kind`, `operation`, `stage_id`, `at_s`, `status`, `ms`, `trace_id` to find in your tracing, `remote`: the server's `ip:port`, `timing_ms`: `dns`, `connect`, `tls`, `send`, `wait`, `receive`, `error`: `code` and `phase` of a network failure as in `failures[].transport`; a failed one may have `check`: `name`, `selector`, `condition`, `expected`, `actual` and `actual_type`, `near` and `why` — `not_equal`, `not_found`, `unparsable`, `unread` or `expression_failed`) |

### Fields a newer engine adds

They appear only when the run's engine writes them; a summary without them means nothing is known, not that all is well.

| Field | Meaning |
|---|---|
| `measured` | the numbers of the run without its warm-up: `seconds`, `requests`, `failed_rate`, `latency_ms`, `operations[]`, `workflows[]`, and `excluded` (`stages`, `seconds`, `requests`). The headline, the gate and the comparison use it; the fields outside it cover the whole run |
| `warnings[]` | what makes the run meaningless: `code`, `workflow`, `step`, `count`, e.g. `step_never_ran`, `check_never_passed`. Fix them before reading the latency |
| `workflows[].outcomes`, `failed_at`, `completed_ms` | started iterations as `completed`, `failed`, `refused`, `interrupted`; the steps they failed at; the duration of the completed ones only |
| `client_retry` | requests repeated by `client.retry`: how many, and how many recovered |
| `stages[].rate_capped` | closed model: starts the rate ceiling delayed. More than half: raise `maxRate`, the ceiling set the pace |
| `reduced[]` | what was cut from the summary to fit its size limit |
| `unmeasured_steps[]` | steps with `measure: off`: `step`, `workflow`, `requests`, `failed`, `reasons`; they are in no total |
| `engine`, `started_at`, `ended_at` | the engine's name and version, and when the load ran |
| `generator.cpus`, `memory_mb`, `throttled_seconds` | the limits of the engine's container and how long it was throttled |

### What happened, second by second

`capacitylab-load status <run-id> --log` prints the events of a run with their time and machine, together with the log
lines of the engines, during the run and after it:

```text
+00:00  2027-01-12 09:00:03Z  fra #1  load started: engine blood 0.1.0, 4 cores, 4 threads
+06:58  2027-01-12 09:07:01Z  fra #3  unreliable seconds: cpu 97 ×3, last at +07:00
+07:12  2027-01-12 09:07:15Z  fra #1  SLO breached: s2: errors<5%; stopping
```

`--journal <path.json>` writes the events alone (`capacitylab.run-events/1`). A run keeps up to 500 events — the first
100 and the last 400 — and 1 MiB of log lines, shared equally by its machines. Secrets are taken out on the machine,
before anything is sent. The machines send what they have every 5 seconds: of a machine that was lost, only the lines it
had already sent remain. The events are also in the HTML report, under **What happened**; the log lines are not, and
neither are they on a shared page.

An offline run (Enterprise) sends nothing: `run --log <path.log>` writes the engine's lines to your own file.

`capacitylab-load status <run-id> --stages 50-100` adds up the stages of a finished run whose target rate is in the
range, without the timing breakdown and workflows.

The report's owner also sees the command, the settings with their sources and the CI build of the run; a public link
shows only the engine and the time. Outside CI the build is the branch and the commit of the folder's git checkout. A
local run (Enterprise) adds "LOAD/ edited after the commit" when the folder differs from that commit; the CLI of the
service starts no git, so its report cannot tell.

## The file of details

The summary is limited to 512 KiB, so a long run with many steps loses its seconds, and a run that is killed leaves
no summary at all. `--detail run.jsonl.gz` (or `detail: true` in `x-capacitylab-load`: the file goes beside the
summary) keeps every second of every step in a second file. A local run only; the Blood engine.

- Lines of JSON, gzip. The first is `{schema: "capacitylab.detail/1", run_id, part, started_at, steps, stages}`, then
  `{s, step, stage, n, failed, sum, min, max, hist}` (times in µs, `hist` as in the summary), the last is
  `{end: true, rows}`. A request belongs to the second it was sent in, so a slow answer adds another row to an old
  second: **add the rows with the same `s`, `step` and `stage`**. Take percentiles from the sum of the histograms.
- It is written every 10 seconds in blocks that unpack on their own (`zcat` reads the file). After `kill -9` or a power
  cut everything up to the last block is there; without the last line the file is incomplete.
- `capacitylab-load report run.jsonl.gz` prints the steps from the file when there is no summary. There is no verdict: stages, iterations
  and the health of the generator are only in the summary.
- At most 64 MiB for a run, shared by its parts. Over the limit, or when the disk is full or slow, the load goes on and the file is
  marked `complete: false` in `detail` of the summary; `skipped` counts rows the disk had no time for.
- Parts of a run each write their own file; `merge` lists them in `detail.parts`.

## A stretch of the run

On the page of a finished run in the cabinet, drag over a chart: under the charts are the requests, errors and
percentiles of that stretch alone. From the keyboard, type the seconds into the fields; `Esc` clears it. A second axis
puts the rate, errors, a percentile, the iterations in flight or a metric of yours over the charts. The view is in the
address (`#t=820-860&steps=checkout&p=95,99`), so a link opens the same one; the verdict of the run does not change.

Every number there is approximate (`≈`): it comes from the points of the summary, up to 300 a run, so the edges move
to whole points, and a percentile is that of the added histograms of the points. A step has its requests, errors and
the worst p95 of a point. For exact numbers of any second and step, run locally with `--detail`.

## The file of raw requests

`run --samples out.jsonl.zst` (a local run, the Blood engine) writes a row for every request: for your own analysis,
or to check our percentiles. The ending names the format and the compression: `.jsonl` or `.csv`, then `.gz` or `.zst`.

```json
{"schema":"capacitylab.samples/1","run_id":"…","part":"","share":1,"fields":["t","stage","workflow","step","…"]}
{"t":"2026-12-24T10:00:00.123Z","stage":"hold","workflow":"shop","step":"checkout","iteration":812,"attempt":1,"method":"POST","path":"/orders","status":201,"ms":41.7,"intended_ms":42,"ttfb_ms":39.1,"body_in":512,"new_conn":false,"trace_id":"…","in_flight":37}
{"end":true,"written":41230,"dropped":0,"requests":41230,"failed":12}
```

- Fields, always in this order: `t` (sent at, UTC), `stage`, `workflow`, `step`, `iteration`, `attempt`, `method`,
  `path` (the template), `status`, `reason` (only of a failed request), `ms`, `intended_ms` (from the planned moment),
  `dns_ms`, `connect_ms`, `tls_ms`, `ttfb_ms`, `download_ms`, `body_in`, `new_conn`, `trace_id`, `in_flight`
  (iterations in flight on the thread that sent it), `role`, `kept_by`, then `label.<name>` and `meta.<name>`. JSON
  leaves out what has no value, CSV leaves the cell empty. No bodies, headers or query strings are written: a secret can
  get in only through your own labels and metadata.
- The rows are in the order the requests ended. Setup, teardown, background workflows and steps with `measure: off` have
  `role`; they are not in `requests` of the last line.
- CSV: the first and the last line are comments, `# {…}`. A text cell that a spreadsheet would take for a formula starts
  with an apostrophe.
- `--samples-share 0.1` keeps a tenth of the iterations, each whole; percentiles of a part are not those of the run.
  `--samples-only errors` or `--samples-only ">500ms"` keeps only those rows, and with a share also that share
  (`kept_by`: `error`, `slow` or `share`). `--samples-steps checkout,pay` keeps two steps. The last line counts **every**
  request all the same.
- A new file starts every 256 MiB: `out.jsonl.zst`, `out.0002.jsonl.zst` and so on, each with its own first and last
  line; add the last lines up. `split: {bytes, seconds}` in `x-capacitylab-load.samples` changes that.
- At most 1 GiB for a run (`--samples-max 2GiB`). At the limit, or when the disk is full, the writing stops and the load
  goes on: `samples.stopped` in the summary is `max_bytes`, `disk_full` or `write_error`. A disk that is too slow costs
  rows (`dropped`), never the load. After `kill -9` the finished files are whole and the last one lacks 2–3 seconds.
- A file that is there is not touched without `--overwrite`. Before the start the CLI prints how big the files will be:
  about 25 bytes a row compressed, 280 without.

```sql
select step, quantile_cont(ms, 0.95) from read_json('out.jsonl', ignore_errors = true) where role is null group by step
```

Another tool reads the rows after `capacitylab-load samples convert --to jtl out.jsonl.zst out.jtl`: the CSV of JMeter 5
(`jmeter -g out.jtl -o report`), with all the parts beside the file. `label` is the step, `threadName` the workflow,
times are whole milliseconds. What the file does not have is empty, except `bytes`, `sentBytes`, `grpThreads`,
`allThreads`, `Latency` and `Connect`: JMeter does not open a file without these numbers, so an unknown one is 0 (always
so for `sentBytes`). Rows with `role` are left out.

## Apdex

`x-capacitylab-load.apdex: {satisfied: 500ms, tolerated: 2s}` adds how many answers were fast enough: the shares within
the first bound, within the second (four times the first by default), slower, and errors. An error is never satisfied,
however quick. The index beside them is `(satisfied + tolerated / 2) / all`. A step takes bounds of its own.

- It is counted from the histograms of the summary, so `capacitylab-load report <file|run-id> --apdex 300ms,1s` counts
  it again with other bounds, without a new run. `±` is how far the index may be off: answers in the bucket of a bound
  (0.5 %) may lie on either side. A summary with coarse histograms, or one without that of the errors, has no index.
- `at_least: 0.9` is a limit of the run: the verdict and the gate fail below it (`apdex` in `gate`), and are
  `not_measured` when the limit is within `±`. The engine does not know Apdex, so it is not a condition of `stop`.

## The bodies of failed requests

`capacitylab-load report <file|run-id> --html report.html --with-bodies` adds the failed requests that steps with
`capture` kept, with the masked headers and bodies. They are only in that file on your disk: the page of the run and its
public link never have them. For a file, the captured requests are read from `<file>.failures.jsonl` beside it.

## What the measurement is

- HTTP only, from one generator machine sized to the run (`performance-1x`, `-2x` or `-4x`), in the region the run names ([access.md](/docs/access.md#regions)); the report says which. A run from several regions uses one such machine per region; the totals are sums, and the percentiles of the whole run are computed from the regions' latency histograms merged together (they differ from exact ones by a few percent).
- A run from several regions ends as soon as one region stops itself (`slo_stop`, `target_stop`) or its generator aborts: the other machines send nothing new, finish what is in flight and hand over their part of the summary. A region whose machine gave no summary is `lost: true` in `regions[]`, and the totals are those of the others.
- Measured from the outside: how the application answered, not why. Correlate with your own telemetry: every request carries W3C `traceparent` and `x-capacitylab-load-run-id` ([monitoring-setup.md](/docs/monitoring-setup.md)).
- Redirects are not followed, so they count as 3xx answers, unless the scenario sets `redirects`: then only the last answer counts, and the hops are in `auxiliary[]` and `operations[].redirects` (`responses` that came after a redirect, `hops` in all).
- Errors and timeouts count toward the error share.
- With client retries, every attempt is a separate HTTP request in `requests`, `statuses`,
  latency/timing histograms, `bytes_in`, `failed_rate`, `failures[]` and exemplars: a `503` followed by a
  successful retry still shows as a failed request and is judged by SLO/stop/gate and the request-based
  signals. Retry waits are not request latency (they count in iteration duration and drain), and there is
  no separate counter for attempts or user outcomes. The peak request rate,
  `engine_rate_over_limit`, machine size and price deliberately use the worst-case `maxAttempts` even on
  a healthy target; `check` warns that conditional waits are not in the slot estimate, so
  `unsent_slot`/`not_delivered` may rise under a degrading target.

How to write up a result and what to check before blaming the application: [diagnose-result.md](/docs/diagnose-result.md).

## A run of your own machine

```bash
capacitylab-load upload summary.json --name "release 4.2, stand B"
```

`upload` puts a finished run of your own machine (the file of `--summary`) beside the cloud runs: it can be compared, shared, named and deleted like them. Before anything leaves it prints every address and name in the summary and what stays here, and asks. In CI answer with `--yes`; without a terminal and without `--yes` nothing is sent.

- **Never sent**: the plan, data rows and variables, secrets, examples of passed requests. Texts and examples of errors stay too, unless you add `--with-errors`.
- `--no-source` replaces addresses, paths and names of the scenario with `target-1`, `path-2`, `step-3`. The numbers come from the scenario's order, so runs of one scenario still compare. The name you give with `--name` is sent as it is.
- The run is marked "own machine" with the cores and the memory of that machine: the service did not measure it. It costs no credits and is never an automatic baseline of a cloud run; pin it, or name it with `--baseline`, to compare with it.
- The offline runner has no such command: it calls nothing but your target. Take its summary file to a computer with the public CLI.
