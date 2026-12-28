# LOAD/ folder format reference

A `LOAD/` folder describes a load test for `capacitylab-load`: a `README.md` manifest, one
Arazzo 1.1.0 document with an `x-capacitylab-load` block, and optional data files. This page is
the complete contract for format `load-folder/1`. Everything here is enforced offline by
`capacitylab-load check`. In an editor the fields are completed and explained by a JSON Schema
([stability.md](/docs/stability.md#schemas-for-an-editor)).

```bash
curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh
capacitylab-load init ./LOAD --app shop.example.com   # starter README.md + scenario.arazzo.yaml; --list names other templates, --template demo needs no stand of yours
capacitylab-load check ./LOAD                          # validate; no network, no secrets needed
capacitylab-load check ./LOAD --share --target https://shop.example.com --profile search  # + a preview link
capacitylab-load compile ./LOAD --target https://shop.example.com --rps 10 --duration 30s
CAPACITYLAB_KEY=cl_... capacitylab-load run ./LOAD --target https://shop.example.com --smoke --cloud --secrets-file ../.load.env
```

`check` prints `OK` and a summary, or one line per problem: `[code] /LOAD/<file><JSON Pointer>: message`.
After the summary it may print advice on the scenario (8.1); advice does not fail it, unless you ask with `--strict`.
`check --share` (needs `CAPACITYLAB_KEY` and the same flags as `run`) also sends the compiled plan,
without secrets, to CapacityLab and prints a link to its page: the scenario graph (where the load
enters, how it splits between workflows, which steps it reaches and at what rate) and the planned load
by stage, with the price. Nothing runs and nothing is charged; the link lives 30 days after the last
`--share`. After a smoke run the same page shows the real branch shares.
`describe` says in words what the folder does: the flows and their shares, the steps, the schedule, the checks and how
many iterations and requests it plans (`--markdown` for a pull request, `--html` for a page, `--json`; `--price` asks
CapacityLab for the price). Without `--price` it needs neither a key nor a network.
`capacitylab-load echo --port 8080` answers any request on this computer, to try a client against known behaviour:
`?delay=200ms&status=503&size=10kb&errors=5%`, or the same words in the `x-echo` header. It listens on 127.0.0.1 only,
unless you add `--public`.
`compile` prints the generated load plan (`capacitylab.load-plan/1`) without sending traffic. Always run `--smoke`
(one iteration of every workflow) before a real rate. `run` sends the run to CapacityLab: there is
no local runner, and `--cloud` is accepted but not needed. If something here does not match what the
CLI does, report it with `capacitylab-load feedback "..."`.

## 1. Folder layout and limits

```text
LOAD/                      # any directory name works; reports always say /LOAD/
├── README.md              # required: YAML front matter manifest + free text
├── shop.arazzo.yaml       # required: the Arazzo file named by the manifest, or several (below)
└── data/                  # optional: CSV/JSON tables and binary files, flat (no subfolders)
```

- Every file must be named by the manifest (README.md, the Arazzo file, each `data` entry);
  any other file is refused. Names starting with `.` (at any depth) and the `results/`
  directory are ignored, so `.gitkeep` or a local `.load.env` do not break the folder.
- YAML is parsed with the 1.2 core schema; duplicate keys and anchors/aliases are refused.
  JSON is valid YAML.

| Limit | Value |
|---|---|
| Files in the folder (ignored files excluded) | 32 |
| README text after the front matter | 65,536 characters |
| Arazzo document | 1,048,576 characters |
| `data` entries | 10 |
| One CSV/JSON file / all CSV+JSON files | 8 MiB / 8 MiB |
| All binary files (decoded) | 20 MiB |
| Rows / columns per table, bytes per cell | 100,000 / 32 / 1,024 (UTF-8) |
| Workflows (business operations) / distinct operations | 50 / 100 |
| Secret names | 50 |
| Per step: parameters, replacements, success criteria, outputs | 50, 50, 20, 10 |

**A cloud run has smaller limits of its own, and they belong to the key.** `check` warns when a
folder goes over a key's defaults; the service refuses such a run before charging anything.

| A cloud run | Default for a key | Highest a key can have |
|---|---|---|
| What the CLI sends (the compiled run: the data files take most of it) | 2 MiB | 8 MiB |
| Workflows of the run: the mix and `background` ones (`setup`, `teardown` do not count) | 32 | 50 |
| Secrets | 16 | 50 |

`capacitylab-load me` shows your key's limits (`run size`). To raise them, ask with
`capacitylab-load feedback "raise max_request_bytes to 6 MiB: why"` or write to support@capacitylab.dev;
or shrink the data: fewer rows, fewer or shorter columns. Binary files count base64-encoded, a third
larger than on disk. `check` measures one run; `run --program` sends the search and its two steps
together, about three times as much.

## 2. README.md front matter

The file must start with `---` on the first line and close the front matter with `---`
followed by a newline. Unknown keys are refused. The text after the front matter is free prose.

| Key | Required | Allowed values |
|---|---|---|
| `capacitylab` | yes | exactly `"load-folder/1"` |
| `application` | yes | 1-253 characters; a label shown by `check` (the target URL comes from `--target`) |
| `arazzo` | yes | a file directly inside the folder whose name ends `.arazzo.yaml` (`[A-Za-z0-9._-]`, at most 128 characters), or a list of up to 16 such files that make one scenario, below |
| `openapi` | yes | `{kind: none}`, or `{kind: path, path: "../openapi.yaml", source: api}`: a repository-relative path with at most one leading `../`; the file must not sit inside the folder. `source` says which of `sourceDescriptions` it describes and may be left out when there is one. Steps may then name operations by `operationId`, and `check` compares the scenario with the description (8.2) |
| `data` | no (default `{}`) | map of data name (`[A-Za-z0-9_-]{1,64}`) to a reference, below |
| `variables` | no | parameters of a run, read as `$vars.<name>`, below |
| `secretData` | no | tables of accounts: `{accounts: {columns: [{name: login, public: true}, password]}}`, at most 5. Only the names are here; see section 3 |
| `secrets` | yes (may be `[]`) | unique names matching `^[A-Z][A-Z0-9_]{0,63}$`, not starting with `CAPACITYLAB_` |
| `minCli` | no; required with `disabled` (4.4) | the oldest CLI that may read this folder, `"0.39.0"`; an older CLI refuses it. Not a part of the scenario digest |

**A scenario of several files.** `arazzo: [shop.arazzo.yaml, auth.arazzo.yaml]` reads the files as one
document, so a login or common headers are written once. Exactly one of them, the main file, has
`x-capacitylab-load.mix`; the block of the others may have only `inputs`, `checks`,
`businessRefusals`, `limits`, `stepOperations`, `execution` and `secrets` of their workflows. The
names are shared: a step calls `workflowId: login` of any file, or `$sourceDescriptions.auth.login`
when the file is named in `sourceDescriptions` as `{name: auth, url: ./auth.arazzo.yaml, type: arazzo}`.
Nothing overrides anything: a workflow, a component or an input declared twice is an error that names
both places, the same `sourceDescriptions` entry may be repeated, a different one under the same name
may not. The order of the list changes neither the plan nor the digest. Files outside the folder and
addresses are not read. An error names the file and the place in it. The files together have the
size limit of one.

A data reference is either a string `"data/<file>.csv"` / `.json` / `.jsonl` (a table; the
extension picks the format), an object with `path` and table fields (below), `"data/proto/<path>.proto"` or
`"data/<file>.binpb"` (a protobuf schema, below), `"data/<file>.graphql"` or `.gql` (a GraphQL document, 4.3) or an object for a binary file:
`{path: "data/<file>", filename: "<multipart filename>", contentType: "<type>/<subtype>"}`.
`filename`, by default the name in `path`, is 1-255 bytes without `/`, `"`, `\` or control characters; `contentType` has no
parameters (`image/png`, not `text/plain; charset=utf-8`). `{command: ["python3", "tools/buyers.py"], format: csv}` is a table a program prints (section 5). Two entries cannot name the same path.
A declared data file may stay unused.

**Protobuf schemas.** Name the root file only: an `import "shop/v1/money.proto"` is read from
`data/proto/shop/v1/money.proto`, and imported files are not listed in the README.
`google/protobuf/*.proto` need no files. Subfolders are allowed only under `data/proto/`. A set of
descriptors works too: `.binpb`, `.desc` or `.protoset`, built with
`protoc --include_imports --descriptor_set_out=…` or `buf build -o …`. At most 128 schema files,
4 MiB together; they do not count in the limits of the folder. The plan carries only the messages the
steps reach, once per schema, at most 1 MiB (`protobuf_schema_too_large` names the largest). proto2 and
proto3 are read; groups, extensions and editions are refused with the name of the field.

Values follow the JSON mapping of protobuf: a 64-bit integer is a decimal string (a number is
accepted up to 2^53), `NaN` and `Infinity` are strings, an enum is its name or number, bytes are
base64, a map is an object, `Timestamp` is `"2026-01-02T03:04:05.678Z"`, `Duration` is `"1.5s"`, a
wrapper is its bare value, `Struct`, `Value` and `ListValue` are plain JSON, `FieldMask` is
`"name,address.city"`, `Any` is an object with `"@type"` naming a message of the same schema.

**A table with fields.** For exports that are not plain comma-separated UTF-8, or need types:

```yaml
data:
  buyers: data/buyers.csv
  orders:
    path: data/orders.csv
    delimiter: ";"
    encoding: windows-1251
    columns: {id: string, price: number, active: boolean, tags: json}
  carts: {path: data/carts.jsonl, columns: {note: {optional: true}}}
```

| Field | Meaning |
|---|---|
| `external: true` | the table stays a file; see below |
| `format` | `csv`, `json` (an array of objects) or `jsonl` (an object a line); default: the extension |
| `delimiter`, `quote` | CSV: one character each, `","` and `'"'` by default |
| `encoding` | `utf-8` (default), `utf-16`, `windows-1251` |
| `header: false`, `columnNames: [id, name]` | CSV without a header line |
| `rows: {from: 1, to: 500}` | only these data rows, both ends included |
| `skipBlank: true` | skip blank lines |
| `columns: {name: type}` or `{name: {type, optional, nullable}}` | `string` (default for CSV), `integer`, `number`, `boolean` (`true`/`false`), `json`. Types are never guessed: `00017` stays a string. `nullable`: an empty CSV cell is `null`. `optional`: rows of a JSON table may lack the column |

JSON and JSON lines keep nested values: `$inputs.cart#/address/city`. A value is at most 1024 bytes, a JSON value
4096 bytes and 16 levels. An error names the file, its line and the column. Values other than strings and numbers need
the Blood engine.

`capacitylab-load check --data` prints every table as it was read: rows, types, distinct values, the first rows and how
long the rows last. Columns that look like emails and phones are masked; `--show-values` prints them too.

**Large tables.** A table inside the plan has at most 8 MiB and 100,000 rows. A larger one stays a file, and the engine
reads the rows from it:

```yaml
data:
  users: {path: data/users.csv.gz, external: true, columns: {id: integer}}
```

A `.csv` or `.jsonl`, alone or compressed (`.gz`, `.zst`), up to 1 GiB as it lies, 2 GiB unpacked, 50 million rows of at
most 64 KiB. `external` is chosen by itself for a compressed file and for one too large for the plan. The file is UTF-8 with
a header line for CSV and `"` as the quote; `quote`, `encoding`, `header`, `columnNames` and `rows` are for tables inside the
plan. `check` reads the whole file, names the line and the column of an error, and says how many rows there are. A workflow
reads the table as any other, `order: once` gives every row to one iteration on all threads and machines.

`capacitylab-load local run` and `check --live` hand the file to the engine. With `--machines` copy it to every machine
and add `--data-dir DIR` to `join`. A compiled plan has only the size, the SHA-256, the columns and the row count of the
table: `capacitylab-engine run --plan plan.json --data-dir DIR` looks there for the file under the name of the table and
refuses another content. It takes the Blood engine; the cloud does not take such tables yet.

Two flags of `capacitylab-load local run` look at a run from inside. `--live` opens a page on 127.0.0.1 with the charts
of the run while it goes and its report at the end; `--live=8090` fixes the port, `--live-keep` holds the page until Ctrl+C,
and nothing can be changed from it. `--profile-self profile.jsonl` writes a line a second per thread of the engine: where its
time goes. It is for a generator that is itself short of CPU, not for the target.

With `run LOAD --hosts hosts.txt` the CLI brings the machines itself, through the system `ssh` and its settings, keys and
`known_hosts`; it never asks for a password. A line of the file is `[user@]host`, a weight (1-100, default 1) and the secrets
file on that machine, a JSON object the engine reads there. The CLI copies the engine and the `external` tables, keeps the
coordinator on 127.0.0.1 and opens a tunnel to each machine, so no port is open to the network. Logs and summaries of the
machines go to `<summary>.parts/`; only the engine stays in `~/.cache/capacitylab/` there, and `--clean` deletes it too.
`--dry-run` prints the commands. For a machine of another type put its build next to the engine as `<engine>-aarch64` or
`<engine>-x86_64`.

**Variables.** One folder for several tenants, addresses and rates:

```yaml
variables:
  tenant: {default: demo, enum: [demo, big], description: "Whose shop"}
  rate: {type: number, default: 20}
data: {buyers: "data/{$vars.tenant}.csv"}
```

In the README and the Arazzo file `"$vars.rate"` alone keeps its type, `"t-{$vars.tenant}"` puts the text inside a string.
It works in any value except `arazzo`, `secrets` and names (keys). Up to 64 names; `type` is `string` (default),
`integer`, `number`, `boolean` or `duration`; without `default` a run must name the value. A value is at most 1024 bytes
and stays data: one that starts with `$` or has `{$` is refused. Do not put secrets here: reports show variables.

Values come from, the strongest first: `--var name=value`, `--vars <file.yaml|json|env>`,
`x-capacitylab-load.runs.<profile>.vars`, `CAPACITYLAB_VAR_<NAME>`, `default`. `run` and `compile` also take
`--data buyers=./other.csv`: another file for a table, with at least its columns and types. The digest is of the folder as
written, so runs with other values are the same scenario and a comparison names the values that differ; `--data` makes it
another scenario.

**Compile once, run many times.** `compile <LOAD/> --target <url> --out plan.json` writes the plan; `run --plan plan.json`
(or `--plan -` for stdin) sends that plan instead of a folder. Region, tags, gate, secrets and `--allow-overlap` stay flags;
the schedule, `--profile`, `--target`, `--var` and `--data` are already in the plan and are refused with `--plan`. Secret
values are never in the plan: they are looked up by name as usual. A plan with `telemetry` needs `--otel`. A plan holds the
whole tables: keep the file as you keep them.

A value is taken from the strongest layer that has it: flag, environment (only `$vars` and the connection), profile,
document, default. `compile --explain` prints each value, its source and what it replaced; `--json` gives
`data.values: [{field, value, source, overridden}]`.

Every name in `secrets` must be supplied at run time, even if no step uses it. List exactly the
names of `x-capacitylab-load.secrets`. Names starting with `CAPACITYLAB_` belong to the CLI (its key and
settings) and are refused. `run` prints the names of the secrets it sends to the target, never the values.

A thousand users with passwords are not a thousand secrets but one table of accounts. README.md names it and its
columns, `secretData: {accounts: {columns: [login, password]}}`; a workflow reads it as any table,
`{kind: row, data: accounts, order: once}`, and `$inputs.who#/login` and `$inputs.who#/password` are always of one row.
The rows come with the run: `run ... --secret-data accounts=./accounts.csv`, a CSV with a header, a JSON array of objects or
JSON lines, with exactly these columns. Keep the file out of the repository.

- At most 5 tables, 10,000 rows in each, 16 KiB in a value and 1 MiB together (64 MiB for a run on your machine). The orders, `onExhausted`, `block` and `scope` are those of
  section 4.1; `count`, `all` and `groupBy` are refused.
- Every column is a secret: it goes only into a header, a cookie, a string of a JSON body or a form value, one column in one
  place, and a report shows `[redacted:N]` instead. A column with `public: true` (a login to tell the rows apart) goes
  anywhere and is not hidden. A value shorter than 6 bytes cannot be found in an answer that repeats it: the CLI warns.
- Without the file, or with other columns, nothing runs (exit code 2). Needs the Blood engine; does not go with `--program`.

## 3. The Arazzo subset

### 3.1 Document

| Key | Rule |
|---|---|
| `arazzo` | `1.1.x` (current) or `1.0.x`; write `"1.1.0"` |
| `$self` | optional: the document's own URI; never fetched |
| `info` | `title` (required, at most 240 characters) and `version` (required string); `summary`, `description` optional |
| `sourceDescriptions` | 1-8 entries `{name, url, type}`: `name` matches `[A-Za-z0-9_-]+` and is unique; `url` is any string and is never fetched; `type` may only be `openapi` |
| `workflows` | 1-100 workflows |
| `components` | optional: only `parameters`, `inputs`, `successActions`, `failureActions`. Use a parameter as `{reference: $components.parameters.<name>}` (optionally with `value`), an input schema as `$ref: "#/components/inputs/<name>"` |
| `x-capacitylab-load` | required (section 4) |

Any other key on a known object is refused. `x-...` extension keys are ignored everywhere
except the root `x-capacitylab-load`.

**Several hosts.** Each `sourceDescriptions` name is a host. At run time every name gets an
origin with `--target <name>=<origin>`. An unnamed `--target <origin>` fills the first source;
every other source needs a named flag. An origin is `http(s)://host[:port]` without a path,
query or credentials; paths belong in `operationPath`. The cookie jar follows normal cookie
domain rules, so a cookie set by one host is not sent to another unless its `Domain` covers both.

### 3.2 Workflows and steps

| Workflow key | Rule |
|---|---|
| `workflowId` | required, `[A-Za-z0-9_-]{1,120}`; the key of `mix`, `units`, `inputs` |
| `summary` | display name, at most 80 characters (default: `workflowId`); unique across workflows |
| `inputs` | JSON Schema `{type: object, properties: {...}}`; see 3.8 |
| `parameters` | default parameters added to every step; a step parameter with the same `name` and `in` wins |
| `steps` | 1-64 steps (a structured workflow: up to 64 requests, those of called workflows included) |
| `x-capacitylab-load` | optional: settings for every step of the workflow (4.3) |

| Step key | Rule |
|---|---|
| `stepId` | required, `[A-Za-z0-9_-]{1,120}`, unique in its workflow; also names the operation (3.10) |
| `operationPath` | required, or `operationId` when README.md names an OpenAPI description (8.2); a step `workflowId` is a structured workflow (3.11) |
| `description` | operation display name, at most 80 characters (default: `stepId`); unique across operations |
| `parameters` | 3.4 |
| `requestBody` | 3.5 |
| `successCriteria` | required: must contain the status condition (3.7) |
| `outputs` | 3.6 |
| `timeout` | optional request timeout in milliseconds, 1-600,000; 60,000 without it. The cloud engine (Go) stops waiting after 60 s whatever the value is; the Blood engine waits the whole time |
| `x-capacitylab-stream` | optional `sse` or object `{format, pricing, assert, accumulate, ...}`: the response is a Server-Sent Events or NDJSON stream, such as an LLM's tokens or an agent text-chat (3.12) |
| `x-capacitylab-websocket` | optional: the step is a WebSocket session with its messages (3.13) |
| `x-capacitylab-client` | optional: client behavior of a step — `pause` and/or `retry` (3.15); step `retry` is refused on stream/WebSocket steps |
| `x-capacitylab-load` | optional: settings of this step alone (4.3) |

**operationPath.** `{$sourceDescriptions.<source>.url}#/paths/<path>/<method>`. Write the path
as one JSON Pointer token: `/` becomes `~1`, `~` becomes `~0`. Method is lower case: `get`,
`post`, `put`, `patch`, `delete`, `head`, `options`, `trace`, `query`. For any other method end the
pointer at the path, `#/paths/~1img~1{id}`, and name it on the step: `x-capacitylab-load: {method: PURGE}`
(4.3). A body goes with every method except `head` and `trace`; `check` warns about one on `get` and
`options`, which proxies often drop. `options`, `trace`, `query`, other methods and a body on `get` need
the Blood engine. The path starts
with `/`, is normalized (no `//`, `.` or `..`) and has no `?` or `#`: put the query in parameters.
`{name}` segments are placeholders. Percent-encoding in the fragment is decoded first.

| Request | operationPath |
|---|---|
| `GET /` | `{$sourceDescriptions.target.url}#/paths/~1/get` |
| `POST /api/v1/items/{id}` | `{$sourceDescriptions.target.url}#/paths/~1api~1v1~1items~1{id}/post` |

### 3.3 Values

Every parameter value, replacement value and JSON payload leaf is one of:

- a literal: string, number or boolean (`null` is refused in parameters and form fields);
- a whole reference: `$inputs.<input>`, `$inputs.<input>#/<JSON Pointer>`,
  `$steps.<stepId>.outputs.<output>` or `$steps.<stepId>.outputs.<output>#/<JSON Pointer>`;
- an interpolated string: text with `{reference}` inside, for example
  `"Bearer {$steps.login.outputs.token}"` or `"user-{$inputs.n}@example.com"` (up to 64 parts).

A step reads only outputs of earlier steps of the same workflow that declare that output.
Objects and arrays are not values (except the list of a query parameter, 3.4): declare structure in the payload and replace leaves.

### 3.4 Parameters

`{name, in, value}`. `in` is required and is one of:

| `in` | Behavior |
|---|---|
| `path` | fills placeholder `{name}`; every placeholder exactly once. A literal is a string or number forming one segment (no `/ \ ? #`, CR, LF, not `.` or `..`); the value is URL-encoded |
| `query` | adds `name=value` (URL-encoded). The value is a string, a number, a boolean or a list of up to 100 of them: `value: [new, $inputs.tag]` sends `tag=new&tag=...`. How a list is written, a value that may be missing and characters left as they are: `query` in 4.3. Lists and those settings need the Blood engine |
| `querystring` | the whole query string, for example `a=1&b=2`; cannot be combined with `query` parameters. A string without `#`, CR, LF or NUL, at most 4096 UTF-8 bytes before encoding. Characters not allowed in an RFC 3986 query (space, `"<>[]{}\|\^`, non-ASCII) and a `%` not followed by two hex digits are sent percent-encoded (`two words` → `two%20words`); `&`, `=`, `+` and existing `%XX` are sent as is. Encoding can make the sent string up to 3 times longer; a lone UTF-16 surrogate is sent as U+FFFD (`%EF%BF%BD`) |
| `header` | sets a request header (name: HTTP token, at most 80 characters) |
| `cookie` | sends one cookie on this request, overriding a jar cookie of the same name; literal values use RFC 6265 cookie characters |

The same `name` + `in` twice is refused (header names ignore case). Header rules:

- Refused: `Host`, `Connection`, `Content-Length`, `Transfer-Encoding`, `Upgrade`; `Cookie`
  (use the cookie jar or `in: cookie`); `Content-Type` on a step with a `requestBody` (use
  `requestBody.contentType`).
- A header or cookie whose name contains `authorization`, `cookie`, `api-key`/`api_key`/`apikey`,
  `token`, `secret` or `password` (any case) cannot hold a literal: use a secret input or an
  earlier step's output.
- `traceparent`, `tracestate`, `baggage` and `x-capacitylab-load-run-id` are written by the
  runner: a literal `traceparent` or `x-capacitylab-load-run-id` is refused, any other value is
  replaced. Without your own `User-Agent`, the runner sends `capacitylab-run/<run id>`.

### 3.5 Request bodies

`requestBody: {contentType, payload, replacements}`. GET and HEAD cannot have a body. The
declared body is at most 64 KiB.

| `contentType` | `payload` |
|---|---|
| `application/json` or `application/<x>+json` (parameters such as `; charset=utf-8` allowed); required for a JSON body | any JSON value; string leaves may be references or interpolations |
| exactly `application/x-www-form-urlencoded` | a list of `{name, value}` (at most 64) |
| exactly `multipart/form-data`, `multipart/related` or `multipart/mixed` (the runner adds the boundary) | a list of `{name, value}` and `{name, file: <binary data name>}`; at most 64 parts, 5 files, 20 MiB of files. File parts need the Blood engine (`http.multipart-files`): the cloud engine does not send them yet, and `check` refuses |
| any other type (`text/plain`, `application/xml`, ...) | a string |
| any other type (`image/png`, `application/x-protobuf`, ...) | `{file: <binary data name>}`: the bytes of the file are the body, up to 20 MiB; a replacement of `/file` picks it by a column, and `check` looks at every row. Or a function whose result is bytes, `$fn.base64_decode(...)`. `$request.body` does not see such a body. Needs the Blood engine (`http.body-binary`) |

`replacements` (at most 50) set one existing value each: `{target, value}`. `target` is a JSON
Pointer into the payload that must already exist (`/items/0/id`). For forms the only targets are
`/<index>/value` and `/<index>/file`, for a file body `/file`. `targetSelectorType: jsonpath` is accepted when the path
resolves to one static location. Writing a reference directly as a payload leaf is equivalent
to a replacement. Values keep their type: a CSV cell is a string, a JSON-data number stays a number.

**Repeats and conditions.** A JSON or text payload may hold two kinds of nodes (the Blood engine, `http.body-template`):

```yaml
payload:
  items:
    $repeat: {count: {min: 1, max: 20}, from: $steps.catalog.outputs.items}
    value: {sku: "$item#/sku", line: $loop.index}
  coupon: {$if: $inputs.coupon, value: {code: $inputs.coupon}}
```

- `$repeat: {count: <number or {min, max}>, from: <list>}` repeats `value` and goes round the list; `from` may be left out.
  `$repeat: {of: <list>}` repeats once per element. `$item` is the element, `$loop.index` its number from 0, both of the
  nearest `$repeat`. At most 1000 repeats, 3 levels. With `join: ", "` the result is a string.
- `$if` removes the key or the list element, not writes `null`, when the value is missing, `null`, `false`, `0`, `""` or an
  empty list.
- A text body is a node or a list of strings and nodes, written one after another. Forms and WebSocket messages take no nodes.
- An object with other keys stays data: `{$set: ...}` goes to the target as it is.
- A body over 64 KiB fails the step with `body_too_large`; `from` or `of` that is no list, or an empty `from`, with
  `body_template` (`expression_failures` of the summary).

On the Blood engine a replacement of a JSON body also takes a list or an object, puts a value in and takes one away:

```yaml
replacements:
  - {target: /items, value: [{sku: "$inputs.item#/sku", qty: 1}]}   # expressions inside work as usual
  - {target: /tags/-, value: loadtest, mode: add}                    # to the end; `/tags/0` before the first; a new key
  - {target: /coupon, value: $inputs.coupon, mode: remove, when: empty}   # only when the value is null
```

They run in order, and list numbers count what earlier ones did. `mode: remove` of a value that is not there does
nothing; `mode: replace` (the default) needs an existing one. A secret stays a whole string of the body.

Text that would read as an expression is escaped: `{$$name}` sends `{$name}`, and `$$` at the start of a string sends
`$` (`$$5` is `$5`). Values from data, answers and outputs are never read as expressions, so they need no escaping.

### 3.6 Outputs and chaining

`outputs: {<name>: <expression>}` with names `[A-Za-z0-9_-]{1,64}` and at most 10 per step:

| Expression | Value |
|---|---|
| `$response.body#/<JSON Pointer>` / `$response.body` | a value from / the whole JSON response body |
| `$response.header.<Name>` | a response header (name ignores case) |
| `$response.body.sha256`, `.sha1`, `.md5` | the hash of the decoded body in hex; the body is not kept (the Blood engine) |
| `$response.bodyText`, `$response.bodyLength` | the body as text / its size in bytes after decoding; the length keeps no body, so any size is counted (the Blood engine) |
| `$response.cookie.<name>` | a cookie this response sets (the Blood engine) |
| `$cookies.<name>` | the cookie the iteration would now send to the step's address, after this response's `Set-Cookie`; `{context: "$cookies.<name>", operation: <operation>}` asks for the path of another operation (the Blood engine) |
| `$response.headers` | all headers as `Name: value` lines in wire order (the Blood engine) |
| `$response.url`, `$response.redirects` | the address of the last answer after `http.redirects`, with its `#fragment`, and the number of redirects taken (the Blood engine); without redirects the same as `$url`, and 0 |
| `$response.tls.version`, `$response.tls.cipher`, `$response.remoteAddress` | the connection the answer came by: `1.2` or `1.3`, the cipher suite by its IANA name, and the server's IP address (the Blood engine); over plain HTTP the first two have no value |
| `$statusCode`, `$url`, `$method` | status code, request URL, method |
| `$request.path.<p>`, `$request.query.<q>`, `$request.header.<h>`, `$request.body#/<ptr>` | what this step sent (credential headers excluded; request body not readable in a workflow that uses secrets) |

A value from an HTML page (a CSRF token in a login form, a `<meta>` tag) comes from an Arazzo
XPath selector: `{context: "$response.body", selector: "<xpath>", type: xpath}` (or
`type: {type: xpath, version: xpath-31}`). Every engine evaluates one form of XPath, enough for a
token: `//<tag>[@<attr>='<value>']/@<attr>`, with 1-4 `[@attr='value']` predicates (single or
double quotes), names `[A-Za-z][A-Za-z0-9_-]`, no spaces outside the quotes, at most 512
characters. The value is that attribute of the first element in the page with this tag (any case)
whose predicate attributes equal the strings (entities such as `&amp;` decoded). Comments and the
text of `script`, `style`, `textarea`, `title`, `noscript` and `iframe` are not searched. The page is read as raw text
up to the step's `maxResponseBytes`, 1 MiB when it sets none; a longer page fails the step. An
XPath selector keeps the workflow a plain request list.

```yaml
outputs:
  csrf: {context: "$response.body", selector: "//input[@name='csrfmiddlewaretoken']/@value", type: xpath}
```

Regex selector (the Blood engine): `{context: "$response.body", selector: '<RE2>', type: regex}` takes text from any
body. `selector` is an RE2 pattern of at most 1024 characters, without lookahead and back-references; `group` is a
number 0-99 or a name of `(?P<name>…)`, `flags` a set of `i`, `s`, `m`. Without `group` the value is the first group,
or the whole match when the pattern has none. The value is the first match and always a string. The page limit is
that of an XPath selector.

One pattern can give several values. In place of `group` write `groups: object` - an object with every group by its
name and its number (`{a: "1", "1": "1", "2": null}`, `null` for a group that took no part) - or a `template` such as
`"$1-$name"`, where `$0` is the whole match, `${name}` sets a name apart from the text after it and `$$` is a dollar
sign. A template with a group that took no part finds nothing. `check` refuses a number or a name the pattern does not
have.

JMESPath selector (the Blood engine): `{context: "$response.body", type: jmespath, selector: "max_by(items, &price).id"}`
reads JSON with the grammar and the 26 functions of the JMESPath specification (`length`, `sort_by`, `max_by`, `join`,
`contains`, `to_number` and others), without extensions. The value is one: a list is taken whole, and `match` is refused
in favour of the expression itself (`items[-1]`). `null` means no value was found. An expression has at most 1024
characters, 64 levels of nesting and 100,000 steps on one answer. `check` refuses an unknown function or a wrong number
of arguments with the number of the character; a function that gets a wrong type (`length` of a number) fails the step,
and the report names the function.

Any other XPath, and any XPath with `namespaces`, `take` or `parse`, is read over the tree of the page or of an XML
answer (the Blood engine):

```yaml
outputs:
  order:
    context: "$response.body"
    type: xpath
    selector: "//s:Body/o:Order[@state='new'][1]/o:Id/text()"
    namespaces: {s: "http://schemas.xmlsoap.org/soap/envelope/", o: "urn:orders"}
  total: {context: "$response.body", type: xpath, selector: "count(//tr[td])"}
  row: {context: "$response.body", type: xpath, selector: "//tr[last()]", take: xml}
```

- XPath 1.0 with the axes `child`, `descendant-or-self` (`//`), `parent` (`..`), `self`, `attribute` (`@`) and
  `following-sibling`; names, `*`, `prefix:name`, `text()`, `node()`; filters `[n]` and `[expression]`; `=`, `!=`,
  `<`, `<=`, `>`, `>=`, `and`, `or`, `|`; `last`, `position`, `count`, `not`, `contains`, `starts-with`,
  `normalize-space`, `string-length`, `concat`, `name`, `local-name`. No arithmetic, variables, other functions or
  filters after parentheses; at most 1024 characters. `check` refuses the rest with the number of the character.
- `take` is `text` (when omitted: of an element its text with spaces squeezed; of an attribute or a `text()` its value
  as it is), `xml` (the element with its tags) or `attribute:<name>`. An expression with a number, a string or a
  boolean gives that value.
- `parse: html | xml`; when omitted, a Content-Type ending in `/xml` or `+xml` and any selector with `namespaces` read
  XML, the rest HTML. HTML names are compared in any case and have no namespaces. XML is strict: names keep their
  case, an unprefixed name has no namespace, a document that is not well-formed fails with `xml_broken`, one with a
  `<!DOCTYPE` fails with `xml_doctype` and nothing it names is read or expanded. XML is read as UTF-8. Comments and
  processing instructions are not nodes.
- The limits are those of a CSS selector below.

CSS selector (the Blood engine): `{context: "$response.body", selector: 'input[name=csrf]', type: css, take: value}`.
`take` is `text` (when omitted: the text with everything inside, spaces squeezed), `html` (the markup inside),
`value` (of a field: the attribute of an `input`, the text of a `textarea`, the chosen option of a `select`) or
`attribute:<name>`. An element without the attribute is passed over; an empty attribute is an empty string.

- A selector has at most 1024 characters: tags, `*`, `#id`, `.class`, `[a]`, `[a=v]`, `~=`, `|=`, `^=`, `$=`, `*=`
  with the flag `i`; a space, `>`, `+`, `~` and lists with commas; `:first-child`, `:last-child`, `:only-child`,
  `:nth-child(an+b)`, `:nth-of-type(an+b)`, `:nth-last-of-type(an+b)`, `:first-of-type`, `:last-of-type`, `:empty`,
  `:checked`, `:disabled`; `:not( )`, `:is( )` and `:has( )` with a whole selector or a list of them, up to 4 inside
  one another; `:has( )` may begin with `>`, `+` or `~`: `tr:has(> td + td a)`. Anything else is refused by `check` with
  the number of the character.
- The page is read as browsers read it, missing end tags and `tbody` included, with one difference: formatting tags
  closed out of order (`<b><p></b>`) stay where they are written. Scripts are not run. The limits are those of an XPath
  selector, and 200,000 nodes; a larger page fails with `extract_limit`.

```yaml
outputs:
  title: {context: "$response.body", type: css, selector: "article h1"}
  csrf: {context: "$response.body", type: css, selector: "form#login input[name=csrf]", take: value}
  products: {context: "$response.body", type: css, selector: "a.product", take: "attribute:href", match: all}
```

A form of the page (the Blood engine): `login: {context: "$response.body", type: form, selector: "form#login"}` gives its
fields as `{name: value or list}`; `$steps.page.outputs.login.action`, `.method` and `.enctype` are its address, method and
encoding. `submit: "button[name=go]"` is the pressed button, whose name, value and `formaction` count; `choose: first |
random` picks an option of a select or a radio group where none is marked. No such form means no value. To send a form or
follow a link use `form` and `follow` of the step block (4.3): they need no outputs.

`context` of a selector is `$response.body`, another response expression, `$inputs.<name>` or
`$steps.<stepId>.outputs.<name>`; an XPath, regex or CSS selector needs text there and fails with `extract_context` on
anything else. On the Blood engine `$response.body` of a response that is not JSON is its text.

`match` (the Blood engine) says which of the found values the output takes: `first`, `last`, a number from 0, `random`,
`all` (a list), `count`, or `{sample: 1-100, min: 0}` - different values in page order. Without it a regex and an XPath
selector take the first and a JSONPath query the whole list. With `match`, `$response.header.<Name>` stands for every
header of that name. `count` of nothing is 0 and `all` is an empty list; a missing number, `random` or `last` of nothing
and fewer than `min` values count as no value. `random` and `sample` repeat with the same run id. At most 10,000 values
are kept: `count` counts on, `all` fails the step.

```yaml
outputs:
  product: {context: "$response.body", type: jsonpath, selector: "$.items[*].id", match: random}
  code: {context: "$response.header.Location", type: regex, selector: "[?&]code=([^&]+)"}
  cookies: {context: "$response.header.Set-Cookie", match: all}
```

`transform` (the Blood engine) is a list of at most 10 steps applied left to right to the found value:

| Step | What it does |
|---|---|
| `trim`, `lower`, `upper` | text without spaces at the ends, in lower or upper case |
| `number`, `integer`, `boolean`, `string`, `parse_json` | conversions of `$fn`; a number is written as in JSON |
| `url_encode`, `url_decode`, `base64_encode`, `base64_decode`, `html_unescape` | the codecs of `$fn`; decoded base64 must be UTF-8 |
| `{slice: [from, to]}` | characters or list items; a negative number counts from the end, `to` may be left out |
| `{replace: ['<RE2>', '<text>']}` | every match; `$1` and `${name}` are groups, `$$` a dollar sign |
| `{join: ', '}`, `first_nonempty` | a list as text / its first item that is not `null` or `""` |
| `{url: absolute}`, `path`, `query`, `hash`, `{url: {param: x}}` | a link resolved against `<base href>` of an HTML page or the request address (RFC 3986); `absolute` has no fragment |

```yaml
outputs:
  price: {context: "$response.body#/price", transform: [trim, {replace: [' ', '']}, {replace: [',', '.']}, number]}
  next: {context: "$response.header.Location", transform: [{url: path}]}
  csrf: {context: "$cookies.XSRF-TOKEN", transform: [url_decode]}
```

Other steps than `join`, `slice` and `first_nonempty` change every item of a list. A step that cannot take the value
fails the request with `extract_transform`, even with a `default`. `absolute` and `path` of a link to a host that
is no target of the scenario, a link without the asked part and an empty `first_nonempty` count as no value, so
`default` applies. `query`, `hash` and `{param: x}` are read from any link: a sign-in code comes back on the address of
the application.

`default` and `required: false` (the Blood engine) make an output optional. Without a selector write a plain
reference as an object:

```yaml
outputs:
  order: {context: "$response.body", type: regex, selector: 'order-(?P<id>\d+)', group: id}
  promo: {context: "$response.body#/promo/code", default: ""}
  banner: {context: "$response.body#/banner/id", required: false}
```

`default` is any JSON value of at most 4,096 bytes and replaces a value the response does not have; `null` in the
response is a value. With `required: false` the output stays absent, and a step that reads it fails before its request
is sent. A body that is not JSON under a JSON pointer still fails the step. The summary counts both cases per output in
`output_misses`. Outputs of a workflow call and of a workflow take neither field.

Use it later as `$steps.<stepId>.outputs.<name>`, optionally with `#/<pointer>`. If the value
is missing (wrong pointer, non-JSON body, no matching element or an empty attribute), the step fails. Each output is at most 4,096 bytes and
an iteration keeps at most 65,536 bytes of outputs. A step with a larger output fails; the report and
the CLI name the output, its size and the limit: select fewer fields, or on the Blood engine raise the limits of the
workflow, of a plain step list too: `execution: {limits: {<workflow>: {maxOutputBytes: 262144, maxOutputsBytes: 1048576}}}`
(up to 1 MiB and 4 MiB). Every iteration in flight may hold that much memory. With limits of its own the summary gives
the largest output of each operation as `outputs_max_bytes`.

#### Functions: `$fn`

The Blood engine computes a value where a reference is allowed: parameters, the body and its replacements, outputs,
call arguments and conditions. A whole string `$fn.name(...)` keeps the type of the result; an insertion
`{$fn.name(...)}` puts a string, a number or a boolean into text. `$fn` does not work in names, `operationPath`, `mix`,
stop conditions and input generators.

```yaml
payload:
  total: "$fn.round($steps.cart.outputs.price * $inputs.row#/count, 2)"
  note: "Order {$fn.default($steps.cart.outputs.code, 'no code')} by {$inputs.user#/login}"
  event: "$fn.json($steps.cart.outputs.items)"
```

Arguments are numbers, single-quoted strings (`'it''s'`), `true`, `false`, `null`, references, other calls and
`+ - * / %`, `== != < <= > >=`, `&& || !` with spaces around them. Bare arithmetic is `$fn.calc(...)`: outside a call the
signs are text. Nothing converts by itself: `'42' + 1` is a type error, `$fn.number('42') + 1` is 43.

| Function | Result |
|---|---|
| `calc(x)`, `round(x[, n])`, `floor`, `ceil`, `abs`, `min`, `max` | a number; a half rounds away from zero; `min` and `max` take 1-16 numbers or one list |
| `fixed(x, n)` | text with `n` digits after the point |
| `if(condition, a, b)` | one of the two; the other is not computed |
| `exists(x)`, `default(x, y)`, `coalesce(a, b, ...)` | the only functions that take a missing value; `null` exists, and `coalesce` skips it |
| `at(x, '/pointer')`, `at(list, n)` | a part of a list or an object; a negative `n` counts from the end |
| `number`, `integer`, `boolean`, `string` | a scalar converted; an integer beyond 2^53 is a `range` error |
| `base64`, `base64url`, `base64url_padded`, `hex` | bytes or a string as text |
| `base64_decode`, `base64url_decode`, `hex_decode` | bytes: wrap them in `utf8(...)` or an encoder |
| `urlencode`, `urldecode`, `html_escape`, `html_unescape`, `xml_escape` | text; a space is `%20` |
| `json(x)`, `parse_json(s)` | JSON text and back |
| `sha256`, `sha1`, `sha512`, `md5` | the hash of a string (as UTF-8) or bytes, as bytes: `$fn.hex($fn.sha256('abc'))` |
| `hmac('sha256', key, x)` | HMAC as bytes; also `'sha1'`, `'sha512'`, `'md5'`. The key may be a secret input, and the result may then go into a path or a query too; an encoded result is hidden in the journal and the examples |
| `upper`, `lower`, `capitalize`, `trim` | text; letters by Unicode, no language rules |
| `len(s)`, `substr(s, from[, count])`, `pad(s, width, '0', 'left')` | positions and lengths are Unicode characters; a negative `from` counts from the end |
| `contains(s, x)`, `starts_with`, `ends_with` | a boolean |
| `concat(a, b, ...)`, `split(s, ',')`, `join(list, ',')`, `replace(s, 'from', 'to')` | text and lists |
| `match(s, 'regex'[, group])`, `replace_regex(s, 'regex', '$1')` | RE2 patterns written as text in quotes; `match` gives the first group, or the whole match when there is no group |
| `char(code)`, `unescape(s)` | a character by its code; `\n`, `\"`, `\u0416` as in JSON |
| `size`, `first`, `last`, `slice(list, from[, to])`, `sort`, `sum`, `shuffle` | a list of at most 1,000 items; `size` also takes an object, `sort` takes only numbers or only strings |
| `uuid()` | a random UUID v4, new in every request, retry and pass of a loop; `{kind: uuid}` (4.1) is one for the iteration |
| `keys(object)`, `map(list, '/pointer')` | a list; an item without the field gives `null` |
| `now([format[, zone]])`, `epoch([t])`, `epoch_ms([t])` | the time when the request is sent, on every retry anew; `now()` is Unix milliseconds |
| `format_time(t[, format[, zone]])`, `parse_time(s[, format[, zone]])` | `rfc3339` (default), `date`, `http`, `unix`, `unix_ms`, or a template of `YYYY MM DD HH mm ss SSS`; a zone is `UTC` or `+03:00`, named zones are not available |
| `add_time(t, '-90m')` | a shift in `ms`, `s`, `m`, `h`, `d`, `w`, `mo`, `y`; a month later than 31 January is the last day of February |

What is out of bounds (`at`, `first`, `last`, `substr`, a pattern that is not found) is missing: `default` and `coalesce`
take it, anything else fails with the kind `absent`. Tomorrow in Moscow:
`$fn.format_time($fn.add_time($fn.now(), '1d'), 'date', '+03:00')`.

A call has at most 8,192 characters, 8 nested calls, 64 parts and 16 arguments; a result is at most 65,536 bytes, the input of a hash 1 MiB. When a
value cannot be computed the step fails: before the request nothing is sent, after it the request fails with the reason
`expression_failed`. The summary lists the step, the place, the function and the kind (`absent`, `type`, `range`,
`decode`, `too_large`) in `expression_failures`, never the values. A call with a secret input is as secret as the input
and goes only where that input may go.

### 3.7 successCriteria

Each step needs a status condition written as `$statusCode == 200` or
`$statusCode == 200 || $statusCode == 201` (single spaces, three-digit codes). Those statuses
are the step's expected statuses: any other status fails the step, unless it is a declared
business refusal (4.2). Further criteria are `<selector> <operator> <literal>`, again with
single spaces:

- selector: `$statusCode`, `$response.body#/<pointer>`, `$response.header.<Name>` (or a request selector from 3.6);
- operator: `==`, `!=`, `<`, `<=`, `>`, `>=` (the last four need a number);
- literal: number, `true`, `false`, `null`, or a single-quoted string (`'it''s'`). Double quotes are refused.

`!= null` means "present", `== null` "absent". String equality ignores case; numeric strings
compare as numbers. Conditions with `&&`, `||` (outside the status condition), `!`,
parentheses, `$inputs`/`$steps` references, `type: jsonpath` or `type: jmespath` make the workflow structured
(3.11); a criterion of `type: regex` is refused.

### 3.8 Workflow inputs

Declare each input under the workflow's `inputs.properties` and give it a generator under
`x-capacitylab-load.inputs.<workflowId>.<input>` (4.1). Both directions are checked. Property
schemas may use only `type` and annotations (`title`, `description`, `format`, `default`, `examples`,
`contentEncoding`, `contentMediaType`, `$comment`, `readOnly`, `writeOnly`, `deprecated`, `x-*`); any other keyword of 3.11 (`required`, `enum`, `minLength`, nested schemas, `$ref`) makes the workflow structured,
and its values are then validated at run time. An input is produced once per iteration:
`$inputs.product#/product_id` and `$inputs.product#/category` read the same row.

### 3.9 Run-time behavior

- Rates count workflow iterations. One iteration runs the steps in order, once each, and stops
  at the first failure (unexpected status, failed criterion or response check, missing output
  or input value) or declared business refusal. The remaining steps are skipped.
- Cookies: `Set-Cookie` is stored in the iteration's cookie jar and sent on its later requests.
  Every iteration starts with an empty jar.
- Redirects are not followed unless the scenario sets `redirects` (4.3). Without it a login that answers 302
  needs `$statusCode == 302`; request the next page as its own step.
- Every request carries `x-capacitylab-load-run-id`, W3C `traceparent` and `baggage`.

### 3.10 One stepId = one operation

Steps are grouped into operations by `stepId` across all workflows. Steps that share an
operation must send the same request shape: same source, method and path, same `description`,
same status condition, same `checks`/`businessRefusals`/`limits`, and a body of the same
structure (only scalar leaf values may differ). Query/header values may differ. So a `login` step
repeated in several workflows is fine, while `stepId: list` for `GET /products` in one workflow
and `GET /orders` in another is refused. Rename one step, or map it with
`x-capacitylab-load.stepOperations: {<workflowId>: {<stepId>: <operationId>}}`. A workflow
cannot use one operation twice.

### 3.11 Structured workflows (advanced)

Prefer plain request lists. These features switch a workflow to the structured interpreter
(`check` marks it `[workflow]`): step `onSuccess`, `onFailure`, `dependsOn`, `workflowId` (a call;
parameters without `in` are its arguments); workflow `outputs`, `successActions`,
`failureActions`; compound, `type: jsonpath` or `type: jmespath` criteria (with `context`); JSON selector objects
`{context, selector, type}` other than `type: xpath`; constrained input schemas; its own entry in
`x-capacitylab-load.execution`.

The choice is made for each workflow: the others of the document stay ordinary lists. A workflow that a structured
one calls or goes to is structured too, and so is every workflow no `mix`, `setup`, `teardown` or `background` names
(a library). In reports a step of a structured workflow is named `<workflow>_<step>_<hash>`.

- Regular expressions: JSONPath `match()`/`search()` take I-Regexp (RFC 9485): literals, `.`,
  classes `[...]`, `\p{L}`-style categories, `* + ? {n,m}`, `|` and groups; no `\d`, `\w`, `\s`,
  lookahead or lookbehind, back-references or lazy quantifiers (write `[0-9]` for `\d`); `match()`
  spans the whole string, `search()` any part.
- A JMESPath criterion `{context: "$response.body", type: jmespath, condition: "items[?price > `10`]"}` (the Blood
  engine) holds when its value is true: `null`, `false`, an empty string, list or object do not, `0` does. A function
  that gets a wrong type makes it false. There are no `{$...}` insertions in the condition.
- Input schemas: the generator checks `type`, `const`, `enum`, `properties`, `required`, `additionalProperties`,
  `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `exclusiveMinimum`,
  `exclusiveMaximum`, `multipleOf` and `$ref` to `#/$defs/<name>` at the root of the same schema. `check` refuses
  any other keyword at its place (`anyOf`, `not`, `uniqueItems`, `patternProperties`, `definitions`); `format` is an
  annotation. An input schema `pattern` takes RE2 that JavaScript with the `u` flag reads too: no lookaround,
  back-references, `\cX`, `\u` (write `\x{hex}`), binary properties such as `\p{Alphabetic}`, POSIX classes such as
  `[[:alpha:]]`, `\-` outside a class or a leading `(?i)` (write `(?i:abc)`).
  `check` refuses other syntax at its place.

- Actions `{name, type: end | goto | retry, stepId? | workflowId?, criteria?}`; `retry` has
  `retryAfter` (0-3600 s, default 0) and `retryLimit` (0-1000, default 1) and is not allowed on
  success. The first action whose criteria hold runs; a failed step without one fails the run.
  A declared business refusal (section 4.2) is not a failure here: it ends the iteration as `refused`
  at once, without running `onFailure` or `failureActions` (also of a calling workflow). To retry
  such a status, leave it out of `businessRefusals` and let `successCriteria` fail it.
- Only `mix`, setup, teardown and background workflows are scheduled; the others are callable libraries without
  weight or unit.
- Not available in a structured workflow: `rooms` (3.13). The requests of stream `commands` (3.12) count towards `maxRequests`.
- Budgets `execution.limits.<rootWorkflowId>` (defaults): `maxRequests` 10,000, `maxTransitions`
  10,000, `maxDepth` 16, `maxConcurrency` 8, `maxDurationSeconds` 300, `maxValueBytes` 65,536,
  `maxDataBytes` 1,048,576; per step `execution.steps.<wf>.<step>`: `maxVisits` (default 100),
  `beforeSeconds`, `afterSeconds`, `repetition`. `maxVisits` guards against an endless loop: a step that `goto`
  or `retry` brings back runs at most that many times in an iteration, then the iteration fails
  (`workflow_visits_exhausted`). Inside a block with `repeat` the count is multiplied by its passes. Two steps
  that go back to each other forever make 200 requests by default; `check --live` names the step and
  the field that allows more. A WebSocket or voice session is not cut at `maxDurationSeconds`, but the iteration fails right after it: `check` refuses a step whose `hold`
  is that long, and a route with several sessions needs a limit above their sum (up to 3600).

### 3.12 Streaming steps (LLM, SSE, NDJSON)

A step whose response is a Server-Sent Events or newline-delimited JSON stream, such as a chat
completion with `stream: true`, an event feed or a two-channel MCP/CQRS session, is marked
`x-capacitylab-stream: sse` (or an object `{...}`). The generator reads the stream as it arrives
and measures, besides the response time (until the stream ends):

- **time to first event**: when the first event with generated output came. In `format: sse`
  (OpenAI Chat Completions and compatible servers vLLM, SGLang, TGI, Ollama `/v1`, LiteLLM;
  Anthropic Messages; Google Gemini; OpenAI Responses; Vercel AI SDK), events without output do not
  count (role-only chunks, `message_start`, `ping`, usage chunks); in any other SSE stream the
  first non-empty event counts. In `format: ndjson` (such as Ollama's native `/api/chat` and
  `/api/generate`), each non-empty line is a JSON object (`message.content`, `message.thinking`,
  `message.tool_calls`, `response` count as output; empty `done: true` chunks count as metadata;
  non-JSON or non-object lines break the stream);
- **events**: the events with output;
- **output tokens**: what the stream reports: `usage.completion_tokens` (with OpenAI-compatible
  servers send `stream_options: {include_usage: true}`), Anthropic `usage.output_tokens`, Gemini
  `usageMetadata.candidatesTokenCount`, Ollama `eval_count`.
- **inter-event gaps (ITL)**: time between consecutive *output delta events* (visible text,
  reasoning or tool-call deltas that actually add output to the normalized result; role-only,
  usage, metadata, `[DONE]`, keep-alive and custom events with no `accumulate` match are not
  output deltas). The summary carries `itl_ms.med/p95/p99` and `itl_gaps`; reconnects reset the
  gap segment and steps with `commands` measure neither ITL nor TPOT;
- **time per output token (TPOT)**: for streams that ended `done`/`held`, had no reconnect and
  reported `usage.output_tokens >= 2` with at least two output delta events,
  `(last_output_time − first_output_time) / (output_tokens − 1)`, in `tpot_ms.med/p95/p99` and
  `tpot_hist` (run/stage/step). Streams with at least two output delta events but no usable TPOT
  (missing usage, fewer than two tokens, timeout/broken/error or reconnect) count in `no_tpot`;
  streams with fewer than two output delta events and steps with `commands` are outside this count;
- **finish reasons**: `stream.finish` counts the normalized provider `finish` (`stop`, `length`,
  `tool_calls`, …): missing/empty is not counted, invalid values become `other`, and at most 16
  keys are kept deterministically (`other` + top 15 by count, ties lexicographic) after merges;
- **output tokens** and estimated cost: with an optional `pricing: {input_per_mtok,
  output_per_mtok}` (USD per 1M tokens, finite numbers 0…100000, at least one) on the object form
  of the step, a completed stream with the declared usage is costed in micro-USD as
  `roundHalfUp(input_tokens * input_per_mtok + output_tokens * output_per_mtok)`; missing usage
  increments `no_cost` instead of assuming zero. `cache_read_per_mtok`, `cache_write_per_mtok` and
  `reasoning_per_mtok` price those tokens apart (Blood engine; [llm-inference.md](/docs/llm-inference.md)). The report shows the estimate; this is not a
  provider bill.

```yaml
      - stepId: complete
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat~1completions/post"
        x-capacitylab-stream: sse
        timeout: 120000
        requestBody:
          contentType: application/json
          payload:
            model: "my-model"
            stream: true
            stream_options: {include_usage: true}
            max_tokens: 256
            messages:
              - {role: user, content: "Explain load testing in three sentences."}
        successCriteria:
          - condition: "$statusCode == 200"
```

```yaml
      - stepId: priced_chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1v1~1chat~1completions/post"
        x-capacitylab-stream:
          format: sse
          pricing: {input_per_mtok: 0.15, output_per_mtok: 0.6}
        successCriteria:
          - condition: "$statusCode == 200"
```

**Event matching (`StreamMatch`), `capture`, `error`, `expect` and `tally`.** A `StreamMatch` is
always an object — either one condition (`{event: name}` on SSE only, `{contains: text}`,
`{exactly: text}`, `{pointer: /ptr, equals: v | in: [...] | present: true|false}`,
`{session: name, equals: v | in: [...]}`) or `{all: [...]}` (1–16 conditions that must all hold).
On each event the engine runs `classify → capture → tally → expect → error` over a single JSON
parse:

```yaml
      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1chat/post"
        x-capacitylab-stream:
          format: ndjson
          capture:
            - when: {pointer: /conversation_id, present: true}
              on: first                                    # first or last (default last)
              set: {conv_id: /conversation_id}             # JSON Pointer or "$data"
          tally:
            tool_calls: {pointer: /message/tool_calls, present: true}
          expect:
            - {pointer: /done, equals: true}
          error:
            - {pointer: /error, present: true}
        requestBody:
          contentType: application/json
          payload:
            model: "llama3"
            stream: true
            messages: [{role: user, content: "Hello"}]
        successCriteria:
          - condition: "$statusCode == 200"
        outputs:
          conversation_id: "$session.conv_id"              # read by later steps as $steps.chat.outputs.conversation_id
```

- `outputs` on a streaming step may expose `$session.<name>` (declared in `capture[].set`),
  `$response.header.<name>`, `$statusCode`, `$url`, `$method` and non-secret `$request.*`.
  `$response.body`, JSONPath/XPath selectors, `$session.*` in `successCriteria`, `checks` and
  `businessRefusals` are refused. Captured values are capped at 32 variables per step and 4 096
  serialized JSON bytes per value; a missing declared output fails the step as `check`.
- An expected status with no output event fails the step as `check` unless the step has `hold`,
  top-level `expect` (all satisfied) or `commands` (all completed). Built-in or custom `error`
  events fail the step as `stream_error`; exceeding the 300 s default (or step `timeout`) fails as
  `timeout`.

**Normalized final result, `assert` and `$stream.*` outputs.** After the stream ends the engine
assembles a final object from its events: `text` (visible text deltas, excluding reasoning and
tool calls), `reasoning` (thinking/reasoning deltas), `tool_calls` (ordered
`{id?, name, arguments}`, fragments concatenated and parsed as JSON when valid), `usage`
(`input_tokens`/`output_tokens` when reported) and `finish`. OpenAI Chat Completions and
Responses, Anthropic Messages, Gemini, Ollama NDJSON and the Vercel AI SDK are recognized; any
other stream appends each event's text/data to `text`. `accumulate` overrides automatic
extraction for `text` and/or `reasoning`: each takes 1–16 rules `{when?: StreamMatch, pointer:
JSON Pointer}` that append the string at `pointer` on matching events (custom agent SSE such as
Dograh `type: message` → `/message/text`). The normalized object is capped at 64 KiB; over it
fails as `stream_output_limit`.

`assert` is a list of 1–16 final conditions evaluated once on the normalized object:
`{pointer, equals | in | present}` or `{pointer, contains}` (substring of a string field).
A failed assertion fails the step as `check` without changing first-event/token metrics.
`outputs` may also read `$stream.text`, `$stream.reasoning`, `$stream.tool_calls`,
`$stream.usage.input_tokens`, `$stream.usage.output_tokens`, `$stream.usage.cache_read_tokens`,
`$stream.usage.cache_write_tokens`, `$stream.usage.reasoning_tokens` (absent when the provider does not
report them), `$stream.finish` and any
`#/<JSON Pointer>` suffix. A resolved `$stream.*` output over 4 096 bytes, or the iteration's
outputs over 65 536 bytes, fails as `stream_output_limit` without truncation (`assert` still
sees the full result up to 64 KiB).

```yaml
      - stepId: agent_turn
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1chat/post"
        x-capacitylab-stream:
          format: sse
          accumulate:
            text:
              - when: {pointer: /type, equals: message}
                pointer: /message/text
          assert:
            - {pointer: /text, contains: "How can I help"}
        requestBody:
          contentType: application/json
          payload: {text: "hello"}
        successCriteria:
          - condition: "$statusCode == 200"
        outputs:
          answer: "$stream.text"
          tools: "$stream.tool_calls"
        onSuccess:
          - name: call_tool
            type: goto
            stepId: call_tool
            criteria:
              - {condition: "$steps.agent_turn.outputs.tools#/0/name != null"}
```

Streaming steps may be used in structured workflows (3.11), including agent loops
`chat → call_tool → chat`; `$stream.*` outputs are readable as
`$steps.<stepId>.outputs.<name>` in later criteria and payloads, and so may steps with two-channel
`commands`: each entry opens its own stream. The compiler bounds a structured iteration's worst case from
step `timeout` (300 s default for streaming), `maxVisits`, repetition `maxItems`,
`maxTransitions`, `execution.limits` and pauses; that bound drives drain, sessions, machine size,
price and admission.

**Feeds (`hold`), `reconnect` and `transport`.** A feed kept open by the server uses
`hold: 60s` (1ms–600s) on a GET without a body; lasting the hold succeeds, events or not.

```yaml
      - stepId: events
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
        x-capacitylab-stream:
          hold: 60s
          transport: h2-multiplex                          # auto (default) | http1 | h2-multiplex
          reconnect:                                       # GET + format: sse only
            maxAttempts: 5                                 # 1–20
            delay: 500ms                                   # 1ms–60s, default 1s
            respectRetry: true                             # honour SSE retry: clamped to 100ms–60s
            on: [broken, eof]                              # eof requires hold, commands or a session
        successCriteria:
          - condition: "$statusCode == 200"
```

- `reconnect` sends `Last-Event-ID` from the last dispatched SSE `id:` line (up to 1 024 bytes;
  empty `id:` clears it) and respects SSE `retry:` when `respectRetry: true`. Primary failures and
  framing/size errors (> 1 MiB) are not retried.
- `transport: h2-multiplex` shares one HTTP/2 transport across concurrent streams of the workflow
  (refused with `per-iteration` and `per-request` connections); `http1` forces HTTP/1.1 via ALPN. The report flags
  proxy buffering, clustered idle-timeout cuts below `hold`, and `h2-multiplex` falling back to
  HTTP/1.1.

**Two-channel SSE (`commands`).** For protocols that open an SSE stream and send correlated HTTP
commands back (such as legacy MCP over SSE or CQRS command streams), declare `commands` (1–64
ordered `expect`, `send` or `hold` entries; sum of timeouts/holds ≤ 600 s; incompatible with
top-level `hold`):

```yaml
      - stepId: mcp
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1sse/get"
        x-capacitylab-stream:
          capture:
            - when: {event: endpoint}
              set: {endpoint: "$data"}
          commands:
            - expect: {event: endpoint}
              timeout: 5s
            - send:
                method: post                               # get | post | put | patch | delete (default post)
                path: "$session.endpoint"                  # literal, ref, or {$session.x} interpolation (same-origin)
                body: {jsonrpc: "2.0", id: 1, method: "tools/list"}
              statuses: [200, 202]                         # default [200, 201, 202, 204]
              reply: {pointer: /id, equals: 1}             # matched on the open stream
              timeout: 15s                                 # 1ms–600s, default 10s (not capped at 60s)
              name: tools_list                             # optional with reply: [a-z][a-z0-9_], ≤16/step, ≤64/doc
            - hold: 10s
        successCriteria:
          - condition: "$statusCode == 200"
```

- `Set-Cookie` from the outer stream's `200 OK` (and each `send`) is applied immediately to the
  iteration's cookie jar. `send.path` is validated against strict same-origin and `source`
  path-prefix SSRF rules (rejecting `//`, `/\`, `\`, `#`, control bytes, percent-encoded `.`/`..`,
  and unresolved `$session.*`, failing as `refused` without sending).
- `commands[].send` requests do not inflate `summary.requests`/`statuses` (the session counts as
  one step request), while reporting to `target_stop` like ordinary HTTP steps. Server EOF before
  `commands` finish fails as `closed_early`.
- With `reconnect` a dropped stream opens again with `Last-Event-ID` and the current command waits on until its own
  timeout. A command already sent is not repeated. A `$session.*` address taken from the old connection is forgotten:
  a `send` waits for the new one. A server that does not replay events loses the reply, and the move counts as
  unanswered. Up to 1000 events that came before their command are kept. Needs the Blood engine.
- A stream may live between steps: `x-capacitylab-load.session: {open: feed}` on a step with `x-capacitylab-stream`
  succeeds on the response headers and leaves the stream open, `{use: feed}` runs its `commands` on it, `{close: feed}`
  closes it (`$statusCode == 200`). `lookback`, the limits and the break counters are those of a WebSocket session
  (3.13), in `stream.named`. The opening step has no `hold`, `commands`, `expect`, `assert`, `accumulate` or `pricing`;
  `capture`, `tally`, `error`, `reconnect` and `transport` belong to it. A `use` step may add its own `capture` and `tally`
  and read what the session captured. ITL and TPOT are not measured. Needs the Blood engine.

  ```yaml
  - stepId: feed
    operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
    x-capacitylab-load: {session: {open: feed, lookback: {messages: 100, age: 30s}}}
    x-capacitylab-stream: {format: sse, reconnect: {maxAttempts: 5}}
  - stepId: confirmed # after the POST that creates the order
    operationPath: "{$sourceDescriptions.target.url}#/paths/~1events/get"
    x-capacitylab-load: {session: {use: feed}}
    x-capacitylab-stream:
      commands: [{expect: {pointer: /order_id, equals: $steps.order.outputs.id}, timeout: 10s}]
  ```
- Stop/SLO conditions accept `first_event`, `first_text`, `first_tool` and `tpot` (7.1) and, on steps
  with `commands[].reply`, `reply` / `reply_pXX` (scope `reply_pXX` with `operations` when a
  document mixes WebSocket and two-channel SSE steps). Steps with `commands` do not measure
  ITL/TPOT (`commands` and `tpot` are not combined on the same step).
- Open streams are sessions: the default in-flight limit counts how long they are held ([7](#7-load-schedule)); they may appear in load
  workflows of plain lists or structured workflows (3.11), but not in setup, teardown, background
  (7.4) or a workflow they call. Planning an LLM test: [llm-inference.md](/docs/llm-inference.md).

### 3.13 WebSocket steps

A step with `x-capacitylab-websocket` opens a WebSocket on its path of the target (the same host
and port, `wss://` for an `https` target), sends its messages in order, waits for the replies it
declares and holds the connection, then closes it. One session is one step.

```yaml
      - stepId: session
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1ws/get"
        parameters:
          - {name: room, in: query, value: $inputs.room}     # query and headers go into the handshake
        x-capacitylab-websocket:
          subprotocol: chat.v1          # optional Sec-WebSocket-Protocol
          heartbeat: {every: 25s, send: {type: ping}}        # optional: sent by the client all session long
          answer:                       # optional, 1-8: server messages answered whenever they come
            - {when: {exactly: "2"}, send: "3"}
          messages:                     # 1-64, in order
            - expect: {pointer: /type, equals: welcome}      # wait for a server message, send nothing
            - send: {type: join, room: $inputs.room}         # JSON or a string; values as in a payload (3.5)
              reply: {pointer: /type, equals: joined}        # wait for a JSON message with this value
              timeout: 5s                                    # 1ms-600s, default 10s
            - send: "ping"
              reply: {contains: "pong"}                      # or a message containing this text
            - hold: 30s                                      # keep it open, counting incoming messages
        successCriteria:
          - condition: "$statusCode == 101"
```

- An element is `send` (with an optional `reply` and its `timeout`), `expect` (a server message
  to wait for, with its `timeout`) or `hold`. Without `reply` the message is only sent. A reply is
  looked for among the messages received after its message was sent; others are counted and
  skipped. A string is sent as it is (`"42[\"join\",{\"room\":{$inputs.room}}]"`, a SignalR
  record ending in `"\u001e"`), any other JSON value serialized.
- A match (`reply`, `expect`, `answer.when`) is `contains` a text, `exactly` a text, or
  `pointer` + `equals` on a JSON message. A frame with several records (SignalR's `\x1e`,
  newline-separated JSON) matches when one record does.
- A condition can say more; these kinds work in `x-capacitylab-stream` and `grpc` too, and need the Blood engine:

  | Condition | Holds when |
  |---|---|
  | `{pointer: /price, gt: 100, lte: 200}` | the value is a number inside the bounds (`gt`, `gte`, `lt`, `lte`); `"150"` is text and never holds |
  | `{pointer: /items, length: {min: 1, max: 5}}` | a list has that many items, a text that many characters |
  | `{matches: "seq=[0-9]{6}"}` | a regular expression (RE2, no look-around, up to 1024 characters) is found in the first 64 KiB of the text |
  | `{jsonpath: "$.items[?@.sku == 'A-1']"}` | the JSONPath selects something |
  | `{bytes: {prefix: "0a1b", minLength: 64}}` | the bytes of the message fit: `equals`, `prefix`, `length`, `minLength`, `maxLength`, `at: {offset, hex}` |
  | `{any: [...]}` | one of 2–16 conditions holds |
  | `{not: ...}` | the condition does not hold. A pointer to nothing makes the inner condition false, so `not` around it is true |

  `any` and `not` nest up to 4 deep, up to 32 conditions a rule.
- `expect` with `severity: warn` and a `name` (up to 16 names a step) fails nothing: a message that does not fit, or none in
  time, is counted as failed in `operations[].checks` under the name, and the session goes on.
- `sendBytes` sends a binary message: `{hex: "0a1bff"}`, `{base64: ...}` or `{file: <name of a binary file of data>}`, up to
  1 MiB; `reply` works as for `send`. Binary messages received are counted in `websocket.binary`. Not with a `codec`.
- `repeat` runs messages again and again. It ends one way: `count: 200`, `for: 10m` or `until: <condition>`; `max` bounds the
  rounds and is required by `until`, and by `for` without `every`:

  ```yaml
  - repeat:
      for: 10m
      every: 2s-5s                  # from the start of a round to the start of the next; a number keeps an even pace
      messages:                     # 1-32, no repeat or barrier inside
        - send: {type: chat, n: $repeat.index, room: $session.room, pick: {random: {min: 1, max: 9}}}
          reply: {pointer: /ack, equals: $repeat.index}
          name: chat
  - hold: 5s-20s                    # a random pause
  ```

  Values are computed for each round (so `$inputs.x` is a whole string here, not a part of a text); `$repeat.index` starts at 0. A round that is late starts at once and the missed ones are
  not caught up (`websocket.repeats.late`). `for` starts no round after its time and finishes the one it began. `until` looks at
  the messages since the round began and stops the round where it is; without it in `max` rounds the session ends as `timeout`.
  A session with its repeats lasts at most 60 minutes.
- `{collect: [...]}` waits for 1–16 series of messages at once, in any mixture: `{match, count, timeout, first, next, checks, stops}`.
  A series is over after `count` messages; `first` names the move from the beginning to its first message, `next` those between
  the others. A message that fails `checks` ends the session as `check`, one that fits `stops` before the last as `closed_early`.
- `error: [<condition>, ...]` (1–8): such a message of the server ends the session at once as `stream_error`.
  `strictSubprotocol: true` refuses a server that chose none of the subprotocols offered.
- `heartbeat` and `answer` keep the server's keepalive: what the client must send on its own and
  what it must answer (Centrifugo's `{}`); they are sent as written,
  without `$inputs` or secrets. Ping frames of the WebSocket protocol itself are answered always.
  Recipes for Socket.IO, graphql-ws, ActionCable, SignalR, Phoenix, Centrifugo and Pusher/Reverb:
  [websocket.md](/docs/websocket.md#recipes).
- `send` values take `$inputs`, `$steps` outputs of earlier steps and secrets exactly like a JSON
  `payload` (3.5); `check` reports a problem in them at `requestBody/payload/<message index>`.
- `ping: {every: 10s, timeout: 3s, onTimeout: close}` sends pings of the protocol: the round trip of the network, apart from the
  application (`websocket.ping_ms`, `ping_lost`; the limit `ws_ping`, 4). `every` is 1s–10m and the first ping falls at a random
  moment of the first period; `timeout` is `every` when not named. `onTimeout: count` (default) only counts, `close` ends the
  session as `pong_timeout`.
- `compression: deflate` offers `permessage-deflate` as browsers do, without memory between messages; messages shorter than
  `compressMin` bytes (0–65536, default 256) go as they are. A server that does not take it gets an ordinary session, counted in
  `websocket.compression.refused`; one that insists on memory between messages ends it as `bad_extension`, a message that does not
  unpack as `bad_compression`. The limit of 1 MiB is on the unpacked message.
- `reconnect` brings the client back after a break, so a restart of the server meets the crowd it meets in real life:

  ```yaml
  reconnect: {maxAttempts: 10, delay: 1s, backoff: 2, maxDelay: 30s, jitter: 0.5, on: [broken, 1001, 1012, 1013]}
  onConnected:
    - send: {type: auth, token: $steps.login.outputs.token}
      reply: {pointer: /type, equals: ready}
  messages: [{hold: 10m}]
  ```

  The pause before attempt n is `delay × backoff^(n−1)`, at most `maxDelay`, shortened by a random part up to `jitter`; with
  `jitter: 0` everybody comes back at once. `on` is `broken` (default) and close codes. `onConnected` (1–16 `send`, `sendBytes` or
  `expect`) runs after every opening, the first one too, and its end is what brings the count of attempts back to zero. `messages` go
  on where they were: `expect` and `hold` keep their time during a break, a message that waited for its `reply` is counted as
  unanswered and not sent again. A 4xx to an attempt, but 408 and 429, is final; attempts that ran out end the session as
  `reconnect_exhausted`. The first opening is not repeated: it is the step's own answer. See `websocket.reconnect`. Not with `media`
  or a session between steps.
- `close: {code: 3001, reason: "done", timeout: 2s, expect: [1000, 4000]}`: our code (1000 or 3000–4999) and reason (up to 123
  bytes); `timeout` (up to 30s, default 0) waits for the server's close frame, outside the session time. A server that closes with
  a code of `expect` ends the session well, even before the last message. All codes are in `websocket.closed`.
- `outputs` read the session: `$session.<name>` of `capture` (`on: first` keeps the first value, the default is the last one),
  `$response.header.<name>` and `$statusCode` of the handshake. A value that did not come fails the step as `output_missing`.
- The step is judged by the upgrade status (`$statusCode == 101` is required) and its replies: a
  reply that does not come in time fails it as `timeout`, a session the server closes early as
  `closed_early`. `check` refuses a `requestBody` of its own, outputs and criteria on the body,
  `checks`, `businessRefusals`, a method other than `get`, `x-capacitylab-stream` on the same step,
  and setup, teardown, background (7.4) or a workflow they call.
- The response time of the step (p95 and the stop percentiles) is the handshake; replies have
  their own numbers and stop condition `reply` (7.1). The default in-flight limit counts the holds ([7](#7-load-schedule)).
  Planning such a test and reading it: [websocket.md](/docs/websocket.md).

**Protobuf, session values and rooms.** A session of a binary protocol (a game, a trading or
voice client) declares a codec and can answer the server on its own:

```yaml
        x-capacitylab-websocket:
          subprotocol: [bearer, "$steps.login.outputs.token"]   # a list: several protocols, values allowed
          codec: {protobuf: {schema: game, send: game.v1.ClientMessage, receive: game.v1.ServerMessage}}
          heartbeat: {every: 5s, send: {heartbeat: {timestamp: 0}}}
          tally:                                         # count server messages by name
            errors: {pointer: /error, present: true}
          capture:                                       # session values, $session.<name>
            - when: {pointer: /role_assignment, present: true}
              set: {my_seat: /role_assignment/seat_number}
          answer:
            - when:                                      # a list: all must hold
                - {pointer: /phase_change/phase, equals: GAME_PHASE_DAY_SPEAKING}
                - {pointer: /phase_change/current_speaker_seat, equals: "$session.my_seat"}
              after: 2s-6s                               # a pause, fixed or random
              send: {nominate: {target_seat: {random: {min: 1, max: 10}}}}
              reply: {pointer: /request_ack, present: true}   # its response time is measured
              timeout: 2s
              name: nominate                             # measured by name too
          messages:
            - send: {request_id: 1, join_lobby: {lobby_id: "$room.steps.create.outputs.lobby"}}
              reply: {pointer: /request_id, equals: 1}
              name: join
            - barrier: seated                            # wait for every seat of the room
              timeout: 60s
            - send: {request_id: 2, start_game: {}}
              seats: [0]                                 # only seat 0 sends it
            - expect: {pointer: /game_end, present: true}
              timeout: 20m
```

- `codec.protobuf.schema` names a protobuf schema of `data` (2); messages are written as JSON in the
  JSON mapping of protobuf (2) with field names as in the `.proto`, enums by name, and matched by pointer
  on the decoded message. `check` refuses an unknown field, a value of the wrong type, two members
  of one `oneof`, a pointer the receive message does not have, `contains`/`exactly`, and
  `present` on a scalar (it applies to a message, a `oneof` member or a proto3 `optional` field).
  A frame that does not decode is counted as `undecoded`, not matched.
- A condition is `{pointer, equals | in | present}` or `{session: <name>, equals | in}`; a list of
  1-32 conditions holds when all do. `equals` may be `$session.<name>`.
- `answer` runs whenever a matching message comes, alongside `messages`; with `reply` its time is
  measured, a missing reply counts as `answer_unanswered` and does not fail the session (a missing
  `messages[].reply` counts there too, and does fail it). A value
  `{random: {min, max, seed?}}` is a random integer per send; `seed` (a list of values) makes it
  repeatable. `$message#/<pointer>` reads the message being answered.
- `name` (`[a-z][a-z0-9_]`, up to 32 characters) on an `answer` or a message with `reply` measures
  that move by name too: the summary's `websocket.moves.<name>` and a row "play › nominate" under
  the step in the report, with its moves sent, reply p95 and moves without a reply. Several rules
  may share a name; a step has at most 16. `check` refuses a name without `reply`.
- `sendQueue: 1MiB` (64KiB…16MiB) bounds what a session may keep unsent when the server reads slowly: a message that
  does not fit ends the session as `send_backlog`, a failure of the step (one message always fits an empty queue). The
  summary's `websocket.send_queue` gives the largest and the average queue and the messages that waited. Without the
  field nothing is bounded or measured. Needs the Blood engine.
- A session may live between steps. `x-capacitylab-load.session: {open: feed}` keeps it open after the step's
  `messages` (which that step alone may leave out), `{use: feed}` runs its `messages` on it, `{close: feed}` closes it and waits
  for the target's close frame. Meanwhile the session answers pings and runs its `heartbeat`, `answer`, `tally` and `capture`.
  The usual scenario: the action goes over HTTP, its result comes over the socket.

  ```yaml
  - stepId: feed
    operationPath: "{$sourceDescriptions.target.url}#/paths/~1ws/get"
    x-capacitylab-load: {session: {open: feed, lookback: {messages: 100, age: 30s}}}
    x-capacitylab-websocket:
      messages: [{send: {type: subscribe}, reply: {pointer: /type, equals: subscribed}}]
  - stepId: order # an HTTP request
    operationPath: "{$sourceDescriptions.target.url}#/paths/~1orders/post"
    outputs: {id: $response.body#/id}
  - stepId: confirmed
    operationPath: "{$sourceDescriptions.target.url}#/paths/~1ws/get"
    x-capacitylab-load: {session: {use: feed}}
    x-capacitylab-websocket:
      messages: [{expect: {pointer: /order_id, equals: $steps.order.outputs.id}, timeout: 10s}]
  - stepId: bye
    operationPath: "{$sourceDescriptions.target.url}#/paths/~1ws/get"
    x-capacitylab-load: {session: {close: feed}}
  ```

  `lookback` (at most 1000 messages, 10m and 1 MiB) keeps what came while nobody waited: `expect` looks there first,
  and a message found there took no time to wait for. Without it `expect` sees only what comes after its own start.
  One step works on a session at a time. `subprotocol`, `codec`, `heartbeat`, `answer`, `sendQueue`, `ping` and `close` belong to the step that opens it. A session
  that broke while nobody waited is no failure (`websocket.named.dropped_idle`); the next step on it fails at once as
  `session_closed`. The end of the iteration closes what is left (`forgotten`). At most 8 names; no rooms, `media`, setup,
  teardown or background workflows. Needs the Blood engine.
- Durations: `1ms`…`60m`; `heartbeat.every` is 100ms…10m and `answer.after` at most 10m. A session ends by the end of `messages`; the sum of its timeouts and
  holds is at most 60 minutes.

**Rooms.** `x-capacitylab-load.rooms: {<workflowId>: {size: 2-64}}` makes each iteration of the
workflow a room of `size` members played together: a game table, a call, a shared document.
Each member has its own seat (`$room.seat`, 0…size-1), user row and cookies; `$room.id` is a UUID
shared by the room. A step with `x-capacitylab-room: {seats: [0, "2-4"]}` runs only for those
seats; an element of a session takes `seats` the same way. `$room.steps.<stepId>.outputs.<name>`
reads an output of an earlier step run by exactly one seat (a lobby id) and waits for it up to
60 s. `barrier: <name>` waits until every seat whose session reaches it has (a name once per
workflow, `timeout` default 60 s). The first member that fails cancels its room: the
other members stop, their sessions end `cancelled` and are not failures. A room is one iteration
and one transaction; the rate counts rooms, `--max-vus` counts members. Rooms need the open model
and `mix`, are refused in structured workflows, roles, setup/teardown/background and
`--adaptive-hold`; a smoke run plays one room. A capacity search of rooms (`--search 2..16`) counts
games in play at once, not a rate: one workflow in `mix`, whole `from..to`, an SLO on `reply_pXX`
and/or `errors` (not `pXX`), and a session that measures replies (an `answer` with `reply`, or a
message with `reply`) ([find-capacity.md](/docs/find-capacity.md#a-search-of-rooms-games-in-play-at-once)).

### 3.14 Media in a WebSocket session (LiveKit)

`media` in `x-capacitylab-websocket` makes each participant join a LiveKit room the way a client does: when the
session gets its first server message matching `when`, the generator gets a LiveKit token with the session's own
authorization, joins, publishes pre-encoded Opus audio (and, with `video: camera`, a camera) and subscribes to everyone else's audio and video over WebRTC. Media
runs alongside the session and closes with it.

```yaml
      - stepId: play
        operationPath: "${target}#/paths/~1ws/get"
        successCriteria: [{condition: "$statusCode == 101"}]
        x-capacitylab-websocket:
          media:
            livekit:
              when: {pointer: /phase_change/phase, equals: ROLE_REVEAL}   # the game event after which the token allows subscribing
              token: {get: "/api/lobbies/{$room.steps.create.outputs.lobby}/livekit-token", pointer: /token}
              url_pointer: /url                 # or url: wss://livekit.example.com
              host: livekit.example.com
              publish: {audio: speech, video: camera}   # audio: speech (default), tone or silence; video: none (default) or camera
              subscribe: all                    # all (default), none or server
          messages: [...]
```

- `token.get` is a path on the session's host, fetched with the session's headers (its `Authorization`, cookies);
  `{$…}` in it are whole `$inputs`, `$steps` or `$room` values. `token.pointer` and `url_pointer` point into its JSON
  response. The token never reaches the summary or the logs; the token request is not counted as a run request.
- The address is `wss://` only, on `host` (name and port; 443 by default). `host` must be on the key's list
  (`host_not_allowed` otherwise, before any charge). The generator connects signalling, STUN/TURN and ICE candidates
  only to public addresses.
- `subscribe: server` is for games whose server chooses who hears whom (LiveKit `UpdateSubscriptions`, e.g. only the
  speaker is heard) and whose token has no `canSubscribe`: the participant joins without auto-subscription and takes
  the subscriptions the server makes. Only those tracks are expected (`tracks.expected`); a published track the server
  did not subscribe to is not waited for, and the server unsubscribing a track is not a failure.
- `video: camera` publishes a camera track: pre-encoded VP8, 640x360, 15 fps, ~600 kbit/s, looped, and receives the
  neighbours' VP8 cameras (subscribed by `all` or by the server). They count in `tracks` and `in_kbps` and apart in
  `media.video` (`packets`, `loss`, `in_kbps`); `packets`, `loss` and `jitter_ms` stay of the audio. Video is only
  measured: a camera that is off, paused by the server or not published is never a failure. Without `video: camera`
  the participant neither receives nor waits for video.
- A track whose publisher muted it is not expected to carry packets until unmuted.
- A token is refreshed before it expires; if the server drops the participant, it reconnects once with a fresh token.
- A participant fails with `token` (token request or token refused), `connect` (no server or another host), `ice`
  (no WebRTC path), `disconnected` (dropped again after the reconnect) or `no_media` (a neighbour's track not
  subscribed, or silent, for 10 s; with `subscribe: server` only a track the server subscribed to, silent for 10 s; a neighbour leaving is not a failure). The failure ends the session as `media`
  and fails its room. The end of the session or the room closes media as `cancelled`: not a failure.
- Not in setup, teardown or background workflows.
- A generator machine carries at most 120 media participants at once (rate × media seats × the iteration holds) and
  400 video streams (each camera participant sends one and receives every other camera of its room: 4 rooms of 10
  with cameras); the quote counts each participant as a heavy session, a camera one by its streams.
- More media than one machine is split into the fewest machines (up to 8) in the run's region, each with an equal
  share of the rate and whole rooms only: 10 rooms of 10 with cameras run on 3 machines of at most 4 rooms. The price
  is the sum of the machines, the run shows `machines`, and the report is one run. Refused as `media_over_limit`
  (with `machines_needed`): one room over a machine, more machines than the key allows, several `regions`,
  a capacity search (`--search`, rooms included) or `--adaptive-hold`, which run on one machine.
- The summary has `media` (and `stages[].media`): participants, `connect_ms` and `first_ms` (med/p95/p99),
  `packets` and `loss` (share of the neighbours' packets lost), `jitter_ms` and `rtt_ms` (p95), `in_kbps`/`out_kbps`
  per participant, `tracks` expected/received and `failed` by reason ([results.md](/docs/results.md)).


## 3.15 Client pauses and retries

Steps can behave like a real client: wait before/after a step, and retry ordinary HTTP
requests. Defaults live under `x-capacitylab-load.client`, a step overrides them with
`x-capacitylab-client`. Both blocks accept `pause` and `retry`; a step overrides only the keys it names,
missing keys inherit from the document, and `false` disables an inherited block. `true` and an empty
block (`{}`) are refused with a JSON Pointer.

In a structured workflow (3.11) both work beside its own controls: a client pause adds to
`beforeSeconds`/`afterSeconds` and is drawn on every visit; client retries run inside the visit, before `onFailure`
sees the last answer. Each retry spends one of `maxRequests`; a waiting step frees its `maxConcurrency` place. A step
that calls a workflow sends nothing itself, so the client block applies to the steps it calls.

### Client pauses

```yaml
x-capacitylab-load:
  client:
    pause:
      before: 100ms-500ms
      after: 200ms-1s
workflows:
  - workflowId: browse
    steps:
      - stepId: sync
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1sync/post"
        x-capacitylab-client:
          pause: {before: 0ms, after: 2s-6s}
        successCriteria: [{condition: "$statusCode == 200"}]
```

- `pause.before` and `pause.after` are fixed durations (`500ms`, `2s`, `1m`) or uniform ranges
  `A-B` in `ms|s|m`, `0ms..10m`, `A <= B`, inclusive whole milliseconds. There is no pause by default.
- Pauses apply to every step that sends a request: HTTP, `x-capacitylab-stream`, `x-capacitylab-websocket`,
  room steps, `mix`, `background`, `setup` and `teardown`.
- `before` runs once before the first attempt/request of the step, `after` once after the step ends
  (success or final failure). The value is sampled once per step visit; it is not request latency and
  does not enter the first request's `intended` latency, but does enter iteration duration, drain,
  session and in-flight bounds.
- Sampling is deterministic from the run's seed (`--seed`, by default the run id), workflow, iteration key (open tick,
  closed user + iteration, `once` for setup/teardown), room seat, step id and `pause.before`/`pause.after`;
  a run with the same seed and plan reproduces the pauses, on any number of machines. Setup/teardown pauses stop at the 45 s deadline; in `--search`/`--adaptive-hold`
  cancelling a failed stage cancels a pending pause.
- The compiler writes `Step.client.pause` in milliseconds (`beforeMinMs`, `beforeMaxMs`,
  `afterMinMs`, `afterMaxMs`; fixed values have `min == max`) and capability `client.pause`.
  Admission (`in_flight_over_limit`, `sessions_over_limit`, `drain_over_limit`), machine size and price use
  the range maxima before the run.

### Client retries

```yaml
x-capacitylab-load:
  client:
    retry:
      maxAttempts: 4
      on: ["429", "5xx", "network", "timeout"]
      backoff: exponential
      delay: 250ms
      maxDelay: 4s
      jitter: full
      respectRetryAfter: true
```

- `retry` applies only to ordinary HTTP steps (including room, background,
  setup and teardown steps). Document defaults do not apply to `x-capacitylab-stream`/
  `x-capacitylab-websocket` steps, and a step `retry` on them is refused. `x-capacitylab-load.client.retry`
  and a step block need `maxAttempts` in the block unless inherited from the document.
- `maxAttempts` is an integer `2..10`. `on` is 1-8 unique conditions: an exact status string
  `"100".."599"`, `"5xx"`, `"network"` (transport/DNS/TLS/connection, excluding non-retryable
  certificate/forbidden-address refusals), or `"timeout"`; default `["429","5xx","network","timeout"]`.
  A status declared in the step's `businessRefusals` is never retried and is refused in `on`.
- `backoff` is `fixed` or `exponential` (default `exponential`); `delay` is `0ms..10s` (default
  `250ms`); `maxDelay` is `0ms..60s`, at least `delay`, default `max(5s, delay)`; `jitter` is
  `none` or `full` (default `none`, `full` samples uniformly `[0, d]` from the same deterministic PRNG
  with the attempt number); `respectRetryAfter` defaults to `true`.
- The request is materialised once per step visit: URL, parameters, headers, body (including
  `uuid`/`random`/`date`/`template` values and `Idempotency-Key`) are the same on every attempt.
  The cookie jar is updated by each response; explicit step cookies stay fixed. Outputs are published
  only from the successful attempt; a business refusal ends the iteration `refused` without retry.
- A wait is `min(backoff(delay, attempt), maxDelay)` with optional full jitter; if
  `respectRetryAfter` is true and the current retryable response carries a valid `Retry-After`
  (delta-seconds or HTTP-date), the wait is `min(maxDelay, max(wait, Retry-After))`. A previous
  response's header is not inherited. Waits are not attempt latency and not the next attempt's
  `timeout`; each attempt has its own `timeout` and the wait counts in iteration duration and drain.
- Every attempt is a separate HTTP request in `requests`, `statuses`, latency/timing histograms,
  `bytes_in`, `failed_rate`, `failures[]` and exemplars — a recovered `503` stays visible as a failed
  request and is judged by SLO/stop/gate and request-based detectors. The step/iteration succeeds if an
  attempt succeeds; there is no new summary counter for attempts.
- Peak request rate, `engine_rate_over_limit`, machine size and price count
  the worst-case `maxAttempts` even on a healthy target. Drain adds retry waits (`(maxAttempts-1)*maxDelay`
  when `respectRetryAfter` is true, otherwise the exact capped backoff sum) plus `maxAttempts * timeout`
  when the step sets `timeout`; conditional waits are not added to the unconditional
  `in_flight_over_limit`/session estimate. `check` warns that retry waits are not counted in the slot
  estimate, so `unsent_slot`/`not_delivered` may rise under a degrading target — raise `--max-vus` or
  review the policy.
- `compile` writes `Step.client.retry` in milliseconds and capability `client.retry`. An engine
  without support rejects non-empty `Step.client` before sending traffic with
  `engine_feature: client behavior is not supported`; rollout order is the engine image before or in
  the same deploy as Worker/CLI enabling `client` plans.

### 3.16 Voice agents (LiveKit, SmallWebRTC)

A normal HTTP step can become a voice call: after the step's request and success criteria pass,
the generator opens a voice media session, plays the declared turns and records turn latency. Exactly one
transport is declared under `x-capacitylab-voice`: `livekit` or `smallwebrtc`. Voice steps are refused in
setup/teardown/background and workflows they call, in rooms workflows, and on steps that also carry a stream or
WebSocket. `host` is the media host (name or name:port), must be in the key's `allowed_hosts`, and the
resolved `wss://` URL/signaling host:port must equal `host`; step headers (including `Origin` and
`Authorization`) and cookies go only to `host`.

`turns` is 1–64 ordered items: `say` plays one clip once and then sends Opus silence/DTX until the next
`say`; `listen` waits for the agent's audio on a subscribed track, detecting speech in decoded 48 kHz PCM
by RMS above `thresholdDb` (default −40 dBFS, −60…−10) and ending after `silence` (default 2s, 100ms–10s)
of quiet or track end/mute (`timeout` default 10s bounds the whole wait); `hold` keeps the session open
for a duration. Audio already active when `listen` starts, or continuing from the previous answer during
the next `say`, is treated as the previous answer's tail: it is ignored until quiet for `silence`, and only
a later onset starts the new turn, so `turn_ms` is measured from the end of `say` (or the start of a leading
`listen`) to the first active frame of the new answer. A clip is `speech`, `speech-en-2`,
`speech-ru`, `speech-es`, `speech-de` (recorded human voices that speech detectors such as Silero and WebRTC VAD
hear), `tone`, or a binary data name: `audio/ogg` with Ogg Opus 48 kHz in 20 ms packets, or `audio/wav` with
16-bit PCM at 8, 12, 16, 24 or 48 kHz, which the engine encodes before the load (stereo becomes mono); 20 ms–30 s,
≤ 1 MiB and not silent. For anything else `check` prints the `ffmpeg` command. The languages and WAV need the Blood
engine. A new recording changes the measured turn, so `voice.clip_set` in the summary says which set was played;
the script's upper bound is the sum of clip durations, listen timeouts and holds (≤ 60 minutes). The
compiler carries clips in `plan.files` as base64 and the engine writes their Opus packets at 20 ms cadence.

```yaml
      - stepId: call
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1v1~1public~1embed~1init/post"
        parameters:
          - {name: Origin, in: header, value: "http://localhost:3010"}
        requestBody:
          contentType: application/json
          payload: {token: "$inputs.token"}
        successCriteria:
          - condition: "$statusCode == 200"
        outputs: {session_token: "$response.body#/session_token"}
        x-capacitylab-voice:
          smallwebrtc:
            signaling: "wss://dograh.example.com/api/v1/ws/public/signaling/{$response.body#/session_token}"
            host: "dograh.example.com"
            ice:
              get: "/api/v1/public/embed/turn-credentials/{$response.body#/session_token}"
              optional: true                 # 404/503 means no TURN servers, continue with STUN/host candidates
              urls: "/uris"
              username: "/username"
              credential: "/password"
            iceTransportPolicy: all          # all | relay
            iceServers:
              - {urls: ["stun:stun.l.google.com:19302"]}
          turns:
            - {listen: {timeout: 15s, silence: 1s, thresholdDb: -40}}
            - {say: tone}
            - {listen: {timeout: 15s, silence: 1s}}
```

The SmallWebRTC transport speaks Pipecat's signaling protocol: a WebSocket to `signaling`, an offer/answer
with one bidirectional Opus PeerConnection and trickled `ice-candidate` messages, with `error` and
`call-ended` handled as media failures (an agent hanging up after its answer completes the current
`listen`). `signaling` accepts `{$response.body#/…}` and `{$steps.<id>.outputs.<name>` templates; `ice.get`
is a relative path on the same host:port, fetched with the step's headers and cookies, and its JSON
pointers supply TURN URLs/username/credential. The LiveKit transport uses the same token/URL pattern:

```yaml
        x-capacitylab-voice:
          livekit:
            token: "$response.body#/token"      # or $steps.<id>.outputs.<name>
            url: "$response.body#/url"          # or a literal wss://livekit.example.com
            host: "livekit.example.com"
          turns:
            - {say: greeting}                   # audio/ogg binary data from README data
            - {listen: {timeout: 10s, silence: 1s}}
            - {say: follow_up}
            - {listen: {timeout: 15s}}
```

The summary gets an optional `voice` block per step, stage and run: `turns` (listens that count as turns),
`completed`, `no_audio` (no agent speech before timeout), `timeout` (speech started but did not end before
timeout), `turn_ms` med/p95/p99, `agent_speech_ms`, and `turn_hist` for stage decisions. A turn without an
answer fails the step and does not contribute to `turn_ms`; `media` keeps connection/loss/turn metrics.
Stop/SLO conditions accept `turn: {p95: 2s}` (or `--stop-when turn_p95>2s`, `--slo "turn_p95<2s,errors<5%"`):
streams/turns without audio count over the bound, and the same 95% Wilson interval and minimum answers
(73 for p95, 381 for p99) apply. `check` refuses `turn` without `x-capacitylab-voice` steps or in a room
search. A voice call counts as one audio media participant per iteration and its script duration bounds
the session; over 120 participants per machine the service splits calls evenly across up to 8 generator
machines in the run's region (including capacity search and `--adaptive-hold`, judging a stage by the answers of every machine).

### 3.17 Steps inside a step

Needs the new generator engine: with the cloud one `check` answers `unsupported_capability` (4.3). The keys below stand in
the `x-capacitylab-load` block of a step and make its workflow structured (3.11).

**A block.** `steps` holds the steps of a step without `operationPath`, `operationId` or `workflowId`:

```yaml
- stepId: checkout
  x-capacitylab-load:
    steps:
      - {stepId: cart, operationPath: ..., outputs: {id: $response.body#/id}}
      - {stepId: pay, operationPath: ..., requestBody: {payload: {cart: $steps.cart.outputs.id}}}
```

- A block shares everything with its workflow: its steps read earlier outputs, and later steps read theirs. Reports name the
  inner steps as if there were no block. Step ids are unique across the workflow and its blocks.
- A block takes `dependsOn`, `successCriteria` (optional), `onSuccess` and `onFailure`; it has no request of its own, so
  `parameters`, `requestBody`, `outputs`, `timeout` and `x-capacitylab-client` belong to the steps inside. Its criteria and
  actions see the last response inside it.
- `goto` and `dependsOn` stay in their own list; `end` inside a block ends the workflow; an inner step cannot go to another
  workflow. A failed inner step without a matching action fails the block, and then the block's `onFailure` decides.
- Blocks nest at most 8 levels. Not available in `rooms`.

**A loop** repeats one step or one block. A step has one of `repeat`, `while`, `until` and `during`:

```yaml
- stepId: wait_ready
  x-capacitylab-load:
    until: "$steps.poll.outputs.state == 'done'"
    maxTimes: 30
    maxDuration: 1m
    pace: 2s
    steps:
      - {stepId: poll, operationPath: ..., outputs: {state: $response.body#/state}}
```

| Key | Meaning |
|---|---|
| `repeat` | the number of passes, 0-10,000; an expression needs a limit: `{times: $steps.cart.outputs.count, max: 50}`. A number that is negative, fractional or above `max` fails the step with `loop_count_invalid` |
| `while` | goes on while the condition holds; checked before each pass, so there may be none |
| `until` | goes on until the condition holds; checked after each pass, when `$response` is the last one of the pass |
| `during` | starts passes for this long (`30s`, up to `1h`) and finishes the one it began; with `cut: true` it stops before the next inner step |
| `maxTimes`, `maxDuration` | limits of `while` and `until`; at least one is required |
| `onLimit` | `fail` (default): a loop that reached a limit fails with `loop_limit`; `continue`: it counts as done |
| `pace` | time between the starts of two passes, `2s` or a range `1s-3s`; a longer pass starts the next one at once. On `steps` without a loop: the block takes at least this long; the wait is not in the time of its `group` |
| `as` | a name for `$loop.<name>.index` |
| `collect` | names of outputs kept as lists, one value per pass |

- A condition is written as in `successCriteria`: one string, or a list that must all hold. `$loop.index` is the number of the
  pass from 0; `$loop.<name>.index` names an outer loop by its `as` or `stepId`. `repeat` also takes `{times, max, as, collect}`.
- After the loop its steps' outputs are those of the last pass; `collect: [id]` adds the list `$steps.<loop>.outputs.id`.
- A failed step without a matching action ends the loop as failed. Passes do not spend `maxVisits`, but their requests spend
  `maxRequests` of the workflow, and the whole iteration still fits `maxDurationSeconds`.
- To leave a loop early, give an action of `type: end` the block `x-capacitylab-load: {break: true}`; `{continue: true}` goes
  to the next pass. A name instead of `true` picks an outer loop.
- An action of `type: end` can also stop the run: see "Stopping the run" below.
- `flow_nodes` of the summary counts passes, loops ended by a limit and passes that missed their `pace`.

**A list.** `foreach` repeats a step or a block for every item of a list:

```yaml
- stepId: images
  x-capacitylab-load:
    foreach: {in: $steps.page.outputs.images, as: image, max: 60, to: 30, concurrency: 6, onError: continue}
    steps: [{stepId: img, operationPath: ..., parameters: [{name: id, in: query, value: $item}]}]
```

- `$item` is the item of the nearest list, `$inputs.<as>` the same by name; `$loop.index` is its number in the list, from 0.
  `max` (up to 1,000), `to` or both are required; a list with more items to go through fails the step.
- `from` and `to` take a part of the list, `to` not included; past the end there is nothing to do.
- `concurrency` (1-32, 1 by default) runs that many passes at once, and a free place goes to the next item at once. They share
  `maxConcurrency` of the iteration; `check` warns when it is lower.
- `$steps.images.outputs.items` keeps the order of the list. For a request it holds the outputs of the step; for a block, the
  outputs of the steps inside by name: `$steps.images.outputs.items#/0/img/id`. With `concurrency` above 1 the steps inside
  keep their outputs to their own pass: read `items`.
- `onError: end` (default) starts no more passes after a failure, and those running finish. `continue` puts `null` in `items`
  and goes on; the iteration still counts as failed unless the step has `affectsOutcome: false`.

**A condition.** `when` skips a step or a block unless it holds; `else` runs instead of a skipped one; `switch` picks one
branch by value:

```yaml
- stepId: promo
  operationPath: ...
  x-capacitylab-load:
    when: "$inputs.role == 'vip' && $steps.cart.ok == true"
    else: {steps: [{stepId: ads, operationPath: ...}]}
- stepId: by_role
  x-capacitylab-load:
    switch: $inputs.role
    cases: {admin: {steps: [...]}, buyer: {steps: [...]}}
    default: skip        # or {steps: [...]}; required
```

- A skipped step sends nothing, pauses for nothing and runs no actions; its outputs are undefined, and the steps that depend
  on it go on. `flow_nodes` counts it as `skipped`.
- `$steps.<id>.outcome` is `ok`, `failed`, `refused`, `skipped` or `not_run` (not reached yet), after checks and all retries;
  `$steps.<id>.ok` is true for `ok`. `$iteration.failed` is true once a step that decides the outcome has failed. They work
  wherever a value does.
- An undefined value in a `when` or in the condition of a loop is an error, not false: the step fails with `condition_failed`.
  To ask whether a step ran, read its `outcome`.
- `whenEach: true` on a block checks its `when` again before every step inside and leaves the block, as done, once it is false.
- `else` is a block named `<id>_else`, and the branches of a `switch` are blocks `<id>_1`, `<id>_2`, ... inside the step: these
  names show up in `flow_nodes`, with one more `_` at the end when a step of yours already has the name. A switch has up to 32 cases and compares as `successCriteria` do.

**A choice.** `choose` takes one branch by weight, `probability` runs a step in a share of the passes:

```yaml
- stepId: next
  x-capacitylab-load:
    pick: random         # or rotate, cycle
    choose:
      - {name: filter, weight: 30, steps: [...]}
      - {name: search, weight: 20, steps: [...]}
      - {name: nothing, weight: 50}
- {stepId: banner, operationPath: ..., x-capacitylab-load: {probability: 0.3}}
```

- Weights need not add up to 100; a branch without `steps` succeeds and sends nothing; weight 0 is never taken, and `check` says so.
  Up to 32 branches.
- `random` draws again on every visit, the same way for the same run and iteration. `rotate` goes by the number of the iteration
  (and the pass of a loop): any stretch of as many iterations as the weights add up to has the exact shares.
- `cycle` goes branch after branch: weights 2 and 1 give A, A, B, by the number of the iteration, on any number of threads and
  machines. `scope: user` counts the passes of each user of the closed model instead.
- `flow_nodes` has a row per branch taken, `next/filter`, with `passes`. `probability` is a choice named `<id>_chance` with the
  branches `yes` and `no`.
- The expected requests count branches by weight; the pauses of an iteration, by the longest branch.

**Order and number of passes.** A block can run its steps in a random order, a set number of times, or not more often than:

```yaml
- stepId: browse
  x-capacitylab-load: {order: random, steps: [...]}
- stepId: order
  x-capacitylab-load: {maxTotal: 100, onLimit: skip, steps: [...]}          # exactly 100 orders in the run
- stepId: login
  x-capacitylab-load: {atMostEvery: 5m, scope: user, jitter: 0.1, steps: [...]}
```

- `order: random` runs the steps one by one, every order equally often. A step in it cannot read another one or go to it: put
  such steps into one block inside.
- `maxTotal` (1 to 1,000,000,000) gives the first iterations of the run one pass each; `scope: user` gives them to the first
  iterations of every user. Later ones skip the step, or end as done with `onLimit: end`. An iteration that never reaches the step
  does not pass its turn on: the summary says `executed 97 of 100`, and `flow_nodes` has `executed` and `allowed`.
- `atMostEvery` (1 s to 24 h) skips the step until that much time after its last good pass; a failed pass is tried again the
  next time. A skipped one gives the outputs of the last good pass. `jitter` (up to 0.5) moves the time by up to this share.
- With `scope: user` each user of the closed model has a time of its own, forgotten when a new person takes the place. Without
  it the time is shared by a thread of a machine, so the run makes up to threads x machines passes in that time; an iteration that
  comes during the very first pass has no outputs to read yet.
- `maxTotal` and `atMostEvery` work on any step but a background.

**Beside the steps.** A page polls its notifications while the person reads. `background` repeats a block next to the steps
that follow it, with the same user and session:

```yaml
- stepId: notifications
  x-capacitylab-load: {background: {every: 5s, after: 1s}, steps: [{stepId: poll, operationPath: ...}]}
- ...                               # the steps of the person
- {stepId: leave_page, x-capacitylab-load: {stopBackground: notifications}}      # optional
```

- The first pass starts `after` (0 by default) and the next ones `every` (100 ms to 1 h) from it, by the clock and never two at
  a time: a start that comes due during a pass is skipped and counted. `flow_nodes` has `passes` and `missed`. `maxTimes` is
  the limit of passes.
- It ends with the list of steps it stands in: the block, the called workflow or the iteration. A sleeping one stops at once; a
  request already sent has up to 5 s, which are not in the duration of the iteration.
- The steps after it see the outputs of its last good pass; a pass sees what was there when it started.
- A failed pass is an error of the request and nothing more. `affectsOutcome: true` ends the iteration as failed, and with
  `onError: continue` only marks it.
- Up to 4 in an iteration, none inside another, and no loop, `retry` or `group` on it. It takes places of `maxConcurrency` as
  every step does. The requests are estimated as `maxDurationSeconds / every`: set `maxTimes` if it stops sooner.

**Gather.** Iterations wait on this step for one another and go on at one moment: a strike that steady load never makes.

```yaml
- {stepId: sale, x-capacitylab-load: {gather: {users: 500, timeout: 30s}}}
```

- It is a step of its own, with no request. The batch goes when `users` of them (2 to 25 000) have come, or `timeout` (1 s to
  10 min) after the first one came, with those who are there. The one after a full batch waits for the next. `users: all` is
  every user of the closed model who is still in the run.
- The first request after it starts within some milliseconds of the others: put a request before it so that connections are open.
- The wait is in the duration of the iteration, not in the time of answers. When the schedule ends, the waiting go on at once,
  and later iterations pass without a wait and are not counted.
- `gathers` in the summary has a row per step: `full` and `partial` batches, their size, `wait_ms`, and `spread_ms` from the
  first to the last who went on in the worst batch.
- `check` refuses more `users` than the run has or than it holds iterations at once, a `timeout` not shorter than
  `maxDurationSeconds`, more than 8 points in a run, and a point in a setup, a background, a room or a parallel `foreach`.
- Such a run goes from one machine. A smoke run and `debug` do not wait.

**Groups.** `group` measures a block (or one step) as a whole: "placing an order" and not its six requests.

```yaml
- stepId: checkout
  x-capacitylab-load:
    group: checkout                 # its row is "checkout"
    steps:
      - {stepId: cart, operationPath: ...}
      - stepId: payment
        x-capacitylab-load: {group: pay, steps: [...]}      # "checkout/pay"
```

- The summary has `groups` for the run and for each stage: `runs` (every pass, with `failed`, `refused` and `cut` by a stop),
  `duration_ms` by the clock with pauses and waits, and `response_ms`, the time when at least one request of the group was in
  flight: two parallel requests of 300 ms make 300. Both are of the passes that succeeded; `failed_duration_ms` is of the failed.
- A step that fails the iteration fails its group and the groups around it, also with `onError: continue`; with
  `affectsOutcome: false` or after a retry of the block that helped, it does not.
- `successWhen` or `failWhen`, one of the two, decides the outcome of the group itself instead of its steps: "the payment went
  through on the second try" is `successWhen: "$statusCode == 200"`. It is a condition as in `when`, checked once at the end of the
  group, and sees the last response and the outputs. The iteration and the groups around stay as they were. If a value cannot be
  read, the group has failed, and `expression_failures` of the summary names the place.
- Retries and passes of a loop on the same node are inside one pass of the group; a group inside a loop has a pass each time. A
  node skipped by `when` has none. A called workflow puts its groups under the caller's. A page with its resources is a group
  over parallel steps.
- WebSocket sessions and voice calls count only in `duration_ms`. Setup, teardown and background workflows are not measured.
- The name is plain text of up to 64 characters without `/`, `$` and `{`. Groups nest up to 8 levels, 64 in a run.

**A simulated step.** To try a report, a gate or a branch without waiting for the target, a step can only pretend to send:

```yaml
- stepId: pay
  x-capacitylab-load:
    simulate: {duration: 50ms, outcome: {fail: 0.02}, outputs: {order: "test-1"}}
```

- `duration` is written as `pause` is, except `value`; `outcome.fail` is the share of failures, 0 by default. `outputs` are values
  or expressions for the steps after it.
- It sends nothing and is not in `requests`, the SLO or the price; `flow_nodes` counts it as `simulated` and `simulated_failed`. A
  failure is a failure of the step: `onFailure`, `onError` and `group` work as usual. `--pauses` does not change it.
- The scenario still needs at least one real request; `probability: 0` keeps it from being sent.

**Stopping the run.** When there is nothing left to measure, an action of `type: end` stops the load instead of paying for it:

```yaml
onFailure:
  - name: no_money
    type: end
    criteria: [{ condition: "$statusCode == 402" }]
    x-capacitylab-load: { stop: { mode: graceful, after: 5, verdict: inconclusive, reason: "out of credit: {$response.body#/message}" } }
```

- `mode`: `graceful` starts no new iterations and gives the running ones up to 5 s; `now` cuts them; `mark` lets the run go on and
  spoils only its verdict; `user` sends this user of the closed model away for good (`users_lost`) and leaves the run alone.
- `after` (1 by default, up to 1,000,000) is how many times the action fires in the whole run before it acts; a few more fire
  while the load stops. On several machines each counts its share of `after`, and one that stops ends the run.
- `verdict`: `fail` (default, exit code 3) or `inconclusive` (exit code 10). The first action to act wins; teardown always runs.
- `reason` may read the response; secrets are hidden and 200 characters are kept. The summary has it in `scenario_stop`.
- The action may stand on a step or in `successActions`/`failureActions` of a workflow or of `components`; a run takes 16, and
  one name in a workflow is one action. In setup it fails the setup with this reason.

**After a failure.** The actions of `onFailure` come first; `onError` decides when none of them applies:

```yaml
- stepId: analytics
  operationPath: ...
  x-capacitylab-load: {onError: continue, affectsOutcome: false}
- stepId: signin
  x-capacitylab-load:
    retry: {times: 2, delay: 1s, reset: true}
    steps: [...]
```

- `end` (the default) ends the iteration as failed; `continue` goes on; `leave` ends the nearest block, as done; `end-user`
  ends the iteration and its user of the closed model, who does not come back (`users_lost` of the workflow).
- The request counts as failed whichever it is. The iteration fails too, at its end, unless `affectsOutcome: false`.
- A step that needs an output of a failed or skipped step is not sent: its outcome is `not_run`, the code is
  `input_unavailable`, and its own `onError` decides next.
- `retry` on a block runs the whole block again, `when` included, up to 10 `times`, after `delay` (at most 10m). A retry that
  helped leaves the iteration successful; all requests stay in the statistics. `reset: true` also forgets the outputs of the
  block and the cookies of the failed attempt. A `refused` outcome is not retried. `flow_nodes` counts `retried` and
  `recovered`. A single request is retried by `client.retry` or an `onFailure` action.

**Own values** are computed by `set` (up to 32) and read as outputs of the step:

```yaml
- {stepId: price, x-capacitylab-load: {set: {total: "$fn.calc($inputs.item#/price * $inputs.qty)"}}}
- {stepId: pay, operationPath: ..., parameters: [{name: total, in: query, value: $steps.price.outputs.total}]}
```

A step with nothing but `set` sends no request and has no row in the report. `set` also goes with a request, a call or a
pause: it runs after the outputs of the step are taken and sees them and the values written above it. In a loop the last
pass stays. A calculation that fails (a division by zero, an output over the limit) fails the step with
`expression_failed`. `set` makes the workflow structured and needs the Blood engine.

**A pause** is a step of its own, with no request:

```yaml
- {stepId: queue, x-capacitylab-load: {pause: {value: $steps.enter.outputs.retry, unit: s, default: 5s, max: 2m}}}
```

Wherever the format takes a pause (this step, `pause.before` and `pause.after` of 3.15, `think` of the closed model), it takes
`2s`, a range `1s-5s`, or an object:

| Pause | Length |
|---|---|
| `{exponential: {mean: 5s}, max: 60s}` | memoryless; `check` prints the real mean when `max` cuts it |
| `{normal: {mean: 5s, stddev: 20%}, max: 20s}` | `stddev` is a duration or a percent of the mean |
| `{lognormal: {median: 4s, p95: 20s}, max: 60s}` | most are short, few are long |
| `{value: <expression>, unit: ms or s, default: 5s, max: 2m}` | a number of the scenario or of an earlier answer; not in `think` |
| `{uniform: 1s-5s, force: true}` | a range that `--pauses` leaves alone |

- `max` is required and at most 10m, `min` is 0 by default; a length outside them becomes the bound.
- A `value` that is no number or is negative becomes `default`; without one the step fails with `pause_value_invalid`. A value
  above `max` is cut and counted as `limit` in `flow_nodes`.
- `run --pauses off`, `x0.5`, `x2` (or `pauses` of a run profile) multiplies every pause, except those with `force: true`,
  `pace`, waits before retries and WebSocket messages. The summary carries `pause_factor`, and a comparison with a run at other
  pauses says so.

**Defaults of steps.** `defaults` in `x-capacitylab-load` of the document, a workflow, a block or a step apply to all steps
under it:

```yaml
x-capacitylab-load:
  defaults:
    timeout: 5s
    headers: {Accept-Language: en, Authorization: {value: "Bearer {$inputs.token}", source: shop}}
workflows:
  - workflowId: buy
    x-capacitylab-load: {defaults: {timeout: 10s}}
    steps: [{stepId: ping, operationPath: ..., x-capacitylab-load: {defaults: {headers: {Accept-Language: null}}}}]
```

- Fields: `headers`, `query`, `timeout` (a duration), `maxResponseBytes`, `pause`, `retry` (both as in 3.15) and `onError`.
- The nearest level wins. `headers` and `query` merge by name, header names in any case; other fields are replaced whole.
  `null` drops what was inherited. The step's own `parameters`, `timeout`, `x-capacitylab-client` and `onError` win over all.
- `{value, source}` sends the header to one target only. A secret needs `source` when the document has several.
- A default reads `$inputs`, never `$steps`. A field that does not suit a step (`retry` of a WebSocket, a header of a workflow
  call) is not inherited by it.
- `x-capacitylab-load.client` is another way to write `defaults.pause` and `defaults.retry` of the document; not both at once.

### 3.18 Steps over other protocols

A step may talk to its target over a protocol other than HTTP. The document names such targets in
`x-capacitylab-load.endpoints`; the step names the protocol in its own `x-capacitylab-load` block and has no
`operationPath`, `requestBody` or `parameters`. A document whose every target is an endpoint needs no
`sourceDescriptions` and no `--target`; `--target <name>=<url>` replaces the address of one endpoint.

```yaml
x-capacitylab-load:
  endpoints:
    billing: {url: "tls://billing.example.com:7443", connectTimeout: 5s}
# a step
- stepId: charge
  x-capacitylab-load:
    socket:
      target: billing
      framing: {until: "\r\n"}
      messages:
        - {send: "AUTH {$inputs.user}\r\n", expect: {contains: "OK"}, timeout: 2s}
        - {send: {hex: "0a 01 ff"}, expect: {any: true}}
      failWhen: {code: {between: ["ERR ", " "]}, in: ["100", "101"]}
  outputs:
    ref: {context: $response.body, type: between, selector: {left: "REF=", right: ";"}}
```

What holds for every protocol:

- These steps run only on your own machine, with the local Blood engine. A cloud run is refused with `local_only`
  before anything is charged.
- `outputs`, `successCriteria`, `client.retry`, pauses, conditions, loops and `$inputs`/`$steps` values work as in an
  HTTP step. The answer is `$response.body`: JSON, or text, or `{hex: "..."}` when a message is not UTF-8;
  `$response.messages` is the list of all messages of the step. `$statusCode`, `$response.header`, cookies and the
  HTTP settings (`auth`, `redirects`, `timeouts`, `expectedStatuses`, `defaultChecks`) do not exist there: the step
  itself judges whether the exchange succeeded.
- A credential is `{secret: NAME}` in the endpoint, never a literal and never part of the url.
- `connection: <name>` keeps the connection to the end of the iteration, and the next step with the same name goes on
  in it (at most 16 names). Without it a step opens its own connection, or takes one of the endpoint's `pool`:
  `{size, idleTimeout: 60s, waitTimeout: 5s}`. `size` is for the whole run and defaults to the largest number of
  iterations in flight; a step that waits longer than `waitTimeout` fails with `pool_wait`.
- The summary row of the step has `wire: {sent, received, bytes_out, bytes_in, opened, codes}`: messages, bytes, opened
  connections and up to 16 protocol codes, the rest under `other`. Reasons of a failure are `no_response`, `timeout`,
  `closed_early`, `auth_failed`, `protocol_error`, `message_too_large` (over 1 MiB) and `pool_wait`. The text of a
  server's error is not stored: it may hold data.

#### `socket`: your own protocol over TCP or TLS

`framing` says how a received message ends, exactly one of: `until` (a mark of 1 to 16 bytes, text, `{hex}` or
`{base64}`), `length` (a prefix of 1, 2 or 4 bytes; `endian: big | little`, `includesHeader: false`), `size` (that many
bytes, up to 1 MiB), `close: true` (the server closes) or `silence` (no bytes for 10ms to 5s; the silence itself is not in
the latency). The mark and the prefix are not part of `$response.body`. What you send goes as written, nothing is added,
except that `{protobuf}` gets its `length` prefix: its size is not known beforehand.

`messages` (1 to 64) go in order. `send` is text, `{hex}`, `{base64}` or `{protobuf: <value>}` with
`codec: {protobuf: {schema, send, receive}}` of the step (as in 3.13). `expect` waits for a message received after this
entry began: `{contains}`, `{exactly}`, `{hex}`, `{pointer, equals}` or `{any: true}`; other messages are counted and
skipped. `timeout` is 1ms to 600s, 10s when not named. `hold` waits with the connection open. `close: write` ends our side
and goes on reading (`tcp://` only). `failWhen` cuts a code out of every message and fails the step with
`protocol_error` when the code is `in` the list, or not in `notIn`; codes are counted in `wire.codes`.

#### `redis`: Redis and Valkey

```yaml
x-capacitylab-load:
  endpoints:
    cache: {url: "rediss://cache.example.com:6380", username: app, password: {secret: CACHE_PASSWORD}, database: 2, pool: {size: 50}}
# a step
x-capacitylab-load:
  redis:
    target: cache
    commands:
      - [HINCRBY, "cart:{$inputs.user}", items, 1]
      - [EXPIRE, "cart:{$inputs.user}", 3600]
```

The endpoint takes `username`, `password`, `database` (0 to 15), `resp: 2 | 3` (2), `connectTimeout` (5s), `readTimeout`
(3s; `timeout` of a step replaces it), `pool` and `allowDangerous`. The step always works on a connection of the pool
unless it names its own `connection`. Signing in happens when a connection opens, outside the time of a step.

- `commands`: 1 to 100 commands of 1 to 1024 arguments, sent in one write. An argument is text, a number or a boolean. The
  command itself is a literal word.
- `$response.body` is the reply of a single command, or the list of replies: text, number, `null`, list, object (a map of
  `resp: 3`), `{base64}` for bytes that are not UTF-8. An integer beyond 2^53 is text.
- An error reply fails the step with `protocol_error`; its first word (`WRONGTYPE`, `MOVED`) goes to `wire.codes`, the other
  commands of the step still run. `MOVED` is not followed. `wire.commands` has the time to the reply of each command of
  a pipeline, counted from the start of the step.
- After a timeout the connection is closed: a late reply never reaches another step.
- Commands that hold their connection (`BLPOP`, `XREAD … BLOCK`, `SUBSCRIBE`, `MULTI`, `WATCH`, …) need `connection`.
- `FLUSHALL`, `FLUSHDB`, `CONFIG`, `KEYS`, `SHUTDOWN`, `DEBUG`, `SCRIPT`, `REPLICAOF` and `MIGRATE` are refused unless
  `allowDangerous` of the endpoint names them.

#### `udp`: a datagram and its answer

```yaml
udp: {target: probe, send: {hex: "0001 0100"}, expect: {any: true}, match: {offset: 0, length: 2}, timeout: 500ms, retries: 2}
```

The endpoint is `udp://host:port` and has no settings. `send` and `expect` are those of `socket`. `match` says where
an identifier of 1 to 16 bytes stands in both the request and the answer, so many requests share one port; without it
each waiting request has a port of its own. `timeout` (1s) is for one attempt, `retries` (0 to 5) send the same bytes again.
`maxBytes` is 1200 by default and 8192 at most.

`wire.counts` has `lost` (no answer to any attempt), `retried` and `late` (an answer that came after the step had failed, or a second one to a repeated datagram;
it does not turn the step into a success). An unreachable port is `no_response`. A step without `expect` succeeds as soon
as the datagram is sent: whether it arrived is unknown, it has no latency, is counted as `untimed`, and an SLO on the
latency of such a step is refused.

#### `mqtt`: devices and brokers

```yaml
x-capacitylab-load:
  endpoints:
    broker: {url: "mqtts://broker.example.com", username: devices, password: {secret: MQTT_PASSWORD}}
# the steps of a workflow, one action in each
- stepId: in
  x-capacitylab-load:
    mqtt: {target: broker, connect: {clientId: "dev-{$inputs.id}", keepAlive: 60s, will: {topic: "gone/{$inputs.id}", payload: x, qos: 1}}}
- stepId: listen
  x-capacitylab-load:
    mqtt: {target: broker, subscribe: [{filter: "cmd/{$inputs.id}/#", qos: 1}]}
- stepId: report
  x-capacitylab-load:
    mqtt: {target: broker, publish: {topic: "tele/{$inputs.id}", payload: {t: 21.5}, qos: 1}}
- stepId: command
  x-capacitylab-load:
    mqtt: {target: broker, expect: {topic: "cmd/+/set", when: {pointer: /mode, equals: eco}, timeout: 5s}}
```

The url is `mqtt://`, `mqtts://`, `ws://` or `wss://`; over WebSocket it may have a path and a query, and the endpoint
takes `headers`. The steps of a workflow share one connection to the target; `connection: <name>` opens another one.

- `connect`: `clientId` (made up when absent; `check` warns about one without an expression, because the broker
  disconnects a client when another one comes with the same id), `username` and `password` as values (or both at the endpoint),
  `cleanSession` (true), `keepAlive` (60s, `0` turns pings off), `timeout` (10s), `will: {topic, payload, qos, retain}` and
  `keep: iteration | user`. `disconnect: true` says goodbye, `abort: true` drops the connection, so the broker sends
  the will. A connection left open says goodbye at the end of the iteration.
- `publish`: `topic`, `payload` (JSON, text, `{hex}`, `{base64}`), `qos` 0 to 2, `retain`, `timeout` (10s). The time of the
  step lasts to the broker's confirmation; `qos: 0` has none, so such a step is counted as `untimed`.
- `subscribe`: 1 to 32 filters. A filter that the broker refuses fails the step; a lower QoS than asked is counted as
  `qos_downgraded` in `wire.codes`. `tally`, `capture` and `answer` work on every message of the subscription.
- `expect`: a message by a topic filter and `when`, `count` of them, `timeout` (10s). Messages that came before the step
  and were not taken count too: up to 256 messages and 1 MiB wait per connection, the oldest go first
  (`wire.counts.dropped`). `mode: later` with `name` does not hold the workflow; `await: <name>` takes the result.
- MQTT 5 is `connect: {version: "5"}`. It opens `sessionExpiry`, `receiveMaximum`, `userProperties`, `contentType`,
  `messageExpiry`, `responseTopic`, `correlationData`, `noLocal`, `retainAsPublished` and `subscriptionIdentifier`. Shared
  subscriptions `$share/<group>/<filter>` work in both versions if the broker has them.

`timeline[].mqtt_open` is the number of open sessions each second.

#### `sql`: PostgreSQL

```yaml
x-capacitylab-load:
  endpoints:
    db: {connection: {secret: DATABASE_URL}, statementTimeout: 2s, pool: {size: 40}}
# a step
x-capacitylab-load:
  sql:
    target: db
    query: "select id, total from orders where user_id = $1 and state = $2"
    params: [{int8: $inputs.user}, paid]
    expect: {rows: {min: 1}}
```

The endpoint is either `connection: {secret: NAME}`, a whole `postgres://user:password@host:5432/db` in a secret, or
`url` with `username`, `password: {secret}` and `database`. The connection uses TLS and checks the certificate;
`?sslmode=disable` in the address turns TLS off, and `require` is refused because it does not check who answers.

- `pool.size` is required and counts for the whole run, however many threads there are. Set it to what the application has:
  a load through 500 connections measures another database. The pool opens before the load starts and the run stops if it
  cannot (`warm: false` opens it on demand). `pool.init` is 1 to 8 statements run once on every new connection. A
  connection idle for longer than `pool.check` (30s, `0` turns it off) is checked before a step takes it. `pool.mode: user` gives
  every user of the closed model a connection of its own for all iterations and needs the `user` block of the workflow;
  `size` is then the number of users.
- `query` is text up to 64 KiB or `{file: queries/orders.sql}`, a file inside LOAD/. A value never goes into the text: write
  `$1` and put the value into `params`. A parameter is a plain value whose type the server derives, or `{type: value}`:
  `int2 int4 int8 float4 float8 numeric bool text uuid date timestamptz json jsonb bytea`; a list is an array of the type.
- `batch: [[...], [...]]` runs one statement with up to 1000 sets in one round trip. `prepare: unnamed` is for PgBouncer in the
  transaction mode. `maxRows` (1000) is how many rows a step keeps, the rest are read and only counted. `fetchSize` reads
  in portions. `timeout` replaces `statementTimeout`: after it the query is cancelled on the server too.
- `$response.body` is `{rows: [{column: value}], count, affected, command, truncated}`. `int8` beyond 2^53 and `numeric` are
  text, `bytea` is `{base64}`. Columns with the same name get `_2`, `_3`.
- `expect: {rows, affected, column: {name, equals}}` fails the step with `unexpected_result`. An error of the server is
  `sql_error`, `serialization_failure` or `deadlock`; its SQLSTATE is in `wire.codes`, its text is not stored: it may hold data.

`transaction` on a step with `steps` puts `begin` and `commit` around them, on one connection:

```yaml
- stepId: pay
  x-capacitylab-load:
    transaction: {target: db, isolation: repeatable read, retry: {on: [serialization, deadlock], attempts: 3}}
    steps:
      - stepId: take
        x-capacitylab-load:
          sql: {target: db, query: "update accounts set sum = sum - 1 where id = $1", params: [{int8: $inputs.user}], expect: {affected: 1}}
```

`isolation` is `read committed`, `repeatable read` or `serializable`; `readOnly: true`; `end: rollback` never commits. A failed
`sql` step rolls the transaction back, and so does leaving the block before its end. An HTTP step inside is allowed with a
warning: the locks wait for it. `retry` repeats the whole block, only after
the named failures. The summary has rows `pay_begin` and `pay_commit` with their own time.

`pools[]` of the summary has the size, the most connections open at once, and how many steps waited for one and how long.
When a tenth of the steps waited, the report says that your pool set the limit, not the database.

#### `kafka`: records into a topic

```yaml
x-capacitylab-load:
  endpoints:
    log:
      brokers: ["tls://k1.example.com:9093", "tls://k2.example.com:9093"]
      sasl: {mechanism: scram-sha-512, username: app, password: {secret: KAFKA_PASSWORD}}
# a step
x-capacitylab-load:
  kafka:
    target: log
    produce: {topic: orders, key: "{$inputs.id}", value: {id: $inputs.id}, headers: [["source", "load"]]}
```

- `brokers` lists every broker of the cluster under the address that the cluster advertises: the generator connects to nothing
  else, and a cluster that names another address stops the run before the load (`address_not_allowed`). `--target` does
  not replace a list of brokers.
- `acks`: `all` (default), `1`, or `0`, which has no answer, so its steps are counted as `untimed`. `linger` (5ms, `0` turns it
  off) and `batchBytes` (16384) set how records are put together. A batch belongs to one thread of the generator. The time
  of a step runs from the moment its batch is sent to the acknowledgement; the wait in the batch is apart, in
  `wire.commands.linger`, and `wire.counts.batches` is the number of batches.
- `value` is JSON, text, `{hex}`, `{base64}` or `null`, a tombstone. A record with a `key` goes to the partition that the Java
  client would choose; without one, batches take the partitions in turn; `partition` names it.
- `sasl.mechanism` is `scram-sha-256`, `scram-sha-512` or `plain`, and `plain` needs `tls://`. A topic that does not exist stops
  the run: the generator does not create topics. Records are not compressed.
- After a lost connection or a new leader the batch is sent again until `timeout` (30s), so a record can be in the topic twice.
  `wire.counts.retried` counts these batches. An error of a broker is in `wire.codes` by its name in the protocol.
- `$response.body` is `{topic, partition, offset}`.

`expect` waits for a record, for example to see that a pipeline has carried it through:

```yaml
x-capacitylab-load:
  kafka:
    target: log
    expect: {topic: orders-done, key: "{$inputs.id}", when: {pointer: /status, equals: paid}, header: {source: load}, timeout: 60s}
```

- At least one of `key`, `header` and `when` is needed; all of those given must hold. Of a repeated header the last one counts.
  A step takes its record: another step does not get it again, so make the key unique for each iteration.
- The generator reads the topic from its end at the start of the run, all partitions, one reader per machine, without a consumer
  group: the groups of the cluster do not change. It reads uncommitted records of transactions too. Up to 8 topics and 256
  partitions.
- A record that came before the step counts: the last 10 000 records and 60 s are kept, and the ones that were dropped are in
  `wire.counts.evicted`. In a topic with other traffic start the `expect` right after the `produce`. `wire.counts.consumed` is how many records
  were read.
- The latency ends when the generator has read the record. `wire.commands.lag` is how long the reader had been behind the end
  of the partition; over 5 s the step is counted in `wire.counts.lagged` and the run warns that the generator did not keep up.
  Records that the broker deleted before they were read are skipped: reading goes on from the end of the partition, the run
  warns, and `wire.counts.offset_resets` is how many times it happened.
- `$response.body` is `{topic, key, value, headers, partition, offset, timestamp}`; a tombstone has `value: null`. Batches packed with
  gzip are read; snappy, lz4 and zstd fail the step with `unsupported_codec_snappy` and so on in `wire.codes`.

#### `type: between`

`{context: $response.body, type: between, selector: {left, right}}` takes the text between two marks, in HTTP steps
too. The right mark is looked for after the left one and letter case matters. An empty `left` is the start of the
text, an empty `right` its end; both empty is refused. Without one of the marks nothing is found.

### 3.19 Cloud services: `aws`, `pubsub`, `s3`

A step with one of these keys is an ordinary signed HTTPS request that is written for you (the Blood engine): no
`operationPath` and no `requestBody`. The source is the address of the service, `auth` signs the request:

```yaml
# x-capacitylab-load:
#   secrets: [AWS_ID, AWS_KEY]
#   sources:
#     orders: {auth: {type: aws-sigv4, service: sqs, region: eu-west-1, accessKeyId: {secret: AWS_ID}, secretAccessKey: {secret: AWS_KEY}}}
# the steps of a workflow, one call in each
- stepId: resize
  x-capacitylab-load:
    aws: {target: functions, lambda: {function: resize, qualifier: live, event: {id: $inputs.id}}}
- stepId: send
  x-capacitylab-load:
    aws: {target: orders, sqs: {queue: "https://sqs.eu-west-1.amazonaws.com/1/orders.fifo", messages: [{body: {id: $inputs.id}, groupId: a}]}}
- stepId: write
  x-capacitylab-load:
    s3: {target: bucket, put: {key: "load/{$inputs.id}", bytes: 5MiB}}
```

| Key | Calls | Fails at status 200 |
|---|---|---|
| `aws.lambda` | `function`, `qualifier`, `invocation: RequestResponse \| Event \| DryRun`, `event` | the function threw: `function_error` |
| `aws.sqs` | `queue`, 1-10 `messages: {body, groupId, deduplicationId, delaySeconds, attributes}` | a message was refused: `partial_failure:<how many>` |
| `aws.sns` | `topic`, 1-10 `messages: {body, subject, groupId, deduplicationId, attributes}` | the same |
| `aws.kinesis` | `stream`, 1-500 `records: {data, partitionKey}` | the same |
| `aws.eventbridge` | 1-10 `events: {source, detailType, detail, bus, resources}` | the same |
| `pubsub` | `publish: {topic, messages: {data, attributes, orderingKey}}`, `pull: {subscription, maxMessages}`, `acknowledge: {subscription, ackIds}` | - |
| `s3` | `list: {prefix, delimiter, maxKeys, continuationToken}`, `get: {key, range}`, `put: {key, file \| bytes, contentType}`, `copy: {key, from}`, `delete: {key}`, `upload: {key, bytes, partSize, parallel}` | `copy` or the end of `upload` answered with an error: `s3_error:<code>` |

- More than 8 different numbers of refused messages are counted together as `partial_failure:many`.
- `auth.service` is `lambda`, `sqs`, `sns`, `kinesis`, `events` or `s3`; `check` names a wrong one. Pub/Sub takes
  `auth: {type: oauth2, ...}`.
- A message is text as it is, any other JSON is sent as its text. Kinesis and Pub/Sub get it as base64.
- A name that ends in `.fifo` needs `groupId` in every message. Without `deduplicationId` every message sent gets its
  own, retries included: with a repeated one the broker drops the message and answers with success. To make a retry
  safe, write your own, e.g. `$inputs.id`.
- `s3.bucket` puts the bucket into the path (`https://s3.eu-west-1.amazonaws.com/<bucket>/<key>`, MinIO and others);
  without it the bucket is in the host of the source. `bytes` (up to 100MiB) is a generated object: its bytes are the
  same in every run and take no memory per request. Over https they are not signed (`UNSIGNED-PAYLOAD`); over http
  every request hashes the whole object. `file` is a binary name of `data`.
- `s3.upload` writes a large object in parts:

  ```yaml
  - stepId: backup
    x-capacitylab-load:
      s3: {target: bucket, upload: {key: "load/{$inputs.id}", bytes: 200MiB, partSize: 8MiB, parallel: 4}}
  ```

  `bytes` is up to 5GiB, `partSize` 5MiB to 100MiB (8MiB), `parallel` 1 to 16 (4), and an upload has at most 600 parts: over
  4.6GiB take a larger `partSize`. The step becomes a block of the requests `<step>_create`, `<step>_part` and
  `<step>_complete`; the time of the whole upload is the group `<step>`. `$steps.<step>.outputs.etag` is the ETag as the
  store wrote it, quotes included, `$steps.<step>.outputs.parts` the number of parts. A part is sent again up to 3 times
  (`x-capacitylab-client.retry` of the step changes it); parts wait for a place of `maxConcurrency` (3.11). The last request
  waits up to 5 minutes, and an error in its body fails it at status 200.
- An upload the iteration has not finished, whatever ended it, is aborted (`AbortMultipartUpload`, 3 tries): the parts of an
  unfinished upload stay in the store and cost money. The report counts these requests apart, and prints the address and the
  upload id of one it could not abort. If the run was stopped before the store answered the first request, the engine does not
  know the id: a lifecycle rule `AbortIncompleteMultipartUpload` on the bucket covers that and a crash of the generator.
- A call without its own success condition expects 200; `Event` 202, `DryRun` and `delete` 204, `get` with `range` 206.
- A direct Lambda call goes past the API gateway and its limits, and the report says so. The hosts belong to the
  provider: a cloud run needs them allowed for your key, and the provider's load-testing policy is yours to follow.

## 4. The x-capacitylab-load block

| Key | Required | Rule |
|---|---|---|
| `schema` | yes | `"capacitylab.workload-arazzo/1"` |
| `model` | yes | `{kind: open, nominalRate: <n>, arrivals?: uniform \| poisson}`; `n` > 0 in steps of 0.001, at most 1,000,000 workflow iterations/s; the default `--rps`; `arrivals` spaces the iterations (7.5). Or a fixed population: `{kind: closed, users: <1-2500>, maxRate: <n>, think?: 2s \| 500ms \| 1s-5s, rampUp?: 30s}` (7.3) |
| `mix` | yes | `{<workflowId>: <integer 1-1000>}` for every workflow (structured: every root), nothing else. `{workflow: search, weight: 20, inputs: {q: ...}}` instead of the number runs another workflow of the document under this name (7.5) |
| `objective` | yes | `{kind: none}`. `{kind: preset, ...}` is accepted and ignored by the CLI |
| `units` | yes | `{<workflowId>: {one: "order", many: "orders"}}` for every workflow in `mix`; each 1-40 characters |
| `correlation` | yes | exactly `{loadRunIdHeader: "x-capacitylab-load-run-id", profile: "capacitylab_target_telemetry", traceContext: "w3c"}` |
| `inputs` | no | `{<workflowId>: {<input>: <generator>}}` (4.1) |
| `secrets` | no (default `[]`) | exactly the set of secret names bound in `inputs` |
| `checks` | no | `{<workflowId>: {<stepId>: [<check>, ...]}}`, at most 50 per step (4.2) |
| `businessRefusals` | no | `{<workflowId>: {<stepId>: [<refusal>, ...]}}`, at most 10 per step (4.2) |
| `limits` | no | `{<workflowId>: {<stepId>: {maxResponseBytes: 1024-67108864}}}`: the largest JSON body the step parses for criteria and outputs; a larger body fails the step |
| `stepOperations` | no | `{<workflowId>: {<stepId>: <operationId>}}` (3.10) |
| `slo` | no | `{default?, workflows?: {<workflowId>: part}, aggregate?}`; part `{latency?: {percentile: p50 \| p90 \| p95 \| p99, maxMs: <int>}, errorRatio?: 0-1}` (`0` is refused). Used only by `--stop-when slo` and by a capacity search without `--slo` (aggregate, else default). A run with no condition on errors is judged by 5 %; `errorRatio: 1` turns that off |
| `stop` | no | when the run stops itself on an SLO breach (7.1) |
| `runs` | no | named run profiles: schedule, `maxVUs`, stop conditions and release gate of each run (7.2) |
| `region` | for cloud runs | where the load comes from: the generator's region, a three-letter code such as `"fra"`. No default: a cloud run without it (and without `--region`) does not start, and `check` warns. Not part of the scenario digest: another region is the same scenario. The list: [access.md](/docs/access.md#regions) |
| `regions` | instead of `region` | load from several regions at once, split by weight: `{ fra: 60, iad: 30, sin: 10 }` (or `--regions fra:60,iad:30,sin:10`). Either `region` or `regions`, not both. Not part of the scenario digest. Rules and limits: [access.md](/docs/access.md#several-regions-at-once) |
| `machines` | no | how many equal machines of one region share a cloud run, 1-8; also in a profile (stronger than the document) and as `--machines` (stronger than both). Without it the service takes as many as the load needs. More is allowed and costs more, fewer than needed is refused (`machine_too_small`). `check --engine blood` then warns to let the load through a WAF, and names the longest average iteration when the plan reaches the limit of iterations at once. Not together with `regions`. Works on the Blood engine only. Before such a run the CLI shows the price and asks; without a terminal give `--max-price`. Not part of the scenario digest |
| `machineSize` | no | CPUs of a generator machine: `1`, `2` or `4`; also `--machine-size`, which is stronger. Without it the service takes the smallest that carries the load, and `check` names what set the size. A larger one is allowed and costs more; one too small is refused before the charge (`machine_too_small`, with `machine_size_needed`), never replaced. Goes with `machines` and `regions`: every machine has this size. Not part of the scenario digest |
| `telemetry` | no | live export of cloud runs to your user's OTLP receiver: `otlp.endpoint` (https), `otlp.headers` whose values are secrets (`{api-key: {secret: OTLP_API_KEY}}`), `traces.exportRatio` and `traces.propagateSampled`; `otlp.temporality`, `otlp.interval`, `serviceName`, `attributes`, `metricPrefix`, `metrics` and `traces.enabled` choose what is sent, `otlp.tls` and `otlp.allowPrivateAddress` reach a receiver of your own network, `required` and `maxLoss` stop a run the receiver does not get, `events` says where the events of the run go (Blood engine). A list of up to three named receivers is allowed. Not part of the scenario digest. Everything about it: [otel.md](/docs/otel.md) |
| `serverMetrics` | no | queries to your user's Prometheus over the time of the run, so the report shows what the servers did while the target slowed down: `url` (public https for a cloud run), `token`, `basic` or `headers` with secrets, 1 to 16 `queries`. Not part of the scenario digest. Everything about it: [monitoring-setup.md](/docs/monitoring-setup.md#server-metrics-in-the-report) |
| `lint` | no | advice of `check` and notes of the report turned off: `{<code>: "<reason>"}` (8.1). Not part of the scenario digest |
| `preview` | no | capabilities whose format may still change that this scenario uses, by id ([7.10](#710-capabilities-in-preview)). Not part of the scenario digest |
| `links` | no | links of the report to your user's systems: `{trace: "https://tempo.example.com/trace/{trace_id}", logs: "https://logs.example.com/?run={run_id}&from={from}&to={to}"}`. `https` only, at most 1,024 characters, the host written out; `{trace_id}`, `{run_id}`, `{step}`, `{stage}`, `{from}`, `{to}` (Unix time in ms) are replaced and encoded. A shared page has no such links. Not part of the scenario digest |
| `environments` | no | where the scenario runs, by name, for `--env <name>` ([7.9](#79-environments)). Not part of the scenario digest |
| `samples` | no | `true` or `{format, share, only, steps, fields, maxBytes, split}`: a local run also writes every request to a file (`--samples <path>` for one run; [results.md](/docs/results.md), "The file of raw requests") |
| `apdex` | no | `{satisfied, tolerated, at_least}`: the share of fast answers in the report and a limit for the index; `satisfied` and `tolerated` also on a step ([results.md](/docs/results.md), "Apdex") |
| `detail` | no (default `false`) | `true` writes the file of details beside the summary of a local run: a row for every second, step and stage, with its histogram (`--detail <path>` for one run; [results.md](/docs/results.md), "The file of details") |
| `allowOverlap` | no (default `false`) | `true` lets a cloud run start while another run of the key loads the same host (`--allow-overlap` for one run). Without it the second run is refused with `409 host_busy`. Both runs are marked `overlapped` and left out of automatic comparison ([results.md](/docs/results.md)) |
| `setup`, `teardown` | no | a `workflowId` run once before the load (the load waits for it) and once after it, or a list of up to 16 with their own time limits (7.4) |
| `background` | no | `{<workflowId>: {rate: <n>}}`, at most 8: workflows outside `mix` at their own iterations/s for the whole run, reported apart (7.4) |
| `client` | no | defaults for the steps: `pause` and/or `retry` (3.15) |
| `execution` | no | structured workflows only (3.11) |
| `rooms` | no | `{<workflowId>: {size: 2-64}}`, at most 8: each iteration is a room of `size` members (3.13) |
| `sources` | no | `{<sourceDescription name>: {<setting>: ...}}`: settings of one target (4.3) |

Other keys are refused. Keys of `units`, `inputs`, `checks`, `businessRefusals`, `limits` and
`stepOperations` must name existing workflows and steps.

### 4.1 Input generators

| Generator | Produces per iteration |
|---|---|
| `{kind: row, data: <name>, order: random \| sequential}` | one row of a CSV/JSON data file. Read one column as `$inputs.<input>#/<column>` (the whole row cannot be sent). `random`: uniform, with repeats. `sequential`: file order, cycling, counted per workflow across the whole run: machines and regions of one run never take the same row while rows last. `order: once` and `shuffle`, `onExhausted`, `scope`, `count`, `all` and `groupBy`: "Rows used once, per user, in batches" below |
| `{kind: secret, name: <SECRET_NAME>}` | the secret value (section 6) |
| `{kind: uuid}` | a random UUID v4 |
| `{kind: iteration}` | the 0-based iteration number of this workflow (integer) |
| `{kind: user}` | the 0-based number of the virtual user (integer): the same in every iteration of one user, unique across machines. Closed model only (7.3); 0 in `--smoke` and in setup |
| `{kind: userIteration}` | the 0-based number of this user's iteration (integer) |
| `{kind: counter, start: 5000, step: 1, pad: 8}` | the next number of a row without a table: `start + step × n`. `scope: run` (default): `n` is the iteration number of this workflow, so numbers never repeat across machines; `user`: this user's own iteration (closed model); `iteration`: how many times this iteration has read it, a new number in each step. With `max`, `onMax` is `fail` (default: the iteration fails with `counter_exhausted` and sends nothing), `wrap` (starts over) or `stop` (the run ends softly, reason `data_exhausted`). Numbers are unique, not gapless: a failed iteration keeps its number |
| `{kind: random, min: <int>, max: <int>, pad: <1-20>}` | a uniform random integer in `[min, max]` (bounds ±10^15). With the optional `pad` it is a string of at least `pad` digits with leading zeros (`7` → `"007"`), and `min` must be ≥ 0 |
| `{kind: random, ..., distribution: normal \| exponential \| zipf}` | integers that come up unevenly, always within `[min, max]` (needs the Blood engine). `normal`: `mean` and `stddev`. `exponential`: from `min`, with `mean`. `zipf`: the lowest most often, `zipf: 0.5-2` (default 1), at most 1,000,000 values. Values outside the bounds are drawn again, so a `mean` near a bound shifts |
| `{kind: naughty, sets: [unicode, control, numbers, markup, paths], order: sequential \| random}` | one of 229 strings that break applications: blanks, control characters, long and right-to-left text, numbers at a limit, quotes, markup, paths (needs the Blood engine). All sets by default. The summary and the journal name the string by its number; `naughty` counts the failed requests of each |
| `{kind: random, min: 1, max: 100, digits: 2, as: string}` | a random decimal with at most `digits` (0-9) digits after the point, both ends included; `as: string` always prints all of them: `"10.50"` |
| `{kind: string, length: 12, charset: alnum}` | random text; `length` is a number or `[from, to]` up to 4,096 characters; `charset`: `alnum` (default), `alpha`, `digits`, `hex`, `lower`, `upper`, `unicode`, or your own characters in `chars` |
| `{kind: bytes, size: 32, encoding: base64url}` | 1-3,072 random bytes as `hex`, `base64` or `base64url` text |
| `{kind: choice, values: [card, sbp], weights: [70, 30]}` | one of up to 1,000 values of any JSON, or of an array output `values: "$steps.<stepId>.outputs.<name>"`; `weights` are optional integers; `unique: 2` gives a list of two different ones |
| `{kind: fake, type: person, locale: ru}` | plausible data of nobody. `person` is an object: `$inputs.p#/first_name`, `middle_name` (ru), `last_name`, `full_name`, `gender`, `email`, `phone`, `birthdate`, `username`, all of one person; `address` has `country`, `city`, `street`, `house`, `postcode`. The other types are one text: `first_name`, `last_name`, `full_name`, `email`, `phone`, `username`, `city`, `street`, `postcode`, `country`, `company`, `job`, `word`, `sentence`, `paragraph`, `url`, `ipv4`, `ipv6`, `user_agent`, `card`, `iban`, `birthdate`, and with `locale: ru` also `inn`, `inn_org`, `kpp`, `ogrn`, `snils`. An email and a username carry the number of the iteration and a mark of the run, so they never repeat; `domain: load.example.com` replaces `example.com` and `example.org`. Phones are from numbers nobody has (555-01xx, +7 5xx), cards are published test numbers, addresses are of documentation ranges. `unique: true` for `phone` gives every iteration its own number, 79,200 of them (100,000,000 for ru), then the step fails; for `email` and `username` it changes nothing. INN, OGRN and SNILS have right control digits and may belong to somebody: do not send them to real outside services. Needs the Blood engine |
| `{kind: pkce}` | the one-time values of an OAuth sign-in with a code (RFC 7636): `#/verifier`, `#/challenge` (S256), `#/method`, `#/state`, `#/nonce`, new in every iteration and hidden in reports. Turn redirects off on the step that gets the code and read it with `transform: [{url: {param: code}}]` from `$response.header.Location`; the `redirect_uri` need not be a target. Needs the Blood engine |
| `{kind: totp, secret: "$inputs.account#/seed", digits: 6, period: 30, algorithm: sha1}` | a one-time code (RFC 6238) from a Base32 key; spaces and case do not matter. `digits` 6-8, `period` 1-300 s, `sha1`, `sha256` or `sha512`, `offset` shifts the clock by up to 300 s; `counter: <value>` in place of `period` gives HOTP (RFC 4226). The code is computed for every attempt, a retry too. With less than 2 s of the window left the request waits for the next one (`waitForWindow: false` turns it off): that is time of the iteration, not of the answer. The code is a secret in the report. One key for all users gives them one code: `check` warns. A clock more than 5 s away from the target's `Date` is the warning `clock_skew`. Needs the Blood engine |
| `{kind: date, from: <days>, to: <days>, format: date \| datetime \| unix \| unix_ms}` | the current UTC time plus a uniform random whole number of days in `[from, to]` (±36,500; all fields optional: `from` defaults to 0, `to` to `from`). `date`: `2026-12-05` (default), `datetime`: `2026-12-05T14:03:27Z`, `unix`: seconds, `unix_ms`: milliseconds (integers) |
| `{kind: template, parts: [...]}` | 1-20 parts joined: literal strings and whole `$inputs.<x>` of `uuid`/`iteration`/`user`/`userIteration`/`random`/`date` inputs; at most 256 characters |
| `{kind: pick, from: "$steps.<stepId>.outputs.<name>"}` | a random element of an array output; usable only in steps after `<stepId>`. `skew` and `weight` as for a `row` below |
| `{kind: setup, from: "$steps.<stepId>.outputs.<name>", pick: true}` | an output of the setup workflow (7.4), the same in every iteration; with `pick: true` a random element of an array output. `workflow: <workflowId>` names the setup when several have such an output (7.4) |

`counter`, `string`, `bytes`, `choice` and `random` with `digits` or `as` need the Blood engine. Random values are drawn from the
seed of the iteration: do not use them as keys or passwords of real systems.

**Facts of the run.** Read-only values for any place a reference goes (needs the Blood engine): `$run.id`, `$run.name` (the
workflow's name), `$run.started_at` (start of the load, RFC 3339), `$run.stage.id` and `$run.stage.index` (the stage the iteration
started in; `setup`, `teardown`, `background` with index `null` outside the load), `$run.elapsed_ms` and `$run.progress` (0 to 1,
both at the start of the iteration), `$run.region` (`local` offline), `$run.machine` (from 0), `$run.machines`, `$run.iteration`
(never repeats across workflows and machines), `$workflow.id`, `$step.id`. Mark what you create: `"lt-{$run.id}-{$run.iteration}"`.
`$run.progress` is not defined in a capacity search; `check` warns about conditions on progress, time or stage.

**Rows used once, per user, in batches.** A `row` input also takes (needs the Blood engine):

| Field | Values | Meaning |
|---|---|---|
| `order` | `once`, `shuffle` | `once`: file order, no row twice in the whole run, on every machine. `shuffle`: no repeats either, in random order; every round is a new order |
| `onExhausted` | `stop` (default of `once`), `repeat` (default of the others), `skip` | rows ran out: end the run softly (`data_exhausted`; not a failure), start over, or skip the iteration: no request, counted in `outcomes.skipped` |
| `scope` | `iteration` (default), `user`, `step` | how long a row is held. `user`: a user of the closed model keeps his own row, no two users share one. `step`: a new row on every entry of a step, also in a loop; a retry keeps it |
| `block` | 1-10000 | with `scope: user`: so many rows in a row for each user, one an iteration |
| `count` | 1-100 | the value is a list of so many different rows: `$inputs.items#/0/sku`, or the whole list in a JSON body |
| `all` | `true` | the whole table as a list, at most 1000 rows |
| `groupBy` | a column | a "row" is all rows with one value of the column: `$inputs.owner#/key`, `$inputs.owner#/rows/0/id` |

**Rows that come up unevenly.** Live traffic asks for a few products most of the time, and a uniform choice misses the
cache. With `order: random` a `row` takes `skew: {zipf: 1}` (0.5 to 2: the higher, the more goes to the first rows of the
file) or `weight: <column>` (a number, 0 or more; 0 never comes up). A `pick` takes the same, with `weight` as a field of the
element. The summary's `data_skew` shows the share of the 10 most frequent rows.

`check` says when the rows end before the plan does. The summary's `data` shows how many rows each such input used.

**Values one workflow hands to another.** `stores` in `x-capacitylab-load` of the document declares up to 16 queues that all
workflows of a machine share (needs the Blood engine):

```yaml
x-capacitylab-load:
  stores:
    orders: {kind: queue, capacity: 10000, onFull: drop-oldest}
  inputs:
    pay:
      order: {kind: take, store: orders, wait: 5s, onEmpty: skip}
# the step of the workflow that creates orders:
#   x-capacitylab-load: {put: {store: orders, value: $steps.create.outputs.id}}
```

`{kind: take, store: <name>}` takes the oldest value: nobody else gets it. It is taken before the first step that reads the
input and stays the same to the end of the iteration. `{kind: peek, ...}` reads it and leaves it, `{kind: size, store: <name>}`
is the number of values. `wait` (0 to 60s, 5s when not named) is how long an empty queue is waited for, in the order of arrival;
the wait is not in the response time. Then `onEmpty: fail` (default) fails the iteration with `store_empty`, `skip` ends it
without a request, counted in `outcomes.skipped`, and `default: <value>` goes on with that value. `capacity` is 1 to 100,000;
a full queue does what `onFull` says: `drop-oldest` (default), `drop-new`, or `wait`, which holds the step that puts for up
to 5s. All stores of a machine take at most 64 MiB, one value at most `maxValueBytes`. `seed: {data: <name>}` fills the queue with
the rows of a table before the load, `seed: {from: $steps.<stepId>.outputs.<name>}` with the items of a list the setup
returned; machines share the seed without repeats. Each machine has its own queue: what one region puts, another does not see.
`check` refuses a queue nobody puts into or takes from, and a secret in it. The summary's `stores` counts what was put, taken,
dropped and left, and the time of the waits.

**Values by key.** A store of `kind: map` keeps one value per key, such as a token that one workflow renews and the others read
(needs the Blood engine):

```yaml
x-capacitylab-load:
  stores: {tokens: {kind: map, capacity: 100, ttl: 10m, seed: {key: admin, from: $steps.login.outputs.token}}}
  inputs: {browse: {token: {kind: get, store: tokens, key: admin, wait: 5s}}}
# a step that renews it: x-capacitylab-load: {put: {store: tokens, key: admin, value: $steps.refresh.outputs.token}}
```

`key` is up to 256 bytes and may be an expression. A step writes `{store, key, value}`, removes a key with `delete: true`, or adds
to a number with `add: 1`; `as: <name>` makes the new number an output of the step for the steps after it, and no two iterations
of a machine get the same one. The last write wins, and the step goes on when it is done, so its own next step reads the new value.
`{kind: get, store, key}` waits up to `wait` (none by default) for a key that is not there; then `default` or `onMissing`:
`fail` (default, `store_missing`) or `skip`. `random: true` instead of `key` reads any of the keys. The value stays the same to the end
of the iteration. `ttl` (1s to 24h) is how long a value lives after it was written. `capacity` is 1 to 10,000 (1,000 when not
named): a full map drops the key written longest ago. Each machine has its own map, and a background workflow shares its rate
between machines, so a map that only `background` writes is refused in a run from several regions or machines.

**Whether what was sent arrived.** A step can only say that the broker or the service took a message. `deliveries` counts whether
it reached the other end, and how fast (needs the Blood engine and a broker in `endpoints`, so it runs on your own machine):

```yaml
x-capacitylab-load:
  deliveries:
    order:
      key: {pointer: /orderId}
      receive: {mqtt: {target: broker, topic: orders/done}}
      timeout: 60s
# the step that sends, by any protocol:
#   x-capacitylab-load: {delivers: {order: $inputs.orderId}}
```

`key` says where the received message has the key: `pointer` into its JSON body, `property` of MQTT 5 (a user property or a
property of the message), `header` or `messageKey: true` of Kafka. `receive` is `mqtt: {target, topic, qos, version}`, with the
wildcards of MQTT in `topic`, or `kafka: {target, topic}`. The receiver is subscribed before the first request; if it is not within
10s, the run does not start. The time goes from the start of the request to the arrival, both by the clock of this machine. A step
that failed sends nothing here. `timeout` is 1ms to 600s, 60s when not named: later the message is `lost`, and if it comes after
all, it is `late` as well. The iteration does not wait, unless the step says `await: order`: then a lost message fails it with
`delivery_lost`, and a key that is still on its way with `duplicate_key`. The end of the run waits for what is on its way.
The summary's `deliveries` has `sent`, `delivered`, `lost`, `late`, `duplicates` (came again), `duplicate_keys` (sent again
while on its way, not in `sent`), `foreign` (a key nobody sent, only in a run of one machine) and `latency_ms`. A condition
takes `metric: delivery:order` with a percentile, `avg`, `max` or `share`, the share of the lost.

**Values into a file.** What a run received can go to a file, for the next run or a cleanup after it (needs the Blood engine):

```yaml
x-capacitylab-load:
  captures: {orders: {format: csv}}
# a step: x-capacitylab-load: {save: {file: orders, fields: {id: $steps.create.outputs.id, run: $run.id}}}
```

A step writes one row after its last attempt, when it succeeded (`on: failure` or `always` otherwise). Up to 8 files of `jsonl` or
`csv` and up to 32 `fields`, named like columns of a table, so `data` of the next run reads the file as it is; the order of rows is
not promised. All the files of a run take up to 16 MiB together, one file up to its `maxBytes` and `maxRows`; machines share these
limits, and rows over them are counted, not written. A list or an object in a CSV cell is its JSON text. A secret, or a field that
looks like one, is refused. `setup` and `teardown` write no files. An offline run writes `<summary>.<name>.<format>`, or into the
folder of `--captures`; `capacitylab-load captures <run-id> --dir <folder>` brings the files of a cloud run, from all its machines
together. They are kept like the report, for the key of the run only: the public link does not show them. A run that stopped early
keeps what it wrote by then.

**A helper of your own.** A signature by an internal algorithm or a code from a mailbox can come from a small service of yours,
and its time must not get into the result of the target (needs the Blood engine):

```yaml
sourceDescriptions: [{name: shop, …}, {name: signer, …}]
x-capacitylab-load:
  helpers: {signer: {concurrency: 32}}     # run with --target signer=http://localhost:8099
```

Its steps are written like any other: checks, outputs and `client.retry` work, trace headers are sent. Up to 4 helpers. `concurrency`
(1 to 1,000, 32 when not named) is how many requests one machine keeps at the helper at once, the rest wait in order; `check` prints the sum
for several machines, and a run with fewer places than threads takes fewer threads. Requests to a helper are in the summary's `helpers` only:
not in the totals, percentiles, SLO, stages or the search, and a condition of `stop` cannot name them. The time when an iteration had only
requests to helpers open is taken off its duration. An iteration the helper failed is `outcomes.helper_failed`, neither a failure of the target nor
a success; more than 10 % of them give a warning, and so does a helper busy over 90 % of the time. A cloud run reaches a public address only.

An id from a list the previous step returned:

```yaml
      - stepId: list
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1products/get"
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {items: "$response.body#/items"}
      - stepId: product
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1products~1{id}/get"
        parameters:
          - {name: id, in: path, value: "$inputs.picked#/id"}
        successCriteria: [{condition: "$statusCode == 200"}]
    inputs: {type: object, properties: {picked: {type: object}}}
# x-capacitylab-load.inputs.<workflowId>:
#   picked: {kind: pick, from: "$steps.list.outputs.items"}
```

### 4.2 Response checks and business refusals

A check fails the step when it does not hold: `{kind: json_pointer_equals, pointer, expected}`
(any JSON), `{kind: text_contains, expected}` (1-4096 characters), `{kind: body_bytes_equals,
expected}` (integer), `{kind: body_sha256_equals, expected: "sha256:<64 hex>"}`. A HEAD step
has no checks of the body.

Every check of a step runs, even after one has failed, and the summary counts each of them by name.
Any check may also carry:

| Field | Meaning |
|---|---|
| `name` | the name in reports, a constant string of 1-80 characters, unique within the step; without it, the kind and the selector |
| `not: true` | the check passes when the value differs. A body that cannot be read or is not JSON still fails; a missing pointer passes |
| `severity: warn` | the check is counted and reported, but the request does not fail. The default is `fail` |
| `when` | a condition (4.1, `$fn` too) over what the scenario knows and this response; when it is false, the check is counted as `skipped`, neither passed nor failed |

More kinds of checks:

| Kind | Passes when |
|---|---|
| `text_matches` | the RE2 `pattern` (1-1024 characters, a constant) is found. `flags`: `i`, `s`, `m`. `mode: full` asks for the whole text to match. `on` names another source than the body, for example `$response.header.Location` |
| `duration` | the response took at most `max` (`800ms`, `1.5s`, 1ms-10m) from the moment the request was sent; `phase: first_byte` stops at the first byte instead of the end. The request is not cut and its time stays in the percentiles. The error reason is `too_slow` |
| `body_size` | the body is within `min`, `max` or `equals` (`512`, `1KiB`, `2MiB`). `size: received` counts the bytes on the wire. The body is not kept in memory |
| `content_type` | the type matches `expected`: `json` (`application/json` or `*/*+json`, and the body parses) or a `type/subtype`; parameters are ignored |
| `xml` | the body is well-formed XML (`wellFormed: true`), or `xpath` with `namespaces` finds a value equal to `equals`; without `equals` a node is enough. A failure names the line. An empty body is not XML; a DOCTYPE is refused and nothing external is read |
| `bytes` | the body holds bytes written in hex: `contains`, `startsWith` or `at: {offset, hex}`, up to 4096 bytes |
| `hash` | the hash of the body is `equals`: hex digits, an expression or `{header: ETag}`. `algorithm` is `sha256`, `sha1` or `md5`. The hash is taken as the body arrives, so a file of any size costs no memory. `of: wire` takes the bytes before decompression. Quotes and `W/` of an ETag are dropped; a multipart ETag such as `…-12` is not a hash and fails with `not_a_hash`, a cut body with `body_truncated` |
| `cache` | a CDN answered with `expected`: `hit` (stale and revalidated too) or `miss`. A response without cache headers fails with `not_found` |
| `json_schema` | the JSON body fits `schema`: `openapi` or a file of the folder such as `./schemas/order.json`, see below. `sample` (0-1, default 1) is the share of answers checked; the rest are `skipped` |

`expected` may be an expression: `$inputs`, an output of an earlier step, `$fn`, an insertion
`"order-{$inputs.row#/id}"`, or a value of this response. The step's own outputs are not visible
yet. A value that is absent fails the check with `expression_failed`: nothing equals nothing is not
a success. A number and a string are never equal. A literal that would read as an expression is
written `$fn.string('$inputs.x')`; `"$5.00"` is plain text.

`duration` measures one request. For a service target over the run use `slo`; for a single slow
answer that should not count as an error add `severity: warn`.

```yaml
checks:
  shop:
    order:
      - {kind: json_pointer_equals, pointer: /id, expected: $steps.create.outputs.id}
      - {kind: json_pointer_equals, pointer: /promo, expected: $inputs.row#/promo, when: "$inputs.row#/promo != ''"}
      - {kind: text_matches, on: $response.header.Location, pattern: '/orders/\d+', mode: full}
      - {kind: duration, max: 800ms, severity: warn}
```

`json_schema` reports the first breach with its place: `/items/3/price type "number"; got "9.90" (string)`.

- `schema: openapi` reads the file the manifest names in `openapi: {kind: path, path: ...}` (OpenAPI
  3.0 and 3.1) and takes the operation's response by the actual status (`200`, then `2XX`, then
  `default`) and media type. An answer that is not described is `skipped`. `nullable` and `writeOnly` are respected.
- A schema file (`.json`, `.yaml`) needs no line in the manifest: the check names it. A file no check names is refused.
- Checked words of 2020-12: `type`, `const`, `enum`, `minimum`, `maximum`, `exclusiveMinimum`,
  `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `pattern` (RE2), `items`, `prefixItems`, `minItems`,
  `maxItems`, `uniqueItems`, `required`, `properties`, `additionalProperties`, `patternProperties`, `minProperties`,
  `maxProperties`, `allOf`, `anyOf`, `oneOf`, `not` and `$ref` inside the file. `format`, `title`, `description`,
  `example`, `default` and the like check nothing, and `check` says so. Any other word is refused with its place.
- Only the schemas in use enter the plan: at most 128 and 256 KiB together, each with what it refers to.
- An answer that takes more than 200,000 steps or is nested deeper than 64 is `skipped` and counted in
  `expression_failures` (`json_schema`, `budget`).

```yaml
checks:
  shop:
    open:
      - {kind: json_schema, schema: openapi, sample: 0.1}
      - {kind: json_schema, schema: ./schemas/order.json, name: "order shape"}
```

`{name, any: [<check>, ...]}` passes when one of its 2-10 checks passes; these have no `name`,
`severity`, `when` or `any` of their own.

```yaml
checks:
  shop:
    open:
      - {kind: text_contains, expected: "Maintenance", not: true, name: "no outage page"}
      - name: "order taken"
        any:
          - {kind: text_contains, expected: "paid"}
          - {kind: text_contains, expected: "processing"}
      - {kind: json_pointer_equals, pointer: /ads/0/ok, expected: true, severity: warn}
```

A failed request belongs to its first failed check (`blamed` in the summary); the reason stays
`check`. When there was no answer, or it is a business refusal, checks are `not_run`. Steps that
send the same operation may have different checks once one of them uses these fields.

A business refusal is an expected "no" from the application (sold out, limit reached):
`{id: sold_out, statuses: [409], match?: <check>}`. A matching response is counted as a refusal,
not an error, and ends the iteration with outcome `refused`. `id` matches `^[a-z][a-z0-9_]{0,39}$`
and is unique per step; statuses are 2xx or 4xx but not 401/403; a status that is also in the
status condition needs `match`.

### 4.3 Settings by level

A setting is one key of an `x-capacitylab-load` block. The block stands on four levels: the
document, `sources.<name>` of the document's block (one target), a workflow and a step. The level
nearest to the step wins and replaces the whole key: objects are not merged. Each setting names the
levels it may stand on.

| Setting | Levels | Meaning |
|---|---|---|
| `onPartLost: stop` or `continue` | document | What a run on several machines or regions does when one of them is lost. `stop` (by default) ends the run. `continue`: the others go on with their own shares, nobody takes over the lost one; `unsent_part_lost` of a stage counts what it did not send, and a stage that lacks more than 5% of its plan is "not delivered", neither passed nor failed. The run still stops when the machine that runs setup is lost, when less than half of the load is left, and with `--adaptive-hold`. Not together with `--search`. Needs the Blood engine. |
| `overload: {after: 15s, action: warn}` | document | What the run does when the generator itself is short of CPU, memory, file descriptors or local ports, or starts iterations late, for `after` seconds in a row (`5s` to `300s`, `15s` by default; one good second starts the count again). `warn` (by default) writes a line. `stop` (by default with `--search`) ends the run: `generator_stop` in the summary names the cause, the exit code is 7 and the run says nothing about the target; a search keeps the rates it has proved. A search that ends because of shorter bursts of shortage names them the same way. On several machines one short machine makes the second bad for all. Needs the Blood engine. |
| `requestCap: [{rps: 500}, {rps: 50, host: api.example.com}, {workflow: buy, stages: ["=100:5m", "200:1m"]}]` | document | The requests per second you were allowed, whatever the schedule: up to 16 caps on the run, a `host` or a `workflow`. A request passes when every cap over it has room; the rest wait in the order they came. Every attempt and every redirect counts, and so do setup, teardown, background and the resources of a page; a WebSocket session is one request, a step on an open session is none. There is no burst after silence: any second gets at most 10% over the cap, or one request more per thread when the cap is low. `stages` are written like a schedule and start with the load; the last rate stays to the end. `queue` (1 to 100000, 1000 by default) is how many may wait: one more ends its step as `throttled` without being sent, and it is neither a request nor an error of the target. Waiting is not part of the latency: `throttle` in the summary has it apart, and the report says when more than 1% of requests waited. Neither pauses nor the schedule stretch: what still waits at the end goes out after it, or is cut when `drain` ends. Threads and machines get equal shares: with an uneven load the cap may not be used up. Not with voice calls. Needs the Blood engine. |
| `allowHosts: [login.example.com]` | document | Hosts beside the targets that the run may reach by a redirect: up to 16 of `host` or `host:port`, without a scheme, a path or `*`; without a port it is the port of the scheme. In the cloud each takes the same proof of ownership as a target ([access.md](/docs/access.md)). Needs the Blood engine. |
| `auth: {type: basic, username, password}` | `sources.<name>`, workflow, step | The step's requests carry `Authorization: Basic ...` from the first one, without waiting for a 401. `username` is text or an expression, `password` is `{secret: NAME}` or an `$inputs.<name>`; a literal password is refused. A colon or a control character in a name that comes from data fails the step as `auth_invalid` and nothing is sent. `auth: none` removes an inherited sign-in. A step that also writes the `Authorization` header is refused. Needs the Blood engine. |
| `auth: {type: digest, username, password}` | `sources.<name>`, workflow, step | Digest sign-in (RFC 7616) with the fields of `basic`: MD5 and SHA-256, also `-sess`, `qop=auth` or none. The first request of an iteration to the host gets the 401 challenge (without a body when the body is over 64 KiB); every later request of the iteration answers it at once, so five steps make six requests. The challenge is no request of the step: it is under `auxiliary` with `purpose: auth`, and its time is in the step's latency. A wrong password fails the step as `digest_rejected`, a challenge the engine cannot answer as `digest_challenge`. Not for WebSocket and voice steps. Needs the Blood engine. |
| `auth: {type: oauth2, tokenUrl, grant, clientId, clientSecret, clientAuth, scope, audience, params, username, password, refreshToken, share, assertion}` | `sources.<name>`, workflow, step | The generator takes the token itself and sends `Authorization: Bearer ...`. `tokenUrl` is on a target or a host of `allowHosts`. `grant`: `client_credentials`, `password` (`username`, `password`) or `refresh_token` (`refreshToken`). `clientAuth`: `basic` (default), `body`, or `jwt`: a signed `client_assertion` with the fields `alg`, `key`, `keyEncoding`, `kid`, `ttl` of `assertion`. Secrets are `{secret: NAME}` or `$inputs.<name>`. `share: run` (default for `client_credentials`): one token per load thread, up to 8 on a machine; the first is taken before the load, and a refusal or 10 s without an answer stops the run there. `share: user` (default for the others): one per iteration, taken before its first request. A token is renewed 30 s or a tenth of its life before the end, but not before half of it; requests go on with the old one. A 401 of the target gives one renewal and one repeat of the request, the 401 itself is under `auxiliary` with `purpose: auth`; a second 401 fails the step. No token: the step fails with `auth_token` in `expression_failures` and nothing is sent. Token requests are `auxiliary` rows `oauth2:<host>`, not requests of the load. Needs the Blood engine. |
| `auth: {type: jwt, alg, key, kid, claims, ttl, header, prefix, reuse}` | `sources.<name>`, workflow, step | The generator signs a JWT and sends it as `Authorization: Bearer ...` (`header` and `prefix` change that). `alg`: `HS256`, `HS384`, `HS512`, `RS256`, `PS256`, `ES256` or `EdDSA`; `none` does not exist. `key` is `{secret: NAME}`: for `HS*` the shared secret of at least 32, 48 or 64 bytes (`keyEncoding: utf8 \| base64 \| hex`), otherwise an unencrypted PEM (PKCS#8, PKCS#1, SEC1) or JWK private key. A wrong key refuses the run before any load. `claims`: up to 32 fields, values may be expressions; `iat`, `exp` = `iat` + `ttl` (10s to 24h, 5m by default) and a random `jti` are added unless you name them. `reuse: iteration` (default): one token for the iteration. `reuse: expiry`: a token with the same claims serves later iterations of the same generator thread too, until a tenth of its life is left. An RSA signature takes about a millisecond of CPU: for hundreds a second take `reuse: expiry` or `ES256`. Needs the Blood engine. |
| `auth: {type: aws-sigv4, service, region, accessKeyId, secretAccessKey, sessionToken, payload, presign}` | `sources.<name>`, workflow, step | Signs every request with AWS Signature Version 4: API Gateway with IAM (`service: execute-api`), S3 and stores compatible with it (`service: s3`), other AWS services. `accessKeyId` is text, `{secret: NAME}` or `$inputs.<name>`; `secretAccessKey` and `sessionToken` are `{secret: NAME}` or `$inputs.<name>`: AWS profiles, `AWS_*` variables and machine roles are not read. Signed are the host, `Content-Type` and every `x-amz-*` header, but not the trace headers and the run id, which proxies change. Each attempt and each redirect inside the origin is signed again as the last thing before it is sent; a redirect to another host is not signed. The query goes sorted and encoded as AWS signs it. `payload: unsigned` leaves the body out of the signature, over `https` only. `presign: 15m` (1s to 7d) puts the signature in the address instead of a header. When the target answers 403 and its `Date` is far from the clock of the generator, the report says by how many seconds. Not together with `sign`, not for gRPC and voice steps. Needs the Blood engine. |
| `sign: {algorithm, key, keyEncoding, message, encoding, into, bodyBytes, onRetry}` | `sources.<name>`, workflow, step | Signs every request as the last thing before it is sent, for partner APIs and webhooks. `algorithm`: `hmac-sha256`, `hmac-sha512` or `hmac-sha1`; `key` is `{secret: NAME}` (`keyEncoding: utf8 \| hex \| base64`), `encoding` of the signature `hex`, `base64` or `base64url`. `message` is text of up to 64 parts with `$request.method`, `.path` (as on the wire), `.query` (without `?`), `.url`, `.header.<name>` (`host` and `content-length` too), `.body`, `.body_sha256` (hex), and `$sign.unix`, `.unix_ms`, `.datetime`, `.nonce` (one value for a request), besides the usual expressions; these names do not work inside `$fn` calls. `into`: up to 4 places, each `header`, `query` or `body` (a JSON pointer) with a `value`, by default `$sign.signature`. Example: `message: "{$request.method}\n{$request.path}\n{$sign.unix}\n{$request.body_sha256}"`, `into: [{header: X-Timestamp, value: $sign.unix}, {header: X-Signature, value: "v1={$sign.signature}"}]`. `bodyBytes: sent` (default) signs the compressed bytes, `uncompressed` the bytes before compression. A signature in the body signs the body without it, and is refused together with anything else that carries the body or its hash; a signature in the query is not in `$request.query`. `onRetry: resign` (default) signs a retry with a new time and nonce, `reuse` repeats the same bytes (only the trace headers are its own). A redirect inside the origin is signed again, one to another host is not signed. A header the message names and the request lacks fails the step as `sign_failed`, nothing is sent. The signature is hidden in request examples. `sign: none` removes an inherited one. Not for gRPC and voice steps. Needs the Blood engine. |
| `connections: {mode: shared \| per-iteration \| per-request}` | document, workflow | Where a request takes its connection. `shared` (default): from the pool, kept alive between iterations. `per-iteration`: an iteration opens its own and closes them at its end, like a new visitor. `per-request`: every request opens a connection and closes it after the answer, HTTP/2 too: for measuring the handshake and the balancer, not the application. Every closed connection holds a local port for 60 seconds: `check` and the service refuse more than 64,512 of them to one address, and the summary shows `ports: {in_use_max, limit}`. `per-request` needs the Blood engine. |
| `connections: {close: fin \| reset}` | document, workflow | How the generator closes a connection of its own. `fin` (default) is the ordinary close. `reset` sends an RST after a finished answer, so the port is free at once: use it when ports run out. A request in flight is never reset. Needs the Blood engine. |
| `browser: {headers, cors: {origin, credentials}}` or `off` | document, workflow | Requests as a script of the page sends them with `fetch`. `headers: on` sends `Referer`, the last HTML page this user got (200 to 299), cut by its `Referrer-Policy` (`strict-origin-when-cross-origin` without one, `<meta name=referrer>` is not read), and `Origin` on requests to another origin and on all but `GET` and `HEAD`. A header the step wrote itself wins, an empty one is not sent. `cors` says which origin the page is on. A request to another origin that is not simple (another method than `GET`, `HEAD`, `POST`, a header of its own, `Content-Type: application/json`) is asked for with `OPTIONS` first, and `credentials` (`omit`, `same-origin` by default, `include`) says when cookies go along and are kept. A permission is remembered for `Access-Control-Max-Age` (5 s without it, at most 2 hours) and, without `user`, for one iteration. The answer needs `Access-Control-Allow-Origin` too. A refusal fails the step with `cors_preflight_status`, `cors_origin`, `cors_method`, `cors_header:<name>` or `cors_credentials`. The time of the step covers the `OPTIONS`; the `OPTIONS` itself is in `auxiliary` with `purpose: preflight` and in `preflights`, not in the requests, the error rate or the SLO, and is not repeated on its own. The headers of the measurement (`traceparent`, `baggage`, the run id) are not asked for. Admission sizes the machine for twice the requests. Not for WebSocket, gRPC, voice and the files of a page (`resources`). Needs the Blood engine |
| `cache: conditional`, `browser` or `off` | workflow | A browser cache for every user; without `user: {keep: [cookies, cache]}` it lives for one iteration. `conditional`: a stored `GET` answer with `ETag` or `Last-Modified` is asked for again with `If-None-Match` or `If-Modified-Since`, and a `304` is a success: criteria and outputs read the stored body. `browser` also answers from the cache while the answer is fresh by RFC 9111 (`max-age`, `Expires`, `Age`, `Vary`, `no-cache`, `no-store`; without a term, a tenth of its age, at most a day) and remembers 301 and 308. Such an answer is **no request**: it is not in the rate, the latency or the SLO, so the target gets fewer requests than the plan names; `browser_cache` of the summary counts it. A successful `POST`, `PUT`, `PATCH` or `DELETE` drops what is stored for its address. At most 200 answers and 8 MiB for a user, the longest unused go first; a body over 1 MiB is not stored. The generator machine is chosen with memory for these caches, and a run that no machine holds is refused with `data_over_limit`. The files of a page (`resources`) use the same cache. Needs the Blood engine |
| `cache: bypass` or `clear` | step | `bypass`: this request neither reads the cache nor writes to it. `clear`: the cache of the user is emptied before this request. |
| `resources: true` or `{include, exclude, failStep, names}` | step | After the page of this step the generator loads its files, as a browser opening the page does: `img`, `script[src]`, `link` (styles, icons, `preload`), `picture`, `video`, `audio` and `object`, each address once. `<base>`, `//host` and `\` are understood, and of a `srcset` the first variant is taken. Only hosts of the targets are asked; the addresses on others are counted in `resources.skipped.foreign` and listed by `check --live` and `--debug`. `include` and `exclude` are masks of the path (`/static/*`, `*.js`), up to 32. At most 200 files and 50 MiB for a page. A failed file does not fail the iteration unless `failStep: true`; either way it is in the `auxiliary` row with `purpose: resource`, one for the step or, with `names: path`, one for every path (a hash in a file name becomes `*`). These requests are not in `requests`, `failed_rate` or the SLO, and the group `page <step>` has the time of the whole page. They carry the user agent, the language, the cookies of their host and `Referer`, no `auth` and no other header of the step; redirects of a file are not followed, and its cookies are not kept. The workflow opens 6 connections to a host, as browsers do, unless `connections.maxPerHost` says otherwise. Files named inside CSS and requests of scripts are not seen: for these use a browser. An answer that is not HTML loads nothing. Not together with `host`. Needs the Blood engine. |
| `connections: {maxPerHost: 6 \| browser}` | document, workflow | How many HTTP/1.1 connections one iteration has to one host at a time, 1 to 256; `browser` is 6, what browsers do. Without it every request sent in parallel opens a connection of its own. A request without a free connection waits, and the wait is in its latency, in its timeout and in the `blocked` phase. HTTP/2 sends them all over one connection, so the limit does not apply there. `maxPerTarget` below is for the whole run; both hold. Needs the Blood engine. |
| `connections: {clientCertificate: $inputs.<name>}` | document, workflow | A client certificate (mTLS) of its own for every iteration: the input is a row of a `secretData` table with the columns `cert` (PEM, the chain after it) and `key` (PEM), `password` for an encrypted key; its `order` and `scope` decide who gets which. Every pair is read before the first request and a bad one is refused by its row number. A connection and a TLS session belong to one certificate, only targets of the scenario see it, and it goes before `tls.client`. Up to 10,000 pairs, 64 MiB of rows on your machine. Needs the Blood engine |
| `connections: {proxyProtocol: {version: 1 \| 2, source}}` | document, workflow | The first bytes of every connection, before TLS, are a PROXY protocol header: a balancer that accepts it (`accept-proxy`) sees the client address `source`, an IP address or `$inputs.<name>` of the iteration. A connection serves one source only. In the cloud the address must be from a documentation or private range (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 2001:db8::/32, fc00::/7). A server that does not expect the header refuses every request. Needs the Blood engine and `preview: [tls-net.proxy-protocol]` ([7.10](#710-capabilities-in-preview)). |
| `connections: {http2: {streamWindow, connectionWindow, maxConcurrentStreams, prior}}` | document | HTTP/2 to the targets. Windows are 65535 to 2147483647 bytes: how much of an answer the target may send before the generator confirms it, for one request (`streamWindow`, 4259840 by default) and for the whole connection (`connectionWindow`, 16777216). A browser offers about 6 MB and 15 MB. A small window slows long answers on a distant line; a large one on many connections takes memory, and the generator warns from a quarter of it. `maxConcurrentStreams` is 1 to 1000 requests at once on a connection, 256 by default; one more opens another connection, and so does the target's own limit. Parallel requests of an iteration share one connection: once the target has agreed to HTTP/2, each generator thread waits for the connection being opened instead of opening its own. `prior: true` waits the first time too. If the target answers in HTTP/1.1, the waiting requests open connections of their own. Needs the Blood engine. |
| `connections: {staleRetry: on \| off}` | document | A server may close an idle keep-alive connection just as the generator sends on it. `on` (default): a request that is safe to repeat (`GET`, `HEAD`, `OPTIONS`, `TRACE`, or one with an `Idempotency-Key` header) is sent again, at most twice, and the summary counts the extra sendings in `resent.stale`. `off`: it fails with `closed`. A request the server said it never started (an HTTP/2 GOAWAY or REFUSED_STREAM) is sent again either way and counted in `resent.refused`. Only `off` needs the Blood engine. |
| `dns: {ttl, warmup: {connections}}` | document | `ttl`: how long an answer of DNS is used for new connections: `0` (ask for every one), 1s to 1h, `inf` (ask once), or `record` (what the record says; needs `servers`); 30s without the setting. An older answer serves one more `ttl` while the new question is on its way, except with `0`. A failure is not remembered. `warmup.connections`: 0 to 1000 connections (TCP and TLS) to every target that each machine opens before the load, evenly over its addresses; they are rows with `purpose: warmup` in `auxiliary`, one that did not open is a warning. Not with `connections: per-iteration`; an HTTP/2 multiplexed workflow has one. With either field all targets are resolved before the start: a target without an address ends the run there with exit code 6, a name of `allowHosts` is a warning. Needs the Blood engine. |
| `dns: {servers: [10.0.0.53, "[fd00::53]:5353"]}` | document | 1 to 4 DNS servers, IP addresses with an optional port, that the engine asks for the names of the targets and `allowHosts` instead of the system resolver: try a zone before you switch to it, or go around a slow resolver. A and AAAA are asked together over UDP, a cut answer again over TCP. The servers go in order: one that is silent for 5s, or fails, passes the question to the next, up to 3 tries (4 with four servers); `timeouts.dns` (10s without the setting) bounds them all. A name that does not exist fails at once. `/etc/hosts` and the `search` list of `resolv.conf` are not used, so write whole names; receivers of telemetry are still found by the system. With servers `ttl: record` keeps an answer for as long as the record says, 1s to 1h. Only for local runs: the cloud refuses it with `dns_servers_not_allowed`. Needs the Blood engine. |
| `dns: {family: auto \| prefer4 \| prefer6 \| only4 \| only6}` | document | Which addresses of the target's name are used when it has both IPv4 and IPv6. `auto`, which the Blood engine does without the setting too: the family DNS puts first, and when it does not answer in 250 ms, or refuses, the other one beside it (RFC 8305); the first to open wins, goes first for the next 10 minutes, and the other attempt is no error. `prefer4` and `prefer6` always begin with that family, `only4` and `only6` use no other: a name without such an address fails as `dns_no_address`. The summary counts the connections in `families`. Writing the setting needs the Blood engine. |
| `dns: {select: random \| roundRobin \| first}` | document | Which address of the target's name a new connection starts with, when DNS returns several. `random` is what the Blood engine does without the setting; `roundRobin` takes them in turn, separately in each generator thread; `first` sends everything to the first one. An address that refuses passes the connection on to the next. A kept connection stays where it is, so with shared connections over HTTP/2 the whole load may sit on one address: the summary shows the split in `addresses`. Writing the setting needs the Blood engine. |
| `hosts: {shop.example.com: 203.0.113.7}` | document | Where connections go instead of the address from DNS: up to 32 names, each to one address, a list of up to 8, or one other name; every place takes a port (`203.0.113.7:8443`, `[2001:db8::1]:443`). Only the address changes: `Host`, SNI and the certificate check stay by the name in the URL. A key is `name`, `name:port` or `*.name` (one level); `name:port` wins over `name`, that over a mask. Several addresses follow `dns.select`. `--resolve host:port:address` of `run` and `check` adds a rule and is stronger than the file. The summary lists them in `overrides`. In the cloud every address must be one that DNS gives for a target or a host of `allowHosts` (`hosts_not_proven`). Needs the Blood engine. |
| `proxy: {url, urls, bypass, auth, headers}` | document, `sources.<name>` | Go to the targets through a proxy of your own: `proxy: {url: "http://proxy.corp:3128", bypass: ["*.local", "10.0.0.0/8"]}`. The one of a source is stronger, and `proxy: none` there goes directly. An address is `http://`, `https://` (only for `http://` targets: TLS inside TLS is not supported), `socks5://` (the engine looks up the name of the target) or `socks5h://` (the proxy does). `http://` targets get the request with its full address; `https://`, `ws://` and `wss://` go through `CONNECT`, with HTTP/2 to the target inside. `urls`: up to 256 proxies, an iteration takes one by its number, in turn, and keeps it to its end; one that is down is not skipped. `url: {data: people.proxy}` takes the address from the row the iteration has. `bypass`: up to 64 names, `*.domain` and networks (for addresses written as numbers only) that are reached directly. `auth: {username: load, password: {secret: PROXY_PASSWORD}}` is Basic for HTTP and the login of SOCKS5; both may be columns, `{data: people.word}`. `headers`: up to 8 for an HTTP proxy. Inside `CONNECT` only the proxy sees them; on an `http://` target most proxies pass them on. `Proxy-Authorization` never reaches the target. A request the proxy did not carry is not an answer of the target: it is counted in `generator_errors` as `proxy_unreachable`, `proxy_auth` or `proxy_refused`, out of the error rate and the SLO, and when nothing gets through for as long as a silent target is given, the run stops itself (`generator_stop`). The time to the proxy and `CONNECT` are part of `connect`. On an `http://` target a 502 of the proxy looks like an answer of the target and counts as one; the summary says so in `warnings` (`through_proxy`) and lists the `proxies`. Without the block the local engine takes `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` of its environment and prints what it found; `--no-proxy` turns that off. Your own machine only: the cloud refuses it with `proxy_not_allowed`. Needs the Blood engine. |
| `connections: {idleTimeout, maxAge, maxPerTarget, keepAlive}` | document, `sources.<name>` | How long connections live and how many there are. `idleTimeout: 30s` (1s to 10m, 90s by default) closes a connection nobody uses; a shorter `Keep-Alive: timeout` of the server wins, a second early, and its `max` is kept too. `maxAge: 5m` (10s to 24h; `0`, the default, is no limit): an older connection takes no new requests and closes after the last one; up to 10% is added at random, so that they do not all reopen at once. `maxPerTarget: 200` (1 to 50000; `0`, the default, is no limit) is for the whole run, shared by its machines and threads: a request without a free connection waits in line, and the wait is in its latency, in its timeout and in the `blocked` phase of the summary. HTTP/2 counts connections, not requests. `keepAlive: 30s` (10s to 1h, off by default) lets the system probe idle connections. A field in `sources.<name>` wins over the same field of the document. With `mode: per-iteration` a connection stays with its iteration: `idleTimeout` does not apply, `maxPerTarget` does. Needs the Blood engine. |
| `connections: {channels, onStreamLimit}` | document, `sources.<name>` | How many HTTP/2 connections the whole run shares, 1 to 1024: behind an L4 balancer this number decides how many servers get the load. Machines and threads divide them, one or more each. Every connection is opened as soon as there are calls for it, then a call takes the one with the fewest open streams. When the server's limit of streams is reached on all of them, `onStreamLimit: dial` (by default) opens one more, `wait` waits for a stream: the wait is in the latency of the call, in its deadline and in the `blocked` phase. After a GOAWAY new calls go to another connection and the open ones finish. The summary counts both: `connections.stream_waited` and `connections.goaway`. With `keepAlive` a channel sends a PING frame that often while it has open calls; a server may answer too frequent ones with GOAWAY. Addresses of one name are taken with `dns: {select: roundRobin}`, one for each new connection. Not together with `maxPerTarget` or `mode: per-iteration`. Needs the Blood engine. |
| `balance: [{url: "https://a.example.com", weight: 1}, {url: "https://b.example.com", weight: 1}]` | `sources.<name>` | Up to 16 addresses of one target. An iteration picks an address by its number, in turn and by `weight` (1 to 1000, 1 by default), and stays on it to the end; a user with kept state (`user`) stays on one address for good, a room shares one. Two targets of a scenario pick independently. `setup` and `teardown` go to the first address. `--target` is not needed; `--target <name>=<url>` and the targets of an environment replace the whole list. Every address passes the same checks as a target: in the cloud you confirm each host, and one run loads at most 8. An address that stops answering stays in turn, because taking it out would hide the failure: the run goes on while one address of the target answers, and the summary's `target_addresses` has a row for each. Needs the Blood engine. |
| `httpVersion: auto \| "1.1" \| "2"` | document, `sources.<name>` | The version of HTTP the target is spoken to in; quote the number. `auto` (default): over TLS the server chooses between HTTP/2 and HTTP/1.1, without TLS it is HTTP/1.1. `"1.1"` offers only HTTP/1.1. `"2"` is strict: a server that chooses something else fails the request with `http_version`, without a second try; to an `http://` target the generator speaks HTTP/2 at once (h2c with prior knowledge, no `Upgrade`), for service meshes on your own machine. It also holds for hosts reached by a redirect that have no setting of their own. WebSocket is always HTTP/1.1. The summary counts the answers in `http_versions`. Both values need the Blood engine. |
| `tls: {serverName}` | document, `sources.<name>` | `serverName: name`: the name sent as SNI and the one the certificate is checked by, for a target addressed by IP or behind another name. `serverName: false`: no SNI is sent, and the certificate is still checked by the name in the URL. Sources on one address have the same `tls`. Needs the Blood engine. |
| `tls: {ca: certs/corp-ca.pem, caOnly}` | document, `sources.<name>` | Roots of your own for these targets: a PEM file inside the folder with up to 16 certificates and 64 KiB, beside the roots of the system, or with `caOnly: true` instead of them. Other targets, the service and OTLP do not see them. `--ca-cert` still adds a root for everything. `sources.<name>.tls` replaces the whole `tls` of the document, so repeat `ca` there. Needs the Blood engine. |
| `tls: {client: {cert: certs/client.pem, key: {secret: NAME}, password: {secret: NAME}}}` | document, `sources.<name>` | The client certificate (mTLS) for these targets, shown to nobody else, also after a redirect. `cert` is a PEM file inside the folder: the certificate, then its intermediates. `key` is a secret with the PEM text (PKCS#8, PKCS#1 or SEC1; RSA or ECDSA); `password` opens an encrypted PKCS#8 key. A key in a file of LOAD/ is refused. A key of another certificate, a wrong password or an expired certificate stops the run before the first request. A server that wants a certificate or refuses this one gives `tls_client_certificate`. It wins over `--client-cert` and `--client-key`, which act on every target. Needs the Blood engine. |
| `host: tenant.example.com` | step | The virtual host: it goes into `Host` (`:authority` in HTTP/2) instead of the target's name, with an optional port. The name is a target or in `allowHosts`. Steps with different `host` share connections, cookies are kept by this name, and a redirect to the same name stays on the target's address. Not for voice steps. Needs the Blood engine. |
| `tls: {min: "1.2" \| "1.3", max, ciphers, groups}` | document | What the generator offers in the TLS handshake with the targets; quote the versions. Without the block: both versions, every cipher below and the groups X25519, P-256, P-384, P-521. `ciphers` is one list of IANA names for both versions, and each version left on needs one of its own: `TLS_AES_128_GCM_SHA256`, `TLS_AES_256_GCM_SHA384`, `TLS_CHACHA20_POLY1305_SHA256` for 1.3; `TLS_ECDHE_{ECDSA,RSA}_WITH_{AES_128_GCM_SHA256, AES_256_GCM_SHA384, CHACHA20_POLY1305_SHA256, AES_128_CBC_SHA, AES_256_CBC_SHA}` for 1.2. `groups` lists key exchange groups, the preferred one first: `X25519MLKEM768` (post-quantum, TLS 1.3 only, more CPU on both sides), `X25519`, `P-256`, `P-384`, `P-521`; `groups: browser` is X25519MLKEM768, X25519, P-256, P-384. When nothing fits, the request fails with `tls` and the message names what was offered. The report shows what was agreed, connection by connection (`tls_connections`), and the certificate of each target with the days left; under 14 days it warns (`certificate_expires`). Needs the Blood engine. |
| `tls: {resume: true}` | document | New connections resume an earlier TLS session with the server's ticket, as browsers and most clients do; without it every connection pays for a full handshake, like a new visitor. Tickets belong to the user of the closed model when the workflow has `user`, otherwise to a generator thread, up to 4 for a host and port, and never live over 7 days. A ticket the server refuses turns into a full handshake, not an error. The summary counts both kinds and their times apart: `tls_handshakes: {full, resumed, full_ms, resumed_ms}`. No data is sent before the handshake ends (0-RTT). Needs the Blood engine. |
| `user: {keep, values, returning}` | workflow | What a user of the closed model remembers between iterations. `keep`: `[cookies]` (default), `[cookies, connections]`: the user's own connections too, and `cache`: the browser cache of the workflow (`cache`); `[]` keeps nothing. `values: {token: null, seen: 0}`: up to 32 named start values, always remembered, read as `$user.token`; `$user.id` (0-based) and `$user.iteration` (his own, from 0) always exist. `returning: 0.5`: this share of iterations goes on as the same visitor, the others start as a new one (default 1). Values and cookies of one user take at most 64 KiB: a step that would exceed it fails with `user_state_too_large` and changes nothing. Needs the closed model and the Blood engine |
| `userSetup: {steps, timeout, retry, renewOn, pool, over}` | workflow | Steps each user runs once before its first iteration: see [User setup](#user-setup-and-teardown). `timeout` 1s to 5m (60s), `retry: {times: 3, delay: 5s}`, `renewOn: [401]` up to 8 statuses. Blood engine |
| `userTeardown: {steps}` | workflow | Steps each user runs once after its last iteration. Blood engine |
| `user: {set, reset, on}`, or a list of up to 16 | step | Changes that memory after the step's last attempt, in order: `set: {token: $steps.login.outputs.token}` (the step's own outputs are visible), `reset: [token]` puts start values back, `reset: true` forgets everything, cookies and connections too. `on: success` (default), `failure` or `always`. A value that cannot be computed fails the step and changes nothing. Secrets are not kept |
| `ping`, `close`, `outputs`, `capture[].on` | WebSocket step | Pings of the protocol, codes of a close, values of the session for the next steps (3.13) |
| `repeat`, `hold: <a>-<b>`, `$repeat.index` | message of a WebSocket or `grpc` step | Rounds at a pace inside a session (3.13) |
| `sendBytes`, `severity: warn`, conditions `gt`…`lte`, `length`, `matches`, `jsonpath`, `bytes`, `any`, `not` | message of a session | Binary messages, soft expectations, richer conditions (3.13) |
| `compression`, `compressMin` | WebSocket step | `permessage-deflate` (3.13) |
| `reconnect`, `onConnected` | WebSocket step | Coming back after a break (3.13) |
| `session: {open: <name>, lookback: {messages, age}}`, `{use: <name>}`, `{close: <name>}` | step | A WebSocket session or a stream that lives between steps: see `x-capacitylab-websocket` and 3.12. Without it a session is one step. |
| `measure: full \| basic \| off` | workflow, step | How closely a step is counted. Without it: as every step. `off`: the step runs as always, but its requests are in no total, percentile, series, stop condition or trace; the summary lists them in `unmeasured_steps` with their errors ("Not in totals: ..."). For polling and service calls. `basic`: in the totals, without histograms of its own. `full`: when the summary does not fit its size limit, the histograms of this step go last. Steps of one operation have one level; `off` mixes with any |
| `labels: {tier: $inputs.tier}` | workflow, step | Split the results of a step by a value: requests, errors and response time of each combination in `labels` of the summary, and `capacitylab.label.<name>` in OTLP. Up to 4 names on a step, `[a-z][a-z0-9_]{0,31}`; `workflow`, `step`, `stage`, `status`, `region`, `method` and `error` are taken. The value is computed just before the request is sent, so it reads `$inputs`, `$user` and earlier steps, never the answer (`record` does that); a retry keeps the labels of the first attempt. No value is `_none`, a list or an object `_invalid`, a secret `_secret`; a text is cut at 64 bytes. A step's `labels` replace those of its workflow. Not for background, setup and teardown workflows. The summary keeps up to 64 combinations per step (fewer when many steps have labels) and folds the rest into one row: for a value that differs in every request take `metadata`. Needs the Blood engine |
| `labelValues: {tier: [free, premium]}` | document | The known values of a label, up to 64: their combinations always keep their own row, and anything else can only fold |
| `metrics: {cart_total: {kind, unit}}` | document | Metrics of your own, up to 32, that steps fill with `record`. `kind`: `counter` (a sum), `gauge` (the last value, the least and the greatest), `rate` (the share of `true`) or `histogram` (percentiles). `unit`: up to 16 characters, such as `ms`, `By` or `1`. Needs the Blood engine |
| `record: [{metric, value, labels, on}]` | step | Write to those metrics after the checks of the step, up to 8 records. `value` is an expression or a comparison with a literal, `"$response.body#/total == 0"`, which gives `true` or `false`. Only a step that passed writes; `on: always` writes after a failed one too, and without an answer nothing is written. `labels` split the metric like those of a step, and may read the answer. A value of a wrong sort (not a number, negative for a counter or a histogram, not `true`/`false` for a rate) counts in `invalid` and fails nothing; a number in quotes is a number. A histogram is exact to 0.0005 and up to a billion |
| `metadata: {order: $steps.create.outputs.id}` | workflow, step | Values to find one request in the logs of the service by: up to 8, 256 bytes each and 512 for a request. They go to the request examples of the summary (`exemplars[].metadata`, with the numbers of the iteration and the user) and to the spans (`capacitylab.meta.<name>`), never to a metric or a condition, and are computed only for the requests kept there. May read the answer; secrets are masked. Needs the Blood engine |
| `serverTiming: true \| false` | document, workflow, step | Read the `Server-Timing` header of the answers into `server_timing` of the summary: the time the server spent on its database, cache and so on, without access to its monitoring. Off without it. Needs the Blood engine |
| `redact` | document, step | names of your own secret fields and headers, up to 50: their values are hidden in everything the engine prints or stores (6.1). The lists of all levels are added up |
| `compression: {accept: [gzip, br]}` or `off` | document, source, workflow, step | Ask for compressed responses, as real clients do, and decompress them. `accept` lists `gzip`, `deflate`, `br`, `zstd` (all four when not named) and becomes `Accept-Encoding`, unless the step writes that header itself. The body is decompressed only on a step that reads it (criteria, checks, outputs); up to three encodings, one over another, are removed. `maxResponseBytes` limits the decompressed body, and the same number the compressed one (`deflate`, `br` and several encodings at once: 4 MB compressed at most). A body that cannot be read fails the step with `bad_encoding`; `lenient: true` keeps what came out and counts it in `decode_partial`. In the summary `bytes_in` stays the size on the wire. Streaming, WebSocket and voice steps never ask for compression. Without the setting nothing is asked for and a body is read as it came. Needs the Blood engine. |
| `cookies: {initial: [...]}` or `off` | workflow | `initial`: up to 32 cookies every iteration starts with (a kept user: once). `off`: the steps send and keep none. |
| `cookies: {jar, clear, delete, set}` or `off` | step | Changes the cookies before the request goes. `jar: admin`: another jar of the iteration, at most 4 with `default`; a login in one is not seen in the others. `clear: all`, or `session` (what a closing browser forgets: cookies without an expiry); then `delete: [names]`; then `set: [{name, value, domain}]`, up to 16. A value is text, a step expression or `{secret: NAME}`, up to 4 KiB. Without `domain` the cookie is of the target's host only; a `domain` has to cover a target or an `allowHosts` entry. The path is `/`, there is no expiry. An `in: cookie` parameter still wins over the jar and goes with `off` too, but then nothing the answer sets is kept. Redirects and `$cookies.<name>` use the step's jar. Needs the Blood engine, as `initial` does. |
| `method: PURGE` | step | The method of a request that an OpenAPI path has no field for: capital letters, digits and `-`, up to 32, as it goes on the wire. The `operationPath` then ends at the path. A name one letter away from a known method is an error, any other unknown name a warning; `CONNECT` is refused. A request on a connection the server has just closed is sent again only for `GET`, `HEAD`, `OPTIONS`, `TRACE` and `QUERY`, or with an `Idempotency-Key`. Not for WebSocket and voice steps. Needs the Blood engine. |
| `parts: {"<number>": {contentType, filename, contentId, disposition, headers}}` | step | Properties of a multipart body's parts, by their number in `payload`, from 0. `contentType` of a text part or instead of the file's own; `filename` up to 255 bytes, a name not in ASCII also goes as `filename*`; `contentId: doc-1` is `Content-ID: <doc-1>`; `disposition` is `form-data` (default), `attachment` or `inline`; `headers`, up to 8, are the part's own. Values may be step expressions, never secrets: CR, LF or NUL in one is an error of `check`, and from an expression fails the step. A part without properties has only its `Content-Disposition`, and a file its `Content-Type`. Needs the Blood engine. |
| `charset: windows-1251` | step | The charset of the answer: `utf-8`, `iso-8859-1`, `windows-1251`, `utf-16`, `utf-16le`, `utf-16be`. Without it the engine takes the `charset` of `Content-Type`, then UTF-8; JSON is always UTF-8 unless the step says otherwise. A byte order mark wins over the header and is removed. Bytes that mean nothing become U+FFFD. A charset the engine does not know is read as UTF-8, with the warning `charset_unknown` in the summary. `body_sha256_equals` and `maxResponseBytes` see the bytes as sent. The key needs the Blood engine |
| `network: 3g \| 4g \| dsl \| {down: 1.6Mbps, up: 750kbps, rtt: 150ms}` | workflow, step | The user's line. `3g` is 1.6 Mbit/s down, 750 kbit/s up and 150 ms; `4g` 9, 4 and 60 ms; `dsl` 8, 1 and 30 ms; a speed is 8kbps…1Gbps, `rtt` 0ms…2s. A list gives shares: `[{profile: 4g, weight: 70}, {profile: 3g, weight: 30}]`, at most four; an iteration keeps one line. The speed holds for each connection. `rtt` is added to every request and to opening a connection (TCP one, TLS 1.3 one, TLS 1.2 two). The latency and its SLO include the slow transfer but not `rtt`: `network.delay_ms` of the row shows it, `network.profiles` counts answers by line. Lost packets are not simulated. Not for WebSocket, streams and voice. Needs the Blood engine. |
| `abort: {after: 800ms, share: 10%}` | step | Breaks off the request that long after its start, waiting for a connection included, as a user who leaves the page; `after: {min: 200ms, max: 2s}` is a random moment, `share` is 1%…100%, all when not named. HTTP/2 resets the stream and keeps the connection, HTTP/1.1 closes it. An answer that came earlier is an ordinary one. A request broken off is in `requests` and in `aborted` of its row, not in the latency, the errors or the SLO; the step is done, without criteria, outputs and retries. Needs the Blood engine. |
| `expectContinue: true \| {after: 2s}` | step | Sends `Expect: 100-continue` and holds the body until the server answers 100 or the time is over (1s when not named, 0s…10s). A final answer before that means that the body is not sent, and an HTTP/1.1 connection is closed. After 417 the request is sent once more without the header; `resent.expect` counts these. The wait is part of `send`. Needs the Blood engine. |
| `requestCompression: gzip \| deflate \| zstd` | step | Compresses the body of the request and writes `Content-Encoding`; `deflate` is the zlib format of HTTP, brotli is not written. `Content-Length` is the compressed size, and `$request.body` shows the body before compression. A body that is the same in every request is compressed once; one that changes is compressed for each request, which takes the runner's CPU: `check` warns when it is over 256 KiB. Not together with a `Content-Encoding` header of your own. Needs the Blood engine. |
| `query: {<name>: {explode, style, optional, allowReserved}}` | step | How the step's query parameter `<name>` is written; the rest stay `name=value`. A list: `explode: true` (default) is `tag=a&tag=b`, `explode: false` is `tag=a,b`, with a comma inside a value encoded; `style: spaceDelimited` and `pipeDelimited` join with `%20` and `%7C`. An empty list sends no parameter, an empty string `tag=`. `optional: true`: a value that is missing or `null` sends no parameter instead of failing the step. `allowReserved: true` leaves `:/?@!$'()*,;` and ready `%XX` as they are; `#`, `&`, `=`, `+`, a space and non-ASCII are always encoded. An address with a list or such a setting is at most 16 KiB. `$request.query.<name>` is the first of the values sent as separate pairs. Needs the Blood engine. |
| `url: $steps.list.outputs.next` | step | The whole address of the request, a step value taken from an answer: the next page, a pre-signed link, a form action. The method, body, checks and the name in the report stay those of `operationPath`. It goes out as it is, percent signs included, without the fragment. A relative address is resolved against the last address of the step whose output it is, otherwise against the target. Only targets of the scenario and `allowHosts` are requested: another host fails the step with `forbidden_target`, and no http(s) address, one with a user name or one over 8 KiB with `url_invalid`; neither sends anything. To another host than the step's target go no `Authorization`, no headers made of secrets or named like one, and no cookies the step wrote. `client.retry` repeats the same address. Not together with path or query parameters, not with a secret, not for WebSocket and voice steps. Needs the Blood engine. |
| `form: {from, selector, submit, choose, fields}` | step | Send a form of an earlier page the way a browser does. `from: $steps.page` is the step that loaded the page (or an output with its HTML), `selector` a CSS selector of the form, `submit` one of the pressed button, `choose: first \| random` picks an option or a radio button where none is marked. Hidden fields, CSRF tokens included, go as the page has them; `fields: {username: $inputs.user#/login, coupon: null}` replaces a field, adds a new one, or drops it with `null`. Not sent, as in a browser: disabled fields, unmarked boxes, other buttons; `type=file` is not supported and is left out. The address is the form's `action` with `<base>`, else the page's own; the body is urlencoded or multipart as the form says, and a GET form replaces the query. The request stays the step's operation: its method must be the form's and its path must fit, otherwise the step fails with `address_not_allowed`, like a form that leads to another host. No form: `form_not_found`, and the summary names up to 10 forms the page has, without values; `method=dialog` and `enctype=text/plain`: `form_rejected`. None of these sends anything. Up to 256 KiB of a form are kept. Not with path or query parameters or a `requestBody`. Needs the Blood engine. |
| `trace: {propagation, baggage, hosts, off}` or `off` | document, workflow, step | How the target gets the number of the trace. `propagation` lists `w3c` (`traceparent`, the default), `b3`, `b3multi` (`X-B3-TraceId`, `X-B3-SpanId`, `X-B3-Sampled`) and `jaeger` (`uber-trace-id`). `baggage: {tenant: $inputs.row#/tenant}` adds up to 8 fields to the `baggage` header, percent-encoded, 1,024 bytes together; a field that has no value or does not fit is left out, and a secret there is an error of `check`. `off` sends neither the trace nor `baggage`; `off: [payOrder]` does so for the steps of these operations. The number still appears in the report, marked `trace_sent: false`. With the block, hosts outside the targets (`allowHosts`, redirects) get no trace until `hosts` names them. In the document (not `off`) it also makes live OTLP export (`telemetry`) send every iteration as one tree: a span `iteration <workflow>` with its outcome and failed step, and under it the requests, redirects, pauses, retries and waits for a slot. `traces.exportRatio` picks whole iterations; outside it only slow and failed requests go, each with its iteration. At most 64 spans of an iteration are kept, the rest are counted in `otlp.dropped.spans`. Needs the Blood engine. |
| `follow: {from, selector, match, path, exclude}` | step | Request a link of an earlier page: `{from: $steps.list, selector: "a.product", match: random}`. `match` is `first` (default), `last`, `random` or a number from 0. Up to 1,000 links; the address is resolved with `<base>` and must fit the step's operation, as for `form`; no such link fails the step with `link_not_found`. `path: "/product/**"` and `exclude: ["**/delete*"]` are masks of the path, `*` stands for any characters. With `path`, `exclude` or `match: random`, links to other hosts are dropped, and so are those that end the session (`logout`, `signout`, `выход` and the like in the path), unless `selector` or `path` names them. Needs the Blood engine. |
| `redirects: {max, keepMethodOn302, allowDowngrade}` or `off` | document, source, workflow, step | Follow 301, 302, 303, 307 and 308 with a `Location`, at most `max` in a row (1 to 20, 10 when not named). 303 becomes `GET` without a body, and so does a `POST` answered with 301 or 302 unless `keepMethodOn302: true`; 307 and 308 keep the method and the body. `Set-Cookie` of every answer is in the jar before the next request. When the scheme, host or port changes, `Authorization`, headers made of secrets or named like one, and a `Cookie` the step wrote are dropped for the rest of the chain. Only targets of the scenario and `allowHosts` are requested, and https never goes to http without `allowDowngrade: true`: otherwise the step fails with `redirect_forbidden`. A longer chain, or one that comes back to the same address with the same cookies, fails with `redirect_limit`; a `Location` that is no address, with `redirect_invalid`. The step's criteria, outputs and status belong to the last answer, its latency and `timeout` cover the whole chain, and `client.retry` starts the chain again. It counts as one request; the 3xx answers are in `auxiliary` of the summary. Admission sizes the machine for `1 + max` requests, so name the `max` you need. Not for WebSocket and voice steps. Needs the Blood engine. |
| `timeouts: {dns, connect, tls, firstByte, idle}` | document, source, workflow, step | How long each phase of a request may take, with a unit (`timeouts: {connect: 2s, firstByte: 5s}`). `dns`, `connect` (all addresses of the name together) and `tls`: 100ms to 60s, 10s without the setting. `firstByte`, from the last byte of the request to the head of the response (a 1xx does not count), and `idle`, silence between two parts of the body: 100ms to 10m, no limit of their own without the setting. A step that writes `timeouts` replaces the inherited object: what it does not name goes back to these defaults. The step's `timeout` still bounds the whole request; a phase longer than it is refused by `check`. The summary names the phase in `failures[].transport`: `dns_timeout`, `connect_timeout`, `tls_timeout`, `first_byte_timeout`, `idle_timeout`; the reason stays `timeout`, and `retry.on: [timeout]` covers all of them. `idle` does not apply to a streaming step (its silence is limited by `x-capacitylab-stream`), and a session only takes `dns`, `connect` and `tls`. Needs the Blood engine. |
| `decode: [{at, as}]` | step | Unwraps the answer before checks, criteria and outputs read it, up to 8 rules in order. `at` is a JSON Pointer of a string in the body; without it the rule takes the whole body. `as` lists up to 8 transforms: `base64`, `base64url`, `hex`, `gunzip`, `inflate` (zlib or bare deflate), `urlencoded` (an object; a repeated key is a list), `json_string` (JSON written as a string), `jwt_payload` (the middle part of a token; **the signature is not checked**) and `{protobuf: {schema, message}}`, where `schema` is a name of `data` (2). The result takes the place of the value, as JSON when it parses and as text otherwise: after `{at: /payload, as: [base64, gunzip]}` an output reads `$response.body#/payload/items/0/sku`. It runs only on an expected status; a business refusal, `body_bytes_equals` and hashes of the body see what the target sent. A missing pointer, a broken value or a result over `maxResponseBytes` fails the step with `decode_failed`, and the example names the rule and the transform. If there is a secret inside, also when a later transform fails, examples and the journal show `[redacted:<bytes>]` in place of the body. Not for streams, WebSocket and other steps that read messages. A body that is one protobuf message needs only `protobuf`. Needs the Blood engine. |
| `protobuf: {schema, request, response}` | step | The body as a protobuf message, for Twirp, Connect and other HTTP APIs. `schema` is a name of `data` (2). With `request` the JSON `payload` is sent as that message; `requestBody.contentType` is `application/protobuf`, `application/x-protobuf` or `application/proto`. With `response` an answer of these types is read as that message, and checks, criteria and outputs see its JSON: `$response.body#/cart_id`, fields named as in the `.proto`, zero values included, messages and `optional` fields only if they came. An answer of another type stays as it is (Twirp errors are JSON), but with an expected status it is `decode_error`, as is a message that does not parse. A value that does not fit its field is refused by `check`; one computed in the run fails the step, sends nothing and is counted in `expression_failures` as `encode_failed`. Needs the Blood engine. |
| `grpc: {schema, deadline, ok, refusals, authority, maxReceive, maxSend, compression}` | step | The step is a gRPC call. `operationPath` is `post` of `/package.Service/Method`, `requestBody` is `{contentType: application/grpc, payload}`: the request message as JSON. `schema` is a name of `data` (2) or the built-in `grpc.health.v1`; `capacitylab-load grpc describe <url> --out LOAD/data/api.binpb` saves the schema of a server with reflection; the messages come from the description of the service. `deadline` (`1ms` to `10m`, 60s when not named) runs from the start of the step, waiting for a connection included, and the server gets what is left of it in `grpc-timeout`; a shorter `timeout` of the step wins. `ok` lists the codes that are a success (`[OK]`), `refusals: [{id, codes}]` those that are a declared business refusal. The HTTP status is not a criterion. Checks, criteria and outputs read the response message as JSON (`$response.body#/cart_id`), and `$response.grpc.status`, `$response.grpc.message`, `$response.grpc.details#/0/reason`, `$response.trailer.<name>` (`#/1`: its second value). An unexpected code fails the step as `grpc_<code>`, before the checks; our own deadline is `grpc_deadline_client`, one the server reports `grpc_deadline_server`, an answer without a status `grpc_no_status`. Only HTTP/2, also for `http://` targets: a server without it fails with `http_version` in `failures[].transport`. `retry.on: [network]` covers UNAVAILABLE, `[timeout]` DEADLINE_EXCEEDED. The summary counts the codes in `operations[].grpc`. `authority` replaces `:authority` (TLS still checks the address of the target), `maxReceive` and `maxSend` limit a message (1KiB to 64MiB, 4MiB when not named; a larger answer is `grpc_message_too_large` and is not read), `compression: gzip` compresses the request; a gzip answer is always accepted. Metadata are header parameters, a list sends the name several times; a name ending in `-bin` takes base64 or `{hex: "000102"}`. Streaming methods: the next row. Needs the Blood engine. |
| `grpc: {codec: {contentType, body}}` | step | A unary call of a service without a `.proto` file, in place of `schema`: `contentType` starts with `application/grpc`, e.g. `application/grpc+json`, and `requestBody` is only `{payload}`. `body` says what both messages are. `json`: the payload is sent as JSON, the answer is read as JSON. `text`: a string payload, `$response.body` is the text. `bytes`: `{base64: …}` or `{file: <binary data name>}`, the answer is `$response.body#/base64`. An answer that is not what `body` says fails the step as `grpc_decode`, also with the status OK. The rest of the row above works as it is, but `$response.grpc.details` stays empty: there is no schema to read it with. |
| `grpc: {…, hold, until, messages, answer, heartbeat, sendQueue, expect, error, assert, capture, tally, messageTime}` | step | The same call of a streaming method; the kind comes from the description of the service. A server stream sends `requestBody.payload` and reads until the status, `hold` (`1ms` to `600s`) or a message that fits `until`: closing it ourselves is a success. The server ending with OK before `hold` or before the last element of `messages` is `closed_early`. A client or bidirectional stream has `messages` instead of `requestBody`, 1 to 64 of `{send, reply, timeout, name}`, `{expect, timeout}`, `{hold}`, `{halfClose: true}`, `{cancel: true}`; after the last one the client closes its half and waits for the status. `answer`, `heartbeat`, `sendQueue` (1MiB when not named), `capture` and `tally` are those of `x-capacitylab-websocket` (3.13), conditions go by `pointer` or `session` only. Each `expect` must be met by the end, one `error` message ends the call as `stream_error`, `assert` reads `{count, last, status}`. `deadline` goes up to 60m; not named, it is the holds and timeouts of `messages` plus 10s. Outputs read `$session.<name>`; a client stream has one answer, read as `$response.body`. The summary counts messages, the time of the first one, the pauses and the endings in `operations[].grpc.stream`; `messageTime: {from: start \| sent \| received}` says where the time of a message starts (`received`: the one before). Not in setup, teardown or background, and `client.retry` does not repeat it. |
| `graphql: {document, operation, variables, errors}` | step | The step is a GraphQL request, `operationPath` is the `post` of the endpoint. `document` is a name of `data` (`data: {cart: data/cart.graphql}`, also `.gql`) or the text of the query itself, up to 64 KiB. `operation` names one of several operations of the document; `variables` is an object, and its values may be step expressions. The body is `{query, variables, operationName}` as `application/json`, so a `requestBody` next to it is an error. Without a `description` the step goes into the report under the kind and name of the operation, `query GetCart`; one without a name is shown by its fields, `query {cart, user}`, with an advice of `check`. A second step with the same operation adds its `stepId`, and two different documents with one name are an error. `check` reads the document and names the line and column of a syntax error, an unknown operation, a variable or fragment that is not declared and a required variable without a value; the schema of the server is not read. A `subscription` belongs to `subscriptions` (the next row). `errors` says which answer fails the step once its status and default checks passed: `any_error` (default), a list `errors` that is not empty; `no_data`, only a missing or `null` `data`; `ignore`, neither. An answer that is no JSON object always fails, as `graphql_not_json`. The reason of the failure is `graphql:<extensions.code of the first error>`, or `graphql_error` without a code of up to 40 letters, digits, `_`, `.` and `-`; an operation counts up to 16 codes, the rest are `graphql:other`. `operations[].graphql` of the summary counts the answers with `errors` in every mode, and in `partial` those that had `data` too. Needs the Blood engine. |
| `graphql: {document, persisted, method}` | step | Two ways to send the same GraphQL request. `persisted` sends the SHA-256 of the query instead of its text. With `automatic` a server that answers `PersistedQueryNotFound` gets the query a second time, with the text: the step is judged by the second answer, its time covers both, and the first one is counted in `auxiliary` as `persisted`, not as a request of the step. After `PersistedQueryNotSupported` the iteration sends the text to its end. `only` never sends the text, so an unknown hash fails the step, as `graphql:PERSISTED_QUERY_NOT_FOUND` with Apollo. `method: GET` puts `query`, `variables`, `operationName` and `extensions` into the address, so a CDN can cache the answer; `operationPath` is then the `get` of the endpoint, and the header `Apollo-Require-Preflight: true` is added. `check` refuses a mutation with GET and an address above 8 KiB. |
| `graphql: {subscriptions, connectionParams, protocol, errors}` | step | GraphQL subscriptions of one WebSocket, `operationPath` is the `get` of the endpoint. `subscriptions` holds 1–16 of `{document, operation, variables, events, timeout, checks, capture}`; `events` (0–10000, default 1) are waited for within `timeout` (default 30s), mixed with those of the others. `checks` are conditions on each event and `capture` keeps values as `$session.<name>`; pointers of both start at the payload, `/data/orderChanged/status`. `connectionParams` goes with `connection_init`, whose answer has 10s. `protocol` is `graphql-transport-ws` (default) or the older `graphql-ws`; a server that chose another one is refused with both names. Moves in `websocket.moves`: `ack`, `order_changed_first` (from the subscription to its first event) and `order_changed_next` (between events). An `error` of the server, and an event with `errors` by the mode of `errors`, end the session as `stream_error`; a `complete` before the last event is `closed_early`, an event that fails its checks `check`. With `session: {open: …}` (3.13) the step only subscribes unless `events` is given (`checks` without `events` are refused there), and a `use` step with the same `document` and `variables` waits for its events; the same operation with others is refused: give it another name. A new subscription in a `use` step first sends `complete` for its id, so the step may be repeated. With `protocol: graphql-ws` the server answers that with a `complete` of its own, so there an early end of such a subscription is seen as `timeout`, not `closed_early`. Beside it `x-capacitylab-websocket` may set `heartbeat`, `ping`, `close`, `sendQueue`, `compression`, `compressMin` and `tally`. Needs the Blood engine |
| `socketio: {transport, namespace, auth, messages, onConnected, answer, capture, tally, reconnect}` | step | A Socket.IO session (version 3 and newer), `operationPath` is the `get` of the endpoint, usually `/socket.io/`; `EIO` and `transport` are written for you. `transport: websocket` (default) opens the socket at once, `polling` shakes hands over HTTP first and moves to the socket with its `sid` and cookies. `namespace` (default `/`) is joined with `auth`; a refusal ends the step as `connect_error`. `messages` holds 1–64 of `{emit: [name, …], ack: {args, timeout}, name}` (up to 16 arguments; `ack` waits for the acknowledgement of this very event, 10s by default, and measures it), `{expect: {event, args}, timeout}`, `{hold}` and `{repeat}` (3.13). `args` are conditions by `pointer`: `/0/ok` is a field of the first argument. `answer: [{when: {event, args}, emit, after, ack, name}]` replies to events, `$message/1/id` there is a field of the first argument (`/0` is the name). `capture: [{event, args, on, set: {last: /0/id}}]` keeps values as `$session.<name>`, `tally: {<name>: {event, args}}` counts. Pings of the server are answered; silence longer than its `pingInterval` + `pingTimeout` ends the session as `timeout`, a server of version 2 as `unsupported_version`, its disconnect as `closed_early`. Binary attachments are received and counted, their places seen as `{_placeholder: true, num: 0}`; sending them is not supported. `session` (3.13) and `reconnect` work as for a WebSocket; beside it `x-capacitylab-websocket` may set `ping`, `close`, `sendQueue`, `compression` and `compressMin`. Counted in `websocket.socketio`. Needs the Blood engine |
| `aws: {target, lambda \| sqs \| sns \| kinesis \| eventbridge}` | step | The step is one call of an AWS service; the request is written for it, see 3.19 |
| `pubsub: {target, publish \| pull \| acknowledge}` | step | The step is one call of Google Cloud Pub/Sub, see 3.19 |
| `s3: {target, bucket, list \| get \| put \| copy \| delete \| upload}` | step | The step works with an object of an S3 store, see 3.19 |
| `soap: {version, action, namespaces, header, body, expectFault}` | step | The step is a SOAP request, `operationPath` is the `post` of the service. `body` is the XML inside `Body` and `header`, if there is one, the XML inside `Header`, each up to 1 MiB; the envelope around them is written for you. `namespaces: {o: "urn:orders"}` declares prefixes on the envelope; the prefix `soapenv` is taken. A value in the XML (`{$inputs.id}`) is escaped, so `a&b<c` arrives as it is; a ready piece of XML goes in as `{xml: $inputs.part}` and is not escaped. `version: "1.1"` sends `Content-Type: text/xml; charset=utf-8` and `SOAPAction: "<action>"`; `"1.2"` sends `application/soap+xml; charset=utf-8; action="<action>"`. A `requestBody` or either header next to it is an error, and `check` refuses XML that is not well-formed or uses a prefix nobody declared. A SOAP `Fault` fails the step with any status, 200 too, with the reason `soap_fault:<code>`: the `faultcode` of 1.1 or `Code/Value` of 1.2 without its prefix, `soap_fault` alone when the code is longer than 64 characters or holds other signs than letters, digits, `_`, `.` and `-`; an operation counts up to 16 codes, the rest are `soap_fault:other`. The text of the fault is not in the report. The envelope is recognised by its namespace, so the prefix of the server does not matter; an answer without one fails as `soap_not_xml`. `expectFault: true` turns it round: a `Fault` is the right answer and one without it fails as `soap_no_fault`; a `Fault` usually comes with 500, so name it in `successCriteria`. A WSDL is not read. Needs the Blood engine. |
| `mcp: {version, call \| read \| prompt \| list, tools, headers, session, timeout}` | step | The step is a message to an MCP server over Streamable HTTP, `operationPath` is the `post` of its address. `version` is `"2026-07-28"`, which has no session, or `"2025-11-25"`, `"2025-06-18"`, `"2025-03-26"`, which open a session per iteration. Write one of `call: {tool, arguments}`, `read: <uri>`, `prompt: {name, arguments}`, `list: tools \| resources \| prompts`; the values may be step expressions, the name of the tool may not. The body, the protocol headers and a `$statusCode == 200` criterion are written for you, so a `requestBody` or one of these headers next to it is an error. `$response.body` is the whole JSON-RPC answer, `$response.body#/result/content/0/text`, whether it came as JSON or as an event stream; a list is read to its last page, up to 100 of them, and comes as one answer. `tools` is a name of `data`, the file that `capacitylab-load mcp describe <url> --out LOAD/data/mcp-tools.json` writes: `check` compares the arguments with the schema of the tool, and parameters marked `x-mcp-header` also go into `Mcp-Param-…` headers, which 2026-07-28 demands. `headers: {Region: /where/region}` names such headers by hand, in 2026-07-28 and next to `call` or `prompt` only; `tools` goes with `call`. `requestCompression`, `sign` and AWS `auth` do not work with these messages: write `sign: none` or `auth: none` on the step if they come from the workflow or the source. `maxResponseBytes` limits one answer, as JSON or as an event, and all the pages of a list together. `timeout` is 1s to 10m, 60s when not named. An answer with `isError: true` fails the step with `mcp_tool_error`, a JSON-RPC error with `mcp_error` (the codes are in `operations[].mcp.errors`), a server of another version with `mcp_version`, a request for the answer of a person with `mcp_input_required`. A stream cut before the answer is `closed_early` in 2026-07-28: the call is not repeated. In older versions it is resumed by its event ids, up to 5 times. `initialize`, `notifications/initialized` and the closing `DELETE` are rows of `auxiliary[]` with the purpose `session` and no part of the time of the step; a session the server lost (404) is opened again once. **The run really calls the tool**, with everything the tool does. Runs on your own machine only and needs the Blood engine. |
| `put: {store, value, on}`, `{store, key, value \| add \| delete, as}`, or a list of up to 16 | step | Puts a value into a queue or a map of `stores` (4.1) after the step's last attempt, once its outputs and `user` are done. `value` is an expression, an object or a list of them; `on: success` (default), `failure` or `always`. Needs the Blood engine |
| `deliveries: {<name>: {key, receive, timeout}}` | document | Messages that must arrive, up to 8 (4.1) |
| `delivers: {<name>: <key>}`, `await: <name>` | step | The step sends a message of `deliveries`; `await` holds the iteration until it arrives (4.1) |
| `captures: {<name>: {format, maxRows, maxBytes}}` | document | Files the run writes from the answers (4.1) |
| `helpers: {<name>: {concurrency}}` | document | Services of your own the steps ask, out of the result of the target (4.1) |
| `ready: [{grpc: {source, service}, timeout}]` | document | Up to 8 gRPC services to wait for before setup and the load. `grpc.health.v1.Health/Check` of `service` (`""` is the whole server) is asked once a second on the source `source` until it answers SERVING; `timeout` is 1s to 2m (30s when not named), all together at most 2m. NOT_SERVING and a server that does not answer are waited for; NOT_FOUND, UNIMPLEMENTED and UNAUTHENTICATED end the wait at once. A service that never got ready ends the run as `target_not_ready` (exit code 6) with no request of the load. The probes are in `auxiliary` with `purpose: warmup`, not in the requests, and carry no metadata of yours. A step may call the same service with the built-in `schema: grpc.health.v1`. Needs the Blood engine |
| `save: {file, fields, on}` | step | Writes a row of a file of `captures` (4.1) |
| `expectedStatuses` | step | the statuses that are not an error, instead of a `$statusCode` condition: numbers, `"2xx"`, `"300..399"` and exclusions `"!304"`. An exclusion holds for the whole list; exclusions alone are taken from 200-499 |
| `defaultChecks` | document (rules), step (`off`) | checks and statuses for many steps at once, see below |
| `tags` | workflow, step | names a `defaultChecks` rule finds steps by, up to 20 |

```yaml
x-capacitylab-load:
  defaultChecks:
    - {for: all, checks: [{kind: text_contains, expected: Exception, not: true, name: "no exception"}]}
    - {for: {tag: catalog}, expectedStatuses: [2xx, "!204"], checks: [{kind: content_type, expected: json}]}
```

`for` is `all`, `{tag}`, `{path}` (the OpenAPI path as the step writes it) or `{operation}` (the
step's operation name); up to 20 rules. Default checks go before the step's own checks, and a
check of the step with the same `name` replaces the default one. The statuses of a rule are used by
steps that name none; the last matching rule wins. HEAD, WebSocket, streaming steps and steps that expect only 204
get no default checks. A step leaves with `defaultChecks: off`. `check` prints the expanded statuses and how
many steps each rule reached; a rule that matches no step is an error.

`check` refuses any other key but `disabled` (4.4) in the block of a workflow, a step or `sources.<name>`, with its place,
instead of ignoring it.

A scenario may need a generator engine newer than the one in the cloud. The compiler then writes the
needed capabilities into the plan (`requires`; you never write it yourself), and `check`, `compile`,
`run` and the service refuse the scenario with `unsupported_capability`, naming every missing
capability and the steps that use it, before anything runs or is charged. Today these are the inputs
`user` and `userIteration` (`data.iteration-number`) and a warm-up (`metrics.exclude-warmup`).

### User setup and teardown

A login in every iteration loads the password hash and not the operation you test. `userSetup` runs once for each user,
before its first iteration, and `userTeardown` once after the last:

```yaml
workflows:
  - workflowId: work
    x-capacitylab-load:
      user: { values: { token: null } }
      userSetup:
        steps:
          - stepId: login
            operationPath: "{$sourceDescriptions.shop.url}#/paths/~1login/post"
            outputs: { token: $response.body#/token }
            x-capacitylab-load: { user: { set: { token: $steps.login.outputs.token } } }
        timeout: 30s
        retry: { times: 3, delay: 5s }
        renewOn: [401]
      userTeardown: { steps: [{ stepId: logout, operationPath: "{$sourceDescriptions.shop.url}#/paths/~1logout/post" }] }
    steps:
      - stepId: list
        operationPath: "{$sourceDescriptions.shop.url}#/paths/~1orders/get"
        parameters: [{ name: Authorization, in: header, value: "Bearer {$user.token}" }]
```

- The steps are ordinary steps of the workflow: they read the same `inputs` and secrets, and hand values to the iterations
  with `user: {set: ...}`. Cookies and connections of the setup stay with the user.
- Requests of the setup and teardown are outside the stages, the SLO and the iteration time. They have their own line in the
  report and `workflows[].user_setup` in the summary. A dead target still stops the run.
- A failed setup is repeated after `retry.delay`. When the retries end, the user gives up and nobody takes its place
  (`users_lost`). When all give up, the run stops with `user_setup_failed` and is no measurement.
- `renewOn`: an answer with one of these statuses fails the iteration as usual, and the user signs in again before the next.
  Three renewals in a row without a good iteration, and the user gives up.
- The closed model: setups follow the ramp-up and spend `maxRate`. The open model needs `pool: 200, over: 1m`: that many
  sessions are prepared evenly during `over` before the schedule starts, and each iteration takes a free one. When none is
  free the iteration is not started and counts as `unsent_slot`.
- `userTeardown` also runs when the iteration failed and when the run stops, within the stop grace; users it did not reach
  are counted. With `returning` below 1 every new visitor gets its own setup.
- `iterations` of a profile counts iterations only, not setups.
- The machine is chosen with 64 KiB of memory for each such user, the most a user may keep, next to the tables and sessions:
  many users or a large pool may need a larger machine, and `check` prints that price.

### 4.4 Switching parts off

`x-capacitylab-load: {disabled: "<reason>"}` on a step or a workflow takes it out of the plan, the
operation count and the price while it stays in the file, inside a block too. The reason is 1-200 characters; `check` prints it.

```yaml
# README.md front matter needs: minCli: "0.39.0"
steps:
  - stepId: pay
    x-capacitylab-load: {disabled: "waiting for a test card"}
    operationPath: "{$sourceDescriptions.shop.url}#/paths/~1pay/post"
```

- The plan equals the plan of the folder without that part (only the digest differs). Inputs and secrets
  that only disabled steps read are not needed either.
- `check` still validates the form of a disabled part, but not its references.
- A reference to it from an enabled place is `disabled_output_used`, with both places: disable that step too.
- A disabled workflow leaves `mix`; weights are relative, so `check` prints the new shares. A workflow named in
  `setup` or `teardown`, or called by an enabled step, cannot be disabled (`disabled_setup`).
- Disabling everything is `disabled_everything`. Without `minCli` the folder is refused with `min_cli_required`:
  an older CLI would run the step.

## 5. Data files

**CSV**: RFC 4180, comma separated, header row first, at least one data row, `"` quoting with
`""` escapes, LF or CRLF, a UTF-8 BOM is dropped. Every row has as many cells as the header; a
blank line counts as a row and is refused (one final newline is fine). All values are strings.

**JSON**: an array of 1-10,000 flat objects whose values are strings or finite numbers (no
`null`, booleans, arrays or objects). Every object has exactly the keys of the first one. Use
JSON when the API needs numbers.

**Column names** match `^[a-z][a-z0-9_]{0,39}$` and must not look like a credential: a name
containing `authorization`, `cookie`, `api-key`/`api_key`/`apikey`, `token`, `secret` or
`password` is refused with `data_secret_like_column`.

**Generated data.** For values the generators do not cover (names, addresses, related ids, a
skewed mix), generate the table before the run with any script and read it with `row`. The
script runs on your machine, not on the generator; rerun it before each run (for example as a CI
step) to get fresh values. Keep within 10,000 rows and 1 MiB per file:

```sh
python3 - > LOAD/data/buyers.csv <<'PY'
import csv, random, sys
out = csv.writer(sys.stdout, lineterminator="\n")
out.writerow(["email", "city"])
for i in range(10_000):
    out.writerow([f"load-{i}@example.com", random.choice(["Berlin", "Paris", "Rome"])])
PY
```

A program can also print the table when the run starts: "A table a program prints" below.

Declare it in README `data` (`buyers: "data/buyers.csv"`) and bind
`{kind: row, data: buyers, order: sequential}`. Write a JSON array instead when the API needs
numbers.

**The pages of a sitemap.** To walk a site without a list of addresses:

```yaml
# README.md
data:
  pages: {sitemap: "https://shop.example.com/sitemap.xml", limit: 10000}
```

The table has the columns `path` (with the query), `lastmod` and `priority` (0.5 when not named). The CLI reads the
sitemap before it compiles, up to three levels of indexes, plain or gzip, 50 MiB each; the rows go into the plan, so a
repeated run asks for the same addresses. Repeats and other hosts are dropped, the latter with a count. Over `limit`
(1 to 10,000, 10,000 when not named) the first ones are taken, with the warning `sitemap_partial`; a sitemap without a page of its
host is refused. Use the address in a step: `url: "$inputs.page#/path"`.

**A table a program prints.** For rows from SQL, S3 or a generator of your own:

```yaml
# README.md
data:
  buyers: {command: ["python3", "tools/buyers.py"], format: csv, timeout: 60s}
```

```sh
capacitylab-load run ./LOAD --allow-commands
```

- `command` is the program and its arguments, 1 to 32 strings. There is no shell: `;`, `|`, `$HOME` and `*` stay as written,
  and `$vars` is refused. `format` is `csv` or `json`, `timeout` from `1s` to `10m` (`60s` when not named).
- **Nothing starts without a permission**, because a folder may be someone else's. `--allow-commands` gives it for one
  call. Without the flag `run` asks in the terminal and shows the whole text of the commands. Control characters, long
  rows of spaces and letters that pass for Latin ones are shown as codes. Commands too long for a question (2,000
  characters) are printed with the refusal and need the flag. Without a terminal `run` ends with `commands_not_allowed`,
  exit code 2. No field of the folder and no environment variable allows it, and `--yes` does not either.
- `check` and `compile` start programs only with the flag. `check` without it checks the documents and says which tables are
  unknown. `describe`, `ping`, `correlate`, the imports and `local run` never start them.
- The program runs in the folder `LOAD/`. A name without `/` is looked up in `PATH`; one with `/` must be a file of the
  repository (the nearest folder above with `.git`, else `LOAD/`) after links and `..` are resolved. Scripts named in a
  command may lie in the folder, with the files beside them: `tools/buyers.py`, `tools/names.txt`.
- It runs with your rights and your environment, without `CAPACITYLAB_*`, the `OTEL_EXPORTER_OTLP_*HEADERS` and the
  secrets of the scenario. This hides the keys from an honest program and its logs; it is not a sandbox. A hostile one can
  still read what you can: the file of the saved key, and through `/proc` the environment of the CLI and of the shell that
  started it. Read a command, and the script it names, before you allow it.
- Its stderr is shown. The errors, all with exit code 2 and no run: `command_failed` (with its exit code),
  `command_timeout`, `command_output_too_large` (8 MiB). At the timeout, on Ctrl+C and when it ends, it is stopped with the
  processes it started; on Linux also with one that moved itself to another session (`setsid`). On
  macOS, or with its environment cleared, such a process stays.
- A program starts once for a call of the CLI. Its rows are kept in memory only, count in the digest of the scenario and go
  to the service with the plan: `personal_data` warns about columns that look like people's.
- `--data buyers=./buyers.csv` takes a file instead, and the program does not start.

**Binary files** are sent as multipart file parts, `{name: photo, file: <data name>}`, or as the whole body (3.5). To
vary the file per iteration, give a table a column whose cells are binary data names and use the
replacement `{target: "/<index>/file", value: "$inputs.<row>#/<column>"}`; `check` verifies that
every cell names a declared binary file and names the row that does not. The part carries the file's
`filename` and `contentType` from README `data` and its exact bytes; `$request.body` shows the data
name, not the bytes.

**A set of files.** `photos: {files: "data/photos/*.jpg", contentType: image/jpeg}` is a table with a
row per file, in the order of their names: `name`, `size` in bytes, `type` and `content`. The mask has
`*` in the file name and names files of `data/` or of one folder inside it; `contentType` left out
comes from the extension. Bind it as any table, `{kind: row, data: photos, order: once}`, and send the
file with `{target: "/<index>/file", value: "$inputs.photo#/content"}`; `content` anywhere else is
refused. Up to 1,000 files in the sets of a folder, within the 20 MiB of all binary files. A mask
without a file is an error; hidden files and links are not taken. Renaming a file changes the digest.

## 6. Secrets

1. Name the secret in README `secrets` and in `x-capacitylab-load.secrets`.
2. Declare a workflow input (`password: {type: string}`) bound to `{kind: secret, name: SHOP_TEST_PASSWORD}`.
3. Place it whole: a header (`$inputs.password`), a header after a literal prefix
   (`"Bearer {$inputs.password}"`, no suffix), a cookie parameter, a string leaf of a JSON body
   (`password: "$inputs.password"`), or the whole value of a form field
   (`{name: password, value: "$inputs.password"}` in a form-urlencoded or multipart body; see
   [9.5](#95-form-login-with-a-csrf-token)). Refused: path, query, querystring, a multipart file,
   text bodies, interpolation inside a string, `#/pointer` into a secret.

A worked example with 125 test users in a CSV sharing one secret password, signing in on every
iteration: [cases/saas-login.md](/docs/cases/saas-login.md).

Values are supplied only at `run` (`check` and `compile` need none):

- `--secrets-file <path>`: one `NAME=value` per line; blank lines and lines starting with `#`
  are ignored; spaces around name and value are trimmed; one pair of surrounding `"` or `'` is
  removed. No `export` prefix and no escape processing.
- otherwise the environment variable with the same name. The file wins; an empty value counts
  as missing, and the run stops before any request with `Missing required secrets: <names>`.
- `--secret-source <source>`: repeatable, instead of the two above; the first source that has a non-empty
  value wins, and a source that fails refuses the run rather than passing on to the next one.
  `env`; `stdin` (a JSON object `{"NAME": "value"}`); `file:<path>` (a file as above, or one file a secret when the
  path has `{name}`); `'cmd: op read op://load/{name}/value'` (no shell: the line is split into arguments once, 10 s);
  `'url: https://vault.example.com/v1/{name}'` (30 s, three tries on 429 and 5xx, 404 means no value); or a name
  from `~/.config/capacitylab/settings.json`:
  `{"secretSources": {"vault": {"url": "https://...", "headers": {"X-Vault-Token": "..."}, "jsonPath": "$.data.data.{name}"}}}`.
  A value takes at most 24 KiB. Errors name the secret, the source and the exit or HTTP code, never the
  output. A LOAD/ folder cannot name a source: somebody else's folder must not run commands on your machine.
- `check --secrets` looks them up the same way and prints each name with its source.
- Values never enter the load plan that `compile` prints. `--cloud` sends them to the CapacityLab API with the
  run request, and the service deletes them as soon as the generator has fetched the run.

**Test users.** A data column cannot hold passwords: the column-name rule in section 5 refuses
`password`, `user_password`, `access_token` and similar names. A secret is one value for the
whole run and a generator cannot choose a secret per row, so a pool of users with different
passwords is not supported as secrets. Supported pattern: logins (emails) in a CSV column plus
one shared password secret for all test users. A handful of accounts can be separate workflows,
each bound to its own secret. Do not rename a column to get around the rule: the passwords would
then sit in plain text in the repository and in every uploaded spec.

When staging users have their own passwords, create load-test users for the run: a seed script
or the application's own sign-up or admin API makes `loadtest-0001@example.com` … with one
password, spread across tenants or plans the way real users are, and writes the CSV of their
emails (with a `tenant` column when the workflows need it). Each iteration then logs in as its row
and carries the token (§9.3) or session cookie (§9.5) from the login step, so tokens are never
stored. Pre-issued tokens in a CSV are refused for the same reason as passwords; a single API token
for all virtual users is one secret. Logins through a third-party page (SSO, OAuth, magic link) run
outside your host: give the test users a password login on staging, or a test-only token endpoint
that the seed protects.

### 6.1 What the engine hides

Everything the engine writes (messages, the summary, samples, the debug journal, OTLP) passes one
filter. It cannot be switched off. Hidden text is replaced by `[redacted:N]`, where N is its length.

- **By value:** every secret of the run of 6 bytes or more, as is, percent-encoded, in base64 (also
  inside `Basic`) and with JSON escapes. A shorter secret is hidden only by place.
- **By place:** the headers `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`,
  `X-Api-Key`, `X-Auth-Token`, `X-Amz-Security-Token`, and any header, JSON field, form field or URL
  parameter whose name contains `token`, `secret`, `password`, `apikey`, `api-key` or `api_key`. The
  scheme (`Bearer`), cookie names and attributes stay visible, and so do JSON numbers and booleans
  (`max_tokens`).
- **Short secrets:** a value under 6 bytes is not looked for: `1` would hide every `1`. `check --secrets-file` and
  `check --secrets` name such secrets with the warning `secret_short`.
- **Your names:** `redact: [cardNumber, X-Internal-Key]` hides any value of these fields, with
  everything nested in it. Case does not matter.

## 7. Load schedule

The rate flags count workflow iterations started per second across all workflows (not HTTP
requests). Each workflow gets `rate × weight / sum of weights`, rounded to 0.001/s; an ordinary
iteration sends one request per step.

| Flag | Meaning |
|---|---|
| `--rps <n>` | constant total rate, `n` > 0 (default `model.nominalRate`) |
| `--requests-per-second <n>` | constant total rate in requests/s in place of `--rps`; see `requestsPerSecond` in 7.2 |
| `--duration <d>` | constant-rate duration: an integer with optional `s`, `m`, `h` (`90`, `30s`, `2m`, `1h`); at least 1s; default `30s` |
| `--stages <r>:<d>,...` | multi-stage schedule; replaces `--rps`/`--duration`; `r` ≥ 0, decimals allowed. `=400:2m` jumps to 400/s at the first moment of the stage instead of ramping to it; `=0:30s` is half a minute without starts and is not measured |
| `--start-rps <n>` | rate at the start of the first stage (default: the first stage's target); used only with `--stages` |
| `--max-vus <n>` | iterations in flight at once, all workflows together; split by weight, at most 10,000. By default each workflow gets its own limit: its peak rate × (its pauses + its session holds + 4 s for answers) × its room size, at least 10 iterations and at most 10,000 (25,000 sessions). Giving the option replaces that limit, for sessions too |
| `--adaptive-hold` | end each hold as soon as its verdict is clear (fail at once, stable pass after 20 s); the stage durations become upper bounds; open model; one region or several `regions` ([find-capacity.md](/docs/find-capacity.md#holds-as-long-as-needed---adaptive-hold)) |
| `--search <from>..<to>` | capacity search instead of a schedule: the generator doubles from `from` (at most `to`), then halves the gap between the last pass and the first fail; each stage is judged against the SLO as with `--adaptive-hold`; replaces `--rps`/`--duration`/`--stages`/`--start-rps` ([find-capacity.md](/docs/find-capacity.md#let-the-engine-find-the-limit---search)) |
| `--precision <pct>` | with `--search`: stop once the gap is at most this share of the last pass, `1%`…`50%` (default `10%`) |
| `--hold <min>..<max>` | with `--search`: a stage passes no earlier than `min` (at least `5s`) and runs at most `max` (at least `20s` and `min`); default `20s..120s`, a search of rooms `2m..5m` counted from the moment its rooms are seated |
| `--slo "<spec>"` | with `--search`: the SLO every stage is judged by, `p50\|p90\|p95\|p99<Nms\|Ns`, `first_event_p50…first_event_p99<Nms\|Ns` (SSE streams; streams without a first output event count as over it), `first_text_pXX`, `first_tool_pXX` (only streams with that metric, excluded from the denominator otherwise), `tpot_pXX` (`no_tpot` counts as a violation in the denominator), `turn_p50…turn_p99<Nms\|Ns` (voice turns; `no_audio`/`timeout` count over it), `reply_p50…reply_p99<Nms` (WebSocket replies; an unanswered `answer` counts as over it) and/or `errors<N%`, e.g. `"p95<800ms,errors<1%"`, `"first_event_p95<2s,errors<5%"`, `"first_text_p95<1s,first_tool_p95<3s,errors<5%"` or, for rooms, `"reply_p95<800ms,errors<5%"` (default: `slo.aggregate`, else `slo.default`) |
| `--warmup <d>` | run the schedule's first rate this long before it and keep those requests out of the headline, the gate and the comparison. Not for a search, a stages schedule that starts at 0, or `--smoke` (ignored) |
| `--smoke` | ignores rate flags: exactly one iteration of every workflow, one at a time |
| `--debug`, `--debug=full` | like `--smoke`, with a journal of every request (7.6); refuses the rate flags |

Each stage ramps linearly from the previous target (for the first stage, from `--start-rps`) to
its own target over its duration. A hold is a stage that repeats the previous target. Staircase
with 10 s ramps and 60 s holds:

```bash
capacitylab-load run ./LOAD --target https://shop.example.com --cloud --stages 10:10s,10:60s,20:10s,20:60s
#  0-10s at 10/s (first stage starts at its own target), 10-70s at 10, 70-80s 10->20, 80-140s at 20
#  add --start-rps 0 to ramp 0->10 during the first 10 s
capacitylab-load run ./LOAD --target https://shop.example.com --stages 50:1m,=400:2m,=0:30s,=50:2m
#  a sale opens (50 -> 400 at once), a break without starts, then back at 50: how the target recovers
```

A schedule is at most 64 stages. Profiles (7.2) have more forms: exact numbers of iterations, bursts, staircases by
count and ready curves.

An explicit `--max-vus` is split by mix share (each workflow at least 1). The generator starts each
iteration at its planned moment; one that finds every slot of its workflow busy is not started
and counts as `unsent_slot`. A slow target needs more slots: if latency stayed flat and
`unsent_slot > 0`, raise `--max-vus`.

WebSocket sessions and streams (3.12, 3.13) need no `--max-vus`: the default counts their holds. A run may keep at most
25,000 of them open at once, estimated as rate × (the session's holds and step pauses, at least
1 s); a stream the server ends counts as its `timeout`, up to 60 s. Above that the run is refused
with `sessions_over_limit`. Sessions that last much longer than planned (slow replies) find no
slot and count as `unsent_slot`.

A run of two or more stages reports one row per stage (ramps and holds alike) and names the last
stage the target held. The rate flags belong to the open model; a closed model takes `--users`,
`--max-rate`, `--ramp-up` and `--duration` (7.3). How to read that and the summary fields: https://capacitylab.dev/docs/results.md;
refusal codes: https://capacitylab.dev/docs/api.md; how to plan a staircase:
https://capacitylab.dev/docs/find-capacity.md.

### 7.1 Stopping on an SLO breach

A capacity search should stop once the target is past its limit instead of pushing it further.
Declare stop conditions in the document; the run stops when **any** condition is broken:

```yaml
x-capacitylab-load:
  # ...
  stop:
    window: 20s                  # a stage is judged once it has run this long (5s-1h, default 20s)
    when:                        # 1-8 conditions
      - name: checkout           # shown in the report (default: the scope)
        p95: 800ms               # at most one of p50 | p90 | p95 | p99: 1ms-600s
        errors: 5%               # failed requests, between 0% and 100% (or 0.05)
        workflows: [checkout]    # only these workflows (default: all)
      - name: browsing without the product page
        p99: 2s
        workflows: [browse]
        exclude: {operations: [product]}   # operations = step ids (or stepOperations ids)
      - errors: 10%              # no scope: all requests
```

Four more keys work with the Blood engine only (`--engine blood`, run locally); a cloud run refuses them for now:

```yaml
  stop:
    delay: 30s                   # a window that began earlier does not stop the run (0s-1h)
    minSamples: 100              # a window where a condition has fewer requests is not judged
    when:
      - {name: any step, p95: 800ms, errors: 2%, each: operation, exclude: {operations: [export]}}
      - {name: trend, p95: 500ms, severity: warn}
      - {name: checks, checks: 1%}                                    # any check of the scope
      - {name: price, checks: {name: "has a price", failed: 0.5%}}    # one check, by its `name`
```

- **`each: operation`** judges every operation of the scope on its own, so a slow rare step cannot hide in a common p95; it
  is one condition of the eight. The verdict names the operations that broke it. An operation with too few answers is listed
  and fails nothing, unless none had enough. A stop window needs that many answers of an operation too. `each: workflow`
  does the same for workflows.
- **`checks`** (`check.slo`, the Blood engine) limits the share of failed checks among those that ran: `skipped` and
  `not_run` are not in it, checks with `severity: warn` are. It goes by `errors` on its own: a check that fails the request
  may break both. The verdict needs as many checks as `errors` needs answers (about 381 for 1%), else `too_few`; a check
  that never ran is "not measured" (exit code 10). A name that no step of the scope has is an error. On the command line
  the limit is of all checks: `--stop-when "checks>1%"`, `--slo "checks<1%"`.
- **`severity: warn`** shows a broken condition in the console, the report, the Markdown summary and, in GitHub Actions, as an
  annotation. It never stops the run, moves a search or changes the exit code. When every condition is a warning, the
  default limit of 5 % errors still holds.
- **`during: 99%`** (`slo.time-share`, the Blood engine) asks the bound of that share of the time, so five bad minutes of a
  three-hour run are not lost in its p95: `{name: steady, p95: 800ms, during: 99%, slice: 1m}`. Each stage of one rate is cut
  into slices from its start; ramps, `measure: false` and an incomplete last slice are left out. A slice is in target when
  its own percentile is, and it needs enough answers for that (73 for p95, 381 for p99). `slice` is 1s-1h; without it the
  shortest of 1, 5, 10, 30 and 60 s that gets them. Slices with too few answers or spoiled by the generator are not counted;
  when they are more than half, the condition is not measured (exit code 10). The run stops only when the share cannot be
  reached any more. It goes with `p50`-`p99`, `errors` and the times of a step, not with `each`, a capacity search or an
  adaptive hold. A run has at most 3,600 slices.
- **`delay`** counts from the start of the load and only holds back the stop: a stage's verdict still counts all its answers.
  To leave the first answers out of the verdict, add a stage before the one you judge. A target that stops answering ends
  the run whatever the delay.

**Other bounds**, with the Blood engine only as well. A key says what must hold, and one condition takes up to eight:

```yaml
  stop:
    when:
      - {name: tail, p99.9: 3s, avg: 300ms, max: 10s}
      - {name: no errors, errors_count: 0}
      - {name: delivered, requests_rate: {at_least: 1000/s}}
      - {name: handshake, metric: tls, stat: p95, at_most: 100ms}
      - {name: page size, metric: body_in, stat: avg, between: [1KB, 200KB], operations: [product]}
      - {name: order, metric: iteration, time: active, stat: p95, at_most: 5s, workflows: [checkout]}
      - {name: premium, p95: 300ms, labels: {tier: premium}}
      - {name: payment, p95: 1s, errors: 1%, group: payment}
      - {name: placing an order, metric: group_duration, stat: p95, at_most: 3s, groups: [checkout], workflows: [buy]}
```

- **Short keys** are `p1`…`p99.99` (up to two digits after the point), `avg` and `max` of the response time, `errors_count`,
  `requests_count`, `requests_rate`, `iterations_count` and `iterations_rate`. A time needs its unit.
- **`metric` and `stat`** name anything else. The side is `under` (<), `at_most` (≤), `over` (>), `at_least` (≥) or `between`
  (both ends count); two sides may stand together.

| `metric` | `stat` | Value |
|---|---|---|
| `latency`, `first_event`, `first_text`, `first_tool`, `tpot`, `turn`, `reply`, `dns`, `connect`, `tls`, `blocked`, `send`, `wait`, `receive`, `slot_wait`, `first_message`, `grpc_message`, `ws_ping`, `iteration`, `group_duration`, `group_response` | a percentile, `avg`, `max` | a time: `300ms` |
| `body_in`, `body_out` | `avg`, `max`, `sum`, `rate` | a size: `200KB`, `1MiB`, `5MB/s` |
| `requests`, `iterations`, `tally:<name>` | `count`, `rate` | `1000`, `50/s` |
| `errors`, `unsent_slot` | `count`, `rate`, `share` | `10`, `1/s`, `2%` |
| `custom:<name>` (3.8) | by its kind: counter `sum`, `rate`; gauge `last`, `min`, `max`; rate `share`; histogram a percentile, `avg`, `min`, `max` | in its own unit |

- **How each is judged.** A percentile and a share need enough answers (3,838 for p99.9), else the outcome is `too few`; `check`
  says when a stage is too short. An average needs 30. `avg`, `max`, counts and rates are compared as they are. An upper limit
  of a count is counted from the start of the load, warm-up aside, and stops the run within a second. A lower limit of a
  count or a rate is judged at the end of a stage, never on a ramp. A generator that fell behind is not the target's fault:
  the stage is `not delivered`.
- **`dns`, `connect` and `tls`** exist only for new connections. When every request reused one, the condition is `not measured`.
- **`first_message` and `grpc_message`** belong to streaming gRPC steps: the time to the first message of a stream (a stream
  without one counts as longer than its whole time) and the time of each message as `messageTime` takes it.
- **`ws_ping`** is the round trip of the client's own pings (`ping` of a WebSocket step); a lost one counts as over the limit.
- **`iteration`** is a whole pass of a workflow: `time: full` from start to end, `time: active` its requests without the pauses
  (parallel ones count once). Only successful passes are measured, and the verdict says how many were left out; the limit of
  errors guards the rest.
- **`group_duration` and `group_response`** are a whole pass of a [group](#317-steps-inside-a-step) by the clock, or only the time
  when a request of it was in flight. `groups` (required) lists full paths as the report shows them, `checkout/pay`; passes of
  several are judged together. Such a condition takes `workflows`, not `operations`, `group` or `labels`. A failed pass is outside
  a percentile's bound; `avg` and `max` leave it out and say how many. Refused passes and those cut by a stop do not count.
  The verdict needs as many passes as a percentile needs answers (73 for p95), however many requests there were, else
  `too few`. On the command line: `--stop-when "group_duration_p95[checkout/pay]>3s"`.
- **`workflows`, `group` and `labels`** narrow a condition, and a stage's verdict judges it on those requests alone. `group` is
  the name of a group of steps, in place of `workflows`. `labels` takes up to four names with exact values; `check` refuses
  a name no step has and a value outside `labelValues`. With an older engine a condition on `workflows` only stops the run.
- **A capacity search** takes percentiles, `avg`, `max` and shares; it refuses counts and rates, since its stages differ in load.
- **On the command line**: `--stop-when "p99.9>3s,errors_count>10,requests_rate<1000/s"`, and with `--search`
  `--slo "p99.9<3s,avg<300ms"`.

This block, added to the shop example (9.2), passes `check` and `compile`.

- **Scope.** A condition counts only the requests of its `workflows` and `operations` (both lists
  must match when both are given), minus `exclude`. Requests outside the scope never stop the run.
  `check` refuses unknown names, a scope that excludes everything, two percentiles in one
  condition and unknown keys, and prints the conditions it will apply.
- **When it is judged.** In a stepped run each stage is judged on its own requests, starting
  `window` seconds after the stage begins, so a few slow requests at the start of a fresh stage
  cannot stop the run. A constant-rate run is judged as one stage.
- **What happens.** The generator stops the load within a second, the summary has `slo_stop` (`stage_id` and what was
  breached, e.g. `checkout: p95 1192 ms >= 800 ms`), the run pays only for the minutes it ran, and
  the report names the last stage that held the SLO. The CLI prints `Stopped by SLO at <stage>: …`.
- **Streaming steps.** `first_event: {p95: 2s}`, `first_text: {p95: 1s}`,
  `first_tool: {p95: 3s}` and `tpot: {p95: 50ms}` (one of p50 | p90 | p95 | p99 each) judge and
  stop the run when the time to the first event, first visible text, first tool call or time per
  output token of the condition's streaming steps (3.12) breaks the bound (overall or scoped to
  streaming `operations`); they can stand alone or beside a percentile and `errors`. `first_text`
  counts only streams that produced visible text and `first_tool` only streams that called a tool:
  streams without that metric are not violations and leave the denominator (require
  text/toolcalls with `assert`/`expect`). `tpot` counts TPOT samples plus `no_tpot` in the
  denominator and treats every `no_tpot` stream as a violation (use `stream_options: {include_usage:
  true}` or check usage with `assert`/`expect`). Minimum answers follow the 95% Wilson rules
  (4 for p50, 35 for p90, 73 for p95, 381 for p99). In `--search`/`--adaptive-hold` the first stage
  must cover the minimum after the transition and the stream timeout `T`: `from × max(0, hold.max −
  5 s − T) >= minimum`, where `T` is the maximum timeout of the targeted streaming steps (default
  300 s); `check` refuses otherwise. `check` refuses these conditions when the document has no
  streaming step, when `operations` (or `exclude`) targets a non-streaming step, or in a room search.
  On the command line: `--stop-when "first_event_p95>2s"`, `--stop-when
  "first_text_p95>1s,first_tool_p95>3s,tpot_p95>50ms"` (and `--slo
  "first_text_p95<1s,tpot_p95<50ms,errors<5%"` with `--search`).
- **WebSocket steps.** `reply: {p95: 500ms}` stops the run when the time from a message to its
  reply (3.13) breaks the bound. On the command line: `reply_p95>500ms`.
- **Voice agents.** `turn: {p95: 2s}` judges the time from the end of a user's `say` (or a leading
  `listen`) to the agent's first speech frame (3.16); `no_audio` and `timeout` turns count as over the
  bound. On the command line: `turn_p95>2s` / `--slo "turn_p95<2s,errors<5%"`.
- **From the command line.** `--stop-when "p95>800ms,errors>5%"` replaces the block for one run
  with a single condition over all requests; `--stop-when slo` uses `x-capacitylab-load.slo`
  (`aggregate`, else `default`); `--stop-when none` disables stopping; `--stop-window 30s` changes
  the window. `--smoke` never stops on an SLO.
- **Several regions.** Each region judges its own share of the load, and a breach in one stops the
  whole run; the report names the region. A capacity search (`--search`) and `--adaptive-hold` judge
  a stage by the answers of all regions together, with any objective one region takes
  (`first_event`, `tpot`, `reply`, named `operations`).

### 7.2 Run profiles

Keep every run of the testing program in the document instead of on the command line, so it is
repeated exactly, reviewed with the code and used by CI. `run --profile <name>` runs one:

```yaml
x-capacitylab-load:
  # ...
  slo: {aggregate: {latency: {percentile: p95, maxMs: 800}, errorRatio: 0.01}}   # judges the find profile
  runs:                          # 1-16 profiles; names: letters, digits, _ and -
    search:                      # a staircase: stages (a string or a list) and start
      start: 5
      stages: [5:10s, 5:60s, 10:10s, 10:60s, 20:10s, 20:60s, 40:10s, 40:60s]
      maxVUs: 400
      stop:                      # replaces the document's stop block for this profile
        when:
          - p95: 800ms
            errors: 5%
    confirm: {rps: 15, duration: 20m}            # a constant rate: rps and duration
    soak: {rps: 15, duration: 3h, stop: none}    # none: no stop conditions
    release: {rps: 15, duration: 10m, gate: true, tags: [release]}   # the release gate (default 1 % / 20 %)
    nightly: {rps: 15, duration: 10m, view: {percentiles: [50, 95, 99.9], unit: auto, columns: [requests, errors, latency]}}   # what its results show, as --percentiles
    strict: {rps: 15, duration: 10m, gate: {errors: 0%, p95: 10%}}
    find: {search: {from: 5, to: 400, precision: 10%, hold: {min: 20s, max: 90s}}}   # a capacity search
```

| Key | Rule |
|---|---|
| `rps`, `duration` | a constant rate in iterations/s and its duration (`30s`, `20m`, `3h` or seconds) |
| `requestsPerSecond` | in place of `rps`: the load in requests/s. It is divided by the requests an iteration sends on average, by the weights of `mix`: `browse` with 4 requests and `buy` with 6, half each, make 5, and 500 requests/s are 100 iterations/s. `unit: requests` next to `stages` says that their rates are requests/s |
| `requestsPerIteration` | `{buy: 7.5}`: that average where the scenario does not tell it. `check` asks for it when a step has `when`, `while`, `until`, `during`, `foreach`, `maxTotal`, `atMostEvery`, a background, `goto`, page resources, or the workflow is a room. `choose` and `repeat` with a number are counted by themselves; client retries, redirects and the steps of `userSetup` are not |
| `stages`, `start` | a staircase as for `--stages` / `--start-rps`; not together with `rps` or `duration`. A stage may also be written `{rate: 10, duration: 60s, measure: false}`: `measure: false` keeps it out of the headline, the gate and the comparison. More forms of a stage and of the whole list stand below |
| `iterations`, `over` | exactly this many iterations spread evenly over the time: `{iterations: 5000, over: 7m}`; in place of `rps` and `duration` |
| `shape` | a ready curve: `spike`, `bell` or `smooth`, below; in place of `stages` |
| `warmup` | a warm-up before the schedule, as `--warmup`: `warmup: 30s`. The price counts it |
| `maxVUs` | 1-10,000 iterations in flight, as `--max-vus` |
| `users`, `maxRate`, `rampUp` | a closed-model run (7.3, with stages of users and a number of iterations): users, the rate ceiling and the ramp-up, with `duration`; not together with `rps`, `stages`, `start` or `maxVUs` |
| `stop` | a stop block as 7.1, or `none` |
| `search` | `{from, to, precision?, hold?: {min?, max?}}`: a capacity search as `--search from..to --precision … --hold min..max` (defaults `10%` and `20s..120s`), judged by the document's `slo` (`aggregate`, else `default`; `check` refuses the profile without one); alone, with only `maxVUs`, `gate` and `tags` beside it. `check` also refuses `from × (hold.max − 5 s)` below the minimum answers of every SLO condition (73 for p95; 381 for p99 or `errors<1%`) or 150 |
| `gate` | `true` or `{errors?, p95?, regression?}` (`1%` or a ratio below 1 such as 0.01; a bare number of 1 or more is refused): the run fails the release gate (exit 3) as with `--gate`; defaults 1 % and 20 %. `--no-gate` runs such a profile without the gate. `regression` ([ci.md](/docs/ci.md#regression-rules)): up to 16 rules `{metric, stat, max, operations? \| workflows?}` against the baseline, beside `p95` |
| `seed` | what the random choices come from (7.5), as `--seed`: `42` or up to 64 letters, digits and `. _ : -` |
| `before`, `after` | programs around the run, `{command: ["./tools/seed.sh"], timeout: 5m}`, with the rules and the permission of section 5. `before` starts first; with `vars: true` it prints `{"vars": {"seed": "s-42"}}` and nothing else, values of the README's `variables` that only a flag overrides. `after` starts when the run ends, also a failed one and one that was not created; its own failure is a warning. It needs a run that is followed: not with `--detach`, `--at`, `--when-window-opens` or `--program`. `check` and `compile` start only a `before` with `vars` |
| `tags` | up to 10 tags of the profile's cloud runs, each up to 64 letters, digits and `. _ : = / + -`; `--tag` adds more; `capacitylab-load runs --tag <t>` lists the series. A local run ignores them |

Forms of `stages` in a profile:

| Written | Means |
|---|---|
| `"=400:2m"` | jump to 400/s at the start of the stage |
| `{to: 400, for: 2m}`, `{from: 50, to: 400, for: 2m}` | a constant 400/s without a ramp; a ramp from 50 to 400. `measure: false` goes here too |
| `{burst: 2000}` | 2000 iterations at once; the stage lasts a second |
| `{burst: 500, every: 10s, for: 1m}` | 500 at once, six times. At most 25,000 in a burst |
| `{start: 10, step: 10, count: 10, hold: 1m, ramp: 5s}` | the whole list as a staircase: ten levels from 10/s to 100/s, each held a minute, 5 s ramps between them. A level of 0 is left out |

```yaml
  runs:
    sale: {stages: ["50:1m", "=400:2m", "=50:2m"]}
    import: {iterations: 5000, over: 7m}                     # exactly 5000, whatever the rounding of the rate
    door: {stages: [{burst: 2000}, "=50:1m"]}
    day: {shape: {bell: {iterations: 200000, over: 2h}}}      # exactly 200000
    flash: {shape: {spike: {base: 50, peak: 400, hold: 2m, before: 1m, after: 2m}}}
```

`spike` holds `base`, jumps to `peak` for `hold` and returns. `bell` and `smooth` spread `iterations` over `over`: `bell`
peaks at 2.4 times the average rate, `smooth` starts and ends gently and peaks at 1.5 times. Both run as straight pieces
(`segments: 10`-`20`, 16 by default) and show as one row in the report. The mix divides an exact number by weight without
losing any; `check` refuses a number too small to give every workflow an iteration.

A profile of either model may say how the run ends, and one of the open model what a start does when every slot is busy:

```yaml
  runs:
    release: {rps: 50, duration: 10m, drain: 30s, onBusy: skip}
```

| Key | Rule |
|---|---|
| `drain` | iterations still running this long after the schedule are cut: `0s` (at once) to `1h`. An iteration whose pause would end later is cut without waiting for it. Cut requests are in neither the errors nor the latency; `iterations_cut` of the run and of the stage counts the iterations, and the verdict treats them as unconfirmed. Without `drain` the run waits for them |
| `onBusy` | `wait` (default): a start without a free slot waits for one, so a stalled target gets the backlog at once afterwards. `skip`: the start is dropped (`unsent_slot`) and the next one comes on schedule. Dropped starts still count against the SLO |

Workflows may differ in what they do and when. A name of `mix` may be a variant of a workflow, and a profile may give a name
its own schedule:

```yaml
  mix:
    browse: 70
    search_short: {workflow: search, weight: 20, inputs: {q: {kind: template, parts: ["tea"]}}}
    search_long: {workflow: search, weight: 10, inputs: {q: {kind: row, data: long, order: random}}}
  runs:
    evening:
      rps: 100
      duration: 30m
      schedules:
        browse: {stages: ["20:5m", "80:20m"]}
        search_long: {users: 30, maxRate: 10, think: 5s, duration: 10m, startAfter: 5m}
```

- A variant has the steps of its workflow, its own `inputs` over the workflow's, and its own rows, SLO (`slo.workflows`),
  slots and random values. It takes `units`, `checks`, `limits` and the like of the workflow unless it has its own.
- `schedules.<name in mix>` takes any schedule of a profile (`rps`, `stages`, `shape`, `iterations`, or `users` with `maxRate`,
  `think`, `pace`), `drain`, `onBusy`, `maxVUs`, and `startAfter`: the start counted from the start of the run. Such a workflow
  leaves the shared schedule, and the profile's rate is split among the rest. Users and rates may run side by side.
- `{after: <name in mix>, maxWait: 3m}` starts a workflow when another one has ended: no more starts and nothing in flight.
  `startAfter` then counts from that moment. If the other has not ended `maxWait` (1s-1h) past the end of its schedule, the
  workflow and those waiting for it do not start, and the verdict is `not_measured` at best. Errors of the first do not stop
  the second. The run is paid for the longest chain with every `maxWait`. Works from one
  region and one machine: the first has ended only when nothing is in flight anywhere, and machines do not tell each other
  that yet. `check` warns, and a run with `regions` is refused before it is charged.
- `check` prints the load of all workflows together, its peak and its end. The run ends when every workflow has; the price
  and the limits count the peak of the sum, not the sum of the peaks.
- Stages of the summary are named `<place in mix>.stage_N` and carry `workflow` and `start_s`: they overlap in time, and each
  is judged alone. A search, `--adaptive-hold` and several machines for users do not combine with it; `--smoke` ignores it.

In a burst the generator starts every iteration as fast as it can, and the stage's `burst.spread_ms` tells how long that
took from the first start to the last; this is not counted as lateness of the generator. An iteration that finds no free
slot is not started and counts in `burst.unsent_slot`. New connections make the first burst much longer than the next.

A duration is a number with `ms`, `s`, `m`, `h` or `d`. Seconds without a unit still work, and `check` warns about them.

Flags on the command line override the profile:

- no schedule flag: the profile's schedule;
- `--rps` or `--duration` on a constant profile replace that field and keep the other
  (`--rps 5` keeps the profile's duration); on a staircase profile they make a constant run from the
  flags alone;
- `--stages` replaces the profile's schedule (its `start` too; add `--start-rps`);
- `--start-rps` alone changes a staircase profile's start; a constant profile refuses it;
- `--max-vus`, `--stop-when` / `--stop-window`, and `--gate-errors` / `--gate-p95` replace those
  fields; `--no-gate` runs a gated profile without its gate;
- on a search profile `--search`, `--precision` and `--hold` replace its range, precision and hold, and `--slo`
  its SLO; `--search` on another profile replaces that profile's schedule.

With `--profile` or a rate flag `check` also prints a forecast: iterations and requests per second, their number, slots and
connections, bytes of the requests as they are written, the machines and the price. It is the calculation of the service, and
`check --json` has it in `data.forecast`; what cannot be told before a run (`bytes_in`, the pace of a closed model) is `null`.
The summary of a load in requests has `request_rate: {target, actual, retries}`: `actual` are first attempts per second of
the schedule, `retries` came on top of them, and the report says why `actual` is off by more than 5%.

`check` validates the profiles and lists them. `--smoke` takes no profile. `status <run-id> --wait`
does not read `LOAD/`: give it the gate flags (the CLI prints them for a `--detach` run). Editing
`runs` or the README text does not change the scenario digest, so comparisons and the
run-to-run spread carry on. The CLI's `Next step:` says which profile to add or update after each run.

#### Running a part of the scenario: `--workflow`

`--workflow <id>` (repeatable; `run`, `compile`, `check --share`) runs only the named workflows of `mix` and
`background`; setup and teardown still run.

- Every chosen workflow keeps its own rate: at 100/s with `mix: {browse: 70, buy: 20, admin: 10}`,
  `--workflow buy` runs 20/s. A profile's rate and a closed model's `users` and `maxRate` are scaled the same way,
  with at least one user per workflow.
- `--rps`, `--stages`, `--search`, `--users` and `--max-rate` on the command line are the load of the chosen part, split by
  its weights.
- The run gets the tag `partial:<ids>` and its own digest: it is compared only with runs of the same part and cannot be
  pinned as a baseline.

### 7.3 Closed model: a fixed population

The open model sends iterations at a set rate whatever the latency: that is how a public site
behaves, and it shows a slow target as queueing and errors. Some systems have a fixed population
instead: operators of an internal CRM, a pool of workers, a call centre. Each user starts the next
iteration only after the previous one and a pause, so a slower target means fewer iterations, not
more queued ones. Describe that with the closed model:

```yaml
x-capacitylab-load:
  model: {kind: closed, users: 40, maxRate: 20, think: 2s-5s, rampUp: 1m}
  runs:
    operators: {users: 40, duration: 20m}
```

| Key / flag | Rule |
|---|---|
| `users`, `--users` | concurrent users, 1-2500, at least one per workflow in `mix`; split by weight (each workflow at least one, the rest by the largest remainder); each runs one iteration at a time |
| `maxRate`, `--max-rate` | the ceiling of workflow iterations/s across all users, split by weight. The generator keeps a workflow within its share: by any moment of the run it has started at most `share × seconds` iterations, and each user starts at most one per `users / share` seconds (after a stall of the target, waiting users may restart at once, one each). The key's rate ceiling applies to it. The price does not depend on it: a run pays for its machine's minutes ([access.md](/docs/access.md#ceilings-and-price)) |
| `think` | a user's pause after each iteration: `2s`, `500ms`, or a uniform range `1s-5s`; at most 10 minutes; default none |
| `pace` | from the start of a user's iteration to the start of the next one: `10s` or a range `5m-7m`, 1ms to 24h. An iteration that takes longer is followed by the next at once, nothing is caught up, and `pace_missed` counts it. With `think` too, the longer of the two holds. `maxRate` stays the ceiling: `check` warns when `users / pace` is above it |
| `rampUp`, `--ramp-up` | time to start all users linearly; the whole run is one stage (no per-stage table) |
| `--duration` | the hold after the ramp-up, default `30s` |

`--rps`, `--stages`, `--start-rps` and `--max-vus` are refused for a closed model, and the closed
flags for an open one; `--smoke` works for both. Pick `maxRate` above the rate the users can reach
(`users / (pause + iteration time)`): when a run reaches its ceiling, the ceiling set the rate, not
the target, and the CLI's `Next step:` says to raise it.

A profile may also change the number of users on the way, or end by the number of iterations instead of the clock:

```yaml
  runs:
    staff: {startUsers: 0, users: ["20:2m", "20:10m", "100:5m", "=40:5m"], rampDownGrace: 30s, maxRate: 50}
    once_each: {users: 20, iterations: 1000, maxDuration: 10m}   # each row of a 1000-row file once
    warm: {users: 20, iterationsPerUser: 50}
```

| Key | Rule |
|---|---|
| `users` as a list, a string or a staircase | stages of users, written as the stages of a rate (7.2): `100:5m` changes the number evenly over 5 minutes, `=40:5m` at once. 0-2500 users, up to 64 stages; each stage is a row of the report with its own verdict. `startUsers` is the number at the start (default: the first stage's own). They replace `rampUp` and `duration` |
| `rampDownGrace` | when there are fewer users, an extra one finishes the iteration and leaves; a user in a pause leaves at once. An iteration still going after this time is cut: `30s` by default, at most `10m`. A cut iteration is `interrupted`, not an error. When the number grows again a new person takes the place: the number (`user`) is the same, the kept cookies, connections and `$user` values are not |
| `iterations`, `iterationsPerUser` | the run starts exactly this many iterations, in all or by each user, and ends when they are done. A mix divides `iterations` by weight; every workflow needs at least one per user |
| `maxDuration` | with either of them: no iteration starts after this time, `10m` by default. What was not started or was cut stands in `iteration_budget`, and such a run does not pass (exit 10 with `--fail-on-slo`) |

### 7.4 Setup, teardown and background workflows

Some runs need data first (test products, a reset catalog) and a cleanup after, and some systems
have work going on beside the users (a reindex, an import). Describe them as workflows of
the document, outside `mix`:

```yaml
x-capacitylab-load:
  setup: seed                    # runs once; the load starts only after it succeeded
  teardown: cleanup              # runs once after the load
  background:
    reindex: {rate: 0.2}         # 0.2 iterations/s for the whole run, whatever the load does
  mix: {browse: 70, buy: 30}     # setup, teardown and background workflows have no weight
  inputs:
    browse:
      product: {kind: setup, from: "$steps.create.outputs.ids", pick: true}
    cleanup:
      ids: {kind: setup, from: "$steps.create.outputs.ids"}
```

| | Rule |
|---|---|
| Setup | runs once before any load iteration (in a multi-region run only on the leader machine); the load waits for it. Its step outputs reach the load and teardown through `{kind: setup, from, pick?}` inputs (4.1): each output up to 4 KB, 64 KB in all. A structured setup must run every step whose output the load reads: skipped by `end` or `goto`, it counts as failed. If a step fails, the run stops before the load: no load is sent, the run pays only for the minute it ran, teardown is skipped, the CLI exits 5 and the report names the step and its status; such a run never becomes a baseline. Smoke runs it too |
| Teardown | runs once after the load, with the setup outputs (not after a failed setup). A failure does not fail the run: the report warns that test data may be left |
| Background | each at its own `rate` for the whole run (one iteration in a smoke); its requests stay out of the load's numbers, the stop conditions, the verdict and the gate, and the report shows them apart. They do not change the price: a run pays for its machine's minutes |
| Limits | ordinary step lists or structured workflows (3.11), for example a setup that polls until the data is ready; a structured setup hands over the outputs of its own steps, calls included. No `units` needed. Setup and teardown each finish within 60 s (a list sets its own limits, below); their requests time out after 15 s unless the step sets `timeout` (3.2), and a step that would run past the limit fails them. The run's machine and test window get 60 s for each on top of the duration, and each adds 1 iteration to the price. Stages and stop windows count from the start of the load, after setup. Each background workflow has in-flight slots of its own: its rate × (its pauses and holds + 30 s for answers) |

**Several setups.** `setup` and `teardown` also take a list of up to 16 (needs the Blood engine). A row is a
`workflowId` or an object:

```yaml
  setup:
    - {workflow: seed_catalog, timeout: 5m}
    - {workflow: make_buyers, for: [buy], required: false}
  teardown: [cleanup]
  inputs:
    buy:
      buyers: {kind: setup, workflow: make_buyers, from: "$steps.create.outputs.ids"}
```

| Field | Meaning |
|---|---|
| `workflow` | the workflow to run |
| `timeout` | its limit, 1 s to 10 min; `60s` by default |
| `dependsOn` | setups to wait for. One that reads another's output waits for it without this |
| `for` | setup only: the workflows of the mix or background that need it; another workflow cannot read its outputs. Without `for`, those that read its outputs |
| `required` | setup only, `true` by default. If a required setup fails, the others stop and no load runs. If an optional one fails, only its workflows are dropped: the others keep their rates, and the run ends as not measured (exit 10). If that drops the whole mix, the setup failed |

- Setups that do not wait for each other run up to 4 at a time, in the order of the list. The summary has a row for each
  in `setups` and `teardowns` (`outcome`: `ok`, `failed`, `skipped`, `timeout`) and the dropped workflows in
  `workflows_dropped`.
- Teardowns run one by one in reverse order, also after a stop (then within 3 s in all) and after a failed setup. One that
  reads or `dependsOn` a setup runs only if that setup started.
- The run's machine and price get the longest chain of setups plus the teardowns' limits on top of the duration.

**Setup apart from the load.** While you debug a scenario on your own machine, `capacitylab-load local run` can keep
the prepared data between runs (the cloud keeps no setup outputs and refuses these flags):

```bash
capacitylab-load local run ./LOAD --save-setup-outputs s.json          # setup and load, no teardown
capacitylab-load local run ./LOAD --no-setup --setup-outputs s.json    # the load alone, any number of times
capacitylab-load local run ./LOAD --only-teardown --setup-outputs s.json
```

The file holds the outputs as they are, so it is written for its owner only (mode 0600). It fits the same setups and
targets; a file of others is refused, while the load may change. `--no-setup` needs no file when the load reads no
setup outputs. A run without its setup says so in the report.

### 7.5 Arrivals: uniform or Poisson

By default an open model starts iterations evenly: at 100/s, one every 10 ms. Real users arrive
independently, in bursts and lulls around the same mean. `arrivals: poisson` starts them at random
moments with the same rate:

```yaml
x-capacitylab-load:
  model: {kind: open, nominalRate: 5, arrivals: poisson}
```

| | Rule |
|---|---|
| Rate | the same schedule, stages and ramps: each stage plans as many iterations as with `uniform`, at random moments that follow the stage's rate (a ramp gets more of them towards its higher end). On a hold the gaps are exponential with a mean of 1/rate, so a second holds about `rate` iterations, sometimes many more |
| Repeat | the moments come from the run id: a rerun of the same run plans the same ones, another run other ones. A run split across regions starts each moment once |
| Lateness | measured from each iteration's planned moment, as with `uniform`: a gap is not lateness, and a burst that finds every in-flight slot busy counts as `unsent_slot` (raise `--max-vus` if latency stayed flat) |
| Price, limits | unchanged: the same iterations as `uniform` |
| Not with | the closed model (its users start the next iteration after the previous one and a pause; `check` refuses `arrivals` there) and `--smoke` (one iteration) |

`capacitylab-load check ./LOAD` shows `poisson arrivals` beside the rate, and `compile` puts `intervals: poisson` into every workflow's `arrivals` in the plan.

**Repeating the random choices.** Poisson arrivals, random pauses, branches by weight, retry jitter, `random` values, chosen and
shuffled rows, returning users: they all come from one seed. `--seed 42` or `seed` in a run profile sets it; without it the seed is
the run id. The summary always carries `seed`, and the report prints the command that repeats the run. Two runs with the same seed
and plan give the same values to the same iteration number, on any number of generator threads and machines; the order of
sending still depends on the target. `uuid`, idempotency keys, trace ids and `date` are new every time.

### 7.6 One pass with a journal

`--debug` runs every workflow once and answers "why did this step fail": it prints each request in
order and writes a journal. `--debug` keeps the headers as they went on the wire, `--debug=full` the
bodies too, up to 64 KiB each.

```text
checkout #1
  1 login  POST https://api.example.com/login  200  84 ms  outputs: token=[redacted:142]
  2 pay    POST https://api.example.com/orders  400  31 ms  FAILED $statusCode == 201; got 400
      sent     {"total": "19.90", "currency": "EUR"}
      received {"error": "total must be a number"}
  iteration failed at step pay
Journal: pay.jsonl (12 records, 9 KB)
```

- The rate flags, `--regions` and `--search` are refused. `--profile` gives its pauses and tags; its
  schedule, stop and gate are left out.
- `--debug-file <path>` names the journal (default `capacitylab-debug-<run>.jsonl`). An existing file
  is refused; the new one is readable by you alone.
- The journal changes no request: headers, order, connections and timeouts are those of a plain run.
- It holds at most 10 MiB: later records are left out, and its last line says how many. Secrets are
  hidden (6.1), but the bodies are your target's data: treat the file accordingly.
- A cloud run's journal is kept 7 days for the run's key (`GET /runs/<id>/debug`). The report and its
  public link never show it.

A WebSocket, Socket.IO, event stream or gRPC stream is shown message by message, with what a message lacked to
be the awaited one:

```text
  1 session  GET https://api.example.com/ws  101  43 ms
      +0.043  →  38 B  {"type":"join","room":"r1"}
      +0.051  ←  61 B  {"type":"welcome","v":3}  reply: /type equals "joined", got "welcome"
      +5.044  time is up  reply: /type equals "joined", got "welcome"; 1 received
```

A `message` record has `dir`, `bytes`, `kind` and `text`, `hex` or the decoded `value`, `matched` or `missed`. Text is
kept up to 4 KiB, binary data up to 256 bytes; a session keeps 1,000 messages and 1 MiB, the rest is counted. Pings and
keepalives in a row are one record; the last one of a gRPC call is its status with the trailers.

The file is JSON Lines, `capacitylab.debug-journal/1`: `journal`, then `iteration_start`, `vars`,
`message`, `request`, `wait`, `log`, `step_end`, `iteration_end`, and `end`. Skip a `type` or a field you do not know: new ones
may appear.

#### Rare branches

One pass takes one branch of a `choose`. `capacitylab-load local run` can name it, whatever its weight:

```bash
capacitylab-load local run ./LOAD --debug --branch checkout=paypal   # repeatable; banner=yes for a `probability`
capacitylab-load local run ./LOAD --debug --all-branches             # as many passes as every branch needs
```

`--all-branches` makes 64 passes at most for a workflow, leaves out branches of weight 0, and ends with the
branches and steps it did not reach: a branch that a response decides (`when`, `switch`) cannot be forced. The
branches are not part of the plan. The cloud makes one pass and has neither flag.

#### A page, saved responses and what changed

- `--html debug.html` also writes the journal as one page with no script and no outside link. Bodies are shown
  as text.
- `--debug=full --save-responses before/` saves each response to a new folder, readable by you alone. Secrets
  are hidden; personal data of your target is not, so do not commit the folder.
- `--debug=full --compare before/` compares this pass with a saved one and exits with 3 when they differ. JSON
  is compared field by field (`buy.cart /total: 10 → 12`), with the order of keys left out; other text line by line.
  `--ignore /items/*/updatedAt` leaves out a field and all below it, `--ignore-text <regex>` a part of a text body.
  A body over 64 KiB is compared by its size.

`vars` tells where a value came from. The first one of an iteration is complete, the next ones hold
only what the step changed: `set` with `name` (`$inputs.user`, `$steps.cart.outputs.id`), `type`,
`value` (up to 1024 characters), `origin` (`row`, `random`, `secret`, `output`, `default`, …) and, for
data, `row`: the row's number from 1; `unset` names what is gone. An input appears once a step reads it.

#### A message of a step

`log` prints your own words where the journal is too much:

```yaml
x-capacitylab-load:
  log: "cart {$steps.cart.outputs.id}, total {$fn.fixed($steps.cart.outputs.total, 2)}"
```

```text
log: checkout #12 cart: cart 17, total 3.14
```

- It is evaluated after the outputs of the step, also when the step failed. What cannot be read prints
  `<none>`, an object prints as JSON, a line holds 1 KiB, and control characters are escaped. A
  message never fails a step.
- Under load the engine prints the first 20 messages of a step to stderr and only counts the rest:
  `step_logs` in the summary.
- Secrets and cookies print as `[redacted:N]`.

#### From your own machine

`check --live` makes the same pass from the machine it runs on: a local server, a service behind a VPN,
or a functional check in CI. It needs no key and no credits, and connects to the target alone.

```text
$ capacitylab-load check ./LOAD --live --target http://localhost:3000
checkout  login  POST /login   200  41 ms  token=[redacted:142]
          pay    POST /orders  400  12 ms  FAILED
3 checks passed, 1 failed, 0 skipped
LOAD/checkout.arazzo.yaml#/workflows/0/steps/1: status — expected 201, got 400
```

- Every workflow runs once by one user, the setup before and the teardown after them; the whole pass
  takes 60 seconds at most, retries and their pauses included. A pass that did not fit is stopped and never
  exits with 0; the teardown runs even then, within 15 seconds more. As in
  `run`, a failed `setup` skips the teardown: no load was sent, and there are no setup outputs to clean up
  by. With `setup` and `teardown` written as lists the teardowns run after a failed setup too (7.4). The rate flags are refused: load goes
  through `run`.
- The pass sends at most 1,000 requests, setup, teardown and retries included, whatever `repeat`, `during`
  or `foreach` say: a loop that wants more ends its workflow as failed, and the command says that the pass is
  limited. A lower `maxRequests` of the scenario stays. The workflows share the limit; a step that follows
  redirects or logs in takes its share for the most requests it can make. Messages inside a WebSocket, gRPC
  or voice session are not counted, nor are redirects of a workflow without loops, blocks or actions.
- `http://` is accepted for localhost, private addresses and names of your own network. A certificate
  of your own CA needs `--ca-cert`. Secrets come from the environment, `--secrets-file` or
  `--secret-source`, as with `run`.
- Exit codes: 0; 3 when a step or a check failed; 5 for the setup; 6 when nothing answered; 2 for wrong
  flags. A check that was not reached is `not_run`, not a success.
- `--json` puts the table into `data.probe`; `--debug` prints the requests as well.
- `--engine-file <path>` names the engine binary. An engine published for your platform is downloaded
  once after a question (`--yes` in CI) into `~/.cache/capacitylab/engine` and compared with its SHA-256.

#### Trying a selector

`extract` runs one selector on a saved answer with the engine's own code, so the value is the one a run
would keep. Nothing is sent anywhere.

```text
$ capacitylab-load extract --from pay.jsonl:7 --type regex --selector 'order=([0-9]+)' --match last --all
matches: 3, taken: 2 (from 0)
type: string
value: "19"
  0 at byte 0: string "17"
  1 at byte 10: string "18"
  2 at byte 20: string "19"
```

- `--from` is a file up to 10 MiB, request `<seq>` of a debug journal or `-` for stdin. The flags have the
  names of a step output's fields: `--context`, `--type`, `--selector`, `--group`, `--flags`, `--match`,
  `--transform` (`trim,lower` or a JSON list).
- `--all` lists the first 100 matches; `--json` puts everything into `data.matches`.
- A journal is masked, so a selector of a secret finds `[redacted:N]`. When the journal has only the
  beginning of a body, the command says how much was searched.
- Exit codes: 0 found, 1 not found, 2 a wrong selector, with the place of the error for a regex.
  `--engine-file` and `--yes` are those of `check --live`.

#### One request: `ping`

`ping` sends one request with the engine from this machine, without a folder, a key or credits:

```
$ capacitylab-load ping https://shop.example.com/api/items --expect '$statusCode == 200'
200 · h2 · 1.8 KB (gzip, 6.1 KB) · cf-cache-status: HIT
DNS 12 · TCP 18 · TLS 21 · wait 64 · body 2 ms · 104.18.2.3:443 · TLS 1.3, certificate until 2027-03-12
the request went from this machine, not from a region of the generator
$ capacitylab-load ping --step buy/login ./LOAD --env staging
```

- `-X`, `-H`, `--query name=value`, `--form name=value`, `--data`, `--json-body` make the request; `$NAME` in single quotes is a
  secret, as in `quick`. `--basic <login>` signs in with the secret `PING_PASSWORD`.
- `--expect` takes a condition of 3.7, up to ten times. `--select` prints a part of the answer: a JSON Pointer or a
  JSONPath of JSON, or `css:article h1`, the text of a page's element.
- `--http1` speaks HTTP/1.1 even when the server offers HTTP/2.
- `--body` prints the body with its secrets hidden. Without it the body is neither printed nor written anywhere.
- `--step <workflow>/<step>` sends one step of a folder as the cloud run would, with its inputs and secrets. A step that
  reads the output of an earlier one is refused: `check --live` runs the whole workflow.
- A redirect is printed and not followed.
- Exit codes: 0; 3 when an `--expect` or a check of the step fails; 6 when there is no answer or the certificate is wrong, with
  the certificate's dates; 2 for flags.

### 7.7 Failed requests under load

An error that shows only at 500 requests a second cannot be repeated by one user. `capture` keeps the
first failed requests whole, with what was sent and what came back:

```yaml
x-capacitylab-load:
  capture: {on: failure, perStep: 5, maxBytes: 16384}   # the document, a workflow or a step; off turns it off
```

- `perStep` (1 to 20, default 5) is per step and cause: 503s do not push out a failed check.
  `maxBytes` (0 to 65536, default 16384) cuts each body; 0 keeps the headers alone.
- A run keeps at most 200 requests and 4 MiB. The summary's `captured` has the numbers, and an
  example in `exemplars` is marked `captured` when its request was kept.
- The engine holds the beginnings of bodies in flight, up to 64 MiB. A request without room is
  counted in `dropped`; it is sent and measured all the same.
- An offline run writes `--failures <path>`, by default `<summary>.failures.jsonl`, readable by you
  alone. A cloud run keeps them 7 days for the run's key:

```text
$ capacitylab-load failures run_7f3a --step pay
checkout / pay: 503 — 214 failed, 5 captured
  +12.4 s  peak  POST https://api.example.com/orders  503  31 ms
      sent     {"total": 19.9}
      received {"error": "no connection to the pool"}
```

Secrets are hidden (6.1), but the bodies are your target's data. The report and its public link show
only the numbers. The file is JSON Lines, `capacitylab.failure-samples/1`: `journal`, `request`
records as in 7.6 with `workflow` and `stage`, and `end` with the count of every cause.

A failed session has `messages: {sent, received}`. One session of a hundred (256 at a time on a machine) also keeps its
last 20 messages, up to 16 KiB: they stand before its `request` as `message` records of 7.6, without `missed`.

### 7.8 What the server said

`500 × 412` does not say what broke. With `errorText` the report counts the messages of failed answers:

```yaml
x-capacitylab-load:
  errorText: /error/message   # where the body keeps the message; graphql is /errors/0/message; off
  errorValues: false          # a failed check shows what it expected, not what it received
```

```text
POST /pay: 412 of 9000 failed - 500 x412
  “Lock wait timeout exceeded for order *” ×398 (500)
  “Connection pool exhausted: */* in use” ×14 (500)
```

- The settings go to the document, a workflow or a step; the nearest one is used. Without them nothing is read.
- Numbers, hexadecimal strings of 8 characters or more and words over 32 characters become `*`, so one cause is
  one line. Secrets are hidden first (6.1), and a text is cut at 200 bytes.
- A check that failed on an expected status shows `expected /price == *, got *` unless the body has the message.
- A step keeps five texts, the rest are counted in `other texts`. A body over 64 KiB, one that is not JSON or
  has no string at the pointer gives no text; the reason stays.
- Only the body of an unexpected answer is read for this. WebSocket and voice steps have no texts.
- The texts are your target's words: they are in your report, not on its public link.

### 7.9 Environments

`x-capacitylab-load.environments` names the places a scenario runs in, so nobody writes their addresses by hand:

```yaml
x-capacitylab-load:
  environments:                  # at most 16; names: a-z, 0-9 and -
    staging:
      targets: {target: "https://stage.example.com"}    # by the names of sourceDescriptions; origins
      region: fra                # or regions
      profile: smoke             # applies without --profile
      data: {users: "data/users-stage.csv"}             # another file for a table; README.md must name it in data too
      vars: {tenant: big}        # values of README.md variables
      secrets: {SHOP_PASSWORD: STAGING_SHOP_PASSWORD}   # the scenario's name: the name its value is looked up under
    prod:
      targets: {target: "https://shop.example.com"}
      confirm: true
```

`run ./LOAD --env staging` takes all of it; `compile`, `check`, `describe` and the offline CLI take `--env` too. The
order is the document, the environment, the profile, the flags: a later one wins, so `--target` or `--region` beside
`--env` replaces that field for one run.

- There is no default environment: without `--env` a run needs `--target`. An unknown name is refused with the list.
- `confirm: true` asks in the terminal before the load starts. Without a terminal the run ends with
  `confirmation_required` unless `--yes` is given.
- The other table must have the columns and types of the first one.
- A secret-like value in `vars` is refused: name it in `secrets`. A missing value is reported by the environment's name.
- `check` without `--env` checks every environment.
- The summary keeps the name (engine `blood`), and a comparison of runs on two environments says that they differ. The
  block is not part of the digest; another table and other variables of an environment show in the digest and in the summary.

### 7.10 Capabilities in preview

The format of a new capability may still change. Such a capability works only in a folder that names it, so an update of
the CLI never changes a scenario by surprise:

```yaml
x-capacitylab-load:
  preview: [tls-net.proxy-protocol]      # at most 20 ids
```

- `capacitylab-load features` lists what is in preview and what was removed. Everything else is stable and needs no name.
- A field in preview without its name is refused with `preview_required`; the message ends with the line to paste.
- `preview_unknown` is a name that no capability has, with the nearest one. There is no word for all of them at once.
- When a capability becomes stable the folder works on, and `check` says that the name can go (`preview_graduated`).
- `preview_removed` names what replaces a removed capability.

`preview` is the author's consent and is not part of the digest; whether an engine can do it is decided apart from it.
The summary keeps the names (engine `blood`), and a comparison with a run of another engine version says so.

### 7.11 Changing the load by hand

For a test you watch together with a team, change the load of a run while it goes:

```sh
capacitylab-load control <run-id> rate 50 --over 30s
capacitylab-load control <run-id> pause
capacitylab-load control <run-id> resume
capacitylab-load control <run-id> hold
capacitylab-load control <run-id> next
```

- `rate` goes to this many iterations a second (users in a closed model), at once or evenly over `--over`. It cannot be
  above the highest load of the plan. The mix keeps its shares; background workflows keep their rate.
- `pause` starts no new iterations; those in flight finish. After 10 minutes of pause the run stops.
- `resume` goes on from a pause with what was going before it; after `rate` or `hold` it returns to the plan.
- `hold` keeps the load at the level of that moment. `next` goes to the next stage of the plan, after the last one the
  load ends.
- The run does not get longer: a pause and a hold take time from the rest of the plan.
- A command applies about 3 seconds later, at the same moment on all machines.
- A command cuts the stage: the rest is a stage `manual-1`, `manual-2` and so on. The summary lists the commands in
  `control`.
- The limits of such a run are shown but not judged, and it is never a baseline. A stop on an SLO breach still works.
- Not for a capacity search, adaptive holds, rooms, workflows with their own schedules, a set number of iterations or
  bursts.

The engine on your own machine takes the same commands through a socket: `run --control /tmp/run.sock`, then
`control /tmp/run.sock rate 50 --over 30s`. With several machines the socket is at `coordinate`.

## 8. Common check errors

| Message (abridged) | Fix |
|---|---|
| `README.md#front-matter: /secrets Missing key` | add `secrets: []` |
| `The folder holds a file the README.md manifest does not name` | declare it under `data`, or move it out (dotfiles and `results/` are ignored) |
| `.../units/<workflowId>: Missing key` | add a unit for every workflow in `mix` |
| `step X of workflow A and step X of workflow B send operation X with different sources, methods or paths` | same `stepId` for different requests: rename, or use `stepOperations` (3.10) |
| `... under different names` / `... with different expected statuses` / `... request bodies of different structure` | make the shared steps identical, or rename |
| `Operation names must be unique` / `Business operation names must be unique` | two steps share a `description`, or two workflows a `summary` |
| `A step's success criteria include its status condition` | add `$statusCode == 200` exactly (spaces matter; `>=` is not a status condition) |
| `Business operation X needs a mix weight` / `Mix names an unknown business operation` | `mix` must list every workflow, and only those |
| `Input x has no binding` / `Input x is not declared in the workflow's inputs properties` | keep `inputs.properties` and `x-capacitylab-load.inputs` in sync |
| `The field generator is gone ...` | delete the alias input and its generator; read the column as `$inputs.<row input>#/<column>` |
| `secrets lists exactly the Account secret names the document places: ...` | set `x-capacitylab-load.secrets` to that list |
| `data_secret_like_column` | rename the column; put credentials in secrets (section 6) |
| `A secret-bearing header must use a secret reference, never a literal value` | use a secret input or a step output |
| `An operation declares no Cookie header ...` | remove the `Cookie` header; rely on the jar or `in: cookie` |
| `A secret is placed only in a header, cookie or JSON body string ...` / `... never in a text body, a file, the path or the query` | move the secret (section 6): a header, a JSON string or a form field's whole value |
| `XPath selector, character 5: ...` | rewrite the expression from that character with the axes and functions of section 3.6 |
| `Arazzo 1.1 selector types are jsonpath, jsonpointer and xpath ...` | replace `type: regex` with `type: xpath` and the XPath of the field (section 3.6) |
| `The generator does not check "anyOf"; an input schema may use: ...` | use the keywords of section 3.11, or check the value in a step |
| `... pattern "..." is not I-Regexp (RFC 9485)` / `Input schema pattern "..." is not RE2` | rewrite the regular expression in the allowed syntax (section 3.11) |
| `JSON operations require an application/json Content-Type` | set `requestBody.contentType` |
| `HEAD cannot declare a body` | use another method, or send query parameters |
| `The operationPath names no method` | end it with `/get`, `/post`, ..., or write `method` on the step (4.3) |
| `The placeholder {id} ... is not filled` | add `{name: id, in: path, value: ...}` |
| `Declare the query in query, not the path` | remove `?...` from `operationPath`; use `in: query` |
| `An operationId resolves only against an OpenAPI description` | name the description in README.md (`openapi`, 8.2) or use `operationPath` |
| `A row input reads one column` / `Data file X has no column Y` | read `$inputs.<row>#/<existing column>` |
| `reads $steps.X, which is this step or a step after it` / `declares no output` | read only earlier steps' declared outputs |
| `min_cli_required` / `disabled_output_used` / `disabled_everything` / `disabled_setup` | see 4.4: add `minCli`, or disable the steps that depend on the disabled one too |
| `Unknown workflow "x": did you mean "y"?` | `--workflow` takes a workflow of `mix` or `background` (7.2) |
| `Unknown setting x` / `x belongs to the document's own x-capacitylab-load block` / `x is not a setting of a step: write it on ...` | fix the key or move it to a level that takes it (4.3) |
| `unsupported_capability: The cloud engine does not support what this scenario uses: ...` | remove the setting on the named steps (4.3) |
| `Expected no excess property` | unknown or misspelled key (in README `data` also an invalid data name) |
| `field <name> takes <type>, <value> is out of range` | the number does not fit its protobuf field: fix the literal, the bound of `random` or the data column the message names (3.13) |
| compile: `Missing --target <name>=<url> for sourceDescriptions: api` | add one `--target <name>=<origin>` per source |
| compile: `Target URL must be an origin without a path` | pass `https://host` only |
| `.../stop/when/0/operations: Unknown operation "x"` | use a step id (or a `stepOperations` id) that exists |
| `Declare at most one latency percentile` / `This stop condition excludes every request` | one of p50/p90/p95/p99 per condition; narrow `exclude` |
| compile: `--stop-when slo needs x-capacitylab-load.slo.aggregate or slo.default …` | declare an SLO or use `--stop-when "p95>…"` |

`check` also warns, without failing, when a `sequential` table has fewer rows than the plan starts
iterations: `<workflow>.<input> reads 10 rows of users in order, and the plan starts 600 iterations`.

### 8.1 Advice on the scenario

`check` prints `advice [<code>] <place>: <what to do>`, at most three places per code. Advice does not
change the exit code; `check --strict` ends with 2 when there is any, for CI. With `--json` all of it
is in `warnings` of the last line: `[{code, place, message}]`.

| Code | When |
|---|---|
| `cached_url` | a GET or HEAD whose URL repeats: a cache answers it (below) |
| `few_samples` | a run profile starts too few iterations for its percentile |
| `status_only` | no step of a workflow looks past the status: no check of the body or a header, no `outputs` |
| `no_pauses` | three or more requests in a workflow and not one pause, nor `think` in a closed model |
| `few_rows` | a table has fewer rows than the workflow has users at once (`users` or `maxVUs`) |
| `single_login` | a secret in a body and nothing from a LOAD/data row: every user signs in to one account |
| `literal_token` | a value looks like a recorded token, key or UUID |
| `foreign_host` | a source is not of the domain of the first one; only for sources whose `url` is `https://…` |
| `constant_body` | a POST, PUT or PATCH sends the same body in every iteration |
| `graphql_unnamed` | a GraphQL operation has no name, so the report shows its fields instead |
| `no_slo` | a run profile has neither `stop` nor `gate`, so its run ends without a pass or a fail; `stop: none` says it is meant |
| `telemetry_rule_unused` | a rule of `telemetry.metrics` fits no metric or step: usually a typo |

Turn off what is meant to be so, and say why; an unknown code is an error, so a typo turns nothing off.
The notes of the report go by the same key (`no_slo`, `few_samples`, `old_engine`, `knee`, `bimodal`,
`drift`, … — the error lists them); the report ends with what was turned off and the reason:

```yaml
x-capacitylab-load:
  lint: {no_pauses: "the client is a program, it does not pause"}
```

#### A cache would answer the run

A GET or HEAD request whose URL is the same in every iteration is often answered by a CDN or a
reverse proxy. The run then measures the cache, not the backend, and its "limit" is the cache's.
`cached_url` names each GET/HEAD step that will run (workflows in `mix` and
the workflows they call or go to) when its URL (path, query or querystring values):

| Text | Means | Fix |
|---|---|---|
| `the same request every iteration` | nothing in the request changes; a `secret` is the same in every iteration too | take a path or query value from an input that changes (4.1): `row`, `uuid`, `iteration`, `random` (`min` < `max`), `date` (a range of days or a time format), `pick` |
| `the same URL every iteration, only headers change` | only headers other than `Authorization` change; a cache keyed by the URL ignores them | the same |
| `at most N distinct URLs (from <data>)` | the URL is built only from `row` columns with fewer than 100 distinct values; `sequential` inputs move together | a column with more distinct values, more rows, or another changing input |

A changing `Authorization` header or cookie silences the warning: shared caches do not answer
such requests. A value from an earlier step's output or a call argument counts as changing.
`compile` and `run` print the same lines on stderr, except with `--smoke`. Turn it off with
a reason when it is meant: a home page or a health check may be meant to repeat. After a cloud run,
`cache_hits` shows which responses a cache actually answered, by its response headers
([results.md](/docs/results.md)).

### 8.2 The scenario and the OpenAPI description

With `openapi: {kind: path, path: "../openapi.yaml"}` in README.md, `check` compares the steps with
the description and says what changed in the API before a paid run finds it. The file is read from
the repository, never over the network, and at most 32 MiB.

| Code | When |
|---|---|
| `openapi_unknown_path`, `openapi_unknown_method` | the description has no such path or method; the nearest path is named |
| `openapi_missing_parameter` | a required query or header parameter is not sent |
| `openapi_unexpected_status` | none of the statuses the step expects is described |
| `openapi_unknown_field` | an output or a check reads a field the 2xx schema does not have; behind `oneOf`, `anyOf`, `additionalProperties` or no schema every field counts as known |
| `openapi_deprecated` | the operation is marked deprecated |

It is advice (8.1): `--strict` and `lint` work on it too. A path matches by segments, a literal one
before `{...}`, with or without the path of `servers`. `check --unused-operations` prints the
operations of the description that the load does not send.

A step may name its operation by `operationId` instead of `operationPath`:

```yaml
- {stepId: orders, operationId: listOrders, successCriteria: [{condition: "$statusCode == 200"}]}
```

`$sourceDescriptions.<name>.<operationId>` works as well. `check` and `run` replace it with the
path (the path of the first `servers` entry included, as a target is an origin without a path), and
the digest counts that path: moving an operation makes another scenario, reformatting the
description does not. An `operationId` that is missing or stands there twice is an error.

## 9. Examples

Full folders from real runs, with their stands and CLI output, are in https://github.com/CapacityLove/capacitylab-examples.

Each folder below passed `capacitylab-load check ./LOAD` and, except 9.3,
`capacitylab-load compile ./LOAD --target https://shop.example.com --rps 10 --duration 30s`.
They keep their data small to stay readable, so `check` gives advice (8.1) on them: `cached_url` about 9.1 (the same request)
and 9.2 (3 categories, 4 products), `status_only`, one login for everybody. A real test follows it.

### 9.1 Minimal: one GET workflow

`LOAD/README.md`:

```markdown
---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "scenario.arazzo.yaml"
openapi:
  kind: "none"
secrets: []
---

Open the home page.
```

`LOAD/scenario.arazzo.yaml`:

```yaml
arazzo: "1.1.0"
info: {title: "Home page", version: "1"}
sourceDescriptions:
  - {name: target, url: "./openapi.yaml", type: openapi}
workflows:
  - workflowId: home
    summary: "Open home page"
    steps:
      - stepId: home
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1/get"
        successCriteria:
          - condition: "$statusCode == 200"
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  region: "fra"                  # where the load comes from; ask your user where their users are
  model: {kind: open, nominalRate: 5}
  mix: {home: 1}
  objective: {kind: none}
  units:
    home: {one: visit, many: visits}
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
```

### 9.2 Shop: browse 70 / add to cart 20 / checkout 10

`LOAD/README.md`:

```markdown
---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "shop.arazzo.yaml"
openapi:
  kind: "none"
data:
  products: "data/products.csv"
secrets:
  - SHOP_TEST_PASSWORD
---

Shop: 70% browse, 20% add to cart, 10% checkout. The test user's password is the
secret SHOP_TEST_PASSWORD, supplied at run time.
```

`LOAD/data/products.csv`:

```csv
product_id,category
p-1001,shoes
p-1002,shoes
p-2001,bags
p-3001,hats
```

`LOAD/shop.arazzo.yaml`:

```yaml
arazzo: "1.1.0"
info: {title: "Shop load", version: "1"}
sourceDescriptions:
  - {name: target, url: "./openapi.yaml", type: openapi}
workflows:
  - workflowId: browse
    summary: "Browse a category and open a product"
    inputs: {type: object, properties: {product: {type: object}}}
    steps:
      - stepId: list
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1products/get"
        parameters:
          - {name: category, in: query, value: "$inputs.product#/category"}
          - {name: page, in: query, value: "1"}
        successCriteria: [{condition: "$statusCode == 200"}]
      - stepId: product
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1products~1{productId}/get"
        parameters:
          - {name: productId, in: path, value: "$inputs.product#/product_id"}
        successCriteria: [{condition: "$statusCode == 200"}]

  - workflowId: add_to_cart
    summary: "Log in and add a product to the cart"
    inputs: {type: object, properties: {product: {type: object}, password: {type: string}}}
    steps:
      - stepId: login
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1auth~1login/post"
        requestBody:
          contentType: "application/json"
          payload: {email: "loadtest@shop.example.com", password: "$inputs.password"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {token: "$response.body#/token"}
      - stepId: add
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1cart~1items/post"
        parameters:
          - {name: Authorization, in: header, value: "Bearer {$steps.login.outputs.token}"}
        requestBody:
          contentType: "application/json"
          payload: {productId: "$inputs.product#/product_id", quantity: 1}
        successCriteria: [{condition: "$statusCode == 200 || $statusCode == 201"}]
        outputs: {cartId: "$response.body#/cartId"}

  - workflowId: checkout
    summary: "Log in, add a product and place an order"
    inputs: {type: object, properties: {product: {type: object}, password: {type: string}}}
    steps:
      # login and add repeat add_to_cart's steps exactly: same stepId = same operation.
      - stepId: login
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1auth~1login/post"
        requestBody:
          contentType: "application/json"
          payload: {email: "loadtest@shop.example.com", password: "$inputs.password"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {token: "$response.body#/token"}
      - stepId: add
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1cart~1items/post"
        parameters:
          - {name: Authorization, in: header, value: "Bearer {$steps.login.outputs.token}"}
        requestBody:
          contentType: "application/json"
          payload: {productId: "$inputs.product#/product_id", quantity: 1}
        successCriteria: [{condition: "$statusCode == 200 || $statusCode == 201"}]
        outputs: {cartId: "$response.body#/cartId"}
      - stepId: order
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1orders/post"
        parameters:
          - {name: Authorization, in: header, value: "Bearer {$steps.login.outputs.token}"}
        requestBody:
          contentType: "application/json"
          payload: {cartId: "$steps.add.outputs.cartId", paymentMethod: "test-card"}
        successCriteria:
          - condition: "$statusCode == 201"
          - condition: "$response.body#/status == 'confirmed'"

x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  region: "fra"                  # where the load comes from; ask your user where their users are
  model: {kind: open, nominalRate: 10}
  mix: {browse: 70, add_to_cart: 20, checkout: 10}
  objective: {kind: none}
  units:
    browse: {one: "product view", many: "product views"}
    add_to_cart: {one: "cart addition", many: "cart additions"}
    checkout: {one: order, many: orders}
  inputs:
    browse:
      product: {kind: row, data: products, order: random}
    add_to_cart:
      product: {kind: row, data: products, order: random}
      password: {kind: secret, name: SHOP_TEST_PASSWORD}
    checkout:
      product: {kind: row, data: products, order: random}
      password: {kind: secret, name: SHOP_TEST_PASSWORD}
  secrets: [SHOP_TEST_PASSWORD]
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
```

```bash
echo 'SHOP_TEST_PASSWORD=<test user password>' > ../.load.env   # keep it out of git
capacitylab-load run ./LOAD --target https://shop.example.com --smoke --secrets-file ../.load.env --cloud
```

At `--rps 10` this starts 7 browse, 2 add-to-cart and 1 checkout iterations per second, about
21 HTTP requests per second.

### 9.3 Two hosts: auth and API

`LOAD/README.md`:

```markdown
---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "api.arazzo.yaml"
openapi:
  kind: "none"
secrets:
  - TEST_USER_PASSWORD
---

Log in on the auth host, then read orders on the API host.
```

`LOAD/api.arazzo.yaml`:

```yaml
arazzo: "1.1.0"
info: {title: "Auth and API hosts", version: "1"}
sourceDescriptions:
  - {name: auth, url: "./auth-openapi.yaml", type: openapi}
  - {name: api, url: "./api-openapi.yaml", type: openapi}
workflows:
  - workflowId: orders
    summary: "Log in and list my orders"
    inputs: {type: object, properties: {password: {type: string}}}
    steps:
      - stepId: token
        operationPath: "{$sourceDescriptions.auth.url}#/paths/~1oauth~1token/post"
        requestBody:
          contentType: "application/json"
          payload: {username: "loadtest@shop.example.com", password: "$inputs.password"}
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {accessToken: "$response.body#/access_token"}
      - stepId: my_orders
        operationPath: "{$sourceDescriptions.api.url}#/paths/~1v1~1orders/get"
        parameters:
          - {name: Authorization, in: header, value: "Bearer {$steps.token.outputs.accessToken}"}
          - {name: limit, in: query, value: "20"}
        successCriteria: [{condition: "$statusCode == 200"}]
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  region: "fra"                  # where the load comes from; ask your user where their users are
  model: {kind: open, nominalRate: 5}
  mix: {orders: 1}
  objective: {kind: none}
  units:
    orders: {one: "order list", many: "order lists"}
  inputs:
    orders:
      password: {kind: secret, name: TEST_USER_PASSWORD}
  secrets: [TEST_USER_PASSWORD]
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
```

```bash
capacitylab-load compile ./LOAD --target auth=https://auth.shop.example.com \
  --target api=https://api.shop.example.com --rps 10 --duration 30s
```

`--target https://shop.example.com` alone fails here with
`Missing --target <name>=<url> for sourceDescriptions: api`: the unnamed origin fills only the
first source (`auth`).

### 9.4 Multipart file upload

`LOAD/README.md`:

```markdown
---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "upload.arazzo.yaml"
openapi:
  kind: "none"
data:
  avatar:
    path: "data/avatar.png"
    filename: "avatar.png"
    contentType: "image/png"
secrets: []
---

Upload a small image as multipart/form-data.
```

`LOAD/data/avatar.png`: any PNG file (binary, not shown).

`LOAD/upload.arazzo.yaml`:

```yaml
arazzo: "1.1.0"
info: {title: "Avatar upload", version: "1"}
sourceDescriptions:
  - {name: target, url: "./openapi.yaml", type: openapi}
workflows:
  - workflowId: upload
    summary: "Upload an avatar"
    steps:
      - stepId: upload
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1uploads/post"
        requestBody:
          contentType: "multipart/form-data"
          payload:
            - {name: title, value: "load test avatar"}
            - {name: file, file: avatar}
        successCriteria: [{condition: "$statusCode == 201"}]
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  region: "fra"                  # where the load comes from; ask your user where their users are
  model: {kind: open, nominalRate: 2}
  mix: {upload: 1}
  objective: {kind: none}
  units:
    upload: {one: upload, many: uploads}
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
```

### 9.5 Form login with a CSRF token

A server-rendered login (Django, Laravel, Rails, Spring Security): open the form, take the CSRF
token from its HTML, post the form with the token, a login from a CSV and the shared password
secret, then act as that user. The session and CSRF cookies stay in the iteration's cookie jar.

| Framework | Hidden field in the form | Login answers |
|---|---|---|
| Django | `csrfmiddlewaretoken` (on HTTPS also send `Referer` with the login page URL) | `302` |
| Laravel | `_token` | `302` |
| Rails | `authenticity_token` | `302` or `303` |
| Spring Security | `_csrf` (field name `username`/`password` by default) | `302` |

Rails puts its own token into every form (a `button_to` before the login form included): take
the page's token from `//meta[@name='csrf-token']/@content` instead of the first
`authenticity_token` field. Every later form post (add to cart, checkout) needs a token too: take it by the same XPath from
the page that holds that form, after the login, since Django and Rails rotate the token when the
user logs in. On HTTPS, Django checks `Referer` on every POST, not only the login. Check the field
name and the login's status in your user's login page and code. A login that
answers `200` with the form again means the credentials or the token were refused: expect `302`
so that it fails the step.

`LOAD/README.md`:

```markdown
---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "shop.arazzo.yaml"
openapi:
  kind: "none"
data:
  users: "data/users.csv"
secrets:
  - SHOP_TEST_PASSWORD
---

Log in through the form (CSRF token from the page), then open the account.
```

`LOAD/data/users.csv`: one column `email` with the test users' logins.

`LOAD/shop.arazzo.yaml`:

```yaml
arazzo: "1.1.0"
info: {title: "Shop login", version: "1"}
sourceDescriptions:
  - {name: target, url: "./openapi.yaml", type: openapi}
workflows:
  - workflowId: account
    summary: "Log in through the form and open the account"
    inputs: {type: object, properties: {user: {type: object}, password: {type: string}}}
    steps:
      - stepId: loginPage
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1accounts~1login~1/get"
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs:
          csrf: {context: "$response.body", selector: "//input[@name='csrfmiddlewaretoken']/@value", type: xpath}
      - stepId: login
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1accounts~1login~1/post"
        parameters:
          - {name: Referer, in: header, value: "https://shop.example.com/accounts/login/"}
        requestBody:
          contentType: "application/x-www-form-urlencoded"
          payload:
            - {name: csrfmiddlewaretoken, value: "$steps.loginPage.outputs.csrf"}
            - {name: username, value: "$inputs.user#/email"}
            - {name: password, value: "$inputs.password"}
        successCriteria: [{condition: "$statusCode == 302"}]
      - stepId: me
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1account~1/get"
        successCriteria: [{condition: "$statusCode == 200"}]

x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  region: "fra"
  model: {kind: open, nominalRate: 5}
  mix: {account: 100}
  objective: {kind: none}
  units:
    account: {one: login, many: logins}
  inputs:
    account:
      user: {kind: row, data: users, order: random}
      password: {kind: secret, name: SHOP_TEST_PASSWORD}
  secrets: [SHOP_TEST_PASSWORD]
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
```

`check` warns that `loginPage` and `me` repeat their URL: the login page is the same for every
user by design, and pages behind the session cookie are not shared-cached, so these two warnings
are expected here. Hashing a password costs CPU by design (bcrypt, argon2), so a login in every
iteration loads that path far harder than real users who log in once per session: keep the
login's share realistic ([workload-profile.md](/docs/workload-profile.md)).

### 9.6 JSON login and a token

`capacitylab-load init ./LOAD --template rest-login --app shop.example.com` writes this folder: `POST /login` with the password
from a secret, then `GET /orders` with the token it returned. Change the paths, the fields and the rate to yours.

`LOAD/README.md`:

```markdown
---
capacitylab: "load-folder/1"
application: "shop.example.com"
arazzo: "scenario.arazzo.yaml"
openapi:
  kind: "none"
secrets:
  - LOGIN_PASSWORD
---

Log in, then read the orders with the token of that login. The password of the test user is the
secret LOGIN_PASSWORD, supplied at run time.
```

`LOAD/scenario.arazzo.yaml`:

```yaml
# yaml-language-server: $schema=https://capacitylab.dev/schemas/load-folder/1/arazzo.json
arazzo: "1.1.0"
info: {title: "Login and orders", version: "1"}
sourceDescriptions:
  - {name: target, url: "./openapi.yaml", type: openapi}
workflows:
  - workflowId: orders
    summary: "Log in and read the orders"
    inputs: {type: object, properties: {password: {type: string}}}
    steps:
      - stepId: login
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1login/post"
        requestBody:
          contentType: "application/json"
          payload: {email: "loadtest@shop.example.com", password: "$inputs.password"}
        x-capacitylab-client:
          pause: {after: 1s-3s}          # a person reads the page
        successCriteria: [{condition: "$statusCode == 200"}]
        outputs: {token: "$response.body#/token"}
      - stepId: orders
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1orders/get"
        parameters:
          - {name: Authorization, in: header, value: "Bearer {$steps.login.outputs.token}"}
        successCriteria: [{condition: "$statusCode == 200"}]
x-capacitylab-load:
  schema: "capacitylab.workload-arazzo/1"
  region: "fra"                  # where the load comes from; ask your user where their users are
  model: {kind: open, nominalRate: 2}    # a sample, not your load: take the rate from your traffic
  mix: {orders: 1}
  objective: {kind: none}
  units:
    orders: {one: "order check", many: "order checks"}
  inputs:
    orders:
      password: {kind: secret, name: LOGIN_PASSWORD}
  secrets: [LOGIN_PASSWORD]
  correlation:
    loadRunIdHeader: "x-capacitylab-load-run-id"
    profile: "capacitylab_target_telemetry"
    traceContext: "w3c"
  stop:
    when:
      - p95: 800ms
        errors: 5%
  runs:
    smoke: {rps: 1, duration: 30s, tags: [smoke]}
    release: {rps: 2, duration: 10m, gate: true, tags: [release]}
```

## 10. The folder from TypeScript

A hundred similar steps, or steps shared by several workflows, are shorter as code. `LOAD.ts`:

```ts
import { load, row, secret, step, workflow } from "@capacitylab/load"

const buy = workflow("buy", { user: row("buyers"), password: secret("SHOP_PASSWORD") }, ({ user, password }) => {
  const login = step("login")
    .post("/login", { json: { email: user.column("email"), password } })
    .expect(200)
    .output("token", "/token")
  return [login, step("cart").get("/cart").bearer(login.token).expect(200)]
})

export default load(
  {
    target: "shop.example.com",
    data: { buyers: [{ email: "a@example.com" }, { email: "b@example.com" }] },
    mix: { buy: 1 },
    runs: { release: { rps: 15, duration: "10m" } },
  },
  [buy],
)
```

```bash
capacitylab-load generate LOAD.ts --out ./LOAD
capacitylab-load check ./LOAD
```

`generate` runs the file once on your machine and writes an ordinary folder: only the folder is reviewed, checked, sent and digested; `check`, `compile` and `run` never run the code. Change the code, not the folder: `check` says `generated_stale` when the file is newer than the folder (it looks at that one file, not at what it imports). There is no way back from a folder to code.

- **Nothing to install.** `@capacitylab/load` comes with the CLI. Types are checked first with the `typescript` of your project; without one pass `--no-typecheck`. For completion in the editor point `paths` of your `tsconfig.json` at a copy of `sdk/load`: the package is not on npm yet.
- **A reference is not a value.** `login.token`, a column and a secret are known only during the run, so `if (login.token)`, `+` and a template string are type errors. Build a string with `` text`user-${ref}` ``; a branch is a condition of the scenario. A misspelled output, `login.tokn`, is a type error too.
- **The same code gives the same bytes.** `Date.now()`, `new Date()` and `Math.random()` are refused: take a value that changes during the run from `input({ kind: "generated", … })`.
- **Steps.** `step(id).get(path, { path, query, headers, json, form, multipart, body, origin })`, then `.header`, `.query`, `.bearer`, `.expect(200, "$response.body#/status == 'ok'")`, `.output(name, "/pointer")`, `.settings({ … })` for the step's `x-capacitylab-load`. Loops, groups, sockets and calls of other workflows go through `rawStep({ … })`, the step of this format as is.
- **Settings.** The first argument of `load` takes every field of `x-capacitylab-load`, and `data`, `readme`, `title`, `origins` (the names of 9.3). Without `model`, `objective` and `units` it writes an open model, no objective and the workflow's name.
- **More than 64 steps** in a workflow become several, `tour` and `tour_2`, with the same weight and inputs. A step does not see the outputs of another workflow.
- An error of the folder names the line of the code: `(LOAD.ts:9)`. `--force` replaces README.md and the scenario of a folder written by hand; other files stay.
