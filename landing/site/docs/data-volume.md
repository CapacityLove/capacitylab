# Testing on a larger data volume

A load test on a fresh or small database measures your system at its fastest. That result is an upper bound. Before a major release or growth milestone, run a second pass against the **dataset size your system will hold months from now**, not just what sits on staging today.

## Why data volume changes capacity without any code change

- **Working set spills out of RAM.** While tables and indexes fit inside Postgres `shared_buffers` and the OS page cache, reads never touch disk. Once the active set exceeds RAM, I/O latency jumps and locks stay held longer.
- **Query plans switch.** The planner may pick different join strategies or sequential scans as row counts grow; missing indexes that look harmless at 10,000 rows become fatal at 1,000,000 rows.
- **Caches hold a smaller share of hot keys.** Hit ratios fall, pushing more reads back to the database.
- **Offset pagination, counts and aggregations degrade linearly.** Feeds, order histories, inventory counts and reports walk far more rows.

See [cache-layers.md](/docs/cache-layers.md) for what an external HTTP test can and cannot see inside the database.

## Ownership and safety rules

- **You own the data.** CapacityLab does not create, store, snapshot or restore your database. To the load generator, a grown dataset is simply the state of the target.
- **Never grow synthetic data on production.** Synthetic rows pollute real users, analytics, billing and backups. Use staging or a dedicated isolated copy that shares no database, queue or third-party account with production. See [test-environments.md](/docs/test-environments.md).
- **Protect privacy.** If you copy production data into staging, anonymize or mask personal data before it leaves production — or generate purely synthetic history instead. Never put personal data or real credentials into workload CSV/JSON files.

## Step-by-step workflow

1. **Run your baseline pass first** on the current dataset and record its metrics (rate, p50/p95/p99, errors, throughput).
2. **Measure how much data each business operation creates.** Compare table sizes and row counts before and after the run (for example via `pg_total_relation_size` or `information_schema`). Divide growth by the number of completed operations to get rows and bytes per operation.
3. **Build a simple growth target.** Multiply expected production throughput by rows per operation and your horizon (for example 6 or 12 months), then add today's volume. Pick one or two target volumes (for example `10x today` and `12-month horizon`).
4. **Seed through real write paths where possible.** Prefer application APIs, background jobs or a deterministic seed script that builds the same indexes, foreign keys, counters and search documents as production. Do not rely on a load generator as a bulk loader.
5. **Snapshot the seeded database** (for example `CREATE DATABASE ... TEMPLATE`, `pg_dump`/`pg_restore`, or a managed volume snapshot) so you can restore the exact same starting state in seconds before every comparable run.
6. **Make the workload read across history.** If your test only reads records created during the current run, it stays on the hot tail of the index. Include anonymized or synthetic IDs sampled across the full historical range.
7. **Restore, warm up, and re-run the exact same workload.** Restore the snapshot, flush caches consistently, run a brief warm-up so cold-start boot noise does not pollute the measurement, and execute the identical scenario.

## Comparing across volumes

Keep runs from different dataset sizes clearly separated (for example by naming or tagging runs with the dataset snapshot, such as `dataset=15k-orders` vs `dataset=200k-orders`).

- Compare **release A vs release B** only on the **same dataset snapshot**.
- Compare **volume A vs volume B** only on the **same release, hardware, workload and stub profile** — so the delta reflects data growth alone, not a code change.

A worked example: [cases/shop-cache-gate.md](/docs/cases/shop-cache-gate.md) runs the same release, machines and `LOAD/` on a 304-product seed and a 50,000-product database: 60 visits/s within the SLO against 5.
