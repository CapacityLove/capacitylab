# Move a Locust test

A locustfile is a Python program, so it is not converted: [record one pass](/docs/record-har.md) of every task, or write the steps by hand from the code when they are few, and move the rest by the tables. Do not run the locustfile to see its requests. The order of work is in [migrate.md](/docs/migrate.md).

## Scenario

| Locust | `LOAD/` |
|---|---|
| `@task` of an `HttpUser` | a workflow: a user runs one task, waits, takes the next |
| `@task(3)`, `tasks = {a: 3, b: 1}` | the weights of `mix` |
| `weight` of a user class | multiply it into the weights of its tasks |
| `SequentialTaskSet` | one workflow with the tasks as its steps in order |
| `self.client.get("/items", name="Items")` | a step; `name` goes to `description` |
| `name="/items/[id]"` | a path parameter: `/items/{id}` |
| `catch_response=True` with `response.failure(…)` | `successCriteria`, `checks` |
| `response.json()["token"]` | an output |
| `on_start` with a sign-in | `setup` when one session serves all; otherwise the first steps of the workflow |
| `wait_time = between(1, 5)` | `think: 1s-5s` of the closed model |
| `events.test_start`, `events.test_stop` | `setup`, `teardown` |
| `host` | `--target` |

## Load

Locust is **closed**: `--users 100` is the number of users, `--spawn-rate 10` how fast they start.

| Locust | `LOAD/` |
|---|---|
| `-u 100 -r 10 -t 10m` | `model: {kind: closed, users: 100, rampUp: 10s, maxRate: …}`, `duration: 10m` |
| `LoadTestShape.tick()` | a profile per level, or a rate with `stages` when the person agrees to the open model |
| `constant_throughput(0.5)` | at most 0.5 tasks a second per user: `maxRate` = 0.5 × users |
| `constant_pacing(10)` | at most one task in 10 s per user: `maxRate` = users / 10 |

## Not here

- Python code, custom clients and `locust-plugins`: gRPC, databases, brokers.
- `FastHttpUser` settings of the client.

## Traps

- **`-u 100` is not 100 requests a second.** With `between(1, 5)` and fast answers 100 users give about 33 tasks a second, and fewer when the service slows down. If the person watched RPS, move the rate; if they meant 100 operators, move the users.
- `on_start` runs once per user, not once per task. Put the sign-in into every iteration only when real users sign in every time: otherwise the test loads the sign-in.
- `requests` follows redirects by itself and reports one row; here a redirect is an answer, and the next page is a step.
- A failed request does not stop a Locust task unless the code raises; here the iteration ends.
- Locust rounds response times over 100 ms to two digits in its percentiles.
