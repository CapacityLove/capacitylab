# CapacityLab Enterprise Offline Runner — Security & InfoSec Package

This container image (`capacitylab-load-enterprise`) runs load tests entirely inside the client's own network perimeter (air-gapped VPC, Kubernetes Job, GitLab Runner, or dedicated VM) with **zero outbound connections to CapacityLab**.

## 1. Data-Flow Diagram (Zero External Egress)

```text
+-----------------------------------------------------------------------------+
|                        Client Network Perimeter                             |
|                                                                             |
|  LOAD/ folder + .env secrets (mounted read-only)                            |
|           |                                                                 |
|           v                                                                 |
|  [ capacitylab-load-enterprise ]  (USER 1000:1000, non-root)                |
|    1. Compiles LOAD/ -> /tmp/capacitylab-local-*/plan.json + secrets.json   |
|       (directory 0700, files 0600)                                          |
|    2. Spawns capacitylab-engine run --plan --summary with clean env         |
|       (no parent shell secrets); SIGTERM -> graceful stop with summary      |
|    3. Deletes the temp directory in finally                                 |
|           |                                                                 |
|           | HTTP(S) / WebSocket / SSE, corporate CA, mTLS                   |
|           v                                                                 |
|  [ Target Staging / Preprod ]        [ Your OTel Collector ] (only with     |
|  (10.x / 172.16.x / 192.168.x)        --otel or telemetry; OTLP/HTTPS)      |
|           |                                                                 |
|           v                                                                 |
|  Local artifacts in mounted /work:                                          |
|    - summary.json (machine-readable, reusable as --baseline)                |
|    - report.html  (standalone HTML report, zero external CSS/JS/fonts)      |
|    - summary.md   (Markdown summary + CI gate verdict)                      |
+-----------------------------------------------------------------------------+
                              |
                              X  0 bytes sent to api.capacitylab.dev / internet
```

## 2. Container & Secret Isolation

- **Non-root runtime:** Runs as `USER 1000:1000` on minimal `alpine:3.22` (`ca-certificates` + compiled runner binary + the CapacityLab engine, a static Go binary). No shell scripts or root elevation required.
- **Secret handling:** Scenario secrets from `--secrets-file` are written only to a private temp file (`mode 0600`) inside a per-run temp directory (`mode 0700`), read once by the engine via `--secrets <file>`, never passed on `argv` or in environment variables, never printed, and deleted unconditionally in `finally`.
- **Clean engine environment:** the engine is spawned with a minimal environment (`PATH`, `HOME`, `TMPDIR`) so unrelated CI runner secrets never reach it. TLS settings are passed as flags (`--ca-cert`, `--client-cert`, `--client-key`).
- **No telemetry to CapacityLab:** the engine opens connections only to the targets of the plan and, when you ask for it, to your own OTLP receiver (see Live Metrics). OTLP header values (`OTEL_EXPORTER_OTLP_HEADERS` or `telemetry.otlp.headers` secrets) travel in the same 0600 secrets file, never in the plan, argv or the engine's environment.
- **Stopping:** `docker stop` (SIGTERM) or Ctrl-C stops the load at once; in-flight iterations get up to 2 s, teardown up to 3 s, and the summary of what ran is still written. The CLI then exits with code 130.

## 3. Corporate Network Integration

### Corporate Root CA (no `--insecure` needed)

```bash
docker run --rm --network=host \
  -v "$PWD/LOAD:/work/LOAD:ro" \
  -v "$PWD/corp-ca.pem:/certs/ca.pem:ro" \
  -v "$PWD/out:/work/out" \
  capacitylab-enterprise:0.18.0 \
  run /work/LOAD --target https://staging.internal.corp \
    --ca-cert /certs/ca.pem \
    --rps 50 --duration 5m \
    --summary /work/out/summary.json \
    --report /work/out/report.html
```

### mTLS Client Certificate

```bash
capacitylab-load-enterprise run /work/LOAD \
  --target https://mtls-api.internal.corp \
  --ca-cert /certs/ca.pem \
  --client-cert /certs/client.crt \
  --client-key /certs/client.key \
  --rps 20 --duration 2m
```

### Corporate HTTP(S) Proxy

The engine connects to the targets directly; `HTTPS_PROXY` and friends are not used. Targets of an offline run live inside the perimeter.

### Live Metrics (OTLP to your Collector)

`--otel` exports the run live to your own OTLP/HTTP receiver, taken from the standard variables, as in the public CLI
(`https://capacitylab.dev/docs/otel.md` lists the metrics, spans and sampling): `OTEL_EXPORTER_OTLP_ENDPOINT` (https
only) and `OTEL_EXPORTER_OTLP_HEADERS` (`name=value,...`, values percent-encoded). Without `--otel` the run exports to
`x-capacitylab-load.telemetry` of the scenario, if it has one. The receiver may sit at a private address; it is
trusted with the same `--ca-cert` as the target (no client certificate is sent to it). The export never fails the
run: what was sent and dropped is printed after the run (`OTLP export: ...`), written to `summary.json` (`otlp`) and
shown in `report.html`. Prometheus ≥ 2.47 accepts OTLP itself, so `--prometheus-rw` is gone.

The header carries a credential, so pass it to `docker run` by name (`-e NAME` without a value) or with a 0600
`--env-file`: a value written as `-e NAME=value` lands in the host's process list and shell history.

