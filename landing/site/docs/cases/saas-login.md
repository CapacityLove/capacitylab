# Case study: a multi-tenant CRM where every session signs in, the database sat idle, and a second app machine doubled the limit from 15 to 30 sessions/sec

**Date:** 2026-12-06 · **Target:** open-source CRM [Twenty v2.68.1](https://github.com/twentyhq/twenty) (NestJS + PostgreSQL 16 + Redis 7) on fly.io, Frankfurt · **Load:** CapacityLab Cloud, region `fra`, CLI `capacitylab-load` 0.28, every run below has its live report.

The full `LOAD/` folder, the stand, the seed script and every run's CLI output: https://github.com/CapacityLove/capacitylab-examples/tree/main/saas-login.

This measures one small configuration (`2 vCPU / 4 GB` app machines), not Twenty in general. Every number comes from a run whose report you can open.

---

## 1. The question

A B2B SaaS: every customer company is its own workspace, its people sign in with email and password and work through the API. The questions: **how many user sessions per second does it serve within the SLO, what limits it, and does the answer change when one tenant is a hundred times bigger than the rest?**

**Stand** (all in fly.io `fra`, private network between machines):

- `app`: Twenty server, `performance-2x` (2 dedicated vCPU, 4 GB), one Node process. Multi-workspace mode: the workspace comes from the sign-in `origin` (`https://<tenant>.<host>`);
- `worker`: Twenty background jobs, `shared-cpu-2x`, 2 GB;
- `Postgres 16`: `performance-1x` (1 vCPU, 2 GB), `shared_buffers=512MB`, `max_connections=200`, `pg_stat_statements` on. Twenty's own pool: `PG_POOL_MAX_CONNECTIONS=10` (the default);
- `Redis 7`: cache and queues.

**Tenants** (one Postgres schema each, counted in the database before the runs):

| Tenant | Users | Companies | People | Deals |
|---|---:|---:|---:|---:|
| `bigco` | 25 | 20,005 | 50,005 | about 10,000 |
| `acme01` … `acme04` | 25 each | 305 each | 805 each | about 150 each |

Free self-hosted Twenty refuses a sixth workspace without an enterprise key, so the stand has five tenants. The load-test users are 125 rows of `data/users.csv` (email, workspace origin, tenant), all with one password kept as the secret `CRM_TEST_PASSWORD` ([load-format.md, section 6](/docs/load-format.md)).

## 2. The workload: one iteration is one session

A `setup` workflow could sign in once and hand one token to every iteration ([load-format.md, 7.4](/docs/load-format.md)), but that is not this traffic: people open the CRM, sign in, do one thing, leave. The cookie jar empties between iterations anyway ([3.9](/docs/load-format.md)). So every iteration signs in first, then does one action:

| Workflow | Share | Steps after sign-in |
|---|---:|---|
| `dashboard` | 40 % | list 60 newest companies, list deals in `PROPOSAL` |
| `company` | 30 % | list companies, open the newest one, list its people |
| `search` | 15 % | people whose email matches a random fragment (`ilike`) |
| `create_deal` | 15 % | create a deal |

Sign-in is two GraphQL mutations on `/metadata`: `getLoginTokenFromCredentials(email, password, origin)` checks the password and returns a short login token, `getAuthTokensFromLoginToken(loginToken, origin)` exchanges it for the session token. The REST steps carry `Authorization: Bearer {$steps.session.outputs.token}`. Each user row is picked at random, so the 25 % of iterations that land on `bigco` run against the big tenant.

The unit is a **session**: "15 sessions/sec" means 15 sign-ins plus 15 actions a second, about 60 HTTP requests a second.

## 3. Smoke, then the staircase on one app machine

The smoke ([d331372c](https://app.capacitylab.dev/reports/d331372c-b40c-406e-b215-41c465c50fb4)): every workflow once, 15 requests, 0 errors. Then the staircase 5 → 40 sessions/s, 60 s per stage, stop at p95 ≥ 3 s or 5 % errors ([55c97737](https://app.capacitylab.dev/reports/55c97737-5287-48e2-9996-5ad8ec1e7f2c)):

| Stage | Sessions/s planned → started | p95 | Errors |
|---|---|---:|---:|
| 5 | 5 | 142 ms | 0 % |
| 10 | 10 | 149 ms | 0 % |
| **15** | **15** | **228 ms** | **0 %** |
| 15 → 20 | 17.5 | 514 ms | 0 % |
| 20 | **13.9** | **3,417 ms** | 0 % |

**15 sessions/s held, 20 did not.** Zero errors all the way: the target did not fail, it got slow, and at 20 the generator could start only 13.9 iterations a second because each one took seconds. That is a limit you see only in `started` and p95, never in the error rate ([find-capacity.md](/docs/find-capacity.md)).

Two shorter holds told the same story: 15 sessions/s for two minutes, p95 269 ms ([3cbd4746](https://app.capacitylab.dev/reports/3cbd4746-6243-4005-b910-19ccedc61fd9)); 20 sessions/s, p95 8,784 ms and 259 dropped iterations ([57fc5f80](https://app.capacitylab.dev/reports/57fc5f80-e101-4b37-9ff3-aa34239876b5)).

## 4. What the target showed

The report's step table (the first staircase, up to 20 sessions/s, [6da2afe0](https://app.capacitylab.dev/reports/6da2afe0-50e5-475e-87a6-0aae6a2d34bc)):

| Step | p50 | p95 |
|---|---:|---:|
| `login` (password check) | 135 ms | 1,857 ms |
| `session` (token exchange) | 40 ms | 3,315 ms |
| `companies` list | 40 ms | 490 ms |
| `company` by id | 16 ms | 345 ms |
| `people` of a company | 18 ms | 341 ms |
| `search` (`ilike` on 50,000 people in `bigco`) | 45 ms | 541 ms |
| `create` deal | 50 ms | 566 ms |

The sign-in steps grew ten times more than the data steps. During the 20 sessions/s hold:

- **Postgres was idle**: one active connection in every sample, the rest `idle` or briefly `idle in transaction` (`pg_stat_activity`, sampled three times during the hold). Twenty's pool of 10 never filled: the obvious suspect, `PG_POOL_MAX_CONNECTIONS=10`, was not the limit;
- **the app machine was full**: 1-minute load average 2.5 on 2 vCPU right after the hold;
- **the password hash is bcrypt with 10 rounds** (`SALT_ROUNDS = 10` in the server build), about 60–80 ms of CPU per sign-in. At 20 sign-ins a second that alone is 1.2–1.6 of the 2 cores, and the token exchange and the API run on the same single Node process.

The big tenant did not show: `search` over 50,000 people in `bigco` stayed at 541 ms p95 across the whole staircase and 680 ms during the 20 sessions/s hold, while sign-in took seconds. **The limit is the CPU spent on sign-in, not the data.** The fix is more app CPU, not database tuning; no index or pool size would have moved it.

## 5. After the fix: a second app machine

`fly scale count app=2`: the same image, the same database, Fly's proxy balancing between two machines. The same staircase ([c4ef9c78](https://app.capacitylab.dev/reports/c4ef9c78-b391-4f58-9a0e-218071885cbd)):

| Stage | 1 app machine: started, p95 | 2 app machines: started, p95 |
|---|---|---|
| 15 | 15, 228 ms | 15, 124 ms |
| 20 | 13.9, 3,417 ms (broke) | 20, 157 ms |
| 25 | — | 25, 256 ms |
| **30** | — | **30, 481 ms** |
| 40 | — | 29.5, 3,053 ms (broke) |

**15 → 30 sessions/s**, exactly double, 0 errors. A CPU-bound stateless app scales with machines; the database, still at one active connection, had room left.

Then the confirmation at 75 % of the new limit: 22 sessions/s for 19 minutes ([79a6b983](https://app.capacitylab.dev/reports/79a6b983-db5f-4afd-a7ce-ee9a52b48502)): 25,078 sessions, 100,312 requests, p95 163 ms, p99 389 ms, 0 errors.

## 6. How much do identical runs differ?

Three identical runs, 20 sessions/s for two minutes on the two-machine stand, one right after another:

| Run | p95 | p99 |
|---|---:|---:|
| [87322af0](https://app.capacitylab.dev/reports/87322af0-420f-463c-9bd1-77b5f579140c) | 153 ms | 444 ms |
| [6f3dd44a](https://app.capacitylab.dev/reports/6f3dd44a-5230-41b3-aefb-0945b5d71fe0) | 148 ms | 388 ms |
| [b85fed77](https://app.capacitylab.dev/reports/b85fed77-c6b8-4784-812d-8a322e71b33e) | 142 ms | 339 ms |

p95 moved by 11 ms (about 7 % of the median), p99 by 105 ms (27 %). A 20 % allowance on p95 sits well above this run-to-run noise; the same allowance on p99 would fail healthy releases. Compare p95, and repeat a run before believing a small difference ([ci.md](/docs/ci.md)).

## 7. The release gate: green, then a regression

The same two minutes at 20 sessions/s became the `release` profile with a gate: under 1 % errors and p95 no more than 20 % worse than the baseline, plus the spread of the baseline's last comparable runs ([ci.md](/docs/ci.md)). `run --profile release` exits 3 when the gate fails, which fails the pipeline.

| Run | Stand | p95 | Gate |
|---|---|---:|---|
| [b61f1a7b](https://app.capacitylab.dev/reports/b61f1a7b-4727-483e-866e-1f1d6f2c3664) | 2 app machines, just started | 280 ms | failed, exit 3 |
| [a84f8093](https://app.capacitylab.dev/reports/a84f8093-9b1f-4681-8b5d-a6e8215cb0d8) | 2 app machines | 151 ms | passed |
| [5a83de20](https://app.capacitylab.dev/reports/5a83de20-fd66-48b8-84ec-943132b64a2a) | 2 app machines | 156 ms | passed |
| [863f6065](https://app.capacitylab.dev/reports/863f6065-a361-4611-85a6-22f2290da50e) | 2 app machines | 152 ms | passed |
| [82dd4bc5](https://app.capacitylab.dev/reports/82dd4bc5-b906-4f58-a19d-8e0fd411273b) | 1 app machine | 9,271 ms | **failed, exit 3** |

The first run came minutes after the machines were started and was twice as slow as the next three: a cold stand fails the gate like a regression would. Warm the stand up (or treat its first run as warm-up) before a run whose result counts.

Then the regression: the second app machine stopped, the release otherwise the same. The gate failed, with p95 of all requests first among the reasons: 9,271 ms, 6,006 % worse than the baseline's 152 ms. The allowance was 20 % plus a spread of 90.9 %: the cold run was among the baseline's last five comparable runs, and it widened the allowance for every later run. Here the regression was far beyond it; a 50 % slowdown would have passed. Keep cold, overloaded or half-broken runs out of the history the gate learns from: after a clean series, pin its last run as the baseline (`capacitylab-load baseline <run-id>`), so later failed runs do not widen the allowance either.

## 8. What this changes before launch

- **Sign-in is a workload, not a preamble.** If your users sign in per session, the password hash is CPU you pay on every visit. Model it the way your users actually behave: a test that signs in once in `setup` and reuses the token would have measured the REST API and missed the limit ([workload-profile.md](/docs/workload-profile.md)).
- **Look at where the time goes before fixing.** The pool of 10 connections looked like the bottleneck in the configuration and was not. The step table plus three `pg_stat_activity` samples pointed at the app CPU in minutes.
- **A limit without errors is still a limit.** Watch `started` against `planned` and p95; 0 % errors at 20 sessions/s still meant a p95 of 3.4–8.8 s over all requests, and over 5 s for the password check alone.

## 9. Check at home

`LOAD/` from the examples repository, your own Twenty (or any app with email-and-password sign-in) and a CSV of test users: `capacitylab-load check`, then `run --smoke`, then `run --profile search`. The seed script in `stand/seed/` creates the tenants, users and data through Twenty's own API.

## 10. What this test did not measure

- Sign-in through SSO or OAuth providers: only email and password;
- the web front end and its many GraphQL calls per page: only the REST API after sign-in;
- long sessions with many actions per sign-in: every iteration here signs in, which makes sign-in heavier than in a product where people stay logged in for hours;
- more than five tenants (the free self-hosted limit) and noisy-neighbour effects of one tenant's heavy batch jobs;
- a soak beyond 19 minutes.
