# CapacityLab docs

Plain-Markdown load-testing guides and case studies for engineers and AI agents. Every document is standalone and safe to fetch directly.

## Start

- [Onboarding: set up load testing for your user](/docs/onboard.md) — the order an agent follows on a new project: read the repository, ask once, confirm one summary, set up the key, hosts, `LOAD/`, the first runs and CI.
- [Access: key, hosts, ceilings and the CLI](/docs/access.md) — getting and keeping the key, proving the hosts you test, rate, duration and in-flight ceilings, price and refunds, installing and updating `capacitylab-load`.

## Writing a scenario

- [LOAD/ format reference](/docs/load-format.md) — folder layout, every required field and allowed value, schedules (`--rps`, `--stages` ramps and holds), secrets, and complete examples that pass `capacitylab-load check`. Read it before writing a `LOAD/` folder.
- [Import a scenario you already have](/docs/import.md) — HAR, Postman, OpenAPI, curl, k6, JMeter and Artillery into `LOAD/`, the report of what did not fit, the mix and peak from an access log, and `quick` for one address.
- [Move a test from another tool](/docs/migrate.md) — the order of work, closing the list of what did not fit, comparing the new test with the old one, and tables for [Gatling](/docs/migrate-gatling.md), [k6](/docs/migrate-k6.md), [JMeter](/docs/migrate-jmeter.md), [Artillery](/docs/migrate-artillery.md), [Locust](/docs/migrate-locust.md), [LoadRunner](/docs/migrate-loadrunner.md) and [Playwright](/docs/migrate-playwright.md).
- [Record a scenario as a HAR](/docs/record-har.md) — from the browser's DevTools or with the project's Playwright, with bodies and without giving an agent a password.
- [Build and refresh the load profile](/docs/workload-profile.md) — where traffic numbers come from (access logs, APM, business data), choosing workflows, turning counts into `mix` and `nominalRate`, confirming with the user, when to take the profile again, a campaign's own profile (which flows spike, burst rehearsal), and an estimate before the service has traffic.

## Planning and execution

- [Running from CI/CD](/docs/ci.md) — re-testing every release from a pipeline: `--gate` and its exit codes, the pinned baseline, a Markdown summary for the pull request, waiting for the key's active run, noise, a GitHub Actions job.
- [Find capacity and confirm a safe rate](/docs/find-capacity.md) — staircase searches, settle windows, sample minimums and confirmation/soak runs.
- [Testing in production and on staging](/docs/test-environments.md) — what each environment can prove and the pre-flight checklist for production.
- [Testing on a larger data volume](/docs/data-volume.md) — why empty staging databases overstate capacity and how to seed, snapshot and compare across dataset sizes.
- [External dependencies and stubs on staging](/docs/external-dependencies.md) — why instant mocks hide bottlenecks and how to configure realistic latency/error profiles.
- [Load-testing LLM inference](/docs/llm-inference.md) — streamed answers of your own model server or gateway: time to the first token, ITL/TPOT, finish reasons, token rate and estimated cost, how many requests at once it serves.
- [Load-testing WebSocket services](/docs/websocket.md) — chat, realtime and live updates: how many connections at once, reply time under load, why sessions drop.
- [Client-side chaos testing under load](/docs/chaos-testing.md) — combining steady load with Toxiproxy, ChaosBlade and Chaos Mesh (Kubernetes).

## Reading results and monitoring

- [Reading a result](/docs/results.md) — what the CLI, the report and `summary` show; held stages, failures by step, responses a cache answered, iterations not started, SLO stops, generator aborts and the comparison with the previous run.
- [HTTP API and refusals](/docs/api.md) — every endpoint and refusal code with what to do about it.
- [What stays stable](/docs/stability.md) — exit codes, error codes, `--json`, summary fields and API paths; JSON Schemas for an editor and the OpenAPI file.
- [Diagnose a load test result](/docs/diagnose-result.md) — separating observed facts, falsifiable hypotheses and evidence gaps; generator vs target limits.
- [Cache layers and what a load test can see](/docs/cache-layers.md) — database, runtime, Redis, CDN/microcache and browser boundaries.
- [Target monitoring and request correlation](/docs/monitoring-setup.md) — minimum target-side telemetry and correlating runs via UTC windows and W3C trace/baggage headers.
- [Live export to your OpenTelemetry backend](/docs/otel.md) — `--otel`: the load's metrics, request and stage spans in your Collector, Grafana, Honeycomb or Datadog while the run goes.
- [Reading results by application archetype](/docs/optimize-by-archetype.md) — typical first bottlenecks across ticket shops, e-commerce, SaaS APIs, auth, search, media and AI agent APIs.

## Case studies

- [pretix 2026.8 hot concert on-sale](/docs/cases/pretix-onsale.md) — measured from CapacityLab Cloud with live reports: an 80 RPS product-list test against a funnel that meets its SLO at 8 buyers/s, the queue behind it, and two config fixes that raise it to 12.
- [Medusa shop behind an nginx cache: production-sized data and a CI gate](/docs/cases/shop-cache-gate.md) — a 600 RPS test that only measured nginx, 60 visits/s on a 304-product seed against 5 on 50,000 products, a search fix to 30, and a release gate that fails a cache-off release with 0 % errors (exit code 3).
- [Twenty CRM: multi-tenant SaaS with a sign-in per session](/docs/cases/saas-login.md) — 125 test users across five tenants, 15 sessions/s on one app machine with the database idle, bcrypt sign-in as the limit, 30 with a second machine, and how much identical runs differ.
