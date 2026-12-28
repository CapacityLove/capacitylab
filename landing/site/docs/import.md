# Import a scenario you already have

`capacitylab-load import` turns a browser recording, a Postman collection, an OpenAPI description, curl commands, a k6 script, a JMeter plan or an Artillery scenario into a [`LOAD/` folder](/docs/load-format.md), and says what it could not carry over. It works on your machine: no network, no key, and scripts in the source are read as text, never executed.

```bash
capacitylab-load import shop.har --out ./LOAD --secrets-out .load.env --report ./LOAD/.import-report.json
capacitylab-load check ./LOAD
capacitylab-load run ./LOAD --target https://staging.example.com --secrets-file .load.env --region fra --smoke
```

The folder is written only if it passes `check`. Read the report before the first run: an import is a draft of the test, not the test.

## Sources

The content decides the format, not the extension; `--from har|postman|openapi|curl|k6|jmeter|artillery` names it.

| Source | What is taken | Own flags |
|---|---|---|
| HAR | requests grouped into actions, pauses, form fields, sessions of WebSocket | `--pauses none\|recorded\|1s-3s`, `--split-page`, `--collapse-repeats`, `--collapse-redirects`, `--parallel` |
| Postman v2.0, v2.1 | folders, variables, auth, tests and `pm.*.set` that are understood without running them | `--with <environment.json>`, `--folder Shop/Checkout` |
| OpenAPI 3.0, 3.1 | one step per operation, with values from `example`, `default` and the schema | `--tag`, `--operation`, `--path '/orders/**'` |
| curl | one command or several; `-` reads stdin with `--from curl` | |
| k6 | requests, checks, groups, `sleep`, scenarios, thresholds | `--options <inspect.json>`, `--env NAME=value`, `--requests <recording.har>` |
| JMeter 3.0+ | the scope of defaults, headers, timers and CSV; extractors, assertions, controllers; thread groups, Concurrency, Ultimate and Open Model groups, throughput timers | `--with user.properties`, `--property name=value` |
| Artillery | flows, `capture`, `expect`, `payload`, phases, `ensure` | |

A k6 script that builds its options in code: run `k6 inspect script.js > inspect.json` yourself and pass `--options inspect.json`. A script that builds its requests in code: record them and pass `--requests recording.har`.

## Loops, conditions and groups

What the source decides during the run is carried over as [steps inside a step](/docs/load-format.md): loops, `if`, random and weighted branches, groups and transactions, requests sent together, lists taken from an answer, regular expressions, soft checks. A condition is read as text: one that compares statuses, extracted values, variables or the iteration number is translated, a call of your own function is not, and its steps are switched off.

Such a folder runs only on the new engine, locally, and the import says so: `check ./LOAD --engine blood`. The cloud engine takes a folder without these parts.

A recording is written one request after another; `--parallel` sends together the requests that overlapped in the browser, `--collapse-redirects` makes one step of a redirect and the request it led to.

## Values that travel between requests

A recording holds the token, the order id and the cookie of one session, and they are dead in the next run. The import finds where each of them came from: a value that a request sends and an earlier answer brought becomes an output of that answer, and the request reads it. It looks in JSON bodies, headers, the `Location` address, cookies, hidden fields and `meta` tags of a page and variables of its scripts.

- A link is made at once when the value is long (16 characters or more, in one place) or the field has a familiar name (`token`, `csrf`, `orderId`). A less certain one is written too, and stands in the report as `correlation_unsure`: check it.
- `--correlate rules.yaml` names links the import did not see, `--no-correlate` turns the search off.
- `--pair second.har` is the same path recorded again, better as another user. Values that differ between the recordings and have no source are named in the output (`without a source`) and in `unsourced` of the report: they come from data, from a script of the page or from an answer that was not recorded.
- An export without response bodies (`response_body_missing`) leaves nothing to look in: export the HAR with content.

The links are in `correlations` of the report, without the values.

A folder you already have can be checked against the live service:

```bash
capacitylab-load correlate ./LOAD --target https://staging.example.com --secrets-file .load.env          # shows the links
capacitylab-load correlate ./LOAD --target https://staging.example.com --secrets-file .load.env --apply  # writes them
```

It makes two single passes, compares them and finds the values that changed and are still written as text. The passes send real requests, so orders and letters are created twice. After `--apply` repeat it: a step that now works may show the next link.

## Choose what to keep

