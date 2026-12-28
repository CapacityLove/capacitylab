// The webhook command: a signed POST to the user's address when a cloud run closes (openspec run-outcome).
import { Effect } from "effect"
import { Argument, Command } from "effect/cli"
import type { WebhookDelivery } from "../../shared/api.js"
import { CloudRunnerError } from "../errors.js"
import { addData } from "../output.js"
import { cloudWebhook, removeCloudWebhook, setCloudWebhook, testCloudWebhook } from "../cloud-runner.js"
import { connect, connectionFlags } from "./flags.js"

export const deliveryText = (row: WebhookDelivery) => {
  const answer = row.last_status === null ? (row.last_error ?? "not sent yet") : `HTTP ${row.last_status}`
  const next = row.next_attempt_at === null ? "" : `, next try ${row.next_attempt_at}`
  const tries = `${row.attempts} ${row.attempts === 1 ? "attempt" : "attempts"}`
  return `${row.last_attempt_at ?? row.created_at}  ${row.id}  ${row.run_id}  ${row.status}  ${answer}  (${tries}${next})`
}

const set = Command.make(
  "set",
  {
    url: Argument.String("url").pipe(Argument.withDescription("Where to POST the outcome of a run, https only")),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ url, connection }) {
    const saved = yield* setCloudWebhook({ ...(yield* connect(connection)), url })
    const { secret, ...webhook } = saved
    addData({ webhook })
    console.log(`Outcomes of cloud runs go to ${saved.url}`)
    console.log(`Signing secret (shown once): ${secret}`)
    console.log("Check it with: capacitylab-load webhook test")
  }),
).pipe(Command.withDescription("Set the address of the account; prints a new signing secret once"))

const test = Command.make(
  "test",
  { connection: connectionFlags },
  Effect.fnUntraced(function* ({ connection }) {
    const row = yield* testCloudWebhook(yield* connect(connection))
    addData({ delivery: row })
    console.log(deliveryText(row))
    if (row.status !== "delivered")
      return yield* new CloudRunnerError({ message: "The address did not take the test notice." })
  }),
).pipe(Command.withDescription("Send one signed test notice now, without retries"))

const deliveries = Command.make(
  "deliveries",
  { connection: connectionFlags },
  Effect.fnUntraced(function* ({ connection }) {
    const state = yield* cloudWebhook(yield* connect(connection))
    addData(state)
    console.log(
      state.webhook === null
        ? "No webhook is set: capacitylab-load webhook set <https URL>"
        : `${state.webhook.url}${state.webhook.disabled_at === null ? "" : ` (off since ${state.webhook.disabled_at}: it answered 410; set it again to turn it on)`}`,
    )
    for (const row of state.deliveries) console.log(`  ${deliveryText(row)}`)
  }),
).pipe(Command.withDescription("Show the address and its last 50 deliveries"))

const remove = Command.make(
  "remove",
  { connection: connectionFlags },
  Effect.fnUntraced(function* ({ connection }) {
    const { removed } = yield* removeCloudWebhook(yield* connect(connection))
    addData({ removed })
    console.log(removed ? "Webhook removed" : "No webhook was set")
  }),
).pipe(Command.withDescription("Remove the address; notices not delivered yet are dropped"))

export const webhook = Command.make("webhook").pipe(
  Command.withSubcommands([set, test, deliveries, remove]),
  Command.withDescription("Get a signed POST with the outcome when a cloud run closes"),
)
