// The regions command: where a cloud run's load can come from, and whether this key may use each region.
import { Effect, Result } from "effect"
import { Command } from "effect/cli"
import { cloudCliInfo, cloudMe } from "../cloud-runner.js"
import { addData } from "../output.js"
import { rttFromHere } from "../regions-info.js"
import { REGIONS_DOC } from "../region.js"
import { text, usage } from "../run-options.js"
import { connect, connectionFlags } from "./flags.js"

const targetOf = (raw: string): Result.Result<URL, string> => {
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  return url !== undefined && /^https?:$/u.test(url.protocol)
    ? Result.succeed(url)
    : Result.fail(`--target ${raw}: a URL such as https://shop.example.com.`)
}

export const regions = Command.make(
  "regions",
  {
    target: text("target", "<url>", "Also measure how long a connection to it takes from this machine"),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ target, connection }) {
    const url = target === undefined ? undefined : yield* usage(targetOf(target))
    const service = yield* connect(connection)
    const known = (yield* cloudCliInfo({ apiUrl: service.apiUrl })).region_list ?? []
    // Without a key the list is the same; what this key may use is not known.
    const mine = service.apiKey === undefined ? [] : ((yield* cloudMe(service)).region_access ?? [])
    const rtt = url === undefined ? undefined : yield* rttFromHere(url)
    const rows = known.map((region) => {
      const access = mine.find(({ code }) => code === region.code)
      return {
        ...region,
        ...(access === undefined ? {} : { available: access.available }),
        ...(access?.unavailable_reason === undefined ? {} : { unavailable_reason: access.unavailable_reason }),
        ...(rtt === undefined ? {} : { rtt_from_here_ms: rtt }),
      }
    })
    addData({ regions: rows })
    for (const row of rows)
      console.log(
        `${row.code}  ${row.city}${row.static_egress ? "  static egress" : ""}${row.available === false ? `  not for this key: ${row.unavailable_reason}` : ""}`,
      )
    if (url !== undefined)
      console.log(
        rtt === undefined
          ? `${url.host} takes no connection from this machine`
          : `From this machine to ${url.host}: ${rtt} ms (a region of the load may be nearer or farther)`,
      )
    console.log(`How to choose: ${REGIONS_DOC}`)
  }),
).pipe(Command.withDescription("List the regions the load can come from; with a key, the ones it may use"))
