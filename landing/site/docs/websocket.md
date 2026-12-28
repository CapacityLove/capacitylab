# Load-testing WebSocket services

For a service your user owns that keeps WebSocket connections: a chat, live updates and
notifications, a realtime or voice API, a game or collaborative editor, a GraphQL subscription
server. Its limit is rarely requests per second. It is **how many connections it keeps open at
once**, **how fast it answers a message when many are open**, and **when it starts dropping them**.

## What is measured

A step with `x-capacitylab-websocket` ([load-format.md §3.13](/docs/load-format.md#313-websocket-steps))
is one session: handshake, messages in order, replies, holds, close.

| Measure | Meaning |
|---|---|
| Handshake | from opening the connection to the upgrade (`101`): TLS, routing, authentication on upgrade |
| Reply | from a message sent to the message that answers it |
| Messages | messages received, also during a `hold` (pushes, broadcasts) |
| Dropped | sessions the server closed before the scenario did |
| Open at once | sessions per second × the mean session length, per stage |

The report's **WebSocket** section and `websocket` in the summary
([results.md](/docs/results.md#summary-fields)) have the numbers for the run and per stage.

## Writing the scenario

- One session per workflow iteration, like a user who opens the app, does a few things and stays.
  Copy what the client really sends: the join or subscribe message, a few actions, then a `hold`
  as long as a typical visit keeps the connection (or as long as you can afford: see below).
- Declare a `reply` for each message whose answer a user waits for; a message without one is
  only sent. Match the reply by a JSON field (`pointer` + `equals`) when the server sends other
  messages in between.
- Vary rooms, channels or users with inputs
  ([load-format.md §4.1](/docs/load-format.md#41-input-generators)): one hot room measures fan-out
  to everyone in it, many rooms measure the server.
- Authentication goes into the handshake as a header or query parameter, with the value from a
  secret or an earlier login step.

## Rates and connections

The rate is sessions started per second; connections open at once ≈ rate × session length. At
2 sessions/s and a 60 s session the server holds about 120 connections. How many sessions one
run may keep open, and how the in-flight limit counts them:
[load-format.md §7](/docs/load-format.md#7-load-schedule). A longer `hold` reaches more
connections at a lower rate.

## Stopping and the limit

```yaml
  runs:
    search:
      start: 2
      stages: "2:60s,4:60s,8:60s,16:60s"
      stop:
        when:
          - reply: {p95: 500ms}
            errors: 5%
```

On the command line: `--stop-when "reply_p95>500ms,errors>5%"`. Failed replies and dropped
sessions count as errors.

## What the report concludes

| Finding | What it means | What to do |
|---|---|---|
| Message handling started to queue at stage N | replies wait: the event loop, a database or broker call in the handler, or fan-out to many connections. The stage before it gives the connections it serves with fast replies | size instances by that number; profile the message handler |
| Accepting connections slowed | the handshake is the limit: TLS termination, authentication on upgrade, the proxy's accept queue | check the proxy and the auth call on upgrade |
| The server started closing sessions early | a connection limit: open files (`nofile`) of the server or proxy, a proxy's max connections, a per-instance socket limit, memory per connection | raise the limit where it is, or add instances |
| Sessions dropped already at the first stage | not load: a proxy or load balancer idle timeout shorter than the `hold` (nginx `proxy_read_timeout` is 60 s), or the server closes after it answered | shorten the hold to confirm, then fix the timeout or send pings |
| Nothing queued or dropped | the server has room above this load | step higher or hold longer |

## Recipes

Each framework has its own protocol on top of WebSocket: a handshake, a frame format and a
keepalive. A session that misses the keepalive is closed by the server, and the run reports it as
`closed_early`. Each recipe below is the `x-capacitylab-websocket` part of the step and was run
against the framework's own server (current versions, default settings, December 2026).
Ping frames of the WebSocket protocol (graphql-ws, the `ws` library, Spring, Go servers) are
answered by the generator itself: those servers need no recipe beyond their own messages.

**Socket.IO 3 and 4** — a step of its own ([load-format.md §4.3](/docs/load-format.md#43-settings-by-level)): the packets,
the pings and the numbers of acknowledgements are written for you.

```yaml
      - stepId: chat
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1socket.io~1/get"
        x-capacitylab-load:
          socketio:
            namespace: /chat
            auth: {token: $steps.login.outputs.token}
            messages:
              - emit: [join, {room: $inputs.room}]
                ack: {args: {pointer: /0/ok, equals: true}, timeout: 5s}
                name: join
              - expect: {event: message, args: {pointer: /0/text, contains: hello}}
              - hold: 60s
```

**GraphQL subscriptions** — a step of its own ([load-format.md §4.3](/docs/load-format.md#43-settings-by-level)):
the messages, ids and the `ping` of `graphql-transport-ws` are written for you.

```yaml
      - stepId: watch
        operationPath: "{$sourceDescriptions.target.url}#/paths/~1graphql/get"
        x-capacitylab-load:
          graphql:
            subscriptions:
              - document: "subscription Messages($room: Int!) { messages(room: $room) { text } }"
                variables: {room: $inputs.room}
                events: 3
                timeout: 60s
```

**Rails ActionCable** — `operationPath` `/cable`; the `Origin` header must be exactly one of the
app's `allowed_request_origins` (without it the server answers 404 before the upgrade). The server
speaks first and pings every 3 s; the client sends nothing to stay connected. `identifier` is a
JSON string inside the JSON.

```yaml
        parameters:
          - {name: Origin, in: header, value: "https://app.example.com"}
        x-capacitylab-websocket:
          subprotocol: actioncable-v1-json
          messages:
            - expect: {pointer: /type, equals: welcome}
            - send: {command: subscribe, identifier: "{\"channel\":\"ChatChannel\",\"room\":\"{$inputs.room}\"}"}
              reply: {pointer: /type, equals: confirm_subscription}
            - send: {command: message, identifier: "{\"channel\":\"ChatChannel\",\"room\":\"{$inputs.room}\"}", data: "{\"action\":\"speak\",\"text\":\"hi\"}"}
              reply: {pointer: /message/text, equals: hi}
            - hold: 60s
```

**ASP.NET Core SignalR** — the hub's path (such as `/chat`), no `/negotiate` needed and no
subprotocol. Every message ends with `\u001e`; the server batches several in one frame. Once the
client has sent a ping, it must send one at least every 30 s.

```yaml
        x-capacitylab-websocket:
          heartbeat: {every: 15s, send: "{\"type\":6}\u001e"}
          messages:
            - send: "{\"protocol\":\"json\",\"version\":1}\u001e"
              reply: {exactly: "{}"}
            - send: "{\"type\":1,\"target\":\"JoinRoom\",\"arguments\":[{$inputs.room}]}\u001e"
              reply: {pointer: /target, equals: Joined}
            - hold: 60s
```

**Phoenix Channels** — `operationPath` `/socket/websocket` with query `vsn=2.0.0`. Messages are
`[join_ref, ref, topic, event, payload]`, one per frame; the server closes a socket that sent
nothing for 60 s.

```yaml
        x-capacitylab-websocket:
          heartbeat: {every: 30s, send: [null, "hb", "phoenix", "heartbeat", {}]}
          messages:
            - send: ["1", "1", "room:{$inputs.room}", "phx_join", {}]
              reply: {pointer: /4/status, equals: ok}
            - send: ["1", "2", "room:{$inputs.room}", "new_msg", {body: "hi"}]
              reply: {pointer: /3, equals: new_msg}
            - hold: 90s
```

**Centrifugo** — `operationPath` `/connection/websocket`. Commands carry an `id` that the reply
repeats; several replies may share a frame, one JSON per line. The server sends `{}` every 25 s
and closes (3012) without a `{}` back within 8 s.

```yaml
        x-capacitylab-websocket:
          answer:
            - {when: {exactly: "{}"}, send: "{}"}
          messages:
            - send: {id: 1, connect: {}}          # add token: <JWT> when the server requires one
              reply: {pointer: /id, equals: 1}
            - send: {id: 2, subscribe: {channel: "chat:{$inputs.room}"}}
              reply: {pointer: /id, equals: 2}
            - hold: 60s
```

**Pusher protocol (Laravel Reverb, Soketi, Pusher)** — `operationPath` `/app/<app-key>` with
query `protocol=7`. The server speaks first; the client keeps the connection with `pusher:ping`
(the server closes after about 120 s without a client message).

```yaml
        x-capacitylab-websocket:
          heartbeat: {every: 25s, send: {event: "pusher:ping", data: {}}}
          messages:
            - expect: {pointer: /event, equals: "pusher:connection_established"}
            - send: {event: "pusher:subscribe", data: {channel: "chat-{$inputs.room}"}}
              reply: {pointer: /event, equals: "pusher_internal:subscription_succeeded"}
            - hold: 150s
```

Private and presence channels need an auth signature from the app's own endpoint for each
connection's `socket_id`, which the scenario cannot read yet: use public channels.

**A protobuf game of ten players.** Each iteration is a table: seat 0 creates the lobby over
REST, the others join it, everyone opens the game socket, waits for the table to fill, seat 0
starts, and each player answers its turn until the game ends. The full scenario (with the
`.proto` in `data`, `rooms` and every field):
[load-format.md §3.13](/docs/load-format.md#313-websocket-steps).

```yaml
      - stepId: create
        x-capacitylab-room: {seats: [0]}
        # POST /api/lobbies, outputs: {lobby: "$response.body#/id"}
      - stepId: join
        x-capacitylab-room: {seats: ["1-9"]}
        # POST /api/lobbies/{id}/join with id: $room.steps.create.outputs.lobby
      - stepId: play
        x-capacitylab-websocket:
          codec: {protobuf: {schema: game, send: game.v1.ClientMessage, receive: game.v1.ServerMessage}}
          tally: {errors: {pointer: /error, present: true}}
          answer:
            - when: [{pointer: /phase_change/current_speaker_seat, equals: "$session.my_seat"}]
              after: 2s-6s
              send: {nominate: {target_seat: {random: {min: 1, max: 10}}}}
              reply: {pointer: /request_ack, present: true}
              name: nominate
          messages:
            - barrier: seated
            - send: {start_game: {}}
              seats: [0]
            - expect: {pointer: /game_end, present: true}
              timeout: 20m
# x-capacitylab-load.rooms: {game: {size: 10}}
```

Read the result by rooms: a room is one transaction, a failed one cancels its other members
(`cancelled`, not counted as failures). `tally.errors` counts the moves the server refused,
`reply_ms` includes the answers' replies (the time to acknowledge a move), and
`answer_unanswered` the moves left without one (no reply in time). Give each kind of move a `name` (`join`, `start`,
`skip_speech`, `night_move`) to see it apart: the report lists it under the step, "play ›
night_move", with its own reply p95 and moves left without a reply. The rate is games started per second: at 0.1
games/s and a 10-minute game the server holds 60 tables, 600 sockets.

How many games the server holds at once: `--search 2..16 --slo "reply_p95<800ms,errors<5%"` keeps
2, 4, 8… games playing and judges each stage by the replies to moves once its games are seated
([find-capacity.md](/docs/find-capacity.md#a-search-of-rooms-games-in-play-at-once)).

## Limits of the measurement

- Binary frames only with a protobuf codec; compression is not sent.
- Messages are measured, not read: no outputs, body criteria or response checks on that step, and
  values of messages reach only the same session (`capture`, `$session`), not a later step.
