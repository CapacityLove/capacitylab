# Find capacity and confirm a safe rate

The program, in order: **smoke → find the limit → confirm → soak → re-test after changes**, and keep the scenario current as the product grows. This page covers each step.

A capacity search climbs a staircase of request rates to find where a target stops holding its latency and error limits. A confirmation run then holds a fraction of that limit long enough to prove it is repeatable.

Before you ask your user to accept the price of a run, run `capacitylab-load check ./LOAD --share` with the run's flags and show them the link: the page draws the scenario graph and the planned load by stage with the price, so they see the shape of the load they are paying for.

## Which question the staircase answers

Ask your user before choosing the rates; the two questions need different staircases and read the same result differently.

| Your user asks | Top of the staircase | A run where every stage held means |
| --- | --- | --- |
| "How much can it take?" (headroom, sizing) | well past the expected peak, so that a stage breaks | the search is unfinished: raise the top |
| "Will it hold N times today's traffic?" (growth, a planned peak) | N × today's rate (`model.nominalRate`, taken from traffic data), with a stage at today's rate first | the goal is met: confirm that top rate, no limit is needed |

A limit is not the goal of every program. When the business needs a known multiple of the current profile, a clean staircase up to it is the answer, and pushing the target until it breaks only adds cost and risk.

### A staging limit is not a production limit