`--host shop.example.com` keeps one host, `--include '/api/**'` and `--exclude '/api/metrics'` choose paths. Images, styles, scripts, analytics and ads of a recording are left out; `--with-static` keeps the static files. `--merge` adds workflows to a folder that exists and keeps everything else in it, `--force` replaces the folder.

## Different data in every iteration

A recording repeats one user and one product, and a cache then answers instead of your service. The import lists such values; put one into a table in every place where it stands:

```bash
capacitylab-load import shop.har --out ./LOAD --replace 42=products.id --replace anna@example.com=users.email
```

Then add rows to `data/products.csv` and `data/users.csv`.

## Secrets

Passwords, tokens, session cookies and values that look random never reach `LOAD/`, the report or the output: a name takes their place. `--secrets-out <file>` writes the values to a new file readable by you alone and adds it to `.gitignore`. A token of a recording is one session: take it from the sign-in step instead ([load-format.md §3.6](/docs/load-format.md)).

## The report

Every record has a `code`, a `level`, the place in the source, the reason and what to do; `--report <path>` writes all of them as JSON (`capacitylab.import-report/1`).

- `changed`: carried over with another meaning, for example `status_assumed` (the source named no status), `max_rate_assumed` (a closed model needs a ceiling), `loop_limit` (a loop on a condition got a limit), `load_missing`.
- `lost`: not carried over. A step that cannot work without it is switched off with `disabled: <reason>` ([load-format.md](/docs/load-format.md)) and stays in the file, and so do the steps that read its values (`dependents`). Examples: `script`, `extractor`, `check`, `threshold`, `file_missing`, `auth_scheme`, `independent_schedules`.
- `--strict` exits with 2 when anything was lost.

With `--report ./LOAD/.import-report.json` the list stays with the folder, and `capacitylab-load import-status ./LOAD` says what is still open: exit code 2 (`import_unresolved`) while an item marked `decide` waits for a person. `--resolve <number> --reason "…"` records the decision; it is refused while a step of the item is switched off, so enable the step or delete it first. Text of the source is printed between marks as data, with invisible characters shown as `\u{200B}`. How to work through the list: [migrate.md](/docs/migrate.md#closing-the-list-of-losses).

Refusals exit with 2 and write nothing: `format_unknown`, `nothing_to_import`, `out_not_empty`, `file_too_large`, `too_deep`, `xml_doctype` (entity declarations), `yaml_aliases`, `ref_cycle`, `include_cycle`, `secret_left`. Exit code 1 with `import_output_invalid` is a bug of the import: send it with `capacitylab-load feedback`.

## The load of the source

An open model becomes a profile with its rates per iteration; a closed one, its users with their stages, or the number of iterations. The profile is named after the source: `--profile k6`, `--profile jmeter`. A closed profile gets `maxRate` far above what the users would reach; lower it only if it must limit the load. Scenarios with schedules of their own become separate profiles.

## Mix and peak from an access log

```bash
capacitylab-load profile-from-log access.log.gz --format nginx --merge ./LOAD
```

It prints the shares of requests, the peak minute and p95 of the minutes, and with `--merge` sets the `mix` of the workflows whose steps are in the log and adds the profiles `peak-1x`, `peak-2x` and `peak-3x` in iterations per second: requests are divided by the number of requests in a workflow. Formats: `nginx` and `apache` (combined and common, or `--log-format '<log_format of nginx>'`), `alb`, `cloudfront`, `json` with `--fields time=ts,method=m,path=p`. `--from` and `--to` choose the time, `--session <field>` shows the most frequent chains, `--out <file>` writes the report.

Static files, bots and health checks are left out. Addresses, query strings, user agents and session values are neither printed nor stored. A log does not see what a CDN answered, nor bodies, and a share of requests is not a share of user paths: check the mix with [workload-profile.md](/docs/workload-profile.md).

## One address without a folder

```bash
capacitylab-load quick https://shop.example.com/api/items --rps 10 --duration 30s --region fra
capacitylab-load quick https://shop.example.com/api/orders -H 'Authorization: Bearer $API_TOKEN' \
  --json-body '{"product": 42}' --expect-status 201 --secrets-file .load.env --region fra --save ./LOAD
```

A credential goes by name in single quotes and its value comes from `--secrets-file` or the environment; a literal one is refused (`literal_secret`). It is an ordinary charged run with the same host authorization, but it is never a baseline of your scenario. One address over and over is what a cache answers best: use it to see that things work, not to find capacity.
