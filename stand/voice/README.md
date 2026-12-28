# Voice target (Pipecat SmallWebRTC, Dograh)

Answers a voice call without a real speech model: it waits for the caller to stop talking, then plays recorded speech.

- `POST /api/v1/public/embed/init`: a session token.
- `GET /api/v1/ws/public/signaling/{token}`: a WebSocket with `offer`, `answer` and `ice-candidate`; Opus at 48 kHz.
- `GET /api/v1/public/embed/turn-credentials/{token}`: `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`, or `503` without them.
- `GET/PUT /__control`, `POST /__reset`, `GET /__status`, `GET /healthz`. The first two need `CONTROL_TOKEN` as a bearer.

The profile, with its defaults:

```json
{"response_delay_ms": 80, "speech_ms": 600, "no_audio": false, "close_after_ms": 0}
```

```sh
cd stand/voice && go test ./... && LISTEN_ADDR=127.0.0.1:8080 CONTROL_TOKEN=dev go run .
```

`clips/speech.ogg` is a phrase from the LibriVox recording of "The Adventures of Tom Sawyer" read by John Greenman, public domain.
