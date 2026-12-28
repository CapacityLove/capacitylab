# Synthetic target stand

Reference in Russian; the short version: a target with a configurable capacity, delays, errors and token streams, no
dependencies, `go run .` and control it over `PUT /__control`.

Лёгкий синтетический стенд для проверки HTTP/SSE/NDJSON-адаптеров и анализаторов CapacityLab.
Предел стенда задаётся виртуальной ёмкостью (`slots`/`queued`/`overload`), а не CPU/GPU/памятью хоста.

## Запуск

```sh
cd stand
go test ./...
LISTEN_ADDR=127.0.0.1:8080 CONTROL_TOKEN=dev-token \
  HOST_PROOF=$'capacitylab-verify=key-1\ncapacitylab-verify=key-2' go run .
```

- `LISTEN_ADDR` — адрес прослушивания (по умолчанию `:8080`). Loopback определяется только по listen-адресу, не по заголовку `Host`.
- `CONTROL_TOKEN` — обязателен, если listen-адрес не loopback: иначе процесс не стартует. Токен не логируется; сравнение constant-time.
- `HOST_PROOF` — до 4 KiB, строки `capacitylab-verify=<key_id>` по одной на строку (допускается литерал `\n`).
- `STUB_HOST_GUARD_GOROUTINES` / `STUB_HOST_GUARD_RSS_BYTES` — переопределяют пороги `host_guard` для тестов/локального прогона (по умолчанию 2000 и 256 MiB).
- Зависимости — только стандартная библиотека Go. Модуль отдельный от движка и не входит в его бинарь/BUDGET.

## Эндпоинты и авторизация

| Эндпоинт | Доступ | Назначение |
|---|---|---|
| `GET /healthz`, `GET /ready` | открыт | `200 text/plain`, тело `ok\n` |
| `GET /.well-known/capacitylab-verify.txt` | открыт | proof строки, `200` без редиректов; `404`, если proof не настроен |
| `GET /__status` | открыт | `revision`, `state_id`, `elapsed_s`, `classes`, `requests`, `synthetic_saturated`, `host_guard` |
| `GET/PUT/PATCH /__control` | Bearer `CONTROL_TOKEN` | профиль; `GET` тоже требует токен |
| `POST /__reset` | Bearer `CONTROL_TOKEN` | пустое тело или `{"profile":"defaults"}` |
| `GET/POST /api/work` (`/api/ok`, `/api/phases`) | открыт | HTTP-нагрузка с таймингами/ошибками/зависаниями/временными модификаторами |
| `GET/POST /api/cache` | открыт | `x-cache: HIT`/`MISS`, `age: 30` у HIT |
| `GET/POST /api/payload` | открыт | тело `payload_base_bytes`, смена размера после `payload_after_requests` |
| `POST /v1/chat/completions` | открыт | OpenAI Chat Completions SSE и `stream:false` JSON |
| `POST /api/chat` | открыт | Ollama NDJSON |
| `GET /generic/stream` | открыт | generic SSE `data: chunk<i>` |
| `POST /api/v1/public/embed/init`, `POST /api/v1/public/embed/chat/{session_token}/messages/stream` | открыт | Dograh text-chat SSE |
| `GET /api/events/stream` | открыт | SSE с `id`, `retry: 1000`, `Last-Event-ID` и одноразовым `drop_after` |
| `GET /mcp/sse?session=S`, `POST /mcp/messages/S` | открыт | двухканальные `commands`: `event: endpoint`, `202`, `event: reply` |

Ошибки: `{"error":{"code":"...","message":"..."}}`; тело control/reset/command ограничено 64 KiB (413).
Workload-ответы несут заголовки `x-stub-revision` и `x-stub-state-id`; в SSE/JSON-события stub-поля не добавляются.

## Control plane

