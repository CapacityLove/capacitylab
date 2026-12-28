# WebSocket rooms and a LiveKit agent

- `GET /ws`: `ping` gets `pong`; `{"type":"join","room":"…"}` gets `joined` and an event; `{"type":"message","room":"…","text":"…"}`
  gets a reply and goes to the room.
- `GET /api/lobbies/{id}/livekit-token`, `/api/livekit-token?room=`: a LiveKit token. An agent joins the room and answers speech.
- `GET/PUT /__control`, `POST /__reset`, `GET /__status`, `GET /healthz`. The profile has `reply_delay_ms` and `push_interval_ms`.

Rooms work alone; the agent needs `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` of a server, see `stand/livekit`.
`./build.sh` makes the static binary that the Dockerfile copies.

```sh
cd stand/ws && go test ./... && LISTEN_ADDR=127.0.0.1:8080 CONTROL_TOKEN=dev go run .
```

`clips/speech.ogg` is a phrase from the LibriVox recording of "The Adventures of Tom Sawyer" read by John Greenman, public domain.
