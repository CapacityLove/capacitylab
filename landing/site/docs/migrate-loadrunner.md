# Move a LoadRunner test

A VuGen script is a program in C, so it is not converted: [record one pass](/docs/record-har.md) of the business process, import the recording, and move the parameters, the correlation and the scenario by the tables. Ask the person for the script folder (`Action.c`, `default.cfg`, `*.prm`, `*.dat`) and the settings of the scenario in Controller: the load is not in the script. The order of work is in [migrate.md](/docs/migrate.md).

## Script

| LoadRunner | `LOAD/` |
|---|---|
| `Action` | the workflow, one iteration |
| `vuser_init`, `vuser_end` | the first and last steps of the iteration, or `setup` and `teardown` when one pass serves all |
| Several scripts in a scenario | workflows; the weights are the shares of their transactions, not of their Vusers |
| `web_url`, `web_submit_data`, `web_custom_request` | a step |
| `web_reg_save_param_ex("ParamName=token", "LB=…", "RB=…")` | an output with `type: regex`: the left boundary, `(.*?)`, the right boundary, with special characters escaped |
| `web_reg_save_param_json` | an output with a JSON path |
| `{token}` | `$steps.….outputs.token` |
| `web_reg_find("Text=Welcome")` | `successCriteria`, `checks` |
| `web_add_header`, `web_add_auto_header` | `in: header`; `defaults.headers` |
| `lr_start_transaction` … `lr_end_transaction` | a block of steps |
| `lr_think_time(5)` | `x-capacitylab-client.pause.after: 5s` |
| Parameter from a file (`.dat`) | `data` and an input of `kind: row` |
| "Update on: Each iteration" | what a row input does |
| "Update on: Once" | a closed-model user value, or one row for the whole run: ask |
| Unique with "Abort Vuser" | rows go in order across machines; give at least as many rows as iterations |

`web_reg_save_param_ex` stands **before** the request it reads: the output belongs to the request after it.

## Scenario

LoadRunner is **closed**: Vusers.

| Controller | `LOAD/` |
|---|---|
| Start 100 Vusers, 10 every 15 s | `users: 100`, `rampUp: 150s` |
| Duration 1 h | `duration: 1h` |
| Pacing "fixed interval, 60 s" | `maxRate` = Vusers / 60 |
| Pacing "after the previous iteration ends, delay 5 s" | `think: 5s` |
| Goal: transactions per second | the open model: `rps` |
| Goal: hits per second | the open model: hits / hits of one iteration; count only the requests that are steps |
| Rendezvous | no equivalent: a one-second stage of an open model makes a burst |
| SLA on transaction response time, 90 % | `slo` with `p90` |

## Not here

- C code, `lr_eval_string` arithmetic, loaded DLLs: outputs, `$fn` functions and conditions cover small cases.
- Protocols other than HTTP and WebSocket: Citrix, RDP, SAP GUI, Oracle NCA, TruClient.
- `EXTRARES` and "Download non-HTML resources": images, styles and scripts are not requested unless they are steps.

## Traps

- **Most reports of LoadRunner show the 90th percentile and the average**; the default here is p95. Ask which one the target was written for.
- Think time in the run-time settings may be off, limited or multiplied: `default.cfg` says what was really used. Pacing often sets the rate, not the number of Vusers.
- A Vuser keeps its connections and cookies between iterations unless "Simulate a new user on each iteration" is on; here cookies start empty in every iteration.
- Recorded values of `__VIEWSTATE` or `JSESSIONID` in the script mean that the correlation was unfinished there as well.
