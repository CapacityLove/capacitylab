# Onboarding: set up load testing for your user

**For a human:** give your AI agent (Claude Code, Cursor, Codex, …) one line in your project:

> Follow https://capacitylab.dev/docs/onboard.md and set up load testing for this project.

**For the agent:** you do the setup. Your user answers a few questions once, approves one summary, and publishes or merges what you prepared. Never ask them to write YAML, commands or config by hand: read, propose, write, check and show the diff yourself. This page is the order of work; the linked documents have the details.

## 1. Read the project before asking anything

Find out yourself, from the repository and what you can run locally:

| What | Where to look |
|---|---|
| The product's stage: an idea, staging only, live, growing, releases through CI | deploys, CI files, monitoring; it decides where the program starts ([llms.txt](https://capacitylab.dev/llms.txt)) |
| Environments and their URLs (staging first) | deploy configs, CI/CD files, env examples, infrastructure code, README |
| The HTTP surface | OpenAPI files, routes and controllers, API clients in the frontend |
| How a client authenticates; test users | login endpoints, tokens, cookies, API keys; seed scripts and fixtures |
| The main user actions and what each writes | orders, sign-ups, e-mails, payments, uploads, third-party calls |
| Traffic numbers | access-log, APM or analytics configuration; dashboards the README links |
| What serves static files | the application (and its dot-file rules), nginx, or a CDN in front of it |
| The existing pipeline | `.github/workflows`, `.gitlab-ci.yml`, `.trylle/workflows`, other CI files |

If the HTTP surface is not in the repository (the frontend lives elsewhere, the shop runs on a hosted platform), ask for a HAR of one real session instead: in the browser's DevTools, Network tab, walk the main path once on staging (for a shop: event page, choice, reservation, order) and save all as HAR. It carries cookies and tokens: take the requests from it, leave the credentials out of `LOAD/`, and never commit the file.

## 2. Ask once, in one message

Ask only what you could not find, each with your proposed default so the user can just say "yes". If the prompt that gave you the key lists your user's answers (environment, user steps, peak, region, side effects, WAF), take them as found and do not ask them again:

