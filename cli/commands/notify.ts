// The notify command: notices about cloud runs to a webhook or a chat, chosen by outcome, tag and host.
import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { Notification } from "../../shared/api.js"
import { NOTIFICATION_EVENTS, type NotificationInput } from "../../shared/requests.js"
import { CloudRunnerError, UsageError } from "../errors.js"
import { addData } from "../output.js"
import {
  addCloudNotification,
  cloudNotifications,
  removeCloudNotification,
  testCloudNotification,
} from "../cloud-runner.js"
import { repeated, text, usage } from "../run-options.js"
import { parseTags } from "../tags.js"
import { connect, connectionFlags } from "./flags.js"
import { deliveryText } from "./webhook.js"

const notificationText = (row: Notification) =>
  [
    row.id,
    row.kind,
    `${row.host}…${row.ends_with}`,
    row.events.join(","),
    ...(row.tags.length === 0 ? [] : [`tags ${row.tags.join("+")}`]),
    ...(row.hosts.length === 0 ? [] : [`hosts ${row.hosts.join(",")}`]),
    ...(row.disabled_at === null ? [] : [`off since ${row.disabled_at}: its address stopped taking notices`]),
  ].join("  ")

const isEvent = (name: string): name is (typeof NOTIFICATION_EVENTS)[number] =>
  NOTIFICATION_EVENTS.some((known) => known === name)

const add = Command.make(
  "add",
  {
    kind: Argument.Literals("kind", ["webhook", "slack", "teams", "discord"]).pipe(
      Argument.withDescription("webhook sends signed JSON; the others are the incoming webhooks of the chat"),
    ),
    urlEnv: Flag.String("url-env").pipe(
      Flag.withMetavar("<NAME>"),
      Flag.withDescription("The environment variable with the address: it is a secret, so it is not an argument"),
    ),
    on: text(
      "on",
      "<events>",
      `Comma-separated: ${NOTIFICATION_EVENTS.join(", ")} (default fail,not_delivered,aborted)`,
    ),
    tag: repeated("tag", "<t>", "Only runs carrying every given tag; repeatable"),
    host: repeated("host", "<host>", "Only runs against one of these hosts; repeatable"),
    template: text(
      "template",
      "<text>",
      "(webhook) The body instead of capacitylab.webhook/1, with {run_id} {run_url} {name} {event} {outcome} {limit} {p95_ms} {failed_rate}",
    ),
    connection: connectionFlags,
  },
  Effect.fnUntraced(function* ({ kind, urlEnv, on, tag, host, template, connection }) {
    const url = process.env[urlEnv]
    if (url === undefined || url === "") return yield* new UsageError({ message: `$${urlEnv} is not set.` })
    const names = on?.split(",").map((name) => name.trim())
    const unknown = names?.find((name) => !isEvent(name))
    if (unknown !== undefined)
      return yield* new UsageError({
        message: `--on takes ${NOTIFICATION_EVENTS.join(", ")}, not "${unknown}".`,
      })
    const tags = yield* usage(parseTags(tag))
    const input: NotificationInput = {
      ...{ kind, url },
      ...(names === undefined ? {} : { events: names.filter(isEvent) }),
      ...(tags.length === 0 ? {} : { tags }),
      ...(host.length === 0 ? {} : { hosts: host }),
      ...(template === undefined ? {} : { template }),
    }
    const { secret, ...notification } = yield* addCloudNotification({ ...(yield* connect(connection)), input })
    addData({ notification })
    console.log(notificationText(notification))
    if (secret !== undefined) console.log(`Signing secret (shown once): ${secret}`)
    console.log(`Check it with: capacitylab-load notify test ${notification.id}`)
  }),
).pipe(Command.withDescription("Send notices about cloud runs to an address, up to 20 an account"))

const list = Command.make(
  "list",
  { connection: connectionFlags },
  Effect.fnUntraced(function* ({ connection }) {
    const { notifications } = yield* cloudNotifications(yield* connect(connection))
    addData({ notifications })
    if (notifications.length === 0)
      console.log("No notifications: capacitylab-load notify add slack --url-env SLACK_URL")
    for (const row of notifications) console.log(notificationText(row))
  }),
).pipe(Command.withDescription("Show the notifications; an address is shown by its host and last 4 characters"))

const id = Argument.String("id").pipe(Argument.withDescription("The notification id (ntf_...)"))

const test = Command.make(
  "test",
  { id, connection: connectionFlags },
  Effect.fnUntraced(function* (given) {
    const row = yield* testCloudNotification({ ...(yield* connect(given.connection)), id: given.id })
    addData({ delivery: row })
    console.log(deliveryText(row))
    if (row.status !== "delivered")
      return yield* new CloudRunnerError({ message: "The address did not take the test notice." })
  }),
).pipe(Command.withDescription("Send one test notice now, without retries"))

const remove = Command.make(
  "remove",
  { id, connection: connectionFlags },
  Effect.fnUntraced(function* (given) {
    const out = yield* removeCloudNotification({ ...(yield* connect(given.connection)), id: given.id })
    addData(out)
    console.log(out.removed ? "Notification removed" : "No such notification")
  }),
).pipe(Command.withDescription("Remove a notification; notices not delivered yet are dropped"))

export const notify = Command.make("notify").pipe(
  Command.withSubcommands([add, list, test, remove]),
  Command.withDescription("Tell a webhook, Slack, Teams or Discord how cloud runs end"),
)
