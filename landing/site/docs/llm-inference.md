# Load-testing LLM inference

For a service that serves a language model over HTTP with streamed answers: your own vLLM, TGI,
llama.cpp server or Ollama, an LLM gateway in front of them, or an application endpoint that
streams a model's answer. The question it answers: **how many requests at once does it serve
before the first token comes too late**, and what token rate it keeps there.

Only hosts your user owns take load ([access.md#hosts](/docs/access.md#hosts)). Do not point a
run at a model provider's API (OpenAI, Anthropic, …): it is not your user's host, and every
request would be billed by the provider.

## What is measured

A step marked `x-capacitylab-stream: sse` or `x-capacitylab-stream: {format: ndjson, ...}`
([load-format.md §3.12](/docs/load-format.md#312-streaming-steps-llm-sse-ndjson)) is read as an
SSE or newline-delimited JSON stream:

| Measure | Meaning |
|---|---|
| Time to first event | when the first event with generated output came: the model's first token (reasoning and tool-call deltas count). A role-only first chunk, Anthropic's `message_start` and `ping`, usage chunks and empty Ollama `done: true` chunks do not |
| First visible text | time to the first non-empty text delta, excluding reasoning/thinking, role-only, tool-call and usage events (for a user reading the answer; `first_text` in SLO/stop) |
| First tool call | time to the first tool-call delta or block (`first_tool` in SLO/stop; tool calls and input tokens are counted too) |
| Response time | until the stream ended: the whole answer |
| Events | events with output (about one per token or chunk) |
| Output tokens | what the stream reports: `usage.completion_tokens` (with OpenAI-compatible servers send `stream_options: {include_usage: true}`), Anthropic `usage.output_tokens`, Gemini `usageMetadata.candidatesTokenCount`, Ollama `eval_count` |
| Inter-event gaps (ITL) | time between consecutive output delta events (text, reasoning, tool-call deltas that actually add to the normalized result; metadata, usage, `[DONE]` and custom events without an `accumulate` match do not). `itl_ms` (med/p95/p99) and `itl_gaps` in the summary; reconnect pause is not a gap and steps with `commands` do not measure ITL |
| Time per output token (TPOT) | `(last_output_event − first_output_event) / (output_tokens − 1)` for streams that ended `done`/`held`, had no reconnect, two or more output delta events and `usage.output_tokens >= 2`. Streams with two or more output delta events but no usable TPOT (missing usage, fewer than two tokens, `timeout`/`broken`/`error`, reconnect) count in `no_tpot`; steps with `commands` are not measured |
| Prompt cache and reasoning | `stream.usage`: `cache_read`, `cache_write`, `reasoning` tokens, the same for every provider: input includes its cached part and output its reasoning part, though Anthropic reports the cache beside `input_tokens` and Gemini the thoughts beside `candidatesTokenCount`. A stream whose provider says nothing about them is unknown, not zero: the cache share is `cache_read / cache_input` over the `cache_known` streams, the reasoning share `reasoning / reasoning_output` over `reasoning_known`. `first_event_hit_ms` and `first_event_miss_ms` split the first event by a cache hit (`cache_read` above 0); `input_len` and `output_len` are the median and p95 of the whole input and output. `input_tokens`, `output_tokens` and TPOT stay what the provider wrote, so earlier runs still compare. Compare two runs only at a like cache share: the cache changes both the first token and the price. Needs the Blood engine |
| Finish reasons | counts of normalized provider `finish` values (`stop`, `length`, `tool_calls`, …) in `stream.finish`: missing/empty is not counted, invalid values become `other`, at most 16 keys (deterministic `other` + top 15, re-folded after merging) |
| Estimated cost | with `pricing: {input_per_mtok, output_per_mtok}` (USD per 1M tokens, 0…100000, at least one) on the object form of `x-capacitylab-stream`, each completed stream with the declared usage is estimated in micro-USD (`roundHalfUp(tokens × price)` summed over declared components); `cache_read_per_mtok`, `cache_write_per_mtok` and `reasoning_per_mtok` price those tokens apart, and without them they go at the input or output price; missing usage counts in `no_cost` instead of zero. The report shows the estimate from provider usage and `LOAD/` prices, not a provider bill |

The formats told apart: OpenAI Chat Completions and the servers compatible with it (vLLM,
SGLang, TGI, llama.cpp, Ollama `/v1`, LiteLLM), Anthropic Messages, Google Gemini, OpenAI
Responses, the Vercel AI SDK UI stream, and native Ollama NDJSON (`/api/chat`, `/api/generate` with
`format: ndjson`); any other SSE event or NDJSON object counts as output unless matched by `error`.
You can also extract values from stream events (`capture` → `outputs: {id: "$session.id"}`) for
multi-turn chats, require sentinel events (`expect`), flag custom application errors (`error`), and
count event kinds (`tally`). The normalized final result is available as `$stream.text`,
`$stream.reasoning`, `$stream.tool_calls`, `$stream.usage.*` and `$stream.finish` in `outputs`
(capped at 4 096 bytes per value and 65 536 per iteration; overflow is `stream_output_limit`).
`assert` checks 1–16 final conditions on the full result (up to 64 KiB): `{pointer, equals | in |
present}` or `{pointer, contains}`. `accumulate` overrides text/reasoning extraction for custom
SSE protocols such as Dograh text chat (`{when: {pointer: /type, equals: message}, pointer:
/message/text}`).

Streaming steps work in structured workflows too, including agent loops (`chat → call_tool →
chat` with `onSuccess`/`goto`, `retry`, `maxVisits`); `$stream.*` outputs feed later criteria
and request payloads. Two-channel `commands` are refused there. The worst-case iteration bound
(step timeout or 300 s default, visits, transitions, execution limits and pauses) drives drain,
sessions, machine size, price and admission.
A `200` with no event of output fails the step as `check` (unless `expect`, `hold` or `commands`
applies); an error the stream reports after it started (an overloaded model, a crashed runner:
Anthropic `event: error`, an OpenAI-compatible `{"error": …}` chunk) fails as `stream_error`. The
report's **Streaming** section shows the first event p50/p95/p99, first text/tool call, ITL and
TPOT, `no_tpot`, `finish` split, estimated token cost, token rate, tallies, transport protocol,
proxy diagnostics (buffering, idle timeouts, HTTP/1.1 fallback) and two-channel command moves for
the run, per streaming step and per stage; the summary carries the same in `stream`,
`operations[].stream`, `stages[].stream` and `stages[].steps[].stream`
([results.md](/docs/results.md#summary-fields)).

Price the model per million tokens on the streaming step when you want an estimated spend:

```yaml
x-capacitylab-stream:
  format: sse
  pricing:
    input_per_mtok: 0.15
    output_per_mtok: 0.6
```

`pricing` is allowed only in the object form and needs `input_per_mtok` or `output_per_mtok`; add
`cache_read_per_mtok`, `cache_write_per_mtok` and `reasoning_per_mtok` where the provider prices them apart. Prices are
non-negative finite numbers up to 100000; `check` refuses negative, non-numeric, empty, unknown or misplaced values.

## Writing the scenario

- One workflow with the completion request is usually enough; add the requests your application
  makes around it (a login, a history fetch) only if they share the same servers.
- **Fix `max_tokens`.** An answer's length sets how long a stream holds the server; without a
  bound, two runs are not comparable.
- **Vary the prompt.** The same prompt every time lets a prefix cache answer most of the work and
  makes the result look better than real traffic. Pick prompts from inputs
  ([load-format.md §4.1](/docs/load-format.md#41-input-generators)) or a data file, with the
  lengths your users send.
- A stream may last up to 300 s by default; give the step a `timeout` above its longest answer
  when a reasoning model takes longer, or below to fail slow answers sooner.

## Rates and concurrency

A completion lasts seconds, not milliseconds, so a low rate already keeps many streams open:
streams at once ≈ rate × response time. At 2 it/s and 8 s per answer the server holds about 16
streams. Start the staircase low (0.5–1 it/s) and step up in small multiples. The
default in-flight limit already counts them ([load-format.md §7](/docs/load-format.md#7-load-schedule)).

## Stopping, capacity search and CI gate

Let the engine find the limit directly by time to first event with `--search` and `--slo`:

```bash
capacitylab-load run ./LOAD --target "$LLM_URL" --cloud \
  --search 1..16 --hold 30s..180s --slo "first_event_p95<2s,errors<5%"
```

During `--search` (and `--adaptive-hold`), each stage is judged live as first events arrive without
waiting for long responses to finish; open streams that pass the `first_event` bound with no output
count as violations before the 300 s timeout, stability windows track `first_event` rather than full
answer duration, and when a stage fails, its still-open SSE streams are cancelled before the 10 s
recovery pause so the next lower stage starts against a clean target.

For a stepped staircase or a constant-rate CI gate (including different `first_event` bounds per
streaming step via `operations`), declare `stop.when` in `LOAD/`:

```yaml
  runs:
    search:
      start: 1
      stages: "1:10s,1:60s,2:10s,2:60s,4:10s,4:60s"
      stop:
        when:
          - first_event: {p95: 2s}
            errors: 5%
    confirm:
      rps: 4
      duration: 5m
      gate: true
      stop:
        when:
          - first_event: {p95: 2s}
            errors: 1%
```

For agents, judge the user-visible phases separately: `first_text: {p95: 1s}` and
`first_tool: {p95: 3s}`. A tool-only intermediate turn does not count as a missing first text,
and a final answer without a tool call does not count as a missing first tool; require text or a
tool call with `assert`/`expect` instead. Use `--slo
"first_text_p95<1s,first_tool_p95<3s,errors<5%"` with `--search`, or `--stop-when
"first_text_p95>1s"`. Both conditions need the same minimum answers as any percentile (73 for p95,
381 for p99) and are refused without streaming steps or in a room search.

Dograh-style text chat over its public embed SSE uses `accumulate` (capture the session token from
`/session_token` or the `session` event, then stream
`POST /api/v1/public/embed/chat/{session_token}/messages/stream`):

```yaml
      - stepId: dograh_chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1api~1v1~1public~1embed~1chat~1{session_token}~1messages~1stream/post"
        parameters:
          - {name: session_token, in: path, value: "$steps.init.outputs.session_token"}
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
          payload: {message: "hello"}
        successCriteria:
          - condition: "$statusCode == 200"
        outputs:
          answer: "$stream.text"
```

Generation speed is judged by time per output token: `--slo "tpot_p95<50ms,first_text_p95<1s,errors<5%"`
with `--search`, `--stop-when "tpot_p95>50ms"`, or `tpot: {p95: 50ms}` in `stop.when` / a
`runs` profile. `tpot` is judged on streams with a TPOT sample plus `no_tpot` in the denominator;
every `no_tpot` stream counts as a violation, so a provider without usage cannot pass it (send
`stream_options: {include_usage: true}` or require usage with `assert`/`expect`). Minimum answers
follow the Wilson rules: 4 for p50, 35 for p90, 73 for p95, 381 for p99. In `--search` and
`--adaptive-hold` a stage's first rate must cover the minimum after the transition and the
stream timeout `T`: `from × max(0, hold.max − 5 s − T) >= minimum`, where `T` is the maximum timeout
of the targeted streaming steps (default 300 s); `check` refuses otherwise.

On the command line: `--stop-when "first_event_p95>2s,errors>5%"` (or add `--gate` on a confirm run
to exit 3 when the metric is not met). `check` refuses streaming SLOs when the scenario has no
streaming step or when `operations` targets a non-streaming step. The limit is the last stage
held with the first event within your user's bound; confirm and soak below it as for any service
([find-capacity.md](/docs/find-capacity.md)). Usual first bottlenecks: the KV cache (a server
queues requests once it is full), the batch size, and GPU memory. Compare the stage where the
first event p95 grew with the server's own metrics (running and waiting requests, cache usage).

## What the report concludes

The **Streaming** section reads the stages for you (stages with at least 20 streams):

| Finding | What it means | What to do |
|---|---|---|
| The first token started to queue at stage N (~K streams at once) | the server ran out of free slots: a full batch or KV cache, new requests wait. The stage before it gives the streams at once it serves with a fast first token | size replicas by that number; raise the server's batch size or GPU memory share only if its metrics show room |
| Token throughput stopped growing | generation is saturated: more load lengthens the queue, not the output | more replicas or a faster GPU; a lower `max_tokens` frees slots sooner |
| Each stream got slower | streams share the GPU, so a user reads the answer more slowly even before the first token queues | judge that speed against your user's needs, not only the first token |
| The first token did not queue | the server has room above this load | step higher until it queues |

"At once" is streams per second × the mean stream length; "tokens/s per stream" is a stream's
output tokens over its time after the first token. The CLI prints the same findings after `Streams:`.

## Limits of the measurement

- Streams run only in CapacityLab's own regions; an agent region refuses them.
- By default (`transport: auto`), TLS streams negotiate HTTP/2 when the target supports it and fall
  back to HTTP/1.1; set `transport: h2-multiplex` to share one HTTP/2 connection across concurrent
  streams or `transport: http1` to force HTTP/1.1. Both SSE (`format: sse`) and NDJSON
  (`format: ndjson`, including Ollama's native `/api/chat`) are supported.
- A server that queues requests before answering (Ollama past `OLLAMA_NUM_PARALLEL`) sends no
  headers until a slot frees: the wait shows in the time to first event.
- Streaming steps do not buffer `$response.body` in full: extract fields for later steps with
  `capture` and expose them via `outputs: {name: "$session.<var>"}` (up to 32 variables, 4 096
  bytes each).
- Token counts are the server's own; a server that does not report `usage` (or Ollama `eval_count`)
  shows none and cannot produce TPOT or cost (`no_tpot`/`no_cost`).
- ITL is measured between visible/chunked output events, so a provider that batches several tokens
  into one chunk gives only a lower bound on token-level ITL; TPOT averages over reported tokens.
  Reconnect boundaries reset ITL, reconnected streams and failed `timeout`/`broken`/`error` streams
  count in `no_tpot`, and steps with two-channel `commands` are excluded from ITL/TPOT.
- Estimated cost uses the prices declared in `LOAD/` and the stream's own reported usage; it
  ignores discounts and provider billing currencies, and knows cached and reasoning tokens only from a provider that reports them.