```bash
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20${OTLP_TOKEN}"   # from your CI secret store
docker run --rm --network=host \
  -e OTEL_EXPORTER_OTLP_ENDPOINT=https://otel-collector.internal.corp:4318 \
  -e OTEL_EXPORTER_OTLP_HEADERS \
  -v "$PWD/LOAD:/work/LOAD:ro" -v "$PWD/corp-ca.pem:/certs/ca.pem:ro" -v "$PWD/out:/work/out" \
  capacitylab-enterprise:0.18.0 \
  run /work/LOAD --target https://staging.internal.corp --ca-cert /certs/ca.pem \
    --search 20..2000 --slo "p95<800ms,errors<1%" --otel \
    --summary /work/out/summary.json --report /work/out/report.html
```

### Several Pods of Your Cluster

`k8s` prints the objects of a run split between pods; your own `kubectl` applies them, this command never talks to the
cluster. It needs the Blood engine on this machine (`CAPACITYLAB_ENGINE_BIN`) and its image in your registry. The engine
inside this image is still the one in Go: with it `k8s` and `k8s-result` refuse and say so.

```bash
capacitylab-load-enterprise k8s LOAD --target https://staging.internal.corp --rps 5000 --duration 10m \
  --parts 5 --image registry.corp/loadgen:2.4.0 --namespace perf > run.yaml
kubectl apply -f run.yaml
capacitylab-load-enterprise k8s-result <run-id> --namespace perf --summary summary.json
```

- **The text holds the key of the run.** A file it is written to gets mode 0600. Keep it out of git and delete the run
  afterwards; the exact `kubectl delete` is printed on stderr.
- **Secrets of the targets are never printed.** Make a Secret of your own whose keys are the names from `secrets` of
  LOAD/ and name it: `--secret shop-keys`. The parts mount only the keys they need, as files.
- **One part, one node.** Requests equal limits (`--cpu`, default 2; `--memory`, default 2Gi). Without enough nodes the
  coordinator gives up after `--join-timeout` (10m) and says how many parts came. `--allow-same-node` lets parts share a
  node; the summary then has the warning `machines_shared`.
- **A pod is never started again.** A part that is lost is `part_lost` in the summary; no pod repeats the load.
- **A plan with its data over 900 KiB** does not fit a ConfigMap: `--plan-volume <PVC>` writes a folder to copy to the
  root of the volume first. The pods stand on different nodes, so the claim must be `ReadOnlyMany` or `ReadWriteMany`:
  with `ReadWriteOnce` only the pods of one node start. Over 250 KiB apply with `--server-side`: a plain `kubectl apply` stores a second copy.
- **NetworkPolicy** lets only the parts reach the coordinator, and limits where the parts connect when every target is
  an address. A cluster may ignore policies: access is guarded by the key, not by them.
- **Istio** is turned off for these pods (`sidecar.istio.io/inject: "false"`): it changes the latency and keeps a Job
  unfinished. `--keep-sidecar` leaves it for targets that only the mesh can reach.
- `k8s-result` waits as long as the Job of the coordinator is not over: while the image is pulled and after a broken
  connection too.
- The coordinator keeps the summary for 10 minutes; it is in its log too, for as long as the pod exists (24 hours).
- `--values` prints the values of the Helm chart `enterprise/chart`, which makes the same objects.

### Capacity Search

`--search from..to` (with `--precision`, `--hold` and `--slo`, as in the public CLI) finds the capacity offline: the
engine doubles the rate from `from` while stages pass the SLO, then halves the gap until `--precision`; each stage ends
once its verdict is clear. It replaces `--rps`, `--duration` and `--stages`. The answer (`holds N it/s, fails at M
it/s`) and each stage's decision are printed after the run and are in `summary.json` (`search`) and `report.html`;
`--gate` judges the run as usual. A profile of `x-capacitylab-load.runs` with `search` works the same way.

### Offline CI Gate (Comparing Against a Previous Artifact)

```bash
capacitylab-load-enterprise run /work/LOAD \
  --target https://staging.internal.corp \
  --profile release \
  --baseline /work/artifacts/baseline-summary.json \
  --gate --gate-errors 1% --gate-p95 20% \
  --summary /work/out/summary.json \
  --report /work/out/report.html \
  --markdown /work/out/summary.md
```

## 4. Licensing, SBOM & Vulnerability Scanning

- **CapacityLab runner & engine:** Commercial components shipped by CapacityLab. The engine's third-party Go modules are `github.com/gorilla/websocket` (BSD-2-Clause) and the OpenTelemetry Go SDK with its OTLP/HTTP exporters and their dependencies (Apache-2.0, BSD-3-Clause, MIT: `google.golang.org/protobuf`, `google.golang.org/grpc`, `google.golang.org/genproto`, `grpc-gateway/v2`, `golang.org/x/net`, `x/sys`, `x/text`, `go-logr`, `google/uuid`, `cenkalti/backoff`, `cespare/xxhash`), pinned in `go.sum` (`generator/engine/go.mod` lists them).
- **No AGPL components:** the image carries only the CapacityLab runner and engine.
- **Reproducible SBOM & CVE check (at image release):**

```bash
# Build image
docker build -f enterprise/Dockerfile -t capacitylab-enterprise:0.18.0 .

# Generate CycloneDX SBOM
syft capacitylab-enterprise:0.18.0 -o cyclonedx-json > sbom.cdx.json

# Scan for HIGH/CRITICAL CVEs
trivy image --severity HIGH,CRITICAL --exit-code 1 capacitylab-enterprise:0.18.0
```