- `PUT /__control` — полная замена профиля: отсутствующие поля берут defaults, неизвестные поля/типы/диапазоны → 400.
- `PATCH /__control` — рекурсивный JSON Merge Patch (RFC 7396): объекты сливаются, `null` сбрасывает поле к default.
- Обе мутации и `POST /__reset` возвращают `409 busy`, пока `active > 0` или `queued > 0` хотя бы в одном классе. `PUT`/`PATCH` не сбрасывают `elapsed_s`.
- `POST /__reset` с пустым телом: счётчики/время/RNG, новый UUIDv4 `state_id`, `revision` не меняется.
- `POST /__reset {"profile":"defaults"}`: то же плюс профиль defaults и `revision++`.
- `state_id` — UUIDv4 (строка ≤64); `revision` — монотонный integer.

## Профиль (defaults и диапазоны)

| Поле | Default | Диапазон / значения |
|---|---|---|
| `seed` | 1 | uint64; 0 нормализуется в 1 |
| `http.capacity.slots` | 0 | 0..10000; 0 = без лимита и без overload/degrade |
| `http.capacity.queue_limit` | 0 | 0..100000 |
| `http.capacity.queue_timeout_ms` | 30000 | 1..600000 |
| `http.capacity.overload` | queue | queue, degrade, reject, drop |
| `http.capacity.reject_status` | 429 | 400..599 |
| `http.capacity.reject_wait_ms` | 0 | 0..600000 |
| `http.capacity.degrade_factor` | 1 | 0..100 |
| `http.capacity.degrade_cap_ms` | 60000 | 0..600000 (абсолютный потолок задержки/интервала) |
| `http.capacity.drop_after` | 2 | 0..10000 чанков тела для `overload=drop` (0 — до заголовков) |
| `http.delay_ms` / `jitter_ms` / `body_ms` | 0 / 0 / 0 | 0..60000 / 0..10000 / 0..60000 |
| `http.body_chunks` | 0 | 0..64 (0 = одно тело) |
| `http.bimodal_share` / `_fast_ms` / `_slow_ms` | 0 / 0 / 0 | 0..1 / 0..60000 / 0..60000 |
| `http.error_ratio` / `error_status` / `error_delay_ms` / `error_after_s` | 0 / 503 / 0 / 0 | 0..1 / 400..599 / 0..60000 / 0..3600 |
| `http.hang_ratio` / `hang_ms` | 0 / 30000 | 0..1 / 1..600000 |
| `http.cache_share` | 0 | 0..1 |
| `http.close_connection` | false | `Connection: close` (работает только HTTP/1.1) |
| `http.payload_base_bytes` / `_after_requests` / `_change_ratio` | 64 / 0 / 1 | 1..1048576 / 0..1e9 / 0..100 |
| `stream.capacity.*` | как http capacity (без drop_after) | slots..degrade_cap_ms |
| `stream.first_ms` / `chunk_ms` / `chunks` | 40 / 20 / 10 | 0..60000 / 0..60000 / 1..10000 |
| `stream.chunks_min` / `chunks_max` | 0 / 0 | 0..10000; оба 0 = `chunks`, иначе оба >0 и min ≤ max; длина ответа выбирается равномерно на запрос |
| `stream.first_jitter_ms` / `chunk_jitter_ms` | 0 / 0 | 0..10000; равномерный ± к TTFT/ITL (jitter на каждый delay, не ниже 0) |
| `stream.first_bimodal_share` / `_fast_ms` / `_slow_ms` | 0 / 0 / 0 | 0..1 / 0..60000 / 0..60000; на запрос выбирается slow с вероятностью share, иначе fast |
| `stream.chunk_bimodal_share` / `_fast_ms` / `_slow_ms` | 0 / 0 / 0 | 0..1 / 0..60000 / 0..60000; скорость декода (ITL) выбирается на запрос |
| `stream.input_tokens` / `output_tokens` | 1000 / 0 | 0..1e9; 0 = из отправленных output-событий |
| `stream.no_usage` | false | не отправлять usage/counters |
| `stream.finish` | stop | stop, length, tool_calls, content_filter |
| `stream.tool_calls` / `reasoning` | false / false | tool-call/reasoning дельты |
| `stream.error_after` / `drop_after` | 0 / 0 | 0..10000 output-событий (0 = нет) |
| `stream.error_style` | openai | openai (`data: {"error":...}`) или anthropic (`event: error`) |
| `stream.stall_after` / `stall_ms` | 0 / 0 | пауза `stall_ms` после N output-событий (0 = нет) |
| `stream.no_output` | false | 200/стрим без сгенерированного вывода (провал `check`) |
| `stream.http_error_ratio` / `http_error_status` | 0 / 503 | доля 0..1 и HTTP-статус 400..599 до начала стрима (429/500/503/529) |
| `stream.http_error_retry_after_s` | 0 | заголовок `Retry-After`, 0..3600 |
| `stream.http_error_after_requests` | 0 | первые N стрим-запросов проходят, затем действует error ratio |
| `stream.http_error_delay_ms` | 0 | 0..60000; задержка перед HTTP-ошибкой провайдера (медленный 429/503) |
| `stream.http_error_after_s` | 0 | 0..3600; ошибки начинаются только после `elapsed_s >= значения` |
| `stream.command_reply_ms` | 0 | 0..60000 |
| `drift_ms_per_sec` | 0 | 0..10000; применяется к HTTP delay/body и stream `first_ms`/`chunk_ms` |
| `changepoint_after_s` / `changepoint_delta_ms` | 0 / 0 | 0..3600 / -60000..60000; ступень для HTTP и stream |
| `spike_period_s` / `spike_ms` / `spike_window_ms` | 0 / 0 / 500 | пик если `((elapsed_s mod period)*1000) < window_ms`; для HTTP и stream |

