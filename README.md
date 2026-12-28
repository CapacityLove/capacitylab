# CapacityLab

Load tests from files in your repository. You describe what a user does, CapacityLab sends that load from your own
machine and tells you whether the service held it.

No account is needed, and a local run sends nothing to CapacityLab.

## First run

Linux, Intel and ARM, or a Mac with Apple silicon:

```bash
curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh
```

It puts two programs into `~/.local/bin`: the CLI and the engine. The same command updates them. On Windows use WSL.
On an Intel Mac it installs the CLI alone: runs from the cloud work, local runs do not.

Start a small service to test against, in another terminal:

```bash
capacitylab-load echo --port 8099
```

Make a scenario and run it:

```bash
capacitylab-load init LOAD
capacitylab-load local run LOAD --target http://127.0.0.1:8099 --rps 20 --duration 10s --report report.html
```

You get a verdict, the response times of each step, and `report.html` to open or send. Then edit
`LOAD/scenario.arazzo.yaml` to do what your users do, and point `--target` at your service. Only test systems you are
allowed to load.

## What it does

- **Scenarios** in [Arazzo](https://spec.openapis.org/arazzo/latest.html): steps, extracted values, data from CSV and
  JSON, weights, pauses. Or write them in TypeScript with `sdk/load`.
- **Protocols:** HTTP, WebSocket, server-sent events, WebRTC voice.
- **Load:** a constant rate, stages, a fixed number of users, or `--search` to find the rate at which the service breaks.
- **Verdicts:** limits on response time and errors, a baseline to compare with, and an exit code for CI.
- **Import** from k6, JMeter, Artillery, Postman, OpenAPI, curl and HAR, with a report of what did not fit:
  `capacitylab-load import --help`. [`scripts/import-kit`](scripts/import-kit) plays the same samples in the real programs and
  compares the requests.

Some features of the format, such as gRPC and Kafka, need the second engine,
[blood-loadgen](https://github.com/CapacityLove/blood-loadgen): it is open too, but experimental, and you build it
yourself. Without it `local run` stops before the load and names the feature.

The scenario format is described in [landing/site/docs/load-format.md](landing/site/docs/load-format.md), the results in
[landing/site/docs/results.md](landing/site/docs/results.md).

## Open and paid

Everything in this repository is free, including commercial use. [CapacityLab Cloud](https://capacitylab.dev) is the paid
part: it runs the same scenario from several regions and keeps the history of your runs. The commands `run`, `status`,
`runs` and the like talk to the cloud and need `capacitylab-load login`. The commands under `local` do not.

## Build it yourself

You need [Bun](https://bun.sh) 1.4; the engine is a released file of
[blood-loadgen](https://github.com/CapacityLove/blood-loadgen).

```bash
bun install
bun run build
export PATH="$PWD/dist:$PATH"
```

Every release is built by [the workflow of this repository](.github/workflows/ci.yml). To check that an archive came from
it: `gh attestation verify capacitylab-linux-x64.tar.gz --repo CapacityLove/capacitylab`.

## Layout

| Folder | What is there |
|---|---|
| `cli/` | The program: reads scenarios, starts runs, prints and renders results |
| `shared/` | What the CLI and the cloud share: the plan, limits, analysis |
| `generator/` | The image the cloud runs the engine from. The engine itself, in Blood, is [CapacityLove/blood-loadgen](https://github.com/CapacityLove/blood-loadgen) |
| `sdk/load/` | Scenarios in TypeScript |
| `stand/` | Targets to load: a demo shop, token streams, WebSocket rooms, a voice agent, LiveKit |
| `enterprise/` | An image and a Helm chart for closed networks |
| `src/`, `credits/`, `migrations/`, `agent/`, `public/`, `test/` | The server of the cloud, see [src/README.md](src/README.md) |
| `landing/site/docs/` | Documentation |

Checks: `bun run test`, `bun run typecheck`, `bun run stands`.

## License

[Apache 2.0](LICENSE), except the server: `src/`, `credits/`, `migrations/`, `agent/` and `test/` (but its `fixtures/` and `plan-fixture.ts`) are under the
[GNU AGPL 3.0](src/LICENSE)