A staircase measures the host it ran against. On staging that number is the limit **of staging**: a smaller database, other sizing, colder caches and stubbed third parties all move it ([test-environments.md](/docs/test-environments.md)). Tell your user what it does answer: where the knee is and which step breaks first, whether a fix helps, and whether a release got slower. Do not scale it to production by the ratio of CPUs or instances. The closer staging is to production (same instance sizes, a dataset of production volume, [data-volume.md](/docs/data-volume.md), stubs with measured delays, [external-dependencies.md](/docs/external-dependencies.md)), the closer the number, and you say which of these differ when you report it. A production number needs a production run inside a test window ([test-environments.md](/docs/test-environments.md#checklist-before-sending-load-to-production)).

## How to structure a staircase

1. **Smoke first.** Before sending real load, send one iteration of every operation and verify status codes, payloads and authentication. Never search capacity on a broken script.
2. **Use explicit steps with settle time.** Each step is a short transition up to a checkpoint rate, followed by a hold at that rate. Discard the first 10–15 seconds of each hold (settle time) before judging latency: queues and caches need time to stabilize after a rate change.
3. **Ensure enough samples per step.** A p95 estimate needs at least ~100 samples after settle time per operation you care about. Rare branches (for example a 5% checkout step) need longer holds than high-frequency reads.
4. **Separate the knee from the hard limit.** The *knee* is where latency starts climbing sharply even though errors are still near zero. The *limit* is where the target breaches your SLO (latency bound, error share, or inability to accept the scheduled rate).

## Running a staircase with capacitylab-load

`--stages R:D,...` ramps **linearly** from the previous target to `R` over `D`; repeating a target holds it. So every step of the staircase is a pair: a short ramp, then a hold at the same rate.

```bash
# 10 → 25 → 50 → 100 → 200 iterations/s: 10 s ramp + 60 s hold per step (about 6 minutes)
capacitylab-load run ./LOAD --target https://staging.example.com --cloud \
  --start-rps 10 \
  --stages 10:10s,10:60s,25:10s,25:60s,50:10s,50:60s,100:10s,100:60s,200:10s,200:60s
```

Keep the staircase in `LOAD/` as the `search` run profile and run it with `--profile search` ([load-format.md §7.2](/docs/load-format.md#72-run-profiles)); do the same for `confirm` and `soak`.

Do not write `10:60s,50:60s,100:60s`: that is one continuous ramp with no steady step, and every "step" mixes rates. Choose hold times from the sample rule below: at 10 iterations/s a 60 s hold gives about 600 samples, while a 5 % branch gets only about 30.

The rates are iterations per second across all workflows (split by the `x-capacitylab-load.mix` weights). Size `--max-vus` (iterations in flight at once) for the top step: by Little's law they are about rate × iteration time, so 200 iterations/s at 2 s per iteration needs about 400 (the default counts the peak rate × (pauses + holds + 4 s for answers), so set it only when answers take longer).

The report and the CLI show one row per stage (ramps and holds alike): planned and started iterations/s, requests, p50/p95/p99 and error share, and name the last stage held ([results.md](/docs/results.md) has the rule). With an SLO in the plan (`stop` or `--slo`) a hold that failed it is not held, and a slow ramp counts only when the hold after it is slow too; without one judge latency yourself from the hold rows (no SLO from your user yet: start from p95 under 800 ms and errors under 1 %, as [onboard.md](/docs/onboard.md) proposes, and say it is an assumption), and ignore the ramp rows when reading p95. The service does not discard a settle window, so for a precise p95 make holds long enough that the first 10–15 seconds do not matter. A target can break with 0 % errors: it gets slow, and `started` falls below `planned` because each iteration takes seconds ([Twenty case](/docs/cases/saas-login.md): 20 planned, 13.9 started, p95 3.4 s, no errors).

### Holds as long as needed: `--adaptive-hold`

With `--adaptive-hold` every hold (a stage that repeats the previous target, 20 s or longer; shorter ones run as written) ends as soon as its verdict is clear, instead of running its full duration:

- the first 5 s of a hold are the transition and are not judged;
- **fail** ends the hold and the run at once, when your SLO (stop conditions or `--stop-when`) is clearly broken by the answers so far: the report shows an SLO stop on that stage, and the next, higher stage does not start;
- **pass** ends it after 20 s, once it has the minimum answers for every SLO condition (73 for p95; 381 for p99 or for `errors<1%`) and its last three windows (each at least 5 s and 50 answers) are within ±10 % of each other in p95 and throughput. Without an SLO a hold ends on the minimum answers and that stability;
- otherwise the hold runs its full duration. A pass without stability at the end is reported as **inconclusive (unstable)**: latency may still be creeping up under the bound.

```bash
capacitylab-load run ./LOAD --target https://staging.example.com --cloud --adaptive-hold \
  --start-rps 10 --stages 10:10s,10:120s,25:10s,25:120s,50:10s,50:120s --stop-when "p95>800ms,errors>5%"
```

The written durations are upper bounds: the price, the run's time limit and the test window are counted for them, and the unused minutes are refunded. Each hold row of the report and the CLI says how it ended ("closed at 21 s of 120: stable pass"). The run must use the open model and not be a smoke run; `regions` is allowed (shared decisions come from `RunCoordinator`), while room search stays one-region. Low rates need long holds: at 2 iterations/s a window takes 25 s, so a stable pass comes after about 80 s.

Let the search stop itself at the first stage that breaks your SLO instead of pushing a target
that has already failed: declare stop conditions in the scenario or pass `--stop-when` for one run
([load-format.md §7.1](/docs/load-format.md#71-stopping-on-an-slo-breach)). The report then names
the last stage that held the SLO ([results.md](/docs/results.md)).

### Let the engine find the limit: `--search`

`--search from..to` replaces the staircase: the generator picks every next rate itself and judges each stage against the SLO the way `--adaptive-hold` does.

```bash
capacitylab-load run ./LOAD --target https://staging.example.com --cloud --search 10..2000 --slo "p95<800ms,errors<1%"
```

- **The rates.** The first stage runs at `from`; while stages pass, the ramp multiplies the rate by 2.5 when latency is far below the general HTTP latency SLO and errors are zero, by 2 normally, and by 1.4 near the SLO knee, always within the pre-allocated stage budget and at most `to`. After the first fail it halves the gap between the last pass and the first fail until that gap is at most `--precision` of the last pass (default 10 %, 1 %…50 %).
- **A stage** lasts from `hold.min` to `hold.max` (`--hold 20s..120s`, the default): a fail ends it at once, a stable pass after `hold.min`, otherwise it runs to `hold.max`. A stage still inconclusive there (or a pass without stability) counts as a fail for halving, and the report says so. Early `unstable` closes a stage after `hold.min` when p95 and in-flight grow monotonically over five windows (queue runaway) or a live HTTP shelf shows <70 % answered for 10 s with growing in-flight (live thrashing; disabled for SSE/WS and accommodates step pauses). After every fail the generator cancels the failed stage's step think-time, lets in-flight HTTP requests finish, and waits for the target's active network requests to drain (two quiet seconds after at least 3 s, at most `min(30 s, max(10 s, hold.max/2))`, recording `recovery_timeout` if the cap is hit); on scenarios with SSE streams (`x-capacitylab-stream`), still-open streams of the failed stage are cancelled before the pause so their tail does not load the next lower stage, and stability windows track live time to first event (`first_event`) rather than full stream length.
- **The SLO** is `--slo` (`p50|p90|p95|p99<Nms|Ns`, `first_event_pXX<Nms|Ns` for SSE streams, `reply_pXX<Nms` for WebSocket replies, and/or `errors<N%`, over all requests), else the document's `x-capacitylab-load.slo` (`aggregate`, else `default`). A search without either is refused. `--stop-when`, `--stages` and `--rps` do not go with it.
- **The answer** comes in the CLI and the report as `Capacity search 10..2000 it/s: holds 200 it/s, fails at 220 it/s: the limit is between them, within 10%.`, then one line per stage: its rate, its verdict and where the search went next. While the search runs, `run` and `status <run> --wait` print each stage as it closes (`stage s3 at 45 s, 40 it/s: pass -> 80 it/s (…)` — with `first event p95=…ms` for SSE stages). A search also ends when the top held (`holds at least to`), the first stage failed (`does not hold even from`; if it only stayed inconclusive by `hold.max`, `not shown to hold even from`, and the next step is a longer `hold.max`), two inconclusive stages fell within the precision of each other (the limit is about there; a longer `hold.max` decides more precisely), the generator could not deliver a rate (not the target's limit), or the target stopped answering (on the first stage, or on two stages in a row). The CLI's `Next step:` confirms 75 % of the last rate that held, or after `holds at least to` searches on from `to` (`--search <to>..<2×to>`). A search that ended with too few answers says why: a stage too short for the SLO's sample (then it names a higher `from` or a longer `hold.max`, never a lower `from`, which would get even fewer answers) or a target that barely answered. With `--gate` a search passes when it found an answer (a bracketed limit, an inconclusive zone, or held up to `to`), fails (exit 3) when the target did not hold even `from`, exits 6 when it stopped answering, and 10 when it found none (7 when the generator did not deliver); errors above the limit do not fail it. `--program` does not take `--search`.
- **Price.** A rate search is priced for its upper bound: N × (`hold.max` + 1 s) plus up to min(N, ⌈log2(1.5/precision)⌉ + 2) recovery pauses × `PauseMax` (= min(30 s, max(10 s, floor(`hold.max`/2)))), plus setup and teardown, where N = ⌈log2(to/from)⌉ + ⌈log2(1/precision)⌉ + 2 stages. For 10..2000 at 10 % with `hold.max` 120 s that is 14 stages plus 6 × 30 s pauses, about 31 minutes (1,834 → 1,874 s). The run's time limit and the test window are counted for the same bound, and the minutes the search did not use are refunded; most searches end well before it. A bound over the key's duration ceiling is refused with a narrower range or a shorter `hold.max` that fits.
- **Limits.** The open model, not a smoke run; one region or several `regions`, which the engine judges together by the same rules and with the same answer as one machine; room search stays one-region. The rate ramp is knee-aware, and a failed stage uses the adaptive recovery pause and early `unstable`.

`check` and `run` (a `422 search_stage_too_short`, before any charge) refuse a first stage too short to judge: `from × (hold.max − 5 s)` must reach the minimum answers of every SLO condition, the largest of them (73 for p95; 381 for p99 or for `errors<1%`; 3,838 for `errors<0.1%`), and at least 150 (three stability windows of 50). The refusal names the condition and the `from` or `hold.max` that would do: `errors<1% needs at least 381 answers per stage, but the first stage at 10 it/s gets about 350 in its 35 s after the transition (hold.max 40 s − 5 s): raise from to at least 11 it/s or hold.max to at least 44s`. Keep the search in `LOAD/` as the `find` run profile, a profile with a `search` key, and run it with `--profile find` ([load-format.md §7.2](/docs/load-format.md#72-run-profiles)); the `search` profile of the `init` template is a staircase; `--search`, `--precision` and `--hold` replace its fields for one run.

### A search of rooms: games in play at once

In a scenario with `rooms` (a multiplayer game, [websocket.md](/docs/websocket.md)) `--search from..to` counts **games in play at once**, not a rate:

```bash
capacitylab-load run ./LOAD --target https://dev.example.com --cloud --search 2..16 --slo "reply_p95<800ms,errors<5%"
```

- **A stage** keeps its number of games playing: a game that ends is replaced at once, one that fails after a pause of 1, 2, 4… s (at most 30 s). New games start at the scenario's rate (`nominalRate`; 0.1 starts one every 10 s), at most one a second, and a stage has 3 minutes to seat after its last new game starts. Going down cancels the newest games (`cancelled`, not failures) and pauses 10 s. The levels double from `from` (whole numbers, at most `to`), then halve the gap until it is 1; `--precision` does not apply.
- **When a stage is judged.** A game is warmed up 5 s after its first barrier (or its first open session). The stage's clock — `hold.min`, `hold.max` (`--hold`, default `2m..5m`) and the stability windows — starts once all its games are warmed up; a stage not seated within 3 minutes fails. Latency of logins, lobby and handshakes is not judged; refusals are: three games in a row that fail before their warm-up fail the stage at once.
- **The SLO** is `reply_pXX` (replies to moves sent after the stage was seated; a move left without a reply counts as over it) and/or `errors` (HTTP requests and sessions of the members; moves are not in this sample). `pXX` is refused: it would judge logins and handshakes. A stage also fails once `max(2, 10 %)` of its games fall apart after seating. It passes after `hold.min` when every objective passes and, with `reply_pXX`, three consecutive windows of at least 30 s and 50 replies agree within ±10 % (or all lie under half the objective).
- **The answer** names the scenario's `units`: `Capacity search 2..16 games in play at once: holds 6 games at once, fails at 7.`; each stage line gives the games, its verdict and the reply p95 it was judged by; `status <run> --wait` prints the stages in games as they close.
- **Price and limits.** At most `1 + ⌈log2(to/from)⌉ + ⌈log2(to)⌉` stages, each priced at 3 minutes of seating + `hold.max` + 11 s, plus setup and teardown; the games still playing are cancelled at the end, so no drain is added. `2..16` with the default hold: 8 stages, up to about 66 minutes, so the key needs `max_duration_s` of at least 4,200 s; a bound over the key's ceiling is refused with `422 search_too_long` before any charge. The key's rate ceiling does not apply to the level; `to × size` members must fit the sessions of one generator machine (and 1,000 connections with a static egress IP). One region, the open model, one workflow in `mix`.

## Reading the outcome

| Outcome | What it means | Next step |
| --- | --- | --- |
| **Bracketed limit** | At least one step passed cleanly, then a higher step breached latency, error rate, or delivered throughput while the load generator stayed healthy. | Record `lastPassRps` and `firstFailRps`. Confirm at ~70–80% of `lastPassRps` with a sustained constant-rate run. |
| **Failed below start** | Even the lowest step breached the SLO. | Check the errors by step (the report's "Errors by step" table, the CLI's `Failed requests by step`): if 4xx, redirects or failed checks dominate, fix the scenario first. Otherwise lower the starting rate and re-run. |
| **One-off dip** | A step missed its rate or errors once (or a ramp was slower than the SLO), but the next step held again and no stop condition fired. A hold that failed the SLO is the limit, not a dip. The report lists it as a dip and keeps counting held steps above it. | Treat it as noise unless it repeats on the re-run at the same step. |
| **Latency knee** | The report names the first held step whose p95 doubled from the first held step and grew by 50 ms or more. | If your user's SLO is about latency, confirm below the knee, not at `lastPassRps`. |
| **Held through the top** | Every step up to your ceiling passed cleanly: no limit was reached. | If the top was the rate your user needs (N × today's traffic, a planned peak), the goal is met: confirm that rate for 10–30 minutes, then soak it. If they need the headroom, raise the ceiling for a new search. |
| **Generator limited** | A stage has the verdict "generator did not deliver" (`unsent_dispatch` or the generator's own delay, [results.md](/docs/results.md#stage-verdict-against-the-slo)), or `unsent_slot > 0` while latency stayed flat: every in-flight slot was taken by fast iterations. If p95 jumped at the same stage, `unsent_slot` is part of the target's limit instead. | Do not report the delivered rate as the target's limit. For `unsent_slot`, raise `--max-vus` (up to 10,000); for "did not deliver", re-run, and send feedback if it repeats. |

## Confirming and checking stability

A short staircase step (30–60 seconds) catches immediate CPU, worker-pool and lock limits, but it can miss memory leaks, connection-pool exhaustion, disk fill, log rotation, or quota depletion.

- **The whole program in one command (draft):** `capacitylab-load run ./LOAD --cloud --profile search --program` (add `--when-window-opens` or `--at`) runs the search, then a confirm at 70 % of the last stage held (`--confirm-ratio`, `--confirm-duration`, default 20m), then a soak at that rate (`--soak-duration`, default 1h), one after another on the server. It is accepted only with stop conditions on every step, only if all steps fit the key's and the region's ceilings at the worst rate, the credit covers them all, and the whole program fits one test window. If every stage of the search held, the limit was not found and the program stops there: it confirms a share of a limit, so for a target rate that held, run the confirm yourself at that rate (or raise the top to find the limit); a confirm or soak that does not hold stops it too. `capacitylab-load status sch_… --wait` follows every step and prints one line per step at the end; it exits 0 only when the last step held (3 when the target did not), and a soak whose p95 drifted up did not hold.
- **Production only at night?** Schedule each step for the window instead of waiting for it, with stop conditions as the watchman: [test-environments.md](/docs/test-environments.md#unattended-night-runs-on-production).
- **Confirm** the safe rate (~70–80% of `lastPassRps`; the target rate itself when every stage held and that rate was the goal) for 10–30 minutes at constant rate: `--rps <rate> --duration 20m`. It must keep the SLO with errors below 1 %; if not, the limit was noise, so search again lower.
- **Soak** the confirmed rate (or the expected sustained peak, if lower) for 1–3 hours: it is the program's stability step, and a must before a sustained peak (a full sale day or multi-hour event). Watch for latency drift, slowly growing errors, leaks and queues that never drain (a constant run of 10 minutes or more reports p95 per time quarter, `soak_quarters`, and warns when it drifts up: [results.md](/docs/results.md)): `--rps <rate> --duration 3h --detach`, then `capacitylab-load status <run_id> --wait`. A soak that drifted did not pass, even without errors: find the leak or the growing queue, fix it and repeat the same soak (the CLI's `Next step:` gives the command); the program is not complete until a soak holds steady. Three hours is the service maximum per run; the key may allow less (`GET /me`). A slowdown that takes a full working day or grows with accumulated state (table bloat, nightly or evening jobs, a growing queue or log) may not show in one run: compare the target's own metrics hour by hour first ([monitoring-setup.md](/docs/monitoring-setup.md)), and if a soak holds, tell your user it rules out load as the cause only for the hours it ran.
- **Re-test after changes** on the exact same scenario, dataset snapshot and duration. See [diagnose-result.md](/docs/diagnose-result.md) and [data-volume.md](/docs/data-volume.md).

## Re-testing and keeping the scenario current

A limit found once goes stale. Re-run the search (and a confirmation) with the same `LOAD/`, dataset and duration; each run is compared with the previous one ([results.md](/docs/results.md#comparison-with-the-previous-run)). Re-test when:

- a release touches hot paths (checkout, search, login, feeds) or changes how much work a request does;
- the database changes: schema, indexes, version, connection pool, replicas;
- the framework, runtime or language version is upgraded;
- infrastructure changes: instance size or count, autoscaling rules, caches, CDN, rate limits;
- the dataset grows a lot (see [data-volume.md](/docs/data-volume.md));
- a planned peak (a sale, a campaign, a big customer onboarding) is coming: test it with its own profile, which pushes some flows much harder than others ([workload-profile.md §6](/docs/workload-profile.md#6-campaigns-and-planned-peaks)).

To re-test every release from a pipeline and fail it when the target got worse, see [ci.md](/docs/ci.md).

The scenario must follow the product. When the application gains user-facing functionality, add or update its workflow in `LOAD/`; when a flow disappears, remove it. Take the profile (`mix` weights, `nominalRate`, data pools) again from fresh traffic data every 1–3 months, before a planned peak and when traffic changes noticeably, as described in [workload-profile.md](/docs/workload-profile.md). Keep `LOAD/` in the application repository so a code review can see that the scenario moved with the code, then smoke and search again.

## Tell your user where the program stands

After every run, tell your user what it showed, which step it completes and the next step, and record the run in `LOAD/README.md`: the rules in https://capacitylab.dev/llms.txt.
