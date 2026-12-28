// How long a TCP connection from this machine to the target takes, for `regions --target`.
import { connect } from "node:net"
import { Effect } from "effect"

const PROBES = 3
const PROBE_MS = 3000

const connectMs = (host: string, port: number) =>
  Effect.callback<number | undefined>((resume) => {
    const started = performance.now()
    const socket = connect({ host, port, timeout: PROBE_MS })
    const end = (ms: number | undefined) => {
      socket.destroy()
      resume(Effect.succeed(ms))
    }
    socket.once("connect", () => end(performance.now() - started))
    socket.once("error", () => end(undefined))
    socket.once("timeout", () => end(undefined))
    return Effect.sync(() => socket.destroy())
  })

/** The median of three connections; undefined when the target takes none of them. */
export const rttFromHere = Effect.fnUntraced(function* (target: URL) {
  const port = target.port === "" ? (target.protocol === "http:" ? 80 : 443) : Number(target.port)
  const host = target.hostname.replace(/^\[|\]$/gu, "")
  const found: number[] = []
  for (let probe = 0; probe < PROBES; probe++) {
    const ms = yield* connectMs(host, port)
    if (ms === undefined) return undefined
    found.push(ms)
  }
  return Math.round(found.toSorted((a, b) => a - b)[1]! * 10) / 10
})
