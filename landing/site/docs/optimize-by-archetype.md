# Reading results by application archetype

After a load run finishes, use this guide to turn external numbers into **falsifiable hypotheses** you can verify against your own telemetry. An archetype suggests where bottlenecks *commonly* appear — it never proves a root cause until your own metrics or traces confirm it.

## Common archetypes and where they typically bind

| Archetype | Typical workload shape | Most common first bottlenecks | What to verify in target telemetry |
| --- | --- | --- | --- |
| **Ticket shop / flash drop** | Heavy catalog/widget reads + burst of concurrent reservations & checkouts on **one hot event/SKU** | Event/inventory row locks, cache invalidation on writes, sync worker exhaustion, background notification jobs on web nodes | DB/Redis lock waits, cache hit drop during writes, worker queue depth, throughput *dropping* as concurrency rises (retrograde scaling) |
| **Storefront / e-commerce** | Browse-heavy mix (listing, product detail, images) + smaller cart/checkout share | DB reads & N+1 queries, SSR template rendering, image proxy/resizing, uncached filter/search queries | Per-route CPU & SQL query count, response size/egress, CDN/edge cache status |
| **SaaS CRUD / B2B API** | Authenticated read-heavy lists/details + measured write share across multiple tenants | DB connection pool exhaustion, missing indexes on tenant-scoped queries, CPU on auth/serialization | Pool wait time, `pg_stat_activity`, slow-query plans, per-tenant hot keys |
| **Auth / login gateway** | Burst of sign-ins, token refreshes or SSO callbacks | CPU on password hashing (`bcrypt`/`argon2`), session-store writes, upstream IdP rate limits | CPU at 100% on login workers, Redis/DB session write latency, upstream `429` |
| **Search / faceted catalog** | Distinct queries, filters and sorts (avoid testing one cached query!) | Index RAM pressure, CPU per complex query, deep pagination | Search engine heap/GC, query queue rejections, disk I/O |
| **Media / file download** | Larger payloads with integrity/byte checks | Network egress, disk throughput, open socket / reverse-proxy buffering limits | NIC bandwidth, proxy buffer spills to disk, open file descriptors |
| **LLM proxy / AI agent API** | Bursty parallel tool calls or long-lived streaming requests | Upstream model latency & rate limits, memory per open stream/connection, auth & rate-limiter overhead | Concurrent open connections, memory per stream, upstream `429`/timeout rate, retry multiplication |

## How to turn a test result into an engineering action

1. **Separate facts from guesses.** Write down delivered RPS, `p50`/`p95`/`p99`, error share and iterations not started (`unsent_slot`) first ([diagnose-result.md](/docs/diagnose-result.md)).
2. **Map the cache layers that actually exist.** Do not assume a layer is helping until you verify its hit ratio under load ([cache-layers.md](/docs/cache-layers.md)).
3. **Write one falsifiable hypothesis per suspected limit.** Example:
   > *"If the limit is 3 sync Gunicorn workers waiting on I/O, web CPU should stay below 100% of the container limit while `p95` climbs steeply and increasing workers (without lock contention) should raise throughput."*
   If increasing workers *lowers* throughput instead, you have falsified "not enough workers" and exposed serialization/lock contention. In the [pretix case](/docs/cases/pretix-onsale.md) moving Celery off the web machine together with 3 → 5 workers removed the queue until the CPU was full (two changes at once, so it does not say which one did it).
4. **Change one thing, restore the exact state, and re-run the exact same workload.** Only a matched before/after run on the same scenario and dataset snapshot proves whether a change actually helped.
5. **Know when to cap admission instead of scaling hardware.** When a single hot resource (one concert, one ledger row, one upstream API quota) serializes writes, adding more web replicas or workers often makes latency and throughput *worse*. In that case the right fix is a rate limit or waiting room tuned to the measured safe throughput.
