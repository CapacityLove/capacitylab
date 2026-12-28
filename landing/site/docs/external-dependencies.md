# External dependencies and stubs on staging

Before running a staging load test whose endpoints call third-party services (payments, auth, email, SMS, search, maps, LLM APIs), check how those dependencies are mocked. **If staging stubs answer in 1 ms with 100% success, your test result is an optimistic upper bound that hides real failure modes.**

CapacityLab only sends HTTP traffic to your target's origin. Everything your application calls behind that origin — and how you stub or throttle it — lives in your own environment.

## Why instant stubs overstate capacity

- **Requests never wait.** A real payment or auth provider adds hundreds of milliseconds to every business operation; an instant stub removes it.
- **Worker and connection pools drain artificially fast.** By Little's Law (`concurrency = rate × duration`), holding a worker or DB connection for 400 ms instead of 2 ms requires 200× more concurrent slots at the same RPS. Instant stubs hide thread, worker and pool exhaustion.
- **Timeouts, retries and circuit breakers never fire.** Real providers occasionally slow down, drop connections, or return `429` / `503`. An always-fast, always-200 stub never tests whether your retries trigger a retry storm or hang your workers.

## Step 1: Measure real dependencies first

From your own APM, tracing or provider dashboards (Datadog, Grafana Tempo, Jaeger, New Relic, provider logs), record for each outbound dependency during production peak:

- **Latency distribution:** at least `p50`, `p90`, `p99` and max (never just the mean);
- **Error and timeout rates:** share of `5xx`, `429` rate limits, connection resets, and calls hitting your client timeout;
- **Provider rate limits** and how many calls each user operation triggers (sequential vs parallel).

## Step 2: Configure realistic stubs

Use service virtualization or a fault-injecting proxy instead of hardcoded instant mocks:

- **WireMock / Hoverfly** — HTTP stubs with sampled delay distributions (for example log-normal matched to observed `p50`/`p99`) and fault injection.
- **Toxiproxy** — TCP proxy placed in front of a stub or internal service to inject latency + jitter, timeouts, bandwidth caps and connection resets (see [chaos-testing.md](/docs/chaos-testing.md)).
- **Envoy fault filter** — HTTP delay and abort percentages directly in your service mesh or gateway.

Rules for realistic stubs:
- **Sample delays from a distribution, not a constant** — a constant mean hides tail latency that fills pools.
- **Inject errors and timeouts at observed rates** — hold some responses past your client timeout so timeout/retry/circuit-breaker paths actually execute.
- **Keep the stub out of the bottleneck** — monitor stub CPU and connections so you measure your app, not the mock.
- **Match production client settings** — timeouts, retry counts, pool sizes and circuit-breaker thresholds on staging should match production.
- **Version each stub profile** (for example `observed-2026-12` vs `degraded-2x`) in Git so runs stay comparable.

## Step 3: Follow-up pass with degraded dependencies

After your baseline pass on the observed dependency profile, run a second pass with **one dependency degraded at a time** (same release, same workload, same dataset snapshot):

- Latency ×2 (or `p99` latency applied as the median);
- `429` rate-limit responses above the provider's quota;
- A small share (for example 2–5%) of hanging calls exceeding your client timeout.

Watch for **retry storms** (outbound call rate multiplying while inbound RPS stays flat), exhausted worker/DB pools spilling over into unrelated endpoints, and recovery time once the fault is removed.

## Payment redirects and webhooks

A checkout that sends the buyer to a payment provider's page (YooKassa, Stripe Checkout, PayPal) and back is three requests to your own application, and the scenario sends each of them itself; by default it does not follow redirects ([load-format.md §3.9](/docs/load-format.md#39-run-time-behavior)):

1. **Create the payment**: your endpoint calls the provider (stubbed on staging, with measured delays and errors) and answers with the confirmation URL or a `302` to it. Expect that status and take the order or payment id as an output.
2. **The buyer's return**: request your `return_url` with that id, as the browser would after paying.
3. **The provider's webhook** (`payment.succeeded` or the like): POST it to your webhook endpoint with the payload your stub would send. The scenario cannot compute an HMAC over the body, so on staging verify webhooks against a staging-only token sent as a header (declared as a scenario secret), or skip verification there; never on production.

What the buyer does on the provider's page is not load on your application, and the provider is not loaded. Webhooks usually arrive later than the return; a share of returns that come before their webhook is a realistic case to keep.

## Services the browser calls directly

When the browser talks to a third party itself (Supabase or Firebase from a client SDK, an Auth0 login page, a payment widget), that traffic never passes your host, and it cannot take load: its host is not yours to prove. Test the routes your application serves (API routes, route handlers, server-rendered pages), and measure the provider's side with its own tools and plan limits, or with its agreement. On serverless hosting, the usual first limits are function concurrency, cold starts and the database connection pool (use the provider's pooler); check your plan's limits before the staircase.

## Never load a real third party without written agreement

Authorization to test your own hostname grants **zero permission** to send load into Stripe, Auth0, Twilio, SendGrid, Google Maps, or any other third-party API — including their sandboxes, which have their own rate limits and acceptable-use policies.

- Never share production API keys or third-party accounts with staging.
- Without explicit provider agreement, either stub the dependency with a measured profile or exclude routes that call it from the load test.
