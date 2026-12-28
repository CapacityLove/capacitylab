# Testing in production and on staging

Production and staging answer different questions. Choose the environment based on the decision you need to make, and never treat staging numbers as a 1:1 guarantee for production.

## What each environment answers

| | Production | Staging / Preprod |
| --- | --- | --- |
| **What it measures** | Real infrastructure, full data volume, warmed CDN/caches, real autoscaling and real third parties | A copy with different sizing, smaller data, colder caches and stubbed or sandboxed third parties |
| **How numbers transfer** | Directly — on top of whatever real user traffic is running at the time | Do not transfer 1:1 to production; reliable for detecting regressions between releases on staging |
| **Risk to real users** | High: real writes, rate limits, shared databases, alerts, on-call pages, autoscaling bills | Low, **only if** staging shares no database, queue or third-party account with production |
| **Noise** | Real traffic and daily patterns shift numbers between runs | Quieter, so release-to-release deltas are easier to spot |
| **Good question** | "Does production hold our expected peak with acceptable headroom?" | "Did this release get slower?", "Where is the knee?", "Does this fix actually help?" |

See [cache-layers.md](/docs/cache-layers.md) for how a CDN changes what an external test sees, [data-volume.md](/docs/data-volume.md) for why small staging databases overstate capacity, and [external-dependencies.md](/docs/external-dependencies.md) for why instant stubs hide real bottlenecks. Smaller staging machines also do not scale linearly to production: CPU topology (such as hyperthreading), memory fit and I/O limits can make a smaller host behave noticeably differently from a larger one.

## Recommended path

1. **Start on staging.** Configure realistic dependency stubs and a meaningful dataset snapshot. Run a smoke test, find the knee and breaking point ([find-capacity.md](/docs/find-capacity.md)), apply fixes, and re-run on the same snapshot.
2. **Move to production only for a production question** — or when there is no staging. Prefer a read-only workload or clearly isolated test accounts that cannot affect real orders, billing, emails or notifications. For a shop or ticketing system, write through a closed test item: an event or product hidden from the public, with enough stock for the whole run, paid through a test or manual payment mode, and removed after the test.
3. **Keep production runs conservative.** Pick a low-traffic window and enforce it with test windows (`capacitylab-load window prod.example.com --allow "mon-fri 01:00-05:00"`, see [access.md](/docs/access.md#test-windows)), start with a smoke check, cap the peak rate well below available headroom, keep duration short, and watch your own alerts live so an engineer can stop the run immediately (`POST /runs/<id>/stop` or `Ctrl+C` in CLI).
4. **Compare apples to apples.** Compare staging with staging and production with production. Report production results explicitly as *"on top of concurrent live traffic during the UTC window"*.

## Checklist before sending load to production

Confirm every item explicitly before running against a live hostname:

- [ ] **Ownership & hosting policy:** You own the target (or have written permission) and your hosting provider / plan permits load testing.
- [ ] **Third parties:** Every external API called by the tested routes (payments, SMS, email, auth, maps) is either stubbed/skipped for test accounts or has explicit provider approval.
- [ ] **Writes & cleanup:** Every mutating route (`POST`/`PUT`/`PATCH`/`DELETE`) is accounted for, along with what records it creates and how they will be cleaned up.
- [ ] **WAF & rate limits:** You know whether your WAF, anti-bot filter or rate limiter will block the generator's IP — otherwise the test measures the block, not the app.
- [ ] **On-call & stop plan:** Someone is watching production dashboards/alerts and can stop the run immediately if real-user metrics degrade — or, for a run nobody watches (a scheduled night run), stop conditions stop it automatically ([below](#unattended-night-runs-on-production)).
- [ ] **Cost ceiling:** Potential autoscaling, egress or third-party usage charges on your own cloud bill are understood.

## Unattended night runs on production

When production may only take load at night (test windows), schedule the run instead of waiting for it: `capacitylab-load run ./LOAD --cloud --profile search --when-window-opens` (or `--at 02:00`) exits at once with a `sch_…` id, and the service starts the run in the window ([access.md](/docs/access.md#test-windows)). Nobody watches it, so the scenario has to protect production and still answer the question in one night.

**The load never goes beyond the plan.** The run sends exactly the schedule you give it (`--stages`, `--rps` or a profile under `runs:`), and three things stop it earlier:

- **Stop conditions — required for a run nobody watches.** Declare them in the scenario (`x-capacitylab-load.stop`, [load-format.md](/docs/load-format.md#71-stopping-on-an-slo-breach)) or for the profile (`runs.<name>.stop`), with your users' SLO: for example `p95: 800ms` and `errors: 5%` on the key workflows, plus `errors: 10%` over all requests. A stage that breaks one stops the run within its `stop.window` (default 20 s); the report names the last stage that held. `capacitylab-load check` prints the conditions it will apply — do not schedule with `--stop-when none`.
- **The target stops answering.** Ten requests in a row without an HTTP response, or 20 certificate errors, stop the run (`target_stop`).
- **Ceilings.** The key's `max_rps` and duration (`capacitylab-load me`) and the service's 3 hours and 10,000 iterations in flight. A schedule above the key's ceiling is refused when you schedule it (`422`), not at night.

**Make one night enough:**

1. **Smoke during the day.** A smoke run (one iteration of every workflow) is not load and starts outside the windows: run it against production first. It catches a wrong token, a WAF that blocks the generator or a broken step — otherwise the night run measures that, not the capacity ([results.md](/docs/results.md)).
2. **Take the staircase above the expected peak** (for example to twice the peak), with holds of at least 60 s ([find-capacity.md](/docs/find-capacity.md#how-to-structure-a-staircase)). With stop conditions it stops at the first stage that breaks the SLO, so one run brackets the limit: last stage held, the latency knee, the limiting step. If every stage held ("held through the top"), raise the top next night.
3. **Fit it into the window.** The run (all stages plus setup and teardown) and 3 minutes for the generator must fit into the window from the scheduled start: add up the stage durations. A busy key or region at the start is retried every minute for an hour.
4. **Queue the following nights.** Confirm (70–80 % of the limit, 10–30 minutes) and soak (1–3 hours) depend on the limit found, so schedule them after reading the search: `capacitylab-load run ./LOAD --cloud --rps <rate> --duration 20m --at <next night>`. Keep the `sch_…` ids: `status sch_…` shows one, `stop sch_…` cancels it before its start (pending ones are also in `GET /me`, `schedules`).

In the morning `capacitylab-load status sch_…` shows the run, its stop reason and the report; the credit is charged only for the minutes it ran.
