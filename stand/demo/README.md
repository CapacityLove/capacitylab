# Demo shop

A small shop to load: `capacitylab-load init LOAD --template demo` writes the scenario for it.

| Address | What it does |
|---|---|
| `GET /catalog`, `GET /product/{id}` | 40 products |
| `GET /login`, `POST /login` | A form with a hidden `csrf` field; every password is `demo` |
| `GET /cart`, `POST /cart` `{"product": 1}` | The cart of the session |
| `POST /checkout` | The bottleneck: 12.5 orders per second for each run, a queue of up to 5 s, then `503` |
| `GET /slow` | 1.5 s |
| `GET /events`, `/socket` | An SSE stream of 10 events; a socket that answers `{id, reply}` |
| `GET /status?run=<id>` | `noisy: true` when this machine was short of CPU, so the measurement is unreliable |

State is in memory, apart for each `x-capacitylab-load-run-id`, and lives for an hour.

```sh
cd stand/demo && LISTEN_ADDR=127.0.0.1:8080 go run .
```
