import { Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { startEcho } from "../echo.js"
import { UsageError } from "../errors.js"
import { addData } from "../output.js"
import { toggle } from "../run-options.js"

const LOCAL = "127.0.0.1"

export const echo = Command.make(
  "echo",
  {
    port: Flag.Int("port").pipe(
      Flag.withMetavar("<port>"),
      Flag.withDescription("The port to listen on; 0 takes a free one"),
      Flag.withDefault(8080),
    ),
    public: toggle(
      "public",
      "Listen on every address of this computer, not only on 127.0.0.1: anyone who reaches it can use it",
    ),
  },
  Effect.fnUntraced(function* ({ port, public: everywhere }) {
    if (port < 0 || port > 65_535) return yield* new UsageError({ message: "--port is 0 to 65535" })
    const hostname = everywhere ? "0.0.0.0" : LOCAL
    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () => startEcho({ port, hostname }),
        catch: () =>
          new UsageError({ message: `Could not listen on ${hostname}:${port}: the port is taken or not allowed` }),
      }),
      (running) => Effect.promise(() => running.stop(true)),
    )
    if (everywhere)
      console.error(
        "warning: --public: everyone who can reach this computer can send requests here and read what they sent",
      )
    const url = `http://${LOCAL}:${server.port}`
    addData({ url })
    console.log(`Echo target on ${url} (Ctrl+C stops it)`)
    console.log(`  curl '${url}/any?delay=100ms~20ms&status=503&errors=5%25&size=10kb'`)
    console.log("  It shows what a scenario sends. It is slower than the generator: do not measure with it.")
    return yield* Effect.never
  }, Effect.scoped),
).pipe(
  Command.withDescription(
    "Run a target on this computer that answers with what it was sent; delay, status, errors, size, redirect, sse, header.<name>, cookie.<name> in the query or in x-echo; /ws echoes a WebSocket",
  ),
)
