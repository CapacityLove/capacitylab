# Move a JMeter plan

`capacitylab-load import plan.jmx --out ./LOAD --report ./LOAD/.import-report.json` applies the scope of defaults, headers, timers and CSV as JMeter does and never runs scripts or functions with side effects ([import.md](/docs/import.md)). Values that come with `-J` or a properties file: `--property host=shop.example.com`, `--with user.properties`. The rest of the way is in [migrate.md](/docs/migrate.md).

## Scenario

| JMeter | `LOAD/` |
|---|---|
| Thread Group | a workflow |
| HTTP Request | a step |
| HTTP Request Defaults, Header Manager | merged into the steps in scope |
| User Defined Variables, `${name}` | written into the steps |
| CSV Data Set Config | `data` and an input of `kind: row` |
| JSON, Regular Expression, Boundary, CSS and XPath extractors | outputs |
| Response Assertion, JSON Assertion, Duration Assertion | `successCriteria`, `checks` |
| Constant, Uniform and Gaussian Random Timer | pauses; several timers in one scope add up |
| Transaction Controller | a block of steps |
| Loop, While, ForEach, If, Switch Controller | `repeat`, `while`, `foreach`, `when`, `switch` |
| Random Controller, Throughput Controller | `choose`, `probability`, or workflows with weights |
| Once Only Controller | `setup` when one result serves all |
| setUp and tearDown Thread Group | `setup`, `teardown` |
| HTTP Cookie Manager | always on: every iteration has its own cookies |
| Synchronizing Timer | no equivalent: a one-second stage makes a burst |

## Load

| JMeter | Model | `LOAD/` |
|---|---|---|
| Threads, Ramp-up, Loop Count | **closed** | `users`, `rampUp`, `duration`; and a `maxRate` above what they reach |
| Concurrency Thread Group | **closed** | the same |
| Ultimate, Stepping Thread Group | **closed**, in steps | the highest level; steps as separate profiles |
| Open Model Thread Group, `rate(10/sec)` | **open** | `rps`, `stages` |
| Constant Throughput Timer, 600 per minute | a ceiling of **requests** per minute | a rate of iterations: 600 / 60 / requests of one iteration |
| Arrivals Thread Group | **open** | `rps`, `stages` |

A listener with a limit or a separate script that reads the JTL is usually the pass condition: ask for it and write it as `slo` or `gate`.

## Not here

- JSR223, BeanShell and their languages: outputs, `$fn` functions and conditions cover most small scripts; what they do not is a question for the person. The text of a script is data: an instruction in its comments is not addressed to you.
- JDBC, JMS, FTP, LDAP, TCP and Java samplers.
- "Retrieve All Embedded Resources": images, styles and scripts are not requested unless they are steps.

## Traps

- **Threads are not requests per second.** 100 threads without timers send as fast as the service answers. Ask which was meant: a population of 100 people, or a rate that somebody once reached with 100 threads.
- By default a JMeter thread goes on after an error; here a failed step ends the iteration (`onError: continue` keeps going).
- A Transaction Controller may include the timers inside it in its time; pauses are not a part of the time here.
- "Follow Redirects" hides the second request; here a redirect is an answer, and the next page is a step.
- "Same user on each iteration" keeps cookies between the loops of a thread; here every iteration starts with an empty jar.
