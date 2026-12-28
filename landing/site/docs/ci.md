# Running from CI/CD

A pipeline re-tests every release with the same `LOAD/`, fails when the target got worse, pins each accepted release as the baseline for the next one, and posts a summary to the pull request.

**Every pipeline run is a charged load test.** An agent adds this job only after its user said yes to a concrete proposal: what triggers it (every merge to the main branch, a release tag, nightly, every pull request), about how many runs a month that makes, the credits per run (`capacitylab-load check` prints each profile's price) and per month. Without that yes, leave the command in `LOAD/README.md` for your user to run by hand.

## Set up once

| | |
|---|---|
| Key | a CI secret `CAPACITYLAB_KEY`; never print it. Give CI its own key: `capacitylab-load keys create --label ci --scope runs:write --ttl 90d` (or `runs:write,settings:write` if the pipeline sets test windows), not the account's `main` key ([access.md](/docs/access.md#keys-and-scopes)) |
| Hosts | commit the key's line to the application's `/.well-known/capacitylab-verify.txt`: every environment that deploys it proves itself, preview hosts included. A DNS TXT record proves one exact name. |
| Scenario secrets | CI secrets exposed as environment variables with the names `LOAD/` declares |
| Order | deploy to staging first, then the load test |
| Data | reset the staging data before the test (restore a snapshot or run the seed script), so a growing database does not slow every next release; see [data-volume.md](/docs/data-volume.md). If the application has seed and cleanup endpoints, `LOAD/`'s own setup and teardown can call them ([load-format.md §7.4](/docs/load-format.md#74-setup-teardown-and-background-workflows)) |
| Cost | every run is charged ([access.md](/docs/access.md#ceilings-and-price)): 30 iterations/s for 10 minutes is 10 credits, so a gate on every pull request costs that per pull request. Re-test releases with a short constant run; keep the full search for planned changes. Waiting (`--wait-for-slot`, `--wait-for-window`) costs no credits, but your CI bills the job's minutes while it waits. |

Changing the CI key: rotating or revoking a key stops its runs and cancels its scheduled runs and program steps. For a planned change, issue a new key, put it into the CI secret, re-create the schedules with it, then revoke the old one; rotate only a key that leaked. An expired key gets `401 key_expired`; `capacitylab-load me` warns 7 days before.

## The gate

Keep the release run in `LOAD/` as a profile ([load-format.md §7.2](/docs/load-format.md#72-run-profiles)), so the pipeline and your own re-tests run exactly the same thing:

```yaml
x-capacitylab-load:
  runs:
    release: {rps: 30, duration: 10m, gate: true, tags: [release], stop: {when: [{p95: 800ms, errors: 5%}]}}
```

```bash
capacitylab-load run ./LOAD --target "$STAGING_URL" --cloud --profile release \
  --tag "$GITHUB_SHA" --markdown capacitylab.md --wait-for-slot 30m
```

The profile's `tags` and each `--tag` mark the run: here the commit (`$GITHUB_SHA` on GitHub, `$CI_COMMIT_SHA` on GitLab; an empty tag fails the step). `capacitylab-load runs --tag release` lists the release series, and `capacitylab-load runs --tag <sha>` finds the run of one build.

The profile's `gate` (or `--gate` on the command line) fails the step when the run stopped on an SLO breach, sent no requests, could not start more than 5 % of its planned iterations (`unsent_slot` + `unsent_dispatch`), lost a region's result, had 1 % errors or more (`--gate-errors`; `0%` fails on any error), or the comparison with the baseline calls a p95 or the limit `worse`. The gate and the "What changed" list in `--markdown` are one comparison ([results.md](/docs/results.md#what-changed-and-why)) with your `--gate-p95`, so the gate never fails on what that list calls unchanged. It covers the overall p95, every step's and every workflow's, the holds of a staircase, and of LLM and voice runs also the first text, TPOT, WebSocket reply and voice turn pause, so one slow endpoint fails the release even when the average holds. Each may lose `--gate-p95` (default 20 %) plus its own run-to-run spread, when the service has measured it (see [Noise](#noise)), and the change must be confirmed by both runs' samples; a p95 behind fewer than 73 answers on either side, or without a histogram, is skipped with a note. When the comparison is not allowed (no baseline, another `LOAD/`, region or address, a smoke or overlapping run…) the regression check is skipped with a note that says why. A capacity search is gated on its answer and, against the baseline, fails (exit 3) when it failed at a rate the baseline held (against an older baseline: when its limit dropped by more than max(its precision, 10 %)). A new error reason is printed with the other findings but does not fail the gate by itself: the error share does.

With a stop condition (`stop.when` or `--stop-when`), the gate also judges its stage (the last stage that ran, or the whole constant-rate run) against it — including latency (`pXX`), SSE time to first event (`first_event`, overall or scoped to `operations`), WebSocket replies (`reply`) and `errors` — the same way the report does ([results.md](/docs/results.md#stage-verdict-against-the-slo)): pass, fail, inconclusive (the limit is near: run longer), too few answers to tell, or not measured (the run has no data for the condition, for example `reply` without a WebSocket reply). Before that, with or without a stop condition, it checks the generator itself: a stage where it fell behind is "the generator did not deliver" and is not judged.

Too few answers fail the gate with exit 10, so size the gate's stage for its conditions: a p95 bound needs at least 73 answers, a p99 bound 381, an error limit of 1 % at least 381 requests (5 %: 73; 0.1 %: 3 838). A short smoke run gated with stop conditions usually exits 10 with "too few answers to judge the SLO": gate a smoke run without `stop`, or run the gate long enough.

`--fail-on-slo` is the short gate, for a pipeline without a baseline: the run's stop conditions (else `x-capacitylab-load.slo`), and 5 % errors or more when none of them limits errors on all requests. A `gate` in the profile or a `--gate*` flag keeps its own limits.

### Exit codes

`capacitylab-load help exit-codes` prints this table.

| Code | `reason` | Meaning | What a pipeline does |
|---|---|---|---|
| 0 | `passed` | the run took place and passed its gate, if it had one | go on |
| 1 | `no_result`, `no_requests`, `schedule_failed`, `armed_expired` | there is no result, and the cause is none of those below: a cancelled schedule, an `--armed` run nobody started, a run without a summary, no request was sent | look at the output |
| 2 | `usage` | wrong flags, `LOAD/` or a missing secret; nothing ran | fix the test |
| 3 | `gate_failed` | the target did not hold a condition: an SLO, the error limit or the comparison with the baseline | block the release |
| 4 | `window_closed` | a target host's test window is closed; the run did not start (see below) | skip or wait |
| 5 | `setup_failed` | the scenario's setup failed; there was no load | fix the test data |
| 6 | `target_down` | the target gave no HTTP response or showed a wrong certificate (`target_stop`, [results.md](/docs/results.md)) | check the deployment |
| 6 | `target_not_ready` | a service of `ready` did not answer SERVING in time; there was no load | check the service, or give it longer |
| 7 | `generator_failed` | the generator, its region or the service failed, or the load was not delivered as planned | run again |
| 8 | `refused` | the service refused: the key, credits, the right to the target or a limit | fix the account |
| 9 | `stopped` | a person stopped the run in the cabinet, through the API or with `stop` | ask them |
| 10 | `not_measured` | the run took place but cannot be judged: too few answers, no data for a condition, or a result too near the limit | run longer |
| 130 | `interrupted` | Ctrl+C or SIGTERM ended the command | |

With several causes the first of 130, 8, 7, 5, 6, 10, 3 is returned. Treat a code you do not know as a failure. A run that stopped on its SLO without a gate exits 0, as before.

With `--fail-on-slo` or `--json` the last line of stdout is one JSON object with the same answer: `{"schema":"capacitylab.cli/1","command":"run","run_id":"…","reason":"gate_failed","exit_code":3,"warnings":[],"data":{…}}`.

`--json` works with every command and prints that one line to stdout; the text for people goes to stderr:

- `error` is there when the command failed: a stable `code`, a `message`, and where known `file`, `pointer` and `request_id` (name it to support). Decide by `code` or `reason`, not by the message.
- `warnings` holds up to 200 `{code, message}`; `warnings_omitted` counts the rest.
- `data` belongs to the command. `check`: `issues` with every error of the folder. `run`: `report_url`, `charged_micros` and `currency` (millionths of a dollar, known once the run is over) and `verdict`. `compile` needs `--out` and gives the `path`, `digest` and `size_bytes`. `regions`: the list of regions. `compare --json` printed its answer bare in earlier versions; now it is in `data`.
- The line never holds a key or a secret: `keys create`, `keys rotate` and `webhook set` print those to stderr.

### The course of a run as events

`capacitylab-load run ./LOAD --events events.jsonl` writes what happens as JSON Lines, `capacitylab.run-events/1`; `--events -` (or `--json-stream`) writes them to stdout for your own panel or notice, and the text for people goes to stderr. Every line has `type`, `seq`, `at` and, once known, `run_id`:

- `stream` (the schema), `accepted` (`report_url`, `price_micros`), `run_started` (`stages`), `run_stopping`, `notice` (a warning with its `code`);
- `stage_started` and `stage_finished` (`sent`, `failed`; a search and the last stage also have percentiles and `slo`). They come with the first snapshot that shows them, so the counts of neighbouring stages may differ from the report by the requests of a few seconds;
- `progress`: `sent` and `failed` over `seconds` from `from_s`, `p99_ms` of the last seconds, `in_flight`;
- `slo_breached` for each condition the target did not hold, then `run_finished` with `result`, the object `--json` prints.

A slow reader loses only `progress`, counted in `dropped_progress` of the last line; a closed one changes nothing. The file must be new, or pass `--force`.

### The verdict file

`--verdict <file>` (of `run` and `status --wait`) writes what was judged as JSON, `capacitylab.verdict/1`: the exit code, every condition with its value, limit, counts and outcome, and the rules of the gate. A condition has `metric`, `stat`, `op` (`lt`, `le`, `gt`, `ge` or `between` with `limit_high`), `unit`, `scope` (`operations`, `workflows`, `group`, `labels`) and, where a sample is needed, `needed`. The same object is `data.verdict` of the last line, and `GET /v1/runs/<id>/verdict` returns it for the run's own conditions, without your gate.

```json
{"schema": "capacitylab.verdict/1", "run_id": "…", "outcome": "fail", "exit_code": 3, "reason": "gate_failed",
 "conditions": [{"name": "checkout p95", "source": "stop", "metric": "latency", "stat": "p95", "op": "le", "limit": 800, "unit": "ms",
   "scope": {"operations": ["checkout"]}, "stage": "hold", "value": 912.4, "good": 9120, "n": 10000, "target": 0.95,
   "interval": [0.9063, 0.9174], "outcome": "fail", "level": "fail", "reason": "p95 912.4 ms > 800 ms"}],
 "gate": [{"rule": "errors", "limit": 0.01, "value": 0.002, "outcome": "pass"}]}
```

- `outcome`: `pass`, `fail`, `inconclusive`, `too_few`, `not_measured`, `not_delivered` (the generator, not your target), or `not_run`: no load ran, `reason` and `message` say why. The file is written then too.
- `source`: `stop` (the run's stop conditions), `slo` (`x-capacitylab-load.slo`) or `default`: the 5 % error limit of a run whose conditions set none.
- `good` of `n` answers were within the limit, `target` is the share that must be; `interval` is the 95 % confidence interval of that share.
- Without a gate the exit code stays 0 whatever the conditions say; read `outcome`.
- In GitHub Actions the step also gets [outputs](#a-ready-job-for-your-ci): `outcome`, `reason`, `run_id`, `p95_ms` and others; `--dotenv <file>` writes the same for GitLab.

### Regression rules

`gate.regression` of a profile names what else must not get worse than the baseline:

```yaml
gate:
  errors: 1%
  regression:
    - {metric: latency, stat: p99, max: 15%, operations: [checkout]}
    - {metric: first_event, stat: p95, max: 200ms}
    - {metric: iterations, stat: rate, max: 5%}
```

| `metric` | `stat` | `max` |
|---|---|---|
| `latency` | `p50`, `p95`, `p99`; with `operations`: `p95`, `p99` | `15%` or `200ms` |
| `iteration` (needs `workflows`) | `p95`, `p99` | `15%` or `2s` |
| `first_event`, `first_text`, `tpot`, `reply`, `turn` | `p50`, `p95`, `p99` | `15%` or `200ms` |
| `errors`, also with `operations` | `share` | points of the share: `1%` lets 0.5 % become 1.5 % |
| `requests`, `iterations` | `rate` (less is worse) | `5%` or `5/s` |

- The usual run-to-run spread of the value, once the service has measured it on three comparable runs, is added to `max`.
- A percentile fails only when the answers confirm the growth, as in "What changed", and a growth of a few milliseconds is no regression for a rule in percent (10 ms; 20 ms for `first_event`, `first_text` and `turn`; 2 ms for `tpot`).
- With no baseline, or one with another address, region, `LOAD/` or schedule, the rule is a note and the exit code stays. A rule that could never apply (an unknown step, `first_event` without a stream) is refused before the run.
- `p95` (default 20 %) keeps working beside the rules. The rows in `gate[]` have `rule: "regression"`, `metric`, `stat`, `scope`, `value`, `baseline`, `noise` and `limit`, the highest (lowest for a rate) value allowed.

### JUnit

`--junit <file>` writes the same verdict as JUnit XML, a test case per condition and gate rule: GitLab shows it in the merge request (`artifacts: reports: junit: capacitylab.xml`), Jenkins and Azure in their test tabs. A broken condition is a `failure`; one that could not be judged (too few answers, too near the limit) or is only a warning is `skipped` with the reason. When the run did not take place or did not measure the target there is a case `run` with an `error`. The file is written in every case and does not change the exit code.

### Percentiles

What `run` and `status` print about a finished run goes in one order: the verdict by the run's own conditions, every limit (set, got, outcome), the stages, the steps, the main causes, what the measurement is worth, the link. `--summary-mode compact` (the default) shows up to 20 steps, the slowest when there are more; `full` shows all of them, the phases of a request, the workflows and the steps of every stage; `off` leaves the verdict and the link. Files, the gate and the exit code do not depend on it.

`--percentiles 50,95,99.9,max` (with `run` and `status`) adds a table for the run, its stages, steps and workflows to the text, `--markdown` and `--report`, and sets the percentiles of `--csv`; `--time-unit s|ms|us` fixes the unit. The numbers come from the histograms of the summary, so an old run needs no repeat. `too few answers (needs 3838)`: the run cannot show that percentile. In a profile: `view: {percentiles: [50, 95, 99.9], unit: auto, columns: [requests, errors, latency]}`. The analysis page takes `?percentiles=50,99.9`.

### Tables

`capacitylab-load run --name "no cache" --note-file why.md` names the run and keeps a note with it (Markdown: headings, lists, `https` links, code; HTML is shown as text). `capacitylab-load note <run-id> "restarted the database" --at +06:30` puts a mark on the charts of the run; without `--at` the text is its note. `capacitylab-load runs --outcome fail --host shop.example.com --since 7d` finds runs, `runs delete <run-id>` deletes one with its results.

`capacitylab-load report <file|run-id>` writes the outputs of a finished run again, without a new run: `--html`, `--markdown`, `--csv`, `--junit`, `--verdict`, `--percentiles`, another `--baseline summary.json`, and the gate flags with the exit code `run` would have. A file is what `run --summary` wrote; it is read without the network and without a key. A run that was cut before its end is `Incomplete`, and its gate is `not_measured` (exit 10).

`--only-steps 'checkout*'` and `--skip-steps` (with `run`, `status` and `report`; `--stages` with `report`) choose the rows of the HTML report, the Markdown and the CSV: names through a comma, `*` is any text. The totals, the verdict and the gate are always for the whole run, and the report says how many rows it shows. A name that matches nothing is a usage error with the nearest names.

`--csv <folder>` writes `steps.csv`, `stages.csv`, `workflows.csv`, `errors.csv`, `timeline.csv`, `labels.csv` (a column `label_<name>` for each label), `custom.csv` (your metrics; the row without `stage` is the whole run) and `verdict.csv`, each only when it has rows; `status <run-id> --csv <folder>` does it for a finished run, and the analysis page has the same files as a zip. UTF-8, comma, a dot in fractions, the unit in the column name (`p95_ms`). A percentile with too few answers is an empty cell with the reason in the column beside it (`p99_note`). Do not average percentiles of several rows: add up counts only. A name that a spreadsheet would run as a formula gets a leading `'`.

**Changed in this release.** Codes 5 to 10 were 1 before, a result too near the limit was 3, and a refused `LOAD/` or a missing secret was 1. A pipeline that compares the code with `1` should compare it with `0` instead. `--legacy-exit-codes` returns the old codes for two releases.

Use the gate for a constant-rate re-test. In a capacity search an SLO stop is the expected result, not a failure.

### Webhook

To learn the outcome of a nightly run without polling, give the account one address:

```
capacitylab-load webhook set https://ci.example.com/hooks/load   # prints the signing secret once
capacitylab-load webhook test
capacitylab-load webhook deliveries                              # the last 50: answer code and time
capacitylab-load webhook remove
```

Every cloud run that closes sends one `POST`, usually within a minute:

```json
{"schema": "capacitylab.webhook/1", "event": "run.finished", "delivery_id": "dlv_…", "sent_at": "…",
 "run_id": "…", "outcome": "fail", "exit_code": 3, "failed_conditions": ["checkout p95"], "report_url": "https://…"}
```

- `event` is `run.slo_stopped` when a stop condition ended the run, `run.unreliable` when the run is not a measurement (`too_few`, `not_measured`, `not_delivered`, `inconclusive`, `not_run`), and `run.finished` otherwise. `outcome` and `exit_code` are those of the verdict file by the run's own conditions: the gate of your pipeline is not known to the service. A test notice has `"test": true`.
- `CapacityLab-Signature: t=<unix>,v1=<hex>` is HMAC-SHA256 of `<t>.<body>` with the secret. Check it on the raw body and refuse an old `t`.
- Any 2xx within 10 seconds is delivered. Otherwise the notice is sent again after 1, 5 and 30 minutes, 2 and 6 hours with the same `delivery_id`: ignore an id you have seen. `410` turns the address off.
- The address must be public `https` without credentials; its name is resolved and checked before every attempt, and redirects are not followed. Runs with private reports carry no `report_url`.

### Chat notices

`webhook` above is one address for every outcome. `notify` adds up to 20 more, chosen by outcome, tag and host, and writes the message a chat shows:

```
capacitylab-load notify add slack --url-env SLACK_URL --on fail,not_delivered --tag nightly
capacitylab-load notify add webhook --url-env HOOK_URL --template '{"text":"{name}: {outcome}, p95 {p95_ms} ms"}'
capacitylab-load notify test ntf_…
capacitylab-load notify list
capacitylab-load notify remove ntf_…
```

- `slack`, `teams` and `discord` take the address of the chat's incoming webhook. The address is a secret: it is read from the environment and never shown again.
- `--on`: `started`, `pass`, `fail`, `not_delivered` (the run is not a measurement), `aborted` (stopped, or never ran). Default `fail,not_delivered,aborted`. A run must carry every `--tag` and load one of the `--host`s.
- A message has the outcome, p95, the error share, the limit found, the conditions not met and, after a failure, up to three worst steps, with a link to the run page behind the sign-in. It never has errors of your target in their own words.
- A `webhook` gets the signed `capacitylab.webhook/1` with `name`, `run_url`, `p95_ms`, `failed_rate`, `limit` and `worst_steps` added, or your `--template` of up to 4 KB.
- A notice is sent again as above, except after a `4xx` other than 408 and 429. Twenty failed attempts in a row turn the notification off; `notify list` says so, and `GET /runs/<id>` lists the notices of a run.
- A [suite](#a-suite-of-runs) sends one notice, not one per run. Email is not available yet.

### A suite of runs

Several scenarios before a release are one file, one price and one exit code:

```yaml
# suite.yaml
suite: release
order: sequential        # or parallel
onFail: stop             # or continue
runs:
  - {name: checkout, folder: ./LOAD, profile: peak, tags: [release]}
  - {name: search, folder: ./search, profile: smoke, target: https://stage.example.com, region: fra}
```

```
capacitylab-load suite check suite.yaml                      # compiles every run and adds up the price, offline
capacitylab-load suite suite.yaml --max-credits 500
capacitylab-load suite status ste_… --wait
capacitylab-load suite stop ste_…
```

- Every folder is compiled and every run is checked by the service (limits, the right to the target, price) before the first one starts. One error, and none starts. Folders are named from the place of the file.
- You agree on the sum with `--max-credits`, or by answering in a terminal. Credits are charged run by run, as each starts. A run the balance no longer covers did not run, and the suite goes on by `onFail`.
- The service leads the suite, so `--detach` and a closed laptop change nothing. A run waits for its host's test window for up to a day.
- A run fails the suite when it ends with a code above 0; its conditions are those of its `LOAD/`. `gate: false` keeps its unmet conditions out of the suite's result. `onFail: stop` cancels the runs that have not started, and they cost nothing.
- The exit code is the worst run's, in the order of `help exit-codes`. Ctrl+C ends the active run and cancels the rest.
- `order: parallel` needs `allowOverlap: true` when two runs load one host; their numbers then include each other's load.

### Progress

While a run goes, `run` and `status --wait` print the elapsed time, the planned and the current rate, iterations in flight and the errors to stderr. On a terminal it is one block redrawn in place, with the steps; in a CI log it is a line every 5 seconds of the first minute, then a line a minute. `--no-color`, `$NO_COLOR` (even empty) and `TERM=dumb` choose the lines on a terminal too. `--quiet` leaves only the result and errors. stdout never carries the progress.

## Production and test windows

A pipeline that runs during the day must not load production then. Set the production host's windows once ([access.md](/docs/access.md#test-windows)); a run outside them does not start and the CLI exits 4. Pick what the pipeline does then:

- **Skip**: treat 4 as "not now": `capacitylab-load run ... --profile release || [ $? -eq 4 ]`, and run the production re-test from a scheduled night pipeline.
- **Wait**: `--wait-for-window 12h` waits until the window opens, then starts; the CI job's timeout must cover the wait plus the run, and your CI bills those minutes.

Staging usually needs no windows.

## Starting the load with a rollout

Machines and setup take from tens of seconds to minutes, so a run cannot start at the moment you switch the traffic. Get them ready first:

```bash
capacitylab-load run ./LOAD --cloud --profile release --armed --max-wait 10m --detach   # prints the run id
capacitylab-load status <run-id>          # armed: the machines are ready, setup is done
./switch-traffic.sh && capacitylab-load start <run-id>
```

- `start` begins the load on every machine at one moment, 2 seconds later; a second `start` names the same moment. Without `--detach`, Enter in the first window does the same and `Ctrl+C` cancels the run.
- `--max-wait` is 30s to 10m (default 10m), and its minutes are paid: `max-price` and the shown price count them, the unused ones come back. Nobody started it: no load, teardown runs, exit 1 with `reason: armed_expired`, only the wait is charged. A machine lost while waiting cancels the run for free.
- A test window is checked by `start`, not by `run`: outside it `start` is refused and the run goes on waiting.
- Tokens taken by setup get older while the run waits: `start` warns when setup ended more than 5 minutes ago.
- It needs the Blood engine of the service and does not go with `--program`.

## The baseline

Each run is compared with the key's **pinned baseline** for that target, else with the previous run ([results.md](/docs/results.md#comparison-with-the-previous-run)). Comparing with the previous run lets a series of slightly slower releases drift unnoticed, so pin the release you accepted:

- `--pin-baseline` pins the run when it finished and, with `--gate`, passed it: use it on the main branch or the release pipeline, not on pull requests. If pinning itself fails, the step stays green and prints a warning with the command to pin later.
- `capacitylab-load baseline <run_id>` pins any finished run by hand, e.g. after changing `LOAD/` or the schedule, when the old baseline stops being comparable.
- `--baseline <run_id>` compares one run with another run instead.

A baseline and the previous run belong to the run's target origins. A preview or review app on a host of its own per pull request has neither, so its gate checks the SLO and errors but skips the regression check with a note (unless the job passes `--baseline <run_id>` of a comparable run). To fail a pull request on a slowdown before the merge, deploy it to one fixed pre-merge host that keeps its baseline (one pipeline at a time), or gate after the merge on staging.

## Pull request summary

`--markdown <file>` writes the verdict, the baseline against this run (p50/p95/p99, errors, rate, the limit for stepped runs), what changed and the differences that explain it, the steps that failed most and the report link (it opens only for the key's owner after signing in). Post it with your CI: `gh pr comment <number> --body-file capacitylab.md`, or append it to `$GITHUB_STEP_SUMMARY`; on GitLab, a merge request note through the API ([GitLab CI](#gitlab-ci)).

## Parallel pipelines

One key runs up to `max_concurrent_runs` load tests at once, but not two on the same host. `--wait-for-slot 30m` waits for a free slot instead of failing with `409 host_busy`, `too_many_active_runs`, `rps_busy` or `target_rate_busy`. It does not stop two pipelines from deploying different builds to the same staging: run the whole workflow in one concurrency group (as below), or give each pipeline its own staging and key.

## Noise

Two runs of the same release never give the same p95, and every endpoint and workflow varies differently. The service measures it for you: for each run it takes the key's last (up to five) comparable runs on that target (same `LOAD/` and schedule, no SLO stop or generator abort) and computes the spread of p95, (max − min) / median, overall, per step and per workflow, once there are at least three. With a pinned baseline it takes only runs no newer than the baseline, so a release that failed the gate does not widen the allowance for its own re-run. The gate adds each item's own spread to `--gate-p95`; the report shows it next to each step. Until three comparable runs exist, every item gets the same `--gate-p95`, and the gate says so in a note.

## A ready job for your CI

```bash
capacitylab-load init --ci github      # or gitlab, jenkins, azure, circleci, teamcity, codebuild
```

writes one file where that system looks for it and never changes a file that is there: `.github/workflows/load-test.yml`, `capacitylab-load.gitlab-ci.yml`, `load-test.Jenkinsfile`, `azure-pipelines-load.yml`, `.circleci/config.yml`, `.teamcity/settings.kts`, `buildspec.load.yml`. The job runs the profile `release` by hand or on a release tag, not on every push, one run against the stand at a time, with the CLI pinned to the version that wrote the file. It does nothing until you add the key: every run is charged. A cancelled job stops its run. Pull requests from forks do not see the secrets, so they cannot run it.

What the next steps can read:

| GitHub output | GitLab variable (`--dotenv <file>`) | |
|---|---|---|
| `outcome`, `exit_code`, `reason` | `LOAD_OUTCOME`, `LOAD_EXIT_CODE`, `LOAD_REASON` | the verdict file's fields |
| `run_id`, `report_url` | `LOAD_RUN_ID`, `LOAD_REPORT_URL` | the run and its report |
| `failed_conditions` | `LOAD_FAILED_CONDITIONS` | names of the broken conditions: a line each, through `; ` on GitLab |
| `p95_ms`, `error_ratio` | `LOAD_P95_MS`, `LOAD_ERROR_RATIO` | of the whole run; empty without a summary |
| `summary_path` | `LOAD_SUMMARY_PATH` | the file of `--summary` |

## GitHub Actions

```yaml
# Trigger it as agreed with your user (e.g. on push to the main branch): every run is charged.
# Workflow level: one pipeline on staging at a time, so deploy and load test measure the same build.
concurrency: { group: staging, cancel-in-progress: false }

jobs:
  # deploy-staging: ...
  load-test:
    runs-on: ubuntu-latest
    needs: deploy-staging
    steps:
      - uses: actions/checkout@v4
      - run: curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh && echo "$HOME/.local/bin" >> "$GITHUB_PATH"
      - run: >
          capacitylab-load run ./LOAD --target "${{ vars.STAGING_URL }}" --cloud
          --profile release --tag ${{ github.sha }} --markdown capacitylab.md --wait-for-slot 30m
          ${{ github.ref == 'refs/heads/main' && '--pin-baseline' || '' }}
        env:
          CAPACITYLAB_KEY: ${{ secrets.CAPACITYLAB_KEY }}
          SHOP_TEST_PASSWORD: ${{ secrets.SHOP_TEST_PASSWORD }}   # every secret LOAD/ declares
      - if: always()
        run: test -f capacitylab.md && cat capacitylab.md >> "$GITHUB_STEP_SUMMARY" || true
```

To post the summary on the pull request instead: `gh pr comment ${{ github.event.pull_request.number }} --body-file capacitylab.md` (with `GH_TOKEN` and `pull-requests: write`). If staging deploys only from the main branch, a pull request cannot be measured there: gate after the merge, or against a preview environment that deploys the pull request.

## GitLab CI

```yaml
# Trigger it as agreed with your user (here: every push to the default branch): every run is charged.
load-test:
  stage: test                      # after the job that deploys staging
  image: debian:12
  resource_group: staging          # one pipeline on staging at a time
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  variables:                       # CAPACITYLAB_KEY and every secret LOAD/ declares: masked CI/CD variables
    STAGING_URL: https://staging.example.com
  before_script:
    - apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null
    - curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh
    - export PATH="$HOME/.local/bin:$PATH"
  script:
    - PIN=""; [ "$CI_COMMIT_BRANCH" = "$CI_DEFAULT_BRANCH" ] && PIN=--pin-baseline
    - >
      capacitylab-load run ./LOAD --target "$STAGING_URL" --cloud --profile release
      --tag "$CI_COMMIT_SHA" --markdown capacitylab.md --wait-for-slot 30m $PIN
  artifacts:
    when: always
    paths: [capacitylab.md]
```

To post the summary on a merge request, run the job in a merge request pipeline (`if: $CI_PIPELINE_SOURCE == "merge_request_event"`, measured against a host that deployed it, see [The baseline](#the-baseline)) and add, with a project access token with the `api` scope in `GITLAB_API_TOKEN`:

```bash
curl -fsS -X POST -H "PRIVATE-TOKEN: $GITLAB_API_TOKEN" --data-urlencode "body@capacitylab.md" \
  "$CI_API_V4_URL/projects/$CI_PROJECT_ID/merge_requests/$CI_MERGE_REQUEST_IID/notes"
```

A failed job blocks the merge only when the project requires it: Settings → Merge requests → "Pipelines must succeed". Turning it on is your user's decision.

To keep a pipeline on one version of the CLI, name it: `… | sh -s -- --version 1.8.2` ([every version stays available](/docs/access.md#the-cli)).

Other CI systems need the same steps (`init --ci` writes them for five more): install the CLI, run the `release` profile (or `--gate`), publish the Markdown file. `--summary summary.json` saves the raw summary for checks of your own ([results.md](/docs/results.md#summary-fields)).