Per-request randomness — детерминированный `splitmix64(seed ^ classBit ^ requestOrdinal)`, не общий RNG-поток. В stream `chunks_min/max`, `first_bimodal_*` и `chunk_bimodal_*` выбираются один раз на запрос; `first_jitter_ms`/`chunk_jitter_ms` добавляются к каждому TTFT/ITL. `max_tokens` урезает уже выбранную длину и ставит `finish=length`.
Все ожидания (`queue`, `reject_wait`, `delay/jitter`, `body_ms`, `hang_ms`, `first_ms`, `chunk_ms`, `command_reply_ms`) отменяются по `ctx.Done()`; слот освобождается при завершении/ошибке/отмене/обрыве.

Aliases OpenAI `model`: `fast` (10/5 ms), `slow` (80/150 ms), `no-usage`, `length`, `tool` (tool-only, finish `tool_calls`), `reasoning`, `error` (`error_after=1`), `drop` (`drop_after=1`). `max_tokens` меньше `chunks` урезает чанки и ставит `finish=length`.

## Ограничения

- **HTTP/2**: `http.close_connection` и `low_connection_reuse` относятся к HTTP/1.1; за прокси TLS обычно договаривается на HTTP/2 и `Connection: close` игнорируется. Поэтому `low_connection_reuse` не входит в сетевую матрицу (офлайн-фикстура/engine-тест).
- **Состояние в памяти**: профиль, `state_id`, `revision`, счётчики, Dograh/reconnect/commands-сессии и RNG хранятся только в памяти. Рестарт/редеплой сбрасывает их (профиль — к defaults, новый `state_id`, `revision` снова стартует с 1); тест/клиент сверяет `x-stub-revision`/`x-stub-state-id` до и после.
- Стенд не реализует WebSocket/комнаты, голос, реальные LLM/STT/TTS, токенизацию, медиа-метрики и не эмулирует правила, требующие генератора/нескольких регионов.
- `stream.drop_after` — общий профиль обрыва потока после N output-событий (и для `overload=drop`); алиас `drop` задаёт его равным 1 только для запроса. `http.capacity.drop_after` действует только при `overload=drop` для HTTP-чанков тела.

## Проверка

`go test ./...` покрывает профиль, доступ, очередь, отказы, потоки и переподключение. Живой стенд по адресу проверяет
`STAND_URL=… STAND_TOKEN=… HOST_PROOF=… go test -run TestLiveSmoke -count=1 -v .`

