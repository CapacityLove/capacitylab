# Cache layers and what a load test can see

CapacityLab sends HTTP requests from a load generator. It is not a browser: it does not execute JavaScript, keep a browser cache, or fetch subresources automatically. It measures the HTTP response of the URL it was pointed at. That determines what each cache layer looks like in a test result.

| Layer | What to inspect | What an HTTP load test can show | What requires your own telemetry |
| --- | --- | --- | --- |
| **Database** | Buffer pool, query plans, indexes, connection pool, replicas, materialized views | Latency and errors on endpoints that hit the database; a knee or queue as rate rises | Buffer hit ratio, plan changes, pool wait counts, row/event lock waits |
| **Runtime** | In-process LRU, page/SSR cache, framework object cache | Latency difference between repeated identical reads vs unique/uncached reads or reads under concurrent writes | Heap pressure, hit ratio, eviction rate, cache invalidation frequency |
| **External cache** | Redis, Memcached, origin shield | Warm vs cold path latency when the workload exercises both | Hit ratio, evictions, memory, hot-key contention |
| **CDN or edge** | Full-page caching, microcaching (`proxy_cache`), `stale-while-revalidate` | The response of the public URL **as configured**: if a CDN or nginx cache answers, the origin is shielded | Origin hit ratio, cache status headers (`HIT`/`MISS`/`STALE`), edge logs |
| **Browser** | `Cache-Control`, `ETag`, immutable assets, service worker, bfcache | Nothing directly: the generator has no browser cache and runs no JS | Real-user monitoring (RUM), Lighthouse, browser traces |

## Rules for reading cache behavior honestly

1. **State the measured scope first.** Record whether the test hit the **origin directly**, the **edge/CDN as configured**, or a mix. Never infer a cache hit ratio from latency alone.
2. **Watch for cache invalidation under writes.** A read-only test often stays at 100% cache hit (for example 10–15 ms). As soon as realistic writes arrive (reservations, orders, profile updates), application-level caches frequently invalidate and read latency can jump 5–10× on the very same endpoint. Always test reads *alongside* realistic writes.
3. **Separate "what users get" from "what the origin holds".** If you want to test origin capacity behind a CDN, use a cache-bypass variant (an explicit bypass header or unique query keys) and state clearly that this variant differs from real user traffic.
4. **Use short microcaching deliberately for hot public reads.** During a traffic spike (such as a ticket on-sale or product drop), a 1–2 second reverse-proxy microcache (`proxy_cache` + `proxy_cache_lock`) on public catalog endpoints shields application workers and the database from refresh storms while leaving transactional write endpoints uncached and strictly validated.
5. **Make every cache say it answered.** The report counts a response as a cache hit only by a header ([results.md](/docs/results.md), `cache_hits`): `cf-cache-status`, `x-vercel-cache`, `Cache-Status` with `hit`, `x-cache` with HIT, or `Age` above 0. nginx `proxy_cache` sends none by default, so its hits look like a fast backend: add `add_header X-Cache $upstream_cache_status always;` on staging. A cache inside the application (Redis, memoization) sends no header and stays invisible; vary the keys the workload reads (`capacitylab-load check` warns about steps that repeat one URL) and watch its hit ratio in your own telemetry.
6. **Do not confuse HTTP speed with browser UX.** A page fast for an HTTP generator can still stall on a mobile CPU; a page slow for the generator may be cached by browsers in practice. Measure browser UX separately (see [diagnose-result.md](/docs/diagnose-result.md)).

See also [optimize-by-archetype.md](/docs/optimize-by-archetype.md) and [cases/pretix-onsale.md](/docs/cases/pretix-onsale.md) for a live example of cache invalidation and 2-second microcaching under load, and [cases/shop-cache-gate.md](/docs/cases/shop-cache-gate.md) for a test that measured only nginx and a release gate that caught the cache being turned off.
