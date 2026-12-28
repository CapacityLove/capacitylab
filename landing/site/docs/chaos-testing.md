# Client-side chaos testing under load

A standard load test answers: *"How much traffic does the system hold when everything is healthy?"* Combining steady background load from CapacityLab with controlled fault injection inside **your own environment** answers the harder production question: *"What happens when a dependency slows down, a pod dies, or a network link drops while real users are mid-checkout?"*

CapacityLab only generates external HTTP traffic — it never injects faults into your infrastructure. You run chaos tools on your own staging or preprod cluster while CapacityLab maintains steady load and measures user-facing latency and error impact.

## Choosing the right tool for your stack

| Tool | Where it runs | Faults it injects | What it verifies under load |
| --- | --- | --- | --- |
| **[Toxiproxy](https://github.com/Shopify/toxiproxy)** | Local, Docker/Podman, staging VMs (TCP proxy placed between app and DB/Redis/external APIs) | Latency + jitter, bandwidth cap, slow close, TCP reset, full timeout/blackhole | Client timeout settings, circuit breakers, retry budgets (no retry storms), graceful degradation when Redis or a third-party API stalls |
| **[ChaosBlade](https://github.com/chaosblade-io/chaosblade)** | Linux VMs, bare metal, containers, JVM/Go/Node processes | CPU burn, memory fill, disk I/O latency & disk full, packet loss/delay, process kill, language-level method delays/exceptions | Behavior under resource starvation, OOM kill + supervisor restart time, noisy-neighbor CPU throttling, log/disk-full handling |
| **[Chaos Mesh](https://chaos-mesh.org/)** | Kubernetes clusters (CRD-based controller + daemon) | `PodChaos` (pod kill / container kill), `NetworkChaos` (delay, loss, partition), `DNSChaos` (lookup failures), `IOChaos`, `StressChaos`, `HTTPChaos` | Replica failover during rolling loss, readiness/liveness probe tuning, load-balancer drain (`preStop` / zero-502 shutdown), split-brain/partition handling, transaction durability |

## High-value chaos scenarios to run under steady load

Run a constant-rate workload at **50–70% of your confirmed safe capacity** ([find-capacity.md](/docs/find-capacity.md)), inject **one fault at a time** for 30–120 seconds, then remove it and keep loading to measure **recovery time**:

1. **Slow external API (`Toxiproxy` / `HTTPChaos`):** add +500 ms…+3 s delay or 5% timeouts to payment/auth/webhook stubs.
   - *Verify:* Do slow calls stay isolated to that route, or do they exhaust the shared worker/DB pool and take down unrelated read endpoints? Do retries multiply outbound calls?
2. **Cache loss (`Toxiproxy` / `PodChaos` on Redis):** drop or partition Redis while steady traffic runs.
   - *Verify:* Does the app degrade cleanly to the database (or return fast 503s), or does it hang for 30 seconds per request and crash the DB with a thundering herd?
3. **Replica / pod kill (`Chaos Mesh PodChaos` / `ChaosBlade`):** kill 1 of N application pods mid-traffic.
   - *Verify:* How many in-flight requests get `502`/`504` or dropped connections? Does Kubernetes stop routing before the process exits (`preStop` + graceful shutdown)? Do remaining pods absorb the load without cascading OOM?
4. **Network latency / packet loss to Postgres (`Toxiproxy` / `NetworkChaos`):** add 20–50 ms RTT or 2% packet loss between app and DB.
   - *Verify:* How sensitive is your checkout flow (which often runs 10–30 sequential SQL queries per request) to cross-AZ or cloud network jitter?
5. **CPU throttling / disk stall (`ChaosBlade` / `StressChaos`):** pin background CPU or slow disk writes on one node.
   - *Verify:* Do liveness probes mistakenly kill a slow-but-working pod and trigger a restart loop?

## Safety rules

- **Run on isolated staging first.** Never inject chaos on production until the failure mode, blast radius and automated rollback are proven on staging ([test-environments.md](/docs/test-environments.md)).
- **Change one variable at a time.** Never inject a network fault, kill a pod and double RPS simultaneously — you will not know which trigger caused the failure.
- **Always measure recovery.** The fault window is only half the test; keep steady load running for 2–5 minutes after removing the fault to confirm queues drain, circuit breakers close and latency returns to baseline.
- **Label every chaos run clearly** (for example `chaos=redis-down`, `chaos=pod-kill-1of3`, `chaos=pg-30ms`) so chaos numbers are never mixed into normal capacity baselines.
