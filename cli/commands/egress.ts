// The egress command: the fixed addresses a key's load comes from, to let through a firewall or a rate limit beforehand.
import { Effect } from "effect"
import { Command } from "effect/cli"
import { cloudMe } from "../cloud-runner.js"
import { addData } from "../output.js"
import { connect, connectionFlags } from "./flags.js"

export const egress = Command.make(
  "egress",
  { connection: connectionFlags },
  Effect.fnUntraced(function* ({ connection }) {
    const me = yield* cloudMe(yield* connect(connection))
    const rows = me.static_egress_addresses ?? []
    addData({ static_egress: me.static_egress, addresses: rows })
    if (!me.static_egress)
      return console.log(
        "This key has no fixed addresses: its load comes from new ones in every run. Let the header x-capacitylab-load-run-id through instead, or ask for static_egress.",
      )
    if (rows.length === 0)
      return console.log(
        `The addresses are not written down for ${(me.static_egress_regions ?? []).join(", ") || "any region"}: ask support@capacitylab.dev.`,
      )
    for (const { region, ipv4, ipv6, max_connections } of rows) {
      console.log(`${region}: up to ${max_connections} connections and sessions to one target address`)
      for (const ip of [...ipv4, ...ipv6]) console.log(`  ${ip}`)
    }
    console.log("Let all of a region's addresses through, IPv4 and IPv6. They do not change without 14 days' notice.")
  }),
).pipe(Command.withDescription("Print the fixed addresses the load of this key comes from (keys with static_egress)"))