## Сценарии сбоев ИИ-провайдера

Стенд умеет воспроизводить не только нормальный поток токенов, но и типичные отказы провайдера/шлюза; анализаторы движка и отчёта при этом проверяются на реальных протокольных данных:

| Сценарий | Как включить в профиле `stream` | Что видит движок/отчёт |
|---|---|---|
| Rate limit / перегрузка до стрима (429/503/529) | `http_error_ratio`, `http_error_status`, `http_error_retry_after_s` | `failed_rate`/`statuses`, `Failed requests by step`, `errors`/`failures` с кодом; SLO/gate по errors |
| Провайдер «лёг» после N запросов | `http_error_after_requests` + `http_error_ratio: 1` | ошибки начинаются с середины прогона; сравнение/тренд по ступеням |
| Ошибка внутри SSE (OpenAI chunk или Anthropic `event: error`) | `error_after` + `error_style: openai\|anthropic` | `stream_error` в `failures[].reasons`, `no_tpot`, ошибки в Streaming/отчёте |
| Обрыв/закрытие потока провайдером | `drop_after` (или модель `drop`) | `closed_early`/`stream_error`, обрыв до `[DONE]`, `no_tpot` |
| Зависание посреди генерации (stall/idle timeout) | `stall_after`, `stall_ms` | рост ITL/длительности, `timeout`/`closed_early` при превышении таймаута шага, провал SLO `tpot_p95`/`first_text` |
| Пустой ответ 200 без токенов | `no_output` (или модель `empty`) | `check` failure/`stream_error` в отчёте, срабатывание successCriteria/assert |
| Обрезка ответа по лимиту/контент-фильтру | `finish: length\|content_filter`, `max_tokens`, `chunks` | `finish length`/`content_filter`, `no_tpot` для оборванных потоков, `finish_reason` в Swift/assert |
| Провайдер не отдаёт usage | `no_usage` (или модель `no-usage`) | `no_tpot`/`no_cost`, отсутствие `usage`, `tpot_p95` считает их нарушениями |
| Медленный 429/503, быстрый отказ или отказ после времени | `http_error_delay_ms`, `http_error_after_s`, `http_error_after_requests`, `http_error_status`, `http_error_retry_after_s` | задержка ошибки, `failed_rate`/`statuses`, `Retry-After`, отличие быстрого отказа от таймаута |
| Хвосты и разброс TTFT/ITL | `first_bimodal_*`, `chunk_bimodal_*`, `first_jitter_ms`, `chunk_jitter_ms` | p95/p99 TTFT/ITL/TPOT, `tail_shape`, `streamSlowdown` |
| Разная длина ответов и деградация во времени | `chunks_min/max`, `drift_ms_per_sec`, `changepoint_*`, `spike_*` | throughput/TPOT по запросам, `stream_first_event_queue`, `stream_token_plateau`, `stream_slowdown` |
| Медленный первый токен / медленная генерация под нагрузкой | ступени `--stages`/`--search` + `first_ms`/`chunk_ms`, `stream.capacity` overload/degrade | находки `stream_first_event_queue`, `stream_token_plateau`, `stream_slowdown`, `stream_generator_short_stage` |
| Прокси буферизует поток | `first_ms` большой, `chunk_ms: 0` + `chunks` | `stream_proxy_buffering` (first_event ≥ 90% длительности) |
| Провайдер вернул другой finish/tool-форму | `tool_calls`, `reasoning`, `finish`, `output_tokens` | `first_tool`, `first_text`, tool-call assert/outputs, `finish` distribution в отчёте |

Что стенд **не** эмулирует: реальную токенизацию/качество текста, разные схемы Anthropic/Gemini/OpenAI Responses/Vercel AI как отдельные эндпоинты (форматы проверяются на уровне парсера движка), платные ответы провайдера, NACK/ретраи на уровне HTTP/2 и реальные модели.
