# Move a k6 test

`capacitylab-load import script.js --out ./LOAD --report ./LOAD/.import-report.json` reads the script as text and never runs it ([import.md](/docs/import.md)). It covers requests, checks, groups, `sleep`, scenarios and thresholds. Two cases need your help:

- options built in code: the person runs `k6 inspect script.js > inspect.json`, then `--options inspect.json`;
- requests built in code: [record one pass](/docs/record-har.md), then `--requests recording.har`.

The rest of the way is in [migrate.md](/docs/migrate.md).

## Scenario

| k6 | `LOAD/` |
|---|---|
| `export default function`, `exec` of a scenario | a workflow |
| `http.get`, `http.post`, `http.request` | a step |
| `tags: {name: "Cart"}` | `stepId` and `description` |
| `` http.url`/items/${id}` `` | a path parameter: `/items/{id}` |
| `check(res, {…})` | `successCriteria` and `checks` |
| `res.json("token")`, `res.headers["Location"]` | an output |
| `sleep(2)`, `sleep(randomIntBetween(1, 3))` | `x-capacitylab-client.pause.after: 2s`, `1s-3s` |
| `SharedArray`, `papaparse`, `open()` | `data` and an input of `kind: row` |
| `group("Checkout", …)` | a block of steps |
| `http.batch([...])` | steps that do not depend on each other, `dependsOn` |
| `setup()`, `teardown()` | `setup`, `teardown` |
| `__ENV.HOST` | `--target`; secrets by name |
| `__VU`, `__ITER` | inputs `{kind: user}`, `{kind: iteration}` |

## Load

| k6 executor | Model | `LOAD/` |
|---|---|---|
| `constant-arrival-rate`, `rate: 20, timeUnit: "1s"` | **open** | `rps: 20` |
| `ramping-arrival-rate` | **open** | `start`, `stages` |
| `constant-vus`, `vus` with `duration` | **closed** | `users`, and a `maxRate` above what they reach |
| `ramping-vus`, `stages` at the top level | **closed** | `users`, `rampUp`; steps of users one profile each |
| `shared-iterations`, `per-vu-iterations` | a set number of iterations | `--smoke` for one pass, or a rate and a duration |
| `maxVUs`, `preAllocatedVUs` | open | `maxVUs` |

`rate` with `timeUnit: "1m"` is per minute: divide by 60.

| k6 | `LOAD/` |
|---|---|
| `http_req_duration: ["p(95)<800"]` | `slo.aggregate.latency: {percentile: p95, maxMs: 800}` |
| `http_req_failed: ["rate<0.01"]` | `slo.aggregate.errorRatio: 0.01` |
| `http_req_duration{name:Cart}` | a condition of `stop` with `operations: [cart]` |
| `abortOnFail: true` | `stop` |

## Not here

- JavaScript at run time, `xk6` extensions, custom metrics computed in code.
- `k6/browser`: see [migrate-playwright.md](/docs/migrate-playwright.md).

## Traps

- **A failed `check` in k6 does not fail anything by itself**; here it fails the step and ends the iteration. Checks that were informational belong to `checks` with a decision of the person, not to `successCriteria`.
- `http_req_duration` of k6 leaves out DNS, connecting and TLS. Do not compare it with the latency here; compare with the next run here.
- k6 follows up to 10 redirects by itself; here a redirect is an answer of its own.
- `--vus 100 --duration 5m` is a closed model without pauses: the rate is set by the service, so a slow service gets less load. Ask whether the person wants that or a rate.
