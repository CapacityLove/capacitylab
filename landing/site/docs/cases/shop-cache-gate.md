# Case study: a 600 RPS test that measured nginx, a shop that met its SLO at 5 visits/sec on a production-sized database, and a CI gate that catches a cache-off release

**Date:** 2026-12-06 · **Target:** open-source commerce backend [Medusa 2.21.2](https://github.com/medusajs/medusa) (Node.js + PostgreSQL 16 + Redis 7) behind an nginx 1.27 cache on fly.io, Frankfurt · **Load:** CapacityLab Cloud, region `fra`, CLI `capacitylab-load` 0.27, every run below has its live report.

The full `LOAD/` folders, the stand and every run's CLI output: https://github.com/CapacityLove/capacitylab-examples/tree/main/shop-cache-gate.

This measures one small configuration (one `2 vCPU / 4 GB` Medusa machine), not Medusa in general. Every number comes from a run whose report you can open.

---

## 1. The question before launch

A shop puts nginx in front of its catalog API, load-tests the home page, sees hundreds of requests a second and goes live. Three things can make that number wrong: the test hit only the cache, the test database was a thousandth of production, and the next release quietly changed the cache. The questions: **how many shoppers per second does this shop serve within the SLO on production-sized data, what limits it, and would CI notice a release that breaks the cache?**

**Stand** (all in fly.io `fra`, private network between machines):

- `edge`: nginx 1.27, `performance-1x`, the only public host. `/store/` GET answers are cached for 60 s, keyed by the full URL and the publishable key (`proxy_cache_lock on`, `proxy_cache_use_stale updating`, `add_header X-Cache $upstream_cache_status always`). POST is never cached;
- `medusa`: Medusa 2.21.2, `performance-2x` (2 dedicated vCPU, 4 GB), one Node process, `MEDUSA_WORKER_MODE=shared`;
- `Postgres 16`: `performance-1x` (1 vCPU, 2 GB), `shared_buffers=512MB`, `pg_stat_statements` on;
- `Redis 7`: cache, events and workflow engine.

**Two databases, same machines:**

| | Products | Variants | Orders | Carts | Size |
|---|---:|---:|---:|---:|---:|
| `small` (the seed a developer tests on) | 304 | 1,220 | 300 | about 2,000 | 32 MB |
| `large` (production-sized) | 50,004 | 200,020 | 100,000 | 250,000 | 2,058 MB |

The large database does not fit in Postgres memory. Before every run the database was restored from its snapshot, Redis flushed and nginx restarted with an empty cache.

**Pre-declared SLO:** p95 of all requests ≤ 500 ms, 0 % errors. Cache hits count in that p95 and pull it down; sections 4 and 6 say where uncached steps were much slower.

## 2. Two workloads

**Naive:** every iteration opens the home page: categories, then the first 24 products. Both URLs are the same in every iteration.

**Catalog traffic** (one iteration = one shopper visit):

| Share | Workflow | Requests |
|---:|---|---|
| 45 % | `browse` | regions → categories → a random category, 24 products with prices from a random offset 0–12 |
| 25 % | `product` | regions → categories → a category's first page → one of its products |
| 20 % | `search` | regions → a search for one of 30 terms (`linen`, `merino`, …) |
| 10 % | `cart` | as `product`, then `POST /store/carts` with that product's variant |

Categories and products are picked from the shop's own answers, so the same `LOAD/` runs against both databases. The `browse` workflow in `LOAD/shop.arazzo.yaml`:

```yaml
  - workflowId: browse
    inputs: {type: object, properties: {key: {type: string}, category: {type: object}, offset: {type: integer}}}
    steps:
      - stepId: regions
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1store~1regions/get"
        parameters:
          - {name: x-publishable-api-key, in: header, value: "$inputs.key"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {region: "$response.body#/regions/0/id"}
      - stepId: categories
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1store~1product-categories/get"
        parameters:
          - {name: "limit", in: query, value: 50}
          - {name: "fields", in: query, value: "id"}
          - {name: x-publishable-api-key, in: header, value: "$inputs.key"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {list: "$response.body#/product_categories"}
      - stepId: page
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1store~1products/get"
        parameters:
          - {name: "category_id[]", in: query, value: "$inputs.category#/id"}
          - {name: "limit", in: query, value: 24}
          - {name: "offset", in: query, value: "$inputs.offset"}
          - {name: "fields", in: query, value: "id,title,handle,thumbnail,*variants.calculated_price"}
          - {name: "region_id", in: query, value: "$steps.regions.outputs.region"}
          - {name: x-publishable-api-key, in: header, value: "$inputs.key"}
        successCriteria: [{condition: "$statusCode == 200"}]
```

and its inputs in `x-capacitylab-load`:

```yaml
  mix: {browse: 45, product: 25, search: 20, cart: 10}
  inputs:
    browse:
      key: {kind: secret, name: SHOP_PUBLISHABLE_KEY}
      category: {kind: pick, from: "$steps.categories.outputs.list"}
      offset: {kind: random, min: 0, max: 12}
    product:
      key: {kind: secret, name: SHOP_PUBLISHABLE_KEY}
      category: {kind: pick, from: "$steps.categories.outputs.list"}
      product: {kind: pick, from: "$steps.first.outputs.items"}
    search:
      key: {kind: secret, name: SHOP_PUBLISHABLE_KEY}
      term: {kind: row, data: search, order: random}
```

Two details the smoke run taught. A step output is capped at 4 KB, so the step that feeds a `pick` asks only for ids (`fields=id`): the full list of 50 categories, or 24 products with prices (72 KB), does not fit. The `page` step that loads prices has no output at all.

```bash
capacitylab-load run ./LOAD --target https://<edge host> --cloud --smoke --secrets-file .load.env
capacitylab-load run ./LOAD --target https://<edge host> --cloud --profile search --secrets-file .load.env
```

## 3. The naive test measured nginx

| Run (small database) | Held within the SLO | p95 there | Cache share | Report |
|---|---:|---:|---:|---|
| Naive, staircase 25 → 300 it/s | **300 it/s = 600 requests/s**, the top stage | 4 ms | 100 % | [605f3ea3](https://app.capacitylab.dev/reports/605f3ea3-0a49-4e56-9f3f-2efe75eae440) |
| Catalog traffic, staircase 5 → 60 visits/s | **60 visits/s**, the top stage | 60 ms | 71–100 % by step | [9ab4334c](https://app.capacitylab.dev/reports/9ab4334c-e92a-4f8b-a325-c73d0b48ebf4) |

The naive run never found a limit: 91,675 of 91,740 responses came from nginx (`x-cache: HIT`), and the report said so: *this run measured the cache, not the backend*. `check` had warned before the run that both steps repeat the same URL.

The catalog workload varies category, page and product, yet on 304 products it still mostly hit the cache: there are few enough distinct pages that in 60 s nginx has seen most of them. Product pages were 71 % hits, category pages 79 %. The offset 0–12 also keeps the number of distinct category URLs small, so part of that share is this `LOAD/`'s choice, not only the catalog's size. A small database makes the cache look better than it will be.

## 4. The same traffic on a production-sized database

Same machines, same `LOAD/`, the `large` database:

| Run | Held within the SLO | Where it broke | Report |
|---|---|---|---|
| Cold (right after the restore) | nothing: 5 visits/s planned, 3.3 started | p95 8.8 s in the first stage, stopped | [11f1eeea](https://app.capacitylab.dev/reports/11f1eeea-b427-4f2b-be96-37598bd95cac) |
| Warm (after 90 s at 2 visits/s), staircase 1 → 8 visits/s | **5 visits/s**, p95 457 ms (constant stages 1–5; the 2 → 3 ramp had 619 ms, 7 iterations dropped) | 8 visits/s: p95 970 ms | [0e647d81](https://app.capacitylab.dev/reports/0e647d81-dc84-4e1e-aecd-31c38116e3c2) |

From 60 visits/s to 5 (12× fewer) with nothing changed but the data. Errors stayed 0 %: shoppers wait, they are not refused. With 50,000 products the cache share of category pages fell to 15 %; the cache still answered regions and categories, which the report counts too.

The all-request p95 hides how slow the uncached steps were: over the whole warm run, `search` had p95 4.5 s, `detail` 1.1 s, `page` 1.1 s, and a whole `browse` visit 1.1 s. A shopper who missed the cache waited well over 500 ms even at stages the SLO counts as held.

The cold run is a real result, not noise: after a deploy or a database failover the first minutes look like this. The warm-up run and the measurement are separate runs here.

## 5. What the target showed

The per-step table of the warm run had the clue: `search` p95 was several seconds while cached steps stayed at a few milliseconds. `pg_stat_statements` on the database during a constant run:

- the storefront search, `GET /store/products?q=<term>`, runs a count and a select, each an `ILIKE '%term%'` OR-ed across product and variant columns through a join: **1.8 s each with the database idle, 7.5 s (count) and 6.2 s (select) on average under load**;
- the category page count took about 300 ms;
- the nginx cache helped search only when the same term had been searched in the last 60 s.

**A hypothesis that failed:** trigram (`pg_trgm` GIN) indexes on the searched columns. The first measurement looked fast, but those answers were `400`s from a wrong query parameter. Measured again with valid requests, the search took 1.8 s as before: the planner cannot use the indexes for an OR across a join with `count(distinct)`. The indexes were dropped.

**The fix:** the storefront searches through Medusa's Search module (`POST /store/search`, Postgres provider, its own index tables; opted in with `configureStoreSearch`). The same 30 terms took 0.35–0.49 s there with the database idle. The `search` workflow became:

```yaml
      - stepId: search
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1store~1search/post"
        parameters:
          - {name: x-publishable-api-key, in: header, value: "$inputs.key"}
        requestBody:
          contentType: "application/json"
          payload: {entity: "product", filters: {q: "$inputs.term#/term"}, pagination: {take: 24}}
        successCriteria: [{condition: "$statusCode == 200"}]
```

This is a storefront code change (a different search endpoint), not a database setting. `POST` is never cached by this nginx, so every search now reaches Medusa.

## 6. After the fix

Same large database, warm, same staircase shape:

| Visits/s | Before (`?q=` search) | After (Search module) |
|---:|---|---|
| 5 | p95 457 ms | p95 161 ms |
| 8 | p95 970 ms | p95 154 ms |
| 12 | — | p95 151 ms |
| 20 | — | p95 176 ms |
| 30 | — | **p95 303 ms** |
| 45 | — | started 37.3 of 45, p95 3.5 s, stopped |

At 20 visits/s run 052bab70 started with p95 548 ms for its first 10 s (a fresh start), then 182 ms; it dropped 46 iterations over the run. The 30 visits/s figure is again the p95 of all requests, cache hits included.

Runs: [0f9fe414](https://app.capacitylab.dev/reports/0f9fe414-8ae7-4c5c-b6f3-325de50fe03e) (1 → 20 visits/s) and [052bab70](https://app.capacitylab.dev/reports/052bab70-f53e-4fd8-856f-0f4539d6bfd4) (20 → 45 visits/s; the 30 → 45 ramp already had p95 1.4 s).

**Within the SLO the limit went from 5 to 30 visits a second (6×)**, still below the 60 the small database promised.

## 7. The CI gate: one good release, one that turns the cache off

The `release` profile is a constant run at the rate the shop must hold:

```yaml
  runs:
    release: {rps: 20, duration: 5m, gate: true, tags: [release]}
```

The good release ran once with `--pin-baseline`; that pinned run is the baseline every later release is compared with. Then a "release" that changed one line of the nginx config, `proxy_cache off;`, ran the same profile:

```bash
capacitylab-load run ./LOAD --target https://<edge host> --cloud --profile release --pin-baseline --markdown capacitylab.md --secrets-file .load.env
capacitylab-load run ./LOAD --target https://<edge host> --cloud --profile release --markdown capacitylab.md --secrets-file .load.env
```

| Release | Gate | p95 | Requests/s | Dropped | Exit code | Report |
|---|---|---:|---:|---:|---:|---|
| Good, pinned as baseline | passed | 189 ms | 64.9 | 1 | 0 | [4e47c06b](https://app.capacitylab.dev/reports/4e47c06b-1ac9-4bba-93a8-2e0c6047f52b) |
| Cache off | **failed** | **3,586 ms** | 49.8 | 1,017 (17 %) | **3** | [b8d24c72](https://app.capacitylab.dev/reports/b8d24c72-2b52-4dcb-96ca-34f248ba2ff3) |
| Cache back on | passed | 179 ms | 64.9 | 0 | 0 | [884ceb85](https://app.capacitylab.dev/reports/884ceb85-ebdb-462c-b715-c058cc243513) |

Every run had 0 % errors: an error-rate check alone passes the broken release. The gate failed it on the drop and on every p95. The start of its Markdown summary, as CI would publish it:

```markdown
### CapacityLab gate: ❌ failed (run b8d24c72)

- ❌ the generator could not start 16.95% of the planned iterations (1017 dropped): the target was too slow for the load, raise --max-vus only if it was not
- ❌ p95 of all requests 3586 ms is 1792.59% worse than the baseline's 189 ms (allowed 20%; run 4e47c06b, pinned baseline)
- ❌ p95 of GET /store/regions (regions) 906 ms is 8783.81% worse than the baseline's 10 ms (allowed 20%; run 4e47c06b, pinned baseline)
- ❌ p95 of POST /store/carts (cart) 11266 ms is 3071% worse than the baseline's 355 ms (allowed 20%; run 4e47c06b, pinned baseline)
```

Even steps that are cheap for Medusa (regions: 10 ms → 906 ms) failed: most likely every request waited in the one Node process behind the catalog queries (no machine metrics were captured in this run). The cart step, a write the cache never served, went from 355 ms to 11.3 s. A cache-off release does not only slow the catalog; it slows checkout.

In GitLab this is the job from [ci.md](/docs/ci.md#gitlab-ci): the `release` profile, `--pin-baseline` only on the default branch, `capacitylab.md` as an artifact. The job fails on exit code 3. This case ran the same commands from a shell, not from a real GitLab pipeline.

## 8. What this changes before launch

1. **Read the cache block before the number.** The naive test said 600 requests/s; all but 65 of 91,740 responses came from nginx. A test whose URLs repeat measures the cache.
2. **Test on production-sized data.** The same machines and the same traffic held 60 visits/s on 304 products and 5 on 50,000. The cache share of category pages fell from 79 % to 15 % with the same offsets as the catalog grew.
3. **Profile the database under load, then test the hypothesis.** `pg_stat_statements` named the search query. The first fix (trigram indexes) did not work and only a valid re-measurement showed it; the second (the search index) gave 6×.
4. **Gate every release at a fixed rate against a pinned baseline.** The broken release had 0 % errors; it failed on p95 and dropped iterations, with a list of what got worse.
5. **Warm up before measuring, and know your cold number.** Cold, the shop could not hold 5 visits/s; plan deploys and failovers with that in mind.

## 9. Check at home

1. Does `capacitylab-load check` warn that steps repeat the same URL, and does the report's cache block say most responses came from a cache?
2. Is your test database as large as production, in rows, not just in schema?
3. Does your CI run a constant `release` profile with `gate: true` against a pinned baseline, and does the job fail on exit code 3?

## 10. What this test did not measure

- **Same region.** Generator and shop were both in Frankfurt; shoppers further away add network time to every step.
- **API, not the storefront.** The storefront's HTML, images and JavaScript are not in these numbers, only the store API it calls.
- **Synthetic data.** The large database was generated: 50,000 products in categories with variants, prices and order history. Real catalogs differ in text length, category sizes and price lists.
- **One search engine.** The fix used Medusa's Search module with its Postgres provider; a dedicated search engine would have its own numbers.
- **The cache in this test is generous.** 60 s for catalog answers; a shop that must show stock or prices within seconds caches less and serves more from Medusa.
- **The gate's noise allowance is not yet measured.** Fewer than three comparable runs existed, so every p95 was allowed the same 20 % regression; the broken release missed it by far more than any noise.
- **No real GitLab pipeline.** The gate ran from a shell with the same commands and exit codes the GitLab job uses.
- **One run per configuration.** No run-to-run spread was measured; differences of a few percent are noise.
- **No soak.** The longest run was 5 minutes.
