# Case study: a "green" 80 RPS widget test, and an on-sale funnel that queues at 10 buyers/sec

**Date:** 2026-12-06 · **Target:** open-source ticketing platform [pretix 2026.8.0](https://github.com/pretix/pretix) (Django + Gunicorn + Celery + Nginx + PostgreSQL 16 + Redis 7) on fly.io, Frankfurt · **Load:** CapacityLab Cloud, region `fra`, CLI `capacitylab-load` 0.27, every run below has its live report.

The full `LOAD/` folders, the stand and every run's CLI output: https://github.com/CapacityLove/capacitylab-examples/tree/main/pretix-onsale.

This is a measurement of one small configuration (one `2 vCPU / 4 GB` web machine), not a universal benchmark of pretix. Every number comes from a run whose report you can open.

---

## 1. The question before launch

A concert on-sale does not spread over the day: it arrives in one minute against one hot event. A common mistake is to load-test the public product list, see `0%` errors and a low p95, and call the shop ready. The question: **how many buyers per second can this shop serve on-sale within the SLO, and what limits it?**

**Stand** (all in fly.io `fra`, private network between machines):

- `pretix`: `performance-2x` (2 dedicated vCPU, 4 GB), pretix standalone `all` mode: nginx (2 workers), Gunicorn **3 sync workers** (`NUM_WORKERS=3`), Celery (`--concurrency=1`) in the same machine;
- `Postgres 16`: `performance-1x` (1 vCPU, 2 GB), default settings;
- `Redis 7`: `shared-cpu-1x`, 512 MB (cache, sessions, Celery broker).

**Data:** 41 events, **15,000 historical paid orders** (32,736 tickets), 59 MB database, and the hot event `arena-2026`. Its five ticket quotas were raised to 60,000 each, so the on-sale never sells out during a run (a sold-out event answers fast and would flatter the numbers). Before every run the database was restored from one snapshot and Redis flushed.

**Pre-declared SLO:** p95 ≤ 500 ms, 0 % errors.

## 2. Two workloads

**Naive:** every iteration reads the hot event's public product list, `GET /capacitylab-live/arena-2026/widget/product_list`.

**On-sale funnel** (one iteration = one visitor):

| Share | Workflow | Requests |
|---:|---|---|
| 50 % | `browse` | product list |
| 15 % | `reserve_only` | product list → reserve 2 GA tickets (`POST cartpositions/bulk_create/`) and leave |
| 35 % | `buy_ticket` | product list → reserve 2 → `POST orders/` → `POST orders/{code}/mark_paid/` → `GET orders/{code}/` |

One visit averages 2.5 requests. Reservations and orders go through pretix's REST API with a team token limited to `event.orders:read/write`, kept as a secret. The `buy_ticket` workflow in `LOAD/onsale.arazzo.yaml`:

```yaml
  - workflowId: buy_ticket
    inputs: {type: object, properties: {token: {type: string}, cart: {type: string}, email: {type: string}, u: {type: string}}}
    steps:
      - stepId: widget
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1capacitylab-live~1arena-2026~1widget~1product_list/get"
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: reserve
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1v1~1organizers~1capacitylab-live~1events~1arena-2026~1cartpositions~1bulk_create~1/post"
        parameters:
          - {name: Authorization, in: header, value: "Token {$inputs.token}"}
        requestBody:
          contentType: "application/json"
          payload:
            - {item: 134, price: "69.00", cart_id: "$inputs.cart"}
            - {item: 134, price: "69.00", cart_id: "$inputs.cart"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: order
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1v1~1organizers~1capacitylab-live~1events~1arena-2026~1orders~1/post"
        parameters:
          - {name: Authorization, in: header, value: "Token {$inputs.token}"}
        requestBody:
          contentType: "application/json"
          payload: {email: "$inputs.email", locale: "en", sales_channel: "web", payment_provider: "manual",
                    send_email: false, consume_carts: ["$inputs.cart"], positions: [{item: 134}, {item: 134}]}
        successCriteria: [{condition: "$statusCode == 201"}]
        outputs: {code: "$response.body#/code"}
      # pay (POST .../orders/{code}/mark_paid/) and view (GET .../orders/{code}/) follow
```

and its inputs and checks in `x-capacitylab-load`:

```yaml
  mix: {browse: 50, reserve_only: 15, buy_ticket: 35}
  inputs:
    buy_ticket:
      token: {kind: secret, name: PRETIX_API_TOKEN}
      u: {kind: uuid}
      cart: {kind: template, parts: ["clab-", "$inputs.u", "@api"]}
      email: {kind: template, parts: ["fan-", "$inputs.u", "@example.org"]}
  checks:
    buy_ticket:
      reserve: [{kind: json_pointer_equals, pointer: /results/1/success, expected: true}]
      view: [{kind: json_pointer_equals, pointer: /status, expected: "p"}]
  runs:
    search:
      start: 2
      stages: [2:10s, 2:60s, 4:10s, 4:60s, 6:10s, 6:60s, 8:10s, 8:60s, 10:10s, 10:60s, 15:10s, 15:60s]
      maxVUs: 400
      stop: {when: [{p95: 5000ms, errors: 5%}]}
```

The checks matter: pretix answers a failed reservation with `200` and `success: false` inside, so a status check alone would count it as a success.

```bash
capacitylab-load run ./LOAD --target https://<pretix host> --smoke --cloud --secrets-file .load.env
capacitylab-load run ./LOAD --target https://<pretix host> --cloud --profile search --secrets-file .load.env
```

`check` warned about both workloads: the product list repeats one URL every iteration, so a cache may answer it. On-sale, every fan does look at the same event, so the warning stays, and section 5 shows the report counting exactly that cache.

## 3. Before: the naive test is green, the funnel queues

| Run | Rate held within the SLO | p95 there | Where it broke | Report |
|---|---:|---:|---|---|
| Naive, staircase 20 → 160 it/s | **80 requests/s** | 78 ms | 120 it/s: p95 2.6 s, stopped | [cc68b73e](https://app.capacitylab.dev/reports/cc68b73e-29bc-4c8a-92be-50376ffe49d6) |
| On-sale, staircase 2 → 15 visits/s | **8 visits/s** (20 requests/s) | 228 ms | 10 visits/s: p95 1.6–2.7 s; 15: p95 4.1 s (80 iterations dropped over the run) | [74db0c52](https://app.capacitylab.dev/reports/74db0c52-4311-4271-bd0c-f21c69929008) |

Both runs had **0 % errors**. The naive test promises 80 requests a second; the funnel stops meeting the SLO at 20. Over the whole on-sale run a full purchase (`buy_ticket`) took **13.5 s at p95**, and pretix never returned an error: buyers wait, they are not refused.

## 4. What the target showed

The per-step table of the on-sale run had the first clue: over the run **every step's p95 was about 3 s**, the cached product list (median 38 ms) as much as the order write. One slow query would slow one step; everything slowing together means requests wait in one queue before they run.

A constant 10 visits/s for 3 minutes ([01d94ed7](https://app.capacitylab.dev/reports/01d94ed7-ffd4-48ef-84c3-a6c12b5098bf)), sampling the machines every 15 s:

- **web machine:** CPU about 65–85 % busy (one sample at 100 %), the three Gunicorn workers 20–55 % each, Celery 10–35 % of a core on the same machine, 1.3 of 4 GB memory used;
- **Postgres:** 1–2 active queries, no lock waits, 45–70 % of its one vCPU.

The database and pretix's event lock were not the limit at this size. Three synchronous workers were: each request holds a worker for 30–250 ms (median by step: product list 36 ms, reserve 118, order 200, pay 252), so three workers top out near 25 requests/s, which is 10 visits/s. Celery, which pretix runs for order notifications, takes CPU from the same machine.

## 5. Two configuration fixes, one at a time

Same funnel, same staircase, same snapshot. No pretix code changed.

**A. Celery off the web machine, 5 workers.** pretix's `web` mode on the web machine with `NUM_WORKERS=5`, `taskworker` on its own `shared-cpu-1x` machine: [0a03ccdf](https://app.capacitylab.dev/reports/0a03ccdf-3a1c-4d09-9be7-cb0883ba1bcc).

**B. Plus a 2-second nginx microcache** on the public product list (`proxy_cache_valid 200 2s`, `proxy_cache_lock on`, `proxy_cache_use_stale updating`, `add_header X-Cache $upstream_cache_status always`): [2ebdd4c9](https://app.capacitylab.dev/reports/2ebdd4c9-9d9c-4ebe-b0a9-504818416ab5), and a staircase from 10 to 25 visits/s to find the new limit: [49c84842](https://app.capacitylab.dev/reports/49c84842-15de-4c51-aac8-049c0125bc83).

| Visits/s | Before | A: split Celery, 5 workers | A + B: microcache |
|---:|---|---|---|
| 8 | p95 228 ms | p95 248 ms | p95 245 ms |
| 10 | p95 1,574 ms | **p95 259 ms** | p95 256 ms |
| 12 | — | — | **p95 273 ms** |
| 15 | started 12.9 of 15, p95 4,126 ms | started 10.3 of 15, p95 5,334 ms | started 15.0 of 15, p95 720 ms |
| 20 | — | — | started 15.7 of 20, p95 5,047 ms, stopped |
| `buy_ticket` p95, whole run | 13.5 s | 1.3 s | 3.7 s (the run reached 15/s) |

The A + B column takes 8 and 10 visits/s from run 2ebdd4c9 and 12–20 from run 49c84842; in 2ebdd4c9, 15 visits/s had p95 1,095 ms.

**Within the SLO the limit went from 8 to 12 visits a second (+50 %).**

- Fix A removed the queue at 10 visits/s: p95 from 1.6 s to 259 ms.
- At 15 visits/s with fix A, a constant run ([2e99eddb](https://app.capacitylab.dev/reports/2e99eddb-c18f-4341-9d59-b5bbc6d553d0)) kept the throughput (35 of 37.5 planned requests/s) but at p95 2.3 s: five workers now shared 2 vCPU at 76–91 % busy, while Postgres had 1–2 active queries and one short advisory-lock wait in six samples. The next limit was the web machine's CPU; the event lock showed only brief waits. (In the staircase the same stage fell to 10.3 visits/s because the generator ran out of VUs on a queue that long: `dropped` said so.)
- Fix B took the product list off that CPU. The report counted it: **91 % of product-list responses came from the cache** (`x-cache: HIT`), median 4 ms. What stayed is the real work: reserve, order, pay.

**Confirm: 9 visits/s (75 % of the new limit) for 20 minutes** ([9db49eaf](https://app.capacitylab.dev/reports/9db49eaf-a148-480e-8c41-068bda0c8e0a)): 27,383 requests, **0 % errors, p95 272 ms**, 3,749 paid orders. p95 by quarter of the run: 259, 351, 296, 264 ms, no upward trend. A full purchase took 1.26 s at p95. 94 % of product-list responses came from the cache. 32 of 10,800 iterations were dropped (0.3 %): the generator's VU ceiling, not the shop.

## 6. What this changes before a real on-sale

1. **Test the funnel, not the product list.** The naive test said 80 requests/s; the shop met its SLO at 20 requests/s of real on-sale traffic, a quarter of that. Both runs had 0 % errors.
2. **When every step slows together, look for a queue before a slow query.** Here three sync workers plus Celery on the same machine. Fix A changed two things at once (Celery off the machine, 3 → 5 workers), so this run cannot say which of them removed the queue; once the CPU was full, neither helped further.
3. **Cache what fans refresh, and check that the cache answered.** A 2-second microcache took the product list, 37 % of all requests in the confirm run, off Python. The report's "Responses a cache answered" shows the share; a test that only hits the cache measures nginx.
4. **Admission control at the measured rate.** Above 15 visits/s p95 grows past 5 s; a waiting room or a checkout rate limit near 12 visits/s keeps buyers inside the SLO.

## 7. Check at home

1. Does your `LOAD/` follow a real buyer through reserve, order and pay, with checks on the body where the application answers `200` to a failure?
2. Does the per-step table show one step slow, or every step slow together?
3. Does the cache block of the report show which share of the run a cache answered?

## 8. What this test did not measure

- **Same region.** Generator and shop were both in Frankfurt; buyers further away add network time to every step.
- **REST path, not the browser checkout.** The REST endpoints take the same quota checks and event lock as the web shop, but the web checkout runs the order through Celery and polls for it; that path is not in these numbers.
- **Manual payment.** `payment_provider: manual`, marked paid at once. A real gateway adds its own latency and failures ([external-dependencies.md](/docs/external-dependencies.md)).
- **A small database in memory.** 59 MB fits in RAM; a larger history needs its own run ([data-volume.md](/docs/data-volume.md)).
- **Quotas raised to 60,000.** A real on-sale also has the sell-out moment, when reservations start failing; it is not here.
- **Cold start.** After the restarts for fixes A and B, the first 10 s had p95 1.8–2.2 s while workers warmed up; the stages above are after that.
- **20 minutes, no soak.** Memory growth, cron jobs and order expiry over hours are not covered.
- **One run per configuration.** No run-to-run spread was measured; differences of a few percent are noise.

An earlier version of this case was measured on local containers (a `1.5 GB` web container and a local generator). It reported a drop in paid orders when workers were added above 6 visits/s under the event lock. This cloud run on a larger machine did not reproduce that: with more workers the throughput held and the limit became CPU.
