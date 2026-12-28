# Building and refreshing the load profile

A load test tells you something about production only when its profile looks like production traffic: which user flows run, in what proportions, at what rate and on what data. This page says where to take those numbers, how to turn them into `LOAD/`, and when to take them again.

## 1. Where the numbers come from

Use the best source the user has, in this order:

1. **Access logs** of the reverse proxy, load balancer or CDN: requests per route (method plus path with ids replaced by `{id}`) over the busiest hour of a typical week, and the busiest minute in it. Logs usually live on servers, not in the repository: ask your user for a recent week's export. `capacitylab-load profile-from-log` counts them and writes the mix and the peak into `LOAD/` ([import.md](/docs/import.md#mix-and-peak-from-an-access-log)). By hand, for nginx's default format, requests per hour and route:

   ```bash
   awk '{ split($4, t, ":"); path = $7; sub(/\?.*/, "", path); gsub(/\/[0-9a-f]+-[0-9a-f-]+/, "/{id}", path); gsub(/\/[0-9]+/, "/{id}", path);
          print substr(t[1], 2) " " t[2] ":00 " substr($6, 2) " " path }' access.log | sort | uniq -c | sort -rn | head -40
   ```
2. **APM or tracing** (Datadog, Grafana, New Relic, Sentry, OpenTelemetry): throughput per endpoint or transaction and its peak.
3. **Business data**: orders, sign-ups, searches, uploads per hour or day, from the database or product analytics.

Never invent traffic numbers. Without any of these, say so and ask the user. The codebase tells you which flows exist and what their requests look like, not how often they run.

## 2. Choose the workflows

- A workflow is one user action: browse the catalog, search, open a product, add to cart, check out, log in, upload. Group routes into these actions; a step is one request.
- Cover the actions that together make about 80–90 % of the traffic, plus the rare ones that are critical or heavy (checkout, payment, sign-up, report export, upload), even at 1 %.
- Leave out health checks, monitoring pings, bots and static files a CDN serves, unless the user wants exactly those tested.
- Keep writes in their real proportion. Reads alone often stay in cache and look fast (see [cache-layers.md](/docs/cache-layers.md)).
- Vary the data: real users touch many products, accounts and pages. Use data pools and `pick` (see [load-format.md](/docs/load-format.md)) rather than one hot id that sits in cache.

## 3. Turn counts into `mix` and rates

- `x-capacitylab-load.mix` weights are shares of workflow iterations (user actions), not of HTTP requests. A 4-step checkout at weight 5 sends 20 requests per 100 iterations.
- Check the result against the logs: each route's share of requests should be close to its workflows' weight × the number of their steps that call it, divided by the sum of weight × steps.
- A public site gets visitors whatever its latency: keep the open model. A fixed population (operators of an internal system, a worker pool) starts each action after the previous one: use the closed model with the number of people at the busiest hour and their pause between actions ([load-format.md §7.3](/docs/load-format.md#73-closed-model-a-fixed-population)).
- `model.nominalRate` is the measured peak-hour rate in iterations per second (iterations per hour ÷ 3600). When one iteration is a session of several actions (log in, then browse and buy), divide: iterations/s = actions/s ÷ actions per iteration. It is the default `--rps` and the reference for the staircase, which should go past it: to the expected peak of a sale, a season or a campaign, and further for headroom (2–3×).

## 4. Confirm with the user and write the source down

Before the first run beyond smoke, show the user one table: each workflow, what it does, its weight and share, its rate at `nominalRate`, its steps, the data it writes, and where each number came from (measured from which source and period, or assumed). Ask them to confirm or correct it.

Then write that source and its date into the text of `LOAD/README.md` (below the front matter), next to the run log, so the next session knows how old the profile is.

## 5. Refresh the profile

Traffic drifts: features change which actions people take, seasons change the volume, and the product grows. A profile measured once goes stale, and so does every limit found with it. Take the numbers again, as in sections 1–3:

- **on a schedule**: every 1–3 months, monthly for a fast-growing product;
- **before a planned peak** (a sale, a campaign, a big customer onboarding): build that event's own profile (section 6);
- **when the product changes**: a user-facing feature ships or disappears, or a flow's share moves noticeably (by about a third or more);
- **when the volume changes**: total traffic grows by about 25 % or more since the profile was measured.

Update the workflows, `mix`, `nominalRate` and data pools in `LOAD/`, write the new source and date into `LOAD/README.md`, smoke, then search for the limit again. The report marks comparisons with runs on the old `LOAD/` as approximate, so the first search on the new profile becomes the new baseline (`--baseline <run_id>` for later comparisons).

Keep `LOAD/` in the application repository, so the profile is reviewed and versioned with the code it describes.

## 6. Campaigns and planned peaks

A marketing campaign does not just multiply the usual traffic: it pushes particular flows much harder than the rest, and the traffic arrives in a burst. Test it with its own profile.

**Which flows get hot** depends on the campaign:

| Campaign | Flows that spike | What usually breaks first |
|---|---|---|
| E-mail or push blast | the linked landing or promo page, then log-in and the product page | sign-ins and session creation in the first minutes after sending |
| Flash sale, drop, ticket on-sale | one product or event page, reservation, checkout | locks and stock updates on the one hot item ([pretix case](/docs/cases/pretix-onsale.md)) |
| TV, influencer or ad campaign | home or landing page, sign-up | uncached pages for anonymous visitors, sign-up writes, welcome e-mails |
| Promo code or discount | cart and checkout with the code | coupon validation and price recalculation |
| Season (Black Friday, holidays) | the whole funnel, with a larger checkout share | the database under a higher write share |
| A big customer onboarding (B2B) | log-in, that tenant's main lists and writes | log-in CPU (password hashing), queries without a tenant index, the database connection pool ([Twenty case](/docs/cases/saas-login.md): sign-in CPU, not the pool) |

**Where the numbers come from**, best first: the logs of the last campaign of the same kind (its busiest minute and the mix in that window); then the marketing plan: audience × open or click rate × the share that arrives in the busiest minute ÷ 60. For example, an e-mail to 200,000 people with a 3 % click rate where a fifth of the clicks come in the first 10 minutes gives 200,000 × 0.03 × 0.2 ÷ 600 s = 2 visits/s to the promo page in that window, on top of the usual traffic. Label every such number as an assumption and confirm the table with your user.

**Build the campaign profile** as its own folder next to `LOAD/`, e.g. `LOAD-black-friday/`: copy `LOAD/` right before the campaign so it has the current workflows, add the campaign's flows (promo page, coupon checkout), set `mix` to the expected shares in the busiest window (the usual traffic plus the campaign's) and `model.nominalRate` to that window's rate. Point the hot flows at a small data pool of the promoted items rather than the whole catalog, and give coupon flows codes that can be used many times. Write the campaign, its source and its date in that folder's `README.md`.

**Run it in the program's order**: smoke the folder, search for its limit with a staircase past the campaign peak, then rehearse the burst itself — a fast ramp from the usual rate to the peak in the arrival time you expect, a hold for the busiest period and a ramp back down:

```bash
capacitylab-load run ./LOAD-black-friday --target https://staging.example.com --cloud \
  --start-rps 20 --stages 120:60s,120:15m,20:5m --stop-when "p95>800ms,errors>5%"
```

The comparison prefers this folder's own earlier runs. After the campaign, compare its real busiest minute and mix with the forecast and write the difference into the folder's `README.md`: it is the source for the next campaign of that kind.
