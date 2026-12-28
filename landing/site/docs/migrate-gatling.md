# Move a Gatling simulation

A simulation is a program (Scala, Java, Kotlin, JavaScript), so it is not converted: [record one pass](/docs/record-har.md) of every scenario, import the recording, and move the load, the data and the assertions by the tables. The order of work is in [migrate.md](/docs/migrate.md).

## Scenario

| Gatling | `LOAD/` |
|---|---|
| `scenario("Buy")` | a workflow |
| `setUp(a.injectOpen(…), b.injectOpen(…))` | the workflows of `mix`; the weights are the shares of the two rates |
| `http("Cart").get("/cart")` | a step; the name goes to `description` |
| `baseUrl` | `--target` at the run |
| `header`, `headers`, `httpProtocol.header` | `parameters` with `in: header`, or `defaults.headers` for all steps |
| `StringBody`, `ElFileBody`, `formParam` | `requestBody` |
| `check(status().is(200))` | `successCriteria` |
| `check(jsonPath("$.token").saveAs("token"))` | an output, then `$steps.login.outputs.token` |
| `check(regex(…))`, `check(header(…))` | an output with `type: regex`, `$response.header.<Name>` |
| `#{token}` | `$steps.…` or `{$steps.…}` inside text |
| `feed(csv("users.csv").circular())` | `data` and an input `{kind: row, order: sequential}` |
| `.random()` | `order: random` |
| `pause(2)`, `pause(1, 3)` | `x-capacitylab-client.pause.after: 2s`, `1s-3s` |
| `repeat`, `during`, `asLongAs`, `foreach` | `repeat`, `during`, `while`, `foreach` |
| `doIf`, `doSwitch`, `randomSwitch` | `when`, `switch`, `choose` |
| `tryMax(3)` | `retry` of a block |
| `exitHereIfFailed`, `exitBlockOnFail` | the default: a failed step ends the iteration |

## Load

| Gatling | Model | `LOAD/` |
|---|---|---|
| `constantUsersPerSec(20).during(600)` | **open** | `rps: 20, duration: 10m` |
| `rampUsersPerSec(5).to(50).during(120)` | **open** | `start: 5, stages: [50:120s]` |
| `incrementUsersPerSec(10).times(5).eachLevelLasting(60)` | **open** | a staircase: `10:60s, 20:1s, 20:60s, …` |
| `rampUsers(600).during(60)` | **open** | 600 / 60 = `rps: 10, duration: 60s` |
| `atOnceUsers(100)` | **open**, a burst | a stage of one second: `100:1s` |
| `stressPeakUsers(1000).during(20)` | **open** | a ramp up and a ramp down whose area is 1000 iterations |
| `constantConcurrentUsers(50).during(600)` | **closed** | `users: 50, duration: 10m`, and a `maxRate` above what they reach |
| `rampConcurrentUsers(0).to(50).during(60)` | **closed** | `users: 50, rampUp: 1m` |
| `throttle(reachRps(100).in(10), …)` | a ceiling of **requests**/s | `maxRate` counts iterations: divide by the requests of one iteration |

## Pass conditions

`details` and `global` assertions become `slo`, a profile's `stop` or its `gate`:

| Gatling | `LOAD/` |
|---|---|
| `global().responseTime().percentile3().lt(800)` | `slo.aggregate.latency: {percentile: p95, maxMs: 800}` |
| `global().failedRequests().percent().lt(1.0)` | `slo.aggregate.errorRatio: 0.01` |
| `details("Cart")…` | a condition of `stop` with `operations: [cart]` |

`percentile1` … `percentile4` are 50, 75, 95 and 99 unless `gatling.conf` says otherwise: read it.

## Not here

- Scala, Java or JavaScript code inside `exec(session => …)`: use outputs, `$fn` functions and conditions. What cannot be expressed is a question for the person.
- JMS, MQTT and other protocol plugins of Gatling.
- `inferHtmlResources`: images, styles and scripts are not requested unless they are steps.

## Traps

- **An open injector counts users, not requests.** `constantUsersPerSec(20)` starts 20 scenarios a second. With 6 requests in each it is 120 requests a second, and `rps: 20` here means the same 20 scenarios.
- **A closed injector replaces a user who finished with a new one**, with no state of the old one. Here a user of the closed model goes on with its next iteration; sessions start empty in both.
- A feeder with the default `queue` strategy stops the simulation when the rows end; a table here starts again from its first row. Give enough rows when a row may be used once.
- Gatling follows redirects by itself. Here a redirect is an answer: expect the 302 and request the next page as a step; a recording already has both.
- Gatling goes on after a failed request unless told otherwise; here the iteration ends. `onError: continue` keeps the old behaviour of a step.
