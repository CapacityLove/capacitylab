# The CapacityLab server

The source of [CapacityLab Cloud](https://capacitylab.dev): the API, the account pages, schedules, runs from several regions
and the accounting of credits. Read it, propose changes, or build your own service from it under the AGPL.

**There is no ready installation.** The server is written for Cloudflare Workers with D1, R2 and Durable Objects, starts its
generators on Fly.io and sells credits through Polar. Our deployment scripts are not here. To run load tests on your own
machine you do not need the server: `capacitylab-load local run` does it.

| Folder | What is there |
|---|---|
| `src/` | The Worker: API, pages, sign-in, runs, the coordinator of a run |
| `credits/` | The model of accounts, keys, invites, credits and schedules, with its proofs |
| `migrations/` | The D1 schema |
| `agent/` | Starts the generator on a machine outside Fly |
| `public/` | Scripts and styles of the pages |
| `test/` | Tests of the server |

```bash
bun install
# Node.js 26 and Bun 1.4
bun run server:typecheck
bun run server:test
```

Many comments and tests are in Russian.

## Licence

`src/`, `credits/`, `migrations/`, `agent/` and `test/` (but its `fixtures/` and `plan-fixture.ts`) are under the [GNU AGPL 3.0](LICENSE): whoever changes the server and lets others use it over a network
must offer them the changed source. The rest of the repository is under Apache 2.0.

## Security

Report a vulnerability to support@capacitylab.dev, not in a public issue.
