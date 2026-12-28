# Move an Artillery test

`capacitylab-load import test.yml --out ./LOAD --report ./LOAD/.import-report.json` reads flows, `capture`, `expect`, `payload`, phases and `ensure` ([import.md](/docs/import.md)); the functions of a `processor` are not run. The rest of the way is in [migrate.md](/docs/migrate.md).

## Scenario

| Artillery | `LOAD/` |
|---|---|
| `scenarios[]` with `weight` | workflows and their `mix` |
| `flow: - get: {url}` | a step |
| `capture: {json: "$.id", as: id}` | an output; `{{ id }}` becomes `$steps.….outputs.id` |
| `expect: - statusCode: 200` | `successCriteria` |
| `think: 2` | `x-capacitylab-client.pause.after: 2s` |
| `loop` with `count`, `over` | `repeat`, `foreach` |
| `ifTrue` | `when` |
| `parallel` | steps that do not depend on each other |
| `config.payload` | `data` and an input of `kind: row` |
| `config.variables` | written into the steps, or a table |
| `before`, `after` | `setup`, `teardown` |
| `config.target` | `--target` |

## Load

Every phase is **open**: `arrivalRate` counts new virtual users per second, and a user runs one flow once.

| Artillery | `LOAD/` |
|---|---|
| `duration: 600, arrivalRate: 20` | `rps: 20, duration: 10m` |
| `arrivalRate: 5, rampTo: 50, duration: 120` | `start: 5, stages: [50:120s]` |
| `arrivalCount: 600, duration: 60` | `rps: 10, duration: 60s` |
| `pause: 30` | a stage with rate 0 |
| `maxVusers: 200` | `maxVUs: 200` |
| `ensure: {p95: 800, maxErrorRate: 1}` | `slo.aggregate` with `p95`, 800 ms and `errorRatio: 0.01` |

## Not here

- JavaScript of a `processor`, custom engines and plugins.
- The Playwright engine: see [migrate-playwright.md](/docs/migrate-playwright.md).

## Traps

- With `maxVusers` Artillery drops the users over the limit; here iterations that did not fit are reported as not started, and the run is not judged as delivered.
- The rate here is the same number as `arrivalRate`, whatever the number of requests in the flow.
- Artillery on several workers (`run-fargate --count 4`) multiplies the phases by the workers: multiply the rate too.
- `payload` with `order: random` is the default; use `order: sequential` where every row may be used once.
