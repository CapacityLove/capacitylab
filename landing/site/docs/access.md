# Access: key, hosts, ceilings and the CLI

## The key

| | |
|---|---|
| Where it comes from | An account opens at your user's first sign-in to https://app.capacitylab.dev/account (email, Google or GitHub), with no credits; the account page then shows a prompt with the key for the agent. Credits come with an invite: your user opens it and signs in, and the invite's credits and limits are added to the account (a new account starts with them). An invite is for one person: it gives a key and credits only to a sign-in with the email it was sent to; another email gets nothing from it. Without signing in, an older invite without an email also works with their site on the invite page: it takes up to 10 domains (one per row, no scheme; **+** adds a row), opens an account for that browser, shows the host-proof line and which hosts have published it (**Refresh** checks again), saves production test windows per host, says what the host's platform requires before a load test with a draft notice to send, runs a one-request smoke of the domain's root on the invite's credits on a proven host, and the account with its windows becomes theirs at sign-in. Without an invite, your user asks at support@capacitylab.dev. Once the account exists, `capacitylab-load login` gets a key by your user's approval in the browser ([log in from the CLI](#log-in-from-the-cli)). |
| API address | `https://api.capacitylab.dev` |
| Authorization | `Authorization: Bearer <key>` on every API request. The CLI takes `--api-key`, else `CAPACITYLAB_KEY`, else `CAPACITYLAB_KEY` in `--secrets-file`, else the key saved by `capacitylab-load login`. Avoid `--api-key`: `ps`, the shell history and CI logs show it. |
| Account page | https://app.capacitylab.dev/account: sign in with email, Google or GitHub, then the key's credits and recent runs with links to their reports; the account's keys are under **Settings → Connection** ([keys and scopes](#keys-and-scopes)). In the terminal: `capacitylab-load me` (balance, ceilings, the host proof line, windows, baselines); as JSON: `GET /me`. |

## Log in from the CLI

For an account that already exists, the simplest key:

```bash
capacitylab-load login --no-browser   # prints a link with a code; your user opens it and presses Allow
capacitylab-load whoami               # which key the commands use and where it comes from
capacitylab-load logout               # revokes that key and deletes it
```

In a terminal the link also opens in the default browser; `--no-browser` only prints it. Give the link to your user: they sign in to the account page, check that the code matches, and press **Allow**. The link lives 10 minutes. The key gets `runs:read`, `runs:write`, `settings:write` and 90 days (`--scope`, `--ttl 30d`, `--label` change them; `keys:manage` is never given by login), is listed in **Settings → Connection** and is revoked there like any other. It is saved in `~/.config/capacitylab/credentials` (only you can read it) and used only for the API it came from. `CAPACITYLAB_KEY`, `--api-key` and `--secrets-file` still come first. `login` keeps a working saved key; `--force` gets a new one and revokes the old. `logout` stops the key's running runs and cancels its scheduled runs; without the network it keeps the file, so run it again.

## A key in a file

Keep the key in an ignored local env file as `CAPACITYLAB_KEY=cl_...`, for example `.client.env` (`capacitylab-load init` adds it to `.gitignore`), readable only by you: `chmod 600 .client.env`. The CLI reads the key from the environment or from the file given with `--secrets-file`, so the key and the scenario's secrets can share one file; it warns when every user of the machine can read that file. Never print it, commit it or paste it anywhere public.

## Keys and scopes

The key shown at the first sign-in is the account's `main` key: it can do everything. For CI, a bot or a colleague, issue a narrower key of the same account with only the scopes it needs and an expiry. All keys of an account share its balance, runs, hosts, windows and baselines.

| Scope | Allows |
|---|---|
| `runs:read` | `GET /runs`, `GET /runs/<id>`, `GET /schedules/<id>`, reports, and runs and schedules in `GET /me` |
| `runs:write` | starting, scheduling, stopping runs, sharing/unsharing a run link, `POST /plans/preview`, pinning a baseline, cancelling a schedule; includes `runs:read` |
| `settings:write` | setting and removing test windows |
| `keys:manage` | `GET /keys`, issuing, rotating and revoking keys |

`GET /me` and `POST /feedback` work with any key. A key without the needed scope gets `403 missing_scope` (the answer names the scope), an expired one `401 key_expired`, a revoked one `401 key_revoked`.

```bash
capacitylab-load keys create --label ci --scope runs:write --ttl 90d   # prints the secret once
capacitylab-load keys list                                            # no secrets: id, scopes, expiry, last use
capacitylab-load keys rotate ak_…                                     # new secret, same scopes and expiry
capacitylab-load keys revoke ak_…
```

- These need a key with `keys:manage`; a key issues only keys no wider and no longer-lived than itself (`403 scope_exceeds_issuer`, `expiry_exceeds_issuer`). Your user can do the same in the account page under **Settings → Connection** without these limits.
- Expiry: `--ttl 90m|12h|30d|2w` or `--expires 2027-01-31`, at most a year; left out, the key does not expire. `capacitylab-load me` warns when the key it uses expires within 7 days.
- An account has at most 20 live keys (`409 too_many_keys`).
- **Revoking or rotating a key stops what it started**: its active runs stop, its scheduled runs and the next steps of its programs are cancelled, because the old secret may have leaked. To change a CI secret on schedule, issue a new key, move the CI secret and re-create the schedules with it, then revoke the old key; rotate only a key that leaked.

## Hosts

Ask your user which exact host(s) they own and want to test, usually staging. Test nothing else.

A key runs only against hosts the operator wrote into it or the owner proved. To prove a host, publish the key's line `capacitylab-verify=<key_id>` (not a secret; `GET /me` shows it as `host_proof.line`) in one of two ways:

| Way | Where | Rules |
|---|---|---|
| File (preferred) | a line of `https://<host>/.well-known/capacitylab-verify.txt` | status 200 from the host itself, no redirect, the same scheme and port as `--target`; one file may hold the lines of several keys |
| DNS | TXT record `_capacitylab-verify.<host>` with the line as its value | covers every port of that name |

- Exact hostnames, no wildcards: every subdomain is its own host.
- Common traps for the file: Express's `express.static` skips dot-paths (serve it with `dotfiles: "allow"` or an explicit route); many nginx configs deny `location ~ /\.` (add an exception for `/.well-known/`); a single-page app's fallback answers 200 with `index.html`. Check that an anonymous request returns the line itself.
- The line is checked before every run, so keep it while you test. A host without it is refused with `403 host_not_allowed`, which names the file URL and TXT name to publish ([api.md](/docs/api.md#refusals)).
- A proved host takes load only over `https` with a real certificate for its name. `http://` targets and `--insecure` (self-signed certificates) work only for hosts the operator wrote into the key; with a proved host in the run they are refused with `403 host_not_allowed`.
- Internal addresses (localhost, private IPs, names without a dot) and IPv6 literals are refused for every key. The generator connects to no private address, whatever the target's name resolves to.
- A run stops itself when there is no target to measure: after 20 requests in the whole run that met a wrong certificate (unknown issuer, another name) or a name that resolved to a private address (`certificate`), or once ten finished requests in a row to one target address (IP and port), spanning at least 10 s, got no HTTP response: connection refused or reset, a failed TLS handshake, timeouts (`no_response`). It pays only for the minutes it ran. Bring the target up, or fix its certificate, DNS record or port, and smoke again. A target that collapses completely under load, or restarts during the run and refuses connections meanwhile, stops the run the same way: the stages before it are its limit. How soon depends on the rate and the timeouts: about 10 s at a high rate, longer at a few requests a second.
- Behind a CDN or a hosting platform, prove the hostname you pass to `--target`, the one users reach: with Cloudflare in front, the Cloudflare hostname (a DNS TXT record in the Cloudflare zone is the simplest); load sent to the origin's own name is a different test of a different host ([cache-layers.md](/docs/cache-layers.md)). A platform subdomain you do not control the DNS of (`*.vercel.app`, `*.netlify.app`, `*.fly.dev`) can be proved only with the file: in Next.js put it in `public/.well-known/capacitylab-verify.txt`, and check that middleware or rewrites do not answer it. A custom domain on the platform can use either way.
- A WAF, bot filter or rate limiter in front of the target sees every virtual user coming from the generator's few addresses. The generator's addresses change from run to run (fixed only for keys with `static_egress`, Enterprise), so an IP allowlist does not hold: on staging, turn the rule off for the test or let it pass requests that carry a header your scenario sends (for example `x-load-test` from a secret). The smoke run shows a block as `403` or `429` on every step ([results.md](/docs/results.md)).
- Several hosts in one scenario: one Arazzo `sourceDescription` per host and a repeatable `--target <source-name>=<origin>` ([load-format.md](/docs/load-format.md)).

### The training shop

`demo.capacitylab.dev` is ours: any key may load it without a proof, so a first run does not wait for a stand of your own.

```sh
capacitylab-load init ./LOAD --template demo
capacitylab-load run ./LOAD --profile find --region fra
```

Its checkout serves about 12 orders/s, and that run finds it. It has a catalog, a login with a CSRF field, a cart, a slow
address, an SSE stream and a socket. Every run has a shop of its own: the runs of others do not share its carts or its
limit, and its data lives an hour. A run takes at most 20 iterations/s and 2 minutes, and an account has one at a time:
anything more is refused with `demo_limit` before a charge. The price is the usual one. `run` says `noisy stand` when the
shop's machine itself was overloaded; such a run cannot be pinned as a baseline.

## Test windows

Limit when a host may get load, e.g. production only at night on weekdays. The windows belong to the key and the host:

```bash
capacitylab-load window prod.example.com --allow "mon-fri 01:00-05:00; sat,sun 00:00-24:00" --tz Europe/Moscow
capacitylab-load window                      # every host's windows, open or closed now
capacitylab-load window prod.example.com --clear
```

- Days: `mon`…`sun`, ranges (`mon-fri`), lists (`sat,sun`) or `daily`; times `HH:MM` from `00:00` to `24:00`. `22:00-06:00` crosses midnight and belongs to the day it starts: `fri 22:00-06:00` is the night from Friday to Saturday. Up to 8 windows per host and 32 hosts per key; windows that touch join into one. The time zone is an IANA name (default `UTC`); daylight saving time is followed.
- A cloud run starts only if the whole run plus 3 minutes for the generator to start and finish fits into the windows from now. Otherwise it is refused with `403 outside_test_window` (not charged), which names the next start that fits; the CLI then exits 4 without starting, or waits for it with `--wait-for-window <d>`.
- Nobody has to wait for the window: `capacitylab-load run ./LOAD --cloud --when-window-opens` (or `--at 02:00`, `--at 2026-12-06T02:00+03:00`) schedules the run on the server and exits with its `sch_…` id. It starts in the window, the credit is charged then, and `capacitylab-load status sch_…` shows it and its report in the morning; `capacitylab-load stop sch_…` cancels it before the start ([api.md](/docs/api.md)). How to make such a run safe and enough in one night: [test-environments.md](/docs/test-environments.md#unattended-night-runs-on-production).
- Smoke runs (one iteration of every workflow) are not load and start any time.
- The windows bind runs of this key only; another key on the same host needs its own.
- Your user can also set them before you have a key, in **Production?** on the invite page; they stay with the account at sign-in. The same dialog names the host's platform when its answer shows one (Vercel, Netlify, Heroku, AWS, Azure, Cloudflare), with that platform's load-testing rule and a draft notice: Vercel allows load tests only on Enterprise with prior authorization and blocks unagreed IPs, Netlify wants a week's notice, Heroku approval above 10,000 requests/s, AWS its form two weeks ahead when a test goes beyond its stress-test policy. Your user sends the notice; the service sends nothing.

## Regions

Every run names the region its load comes from: the generator machine starts there. There is no default. Write it with the scenario, `region: "fra"` in `x-capacitylab-load`, or pass `--region <code>` for one run; `capacitylab-load check` says so when it is missing.

| Code | Where | Code | Where |
|---|---|---|---|
| `fra` | Frankfurt | `nrt` | Tokyo |
| `lhr` | London | `sin` | Singapore |
| `iad` | Ashburn, Virginia | `sjc` | San Jose |

- Pick the region nearest to the users of the system, so the latency you measure is the one they see. Ask your user where their users are.
- The load still comes from the internet, from the generator's address, not from inside your user's network.
- The price does not depend on the region.
- A run compares itself only with earlier runs from the same region: latency from another one is different by definition. A baseline you name yourself (`--baseline`, or a pinned one) is compared from any region, and the report says the region differs.
- A region with no free machine does not start the run: it is closed at once or within two minutes and refunded in full. Try again or pick a neighbouring region.
- `capacitylab-load regions` lists the regions, with a key also the ones it may use; `--target <url>` adds how long a connection from your machine takes, which is not the latency from a region. `GET /cli` gives the codes as `regions` and the cities as `region_list`.

### Several regions at once

When the users are in several places, one run can send its load from several regions, each with its share: `regions: { fra: 60, iad: 30, sin: 10 }` in `x-capacitylab-load` instead of `region`, or `--regions fra:60,iad:30,sin:10` for one run. The numbers are weights: here Frankfurt sends 60% of the plan, Virginia 30%, Singapore 10%. `capacitylab-load check` prints each region's share and rate.

- Up to 8 regions; weights are whole numbers from 1 to 100; each region carries at least 5% of the plan.
- One generator machine per region, each sized to its share. They start at the same moment, about a minute after the run is accepted, so the target sees the planned total from the first second.
- If a machine in any region does not come up in time, none starts: the run closes as failed (`generator_did_not_start`, or `launch_refused` when a region has no free machine) and is refunded in full. Run it again.
- The result is one summary for the whole run plus a line per region ([results.md](/docs/results.md)); it has no per-step and per-workflow tables (`operations[]`, `workflows[]`), so the gate judges the overall p95 only.
- The price is the sum over regions: each machine's minutes, at least 1 credit per region. A run that ends early is refunded the minutes that did not run.
- `setup` and `teardown` run once, on the machine of the region with the largest weight ([load-format.md](/docs/load-format.md)).
- Not available for a closed model (a fixed number of users; `capacitylab-load local run --machines` divides it between your own machines, each user living on one of them) or a room search (`search.unit: "rooms"`): `400 regions_unsupported`, nothing is charged. `rooms` split into whole rooms: each room, its barriers included, stays on one machine, and the machines never take the same `sequential` row while the rows last. Rate searches (`--search`) and `--adaptive-hold` run across regions: a stage is judged by the answers of all of them.
- A smoke run goes from the heaviest region alone.
- A run compares itself with earlier runs from the same regions in the same proportions (`{fra: 60, iad: 40}` and `{iad: 2, fra: 3}` are the same). A baseline you name yourself is compared from anywhere, and the report says the regions differ.
- One region in `regions` is the same as `region`.

## Ceilings and price

| | |
|---|---|
| Rate and duration | the key's ceilings (`GET /me`). `max_rps` is the key's total active RPS budget across concurrent runs (`single_run_max_rps` is capped at the single-machine ceiling, 1,000 rps). To raise a key's limits, ask with `capacitylab-load feedback "raise max_rps to 200: why"` (the operator sees your key) or write to support@capacitylab.dev. |
| Per run | at most 3 hours, 10,000 iterations in flight and 25,000 WebSocket or SSE sessions at once; an iteration started at the end must finish within 10 minutes. The refusals that name each limit: [api.md](/docs/api.md#refusals) |
| Run size | the key's `max_request_bytes` (what the CLI sends: the data files take most of it), `max_workflows` (the mix and background workflows), `max_secrets` and `max_machines` (generator machines of one run): 2 MiB, 32, 16 and 8 by default, up to 8 MiB, 50, 50 and 50 on request (`capacitylab-load feedback` or support@capacitylab.dev). `capacitylab-load me` shows them; `check` warns above the defaults ([load-format.md](/docs/load-format.md#1-folder-layout-and-limits)). |
| At once | up to `max_concurrent_runs` active runs per key (default 5) within the key's `max_rps` budget. Overlapping non-smoke runs against the same target host are blocked by default (`409 host_busy`) unless enabled via `x-capacitylab-load.allowOverlap: true` or `--allow-overlap` (overlapped runs carry a report warning and are excluded from automatic baselines). |
| Price | **$0.05 per credit** (packs from **$20 / 400 credits**, never expire). Runs are billed by the generator machine's minutes: length (ramp-up and duration, plus one minute each for setup and teardown, plus the time iterations in flight need to finish: session holds, step timeouts) rounded up to a minute, times the machine's rate. At least 1 credit ($0.05); a plain smoke run costs 1. The price is charged when the run is accepted, and the CLI prints it. How many requests or iterations the run sends does not change it. |
| Machine | chosen from the run's peak request rate (iterations/s × the workflow's steps, summed): 1 credit/min ($0.05) up to 750 requests/s, 2 credits/min ($0.10) up to 1,500, 4 credits/min ($0.20) up to 3,000. Length does not change it; WebSocket and SSE sessions need memory (about 55 KB each), so many of them take a larger machine; so do tables outside the plan, held whole in memory by every machine. Above 3,000 requests/s the run is refused (`engine_rate_over_limit`). |
| Refunds | one rule: a run pays for the minutes its machine ran load, counted by the service from the moment the load started (setup is free), at least 1 credit and never more than the price. The rest comes back automatically, however the run ended: an SLO stop, a generator abort, or you stopping it. A run whose load never started (the generator did not start, or setup failed) costs nothing. A run that returned no summary pays for its load minutes up to the close, and support is notified. The run's `price` and `refunded` are in `GET /runs/<id>` ([results.md](/docs/results.md)) |
| Enterprise key options | `static_egress`: runs on an isolated static-egress generator app for firewall allowlisting, from region `fra` only (another region is refused with `422 region_unsupported`; with no region in the scenario or flags, `capacitylab-load run` sends it from `fra` and says so: `GET /me` lists the key's `static_egress_regions`, the first is the default; an unknown region code is `400 invalid_region`). `capacitylab-load egress` prints the addresses to let through (`static_egress_addresses` of `GET /me`): all of them, IPv4 and IPv6; now IPv4 `209.71.118.65` and IPv6 `2a09:8280:e612:1:0:251:1c50:0`. They do not change without 14 days' notice. Each address carries at most 1,000 connections and sessions to one target address (`--max-vus` plus sessions), however many machines there are: more is refused with `static_egress_capacity` before the charge. `private_reports`: the service serves no HTML report (`report_url: null`, `GET /reports/:id` returns 404); render HTML locally with `capacitylab-load run ... --report report.html` or `status <id> --report report.html`. |

## The CLI

```bash
curl -fsSL https://capacitylab.dev/install.sh | sh   # one file into ~/.local/bin; no Bun, Node or sudo
capacitylab-load version                             # this CLI and the latest one
capacitylab-load update                              # replace it by the latest one, or by --version 1.8.2
```

- Another version or folder: `curl -fsSL https://capacitylab.dev/install.sh | sh -s -- --version 1.8.2 --dir /opt/bin`. A published version never changes and is never removed.
- The programs are for Linux (x64 and arm64, glibc and musl), macOS (x64 and arm64) and Windows (x64): `https://capacitylab.dev/cli/<version>/capacitylab-load-<version>-<system>-<processor>`, listed with their sums in `https://capacitylab.dev/cli/latest.json` and in `SHA256SUMS` beside them. On Alpine: `apk add libstdc++ libgcc` first.
- Before it writes anything, `install.sh` compares the sum of the file, and its signature too if [minisign](https://jedisct1.github.io/minisign/) is installed; it says which of the two it checked. `update` always checks both. The CLI never downloads or checks for anything by itself.
- macOS: the program is not signed by an Apple certificate. `install.sh` works; a copy downloaded in a browser is stopped by Gatekeeper.
- Windows: download the `.exe` in PowerShell (`iwr https://capacitylab.dev/cli/<version>/capacitylab-load-<version>-windows-x64.exe -OutFile capacitylab-load.exe`) and compare `Get-FileHash` with `SHA256SUMS`. It is not signed by a Microsoft certificate either: SmartScreen warns about a copy downloaded in a browser.
- With a Bun of your own: `bun install -g https://capacitylab.dev/cli/<version>/capacitylab-load-<version>.tgz`, with the version `GET https://api.capacitylab.dev/cli` names as `latest`. That one is updated by the same command, not by `update`.
- `capacitylab-load docs` prints these guides as they were for the installed version, without the network: `docs load-format 3.6`, `docs --search redirect`. Every error of `check` names its section.
- `capacitylab-load completion bash|zsh|fish|powershell` prints a completion script; its first lines say where it goes. In bash, zsh and fish it also completes the profiles and workflows of the folder.
- `capacitylab-load version --json` names the installed version, its commit and the system in `data`, without the network.
- Every API answer names the latest version. An older CLI prints `Update available: …` with the command at the end: update before the next run, and tell your user.
- A CLI below the minimum is refused with `426 cli_outdated`; the refusal carries the same update command.