- the CapacityLab key (or invite link); without one, they sign in at https://app.capacitylab.dev/account to open an account and ask support@capacitylab.dev for credits;
- which environment to test first (default: staging) and its URL, if not in the repository;
- traffic numbers: a recent week of access logs, APM or business data (a service without traffic yet is not a fit, see llms.txt) ([workload-profile.md](/docs/workload-profile.md));
- their SLO (propose one from the product, e.g. p95 under 800 ms and errors under 1 %);
- whether production may ever be tested, and in which hours ([test windows](/docs/access.md#test-windows));
- the environment itself: is staging shared with QA, how its size and data compare with production ([data-volume.md](/docs/data-volume.md)), whether a WAF or rate limit would block one generator (a WAF that only allows fixed addresses needs a key with a static egress IP, [access.md](/docs/access.md#ceilings-and-price)), who cleans up what the test creates; without staging, production in a test window on a closed test item ([test-environments.md](/docs/test-environments.md#recommended-path));
- side effects: which providers (e-mail, SMS, payments) staging calls and whether they are stubbed ([external-dependencies.md](/docs/external-dependencies.md)); whether you may add test users to the seed script;
- anything the run uses up: tickets, seats, slots, stock, coupons. The test item needs far more of it than the run buys, or a reset between runs; otherwise it sells out halfway and the rest of the run measures the sold-out page.

## 3. Show one summary and get one confirmation

One table, every value marked **found** (where), **proposed** or **assumed**:

- the stage, the environment, its URL and the hosts to prove (file or DNS);
- workflows: what each does, its share, its rate, the data it writes ([workload-profile.md](/docs/workload-profile.md));
- SLO and stop conditions; secrets by name and where their values come from; test users and side effects;
- the program you will run ([find-capacity.md](/docs/find-capacity.md)) and its cost: `capacitylab-load check` prints each run profile's price in credits;
- production policy (windows).

Re-testing from CI is not part of this confirmation: you ask about it separately once the program has a `release` profile (step 6).

Do not invent traffic numbers. Wait for the confirmation, then do the rest without further questions unless something blocks you or a rule under [Throughout](#throughout) says to ask.

## 4. Do the setup

1. **Key.** If your user already has an account, run `capacitylab-load login --no-browser`, give them the printed link to open and **Allow**, and wait: the CLI saves the key itself and later commands need no `--secrets-file` for it ([access.md](/docs/access.md#log-in-from-the-cli)). Without an account, your user signs in at https://app.capacitylab.dev/account: the account opens there and the page gives them a prompt with the key for you. With an invite link, your user opens it in a browser and signs in: the invite adds its credits to the account (if they already ran a smoke there without signing in, that account becomes theirs; get its key with `capacitylab-load login`); keys belong only to a signed-in person, so you cannot claim one yourself. When a prompt or your user hands you the key, save it at once into an ignored env file as `CAPACITYLAB_KEY=cl_...` (e.g. `.client.env`, together with the scenario's secrets; `chmod 600` it and add it to `.gitignore`), and from then on read it only from that file: pass `--secrets-file .client.env` to every command. Never print, repeat or commit it.
2. **CLI.** Install it ([access.md](/docs/access.md#the-cli)); `capacitylab-load me --secrets-file .client.env` shows the balance, ceilings and the host proof line.
3. **Hosts.** Prefer the file proof: add the line as `/.well-known/capacitylab-verify.txt` to the application's static files on a branch, the way its framework serves them, minding the usual traps (dot-files skipped, nginx dot-path deny rules, a single-page app answering `index.html`) ([access.md](/docs/access.md#hosts)). Tell your user what to merge and deploy, then check that an anonymous request returns the line itself. If they manage DNS, give the exact TXT record instead.
4. **Production.** If it may be tested, set its windows before anything else: `capacitylab-load window <host> --allow "…" --tz …`.
5. **`LOAD/`.** Run `capacitylab-load init ./LOAD --app <host> --agent` (`--agent` also puts the agent skill where the project's coding agents look for it, `.claude/skills/capacitylab-load/SKILL.md` by default, so the next session of a coding agent in the project finds these docs, and names it in an existing `AGENTS.md`; commit it with `LOAD/`. `init` always adds `.client.env` to `.gitignore`. In Claude Code the same skill comes as a plugin that updates itself: `claude plugin install capacitylab-load --marketplace CapacityLove/capacitylab-agent-plugin`. Codex, OpenCode, Cursor, Copilot and Cline: `capacitylab-load agent install`; after an update of the CLI `capacitylab-load agent status` says whether the copy is current), uncomment `region` and set it to the generator region nearest to the users of the system (ask your user where they are; there is no default, [access.md](/docs/access.md#regions)), and replace its placeholders (`nominalRate: 10`, the `search` staircase, `p95: 800ms`) with the numbers from the summary. Then write the real scenario ([load-format.md](/docs/load-format.md)):
   - the workflows from the summary; ids from earlier steps through `outputs` and `pick` ([§4.1](/docs/load-format.md#41-input-generators)), not one hot id;
   - logins: test users as a CSV of e-mails plus one shared password secret ([§6](/docs/load-format.md#6-secrets)); add enough of them to the staging seed (at least as many as the workflows that log in keep in flight);
   - every iteration starts a new session, so a workflow that needs a login logs in each time: put the actions of one real session after one login in the same workflow, so login keeps its real share;
   - test data the run creates or needs: a setup workflow can create it before the load and a teardown remove it after, if the application has endpoints for that ([§7.4](/docs/load-format.md#74-setup-teardown-and-background-workflows)); work that goes on beside users (an import, a reindex) is a background workflow;
   - side effects: the scenario cannot stop staging from sending real e-mails or payments; stub those providers on staging, and never send load to a provider's sandbox beyond its terms ([test-environments.md](/docs/test-environments.md));
   - `mix` and `model.nominalRate` from the profile, a `stop` block from the SLO, and the `search` run profile ([§7.2](/docs/load-format.md#72-run-profiles)); `confirm`, `soak` and `release` come after the search, from its result.

   Run `capacitylab-load check ./LOAD` until it passes. Write the profile's source and date into the text of `LOAD/README.md`. Show the diff.

## 5. Run the first steps

1. **Smoke:** `capacitylab-load run ./LOAD --target https://<staging> --secrets-file .client.env --smoke --cloud`. If steps fail, read the failures by step ([results.md](/docs/results.md)), fix `LOAD/` and smoke again: do not send load through a broken scenario. If the CLI says most responses came from a cache, vary the URLs first (`check` lists the steps that repeat): a staircase would measure the cache.
2. **Find the limit:** before it, ask your user to open their own graphs for the run: CPU, database, queues, workers ([monitoring-setup.md](/docs/monitoring-setup.md)). The report says how the application answered; their graphs say why. Then the same command with `--profile search` instead of `--smoke`. Tell your user what it showed, with the `report_url`, and the next step the CLI prints. Add the `confirm` profile it suggests.
3. **Confirm**, then offer the **soak**. Ask before runs that cost much more than the ones before (a 3-hour soak at 30 iterations/s is 360 credits) and before any production run.

## 6. Leave it running without you

- **CI, only with your user's yes:** every pipeline run is a charged load test. Propose the job first: what triggers it, about how many runs a month, the credits per run and per month, and that CI bills the minutes it waits ([ci.md](/docs/ci.md)). Without a yes, write the release command into `LOAD/README.md` for your user to run by hand and stop here. With a yes, add a job that re-tests every release with `--profile release`, publishes the Markdown summary (job summary or pull-request comment), pins the baseline on the main branch and skips production outside its windows ([ci.md](/docs/ci.md)). It needs `CAPACITYLAB_KEY`, every secret `LOAD/` declares and the staging URL: set them with `gh secret set` / `gh variable set` (or your CI's equivalent) if your user agrees, otherwise list the exact names. Add the staging data reset before the test ([ci.md](/docs/ci.md#set-up-once)). Show the diff; your user merges.
- **Records:** every run goes into the text of `LOAD/README.md` (date, run id, `report_url`, verdict, program step), so the next session continues instead of starting over.
- **Reminders:** write into `LOAD/README.md` when to take the profile again (in 1–3 months, before the next campaign) ([workload-profile.md](/docs/workload-profile.md#5-refresh-the-profile)).

## Throughout

- Before each step, say what you are about to do; after each run, say what it showed, which step it completes and what is next.
- Solve what you can from these documents. When you are stuck or something looks wrong, send feedback (`capacitylab-load feedback "…" --run <id>`) and tell your user.
- Ask before: loading production, side effects outside the test environment, spending noticeably more credits, adding a run to CI, a schedule or any other automation (every run is charged), changing repository or CI settings, and merging or deploying anything.

## An agent without a shell: the MCP server

```json
{"mcpServers": {"capacitylab": {"command": "capacitylab-load", "args": ["mcp", "serve", "--root", "."]}}}
```

The tools are the commands of the CLI with the same JSON answers: `check`, `import`, `describe`, `estimate`, `run`, `run_status`, `run_stop`, `run_summary`, `compare`, `runs`, `regions`, `docs`. `check`, `import`, `describe` and `docs` need neither a key nor a network; for the rest run `capacitylab-load login` once or give the server `CAPACITYLAB_KEY`.

- `run` takes `max_price_usd` and the `plan_digest` of `estimate`: another plan or a higher price is refused before the charge. It answers with `run_id` at once, and cancelling the call does not stop the run; `run_stop` does. Keep the client's confirmation on for `run` and `run_stop`.
- `estimate` sends the plan without secrets to the service, which keeps an unlisted preview page of it.
- Files are read and written only inside `--root`, links resolved. Secrets are given as the name of a file, `secrets_file`, never as values. The programs a folder names and an environment with `confirm: true` need a person in a terminal.
- An answer is up to 25 KB; a longer one comes in parts, `part: 2` and on.
