// Схемы форматов и описание API как файлы сайта: `bun run site:schemas`. Обещание — landing/site/docs/stability.md:
// по одному адресу содержимое только дополняется, поэтому запись с пропавшим полем отказывает: новому формату — новый
// номер в адресе.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Predicate } from "effect"
import { HttpApi, OpenApi } from "effect/http-api"
import { type JsonSchema, plainNumbers, shared } from "../cli/contracts/json-schema.js"
import { formatSchema } from "../cli/format-schemas.js"
import { Account, Feedbacks, Keys, Runs, Schedules, Service } from "../shared/api.js"

const SITE = join(import.meta.dir, "../landing/site")
const PRETTY = 1

/** Группы для клиентов. Generator — для наших машин, Admin — для оператора: в описание они не входят. */
class PublicApi extends HttpApi.make("capacitylab")
  .add(Runs, Schedules, Account, Keys, Feedbacks, Service)
  .annotate(OpenApi.Title, "CapacityLab API")
  .annotate(OpenApi.Version, "1")
  .annotate(OpenApi.Description, "What is stable: https://capacitylab.dev/docs/stability.md")
  .annotate(OpenApi.Servers, [{ url: "https://api.capacitylab.dev" }]) {}

/** Что делает запрос: без строки здесь `bun run site:schemas` отказывает. */
const SUMMARIES: Readonly<Record<string, string>> = {
  "runs.create": "Start a run, or book one with `start_at`",
  "runs.list": "List runs, newest first",
  "runs.trends": "One number of the last runs in time",
  "runs.get": "State and result of a run",
  "runs.update": "Change the name, the note or the tags of a run",
  "runs.remove": "Delete a run and its results",
  "runs.openLocal": "Get a one-time token to upload the summary of your own machine (PUT /local-runs/{id})",
  "runs.mark": "Add a mark to a moment of a run",
  "runs.unmark": "Remove a mark",
  "runs.verdict": "Verdict of a run, capacitylab.verdict/1",
  "runs.journal": "What happened to a run, capacitylab.run-events/1",
  "runs.log": "The events and the engines' log lines as text",
  "runs.debug": "Exchanges of a debug run",
  "runs.capture": "A file the run wrote from the answers",
  "runs.preview": "Make a page that shows a plan before the run",
  "runs.control": "Change the load of a run in progress",
  "runs.start": "Start the load of an armed run",
  "runs.stop": "Stop a run",
  "runs.compare": "Compare two runs",
  "runs.baseline": "Make a run the baseline of its target",
  "runs.share": "Make a public link to a run",
  "runs.unshare": "Take the public link back",
  "schedules.get": "State of a booked run",
  "schedules.cancel": "Cancel a booked run",
  "account.me": "Account, limits and recent runs",
  "account.setWindows": "Set the hours in which a host may be tested",
  "account.clearWindows": "Remove the hours of a host",
  "account.getWebhook": "Webhook and its last deliveries",
  "account.setWebhook": "Set the webhook; the answer holds a new signing secret",
  "account.removeWebhook": "Remove the webhook",
  "account.testWebhook": "Send a test event to the webhook",
  "account.notifications": "Every address told about runs",
  "account.addNotification": "Tell a webhook or a chat about runs",
  "account.removeNotification": "Remove a notification",
  "account.testNotification": "Send a test notice to it",
  "suites.create": "Start several runs under one price",
  "suites.get": "State and result of a suite",
  "suites.stop": "End the active run of a suite and cancel the rest",
  "keys.create": "Issue an access key",
  "keys.list": "List access keys",
  "keys.revoke": "Revoke an access key",
  "keys.rotate": "Replace an access key",
  "feedback.send": "Write to support",
  "feedback.list": "List your messages to support",
  "feedback.get": "A message to support with the reply",
  "service.cli": "Newest CLI version and the regions",
  "service.requestAccess": "Ask for an account",
  "service.cliLogin": "Start logging in from a CLI",
  "service.cliLoginToken": "Finish logging in from a CLI",
}

const isObject = (value: unknown): value is JsonSchema => Predicate.isObject(value) && !Array.isArray(value)

export function openApiDocument(): JsonSchema {
  const found: Record<string, JsonSchema> = {}
  // Схемы вынимаются из документа, повторы выносятся в components, и каждая возвращается на место.
  const take = (value: unknown, name: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => take(item, name))
    if (!isObject(value)) return value
    const operation = value["operationId"]
    const own = typeof operation === "string" ? operation.replaceAll(".", "_") : name
    if (typeof operation === "string" && SUMMARIES[operation] === undefined)
      throw new Error(`Запрос ${operation} не описан в SUMMARIES`)
    return Object.fromEntries(
      Object.entries(typeof operation === "string" ? { summary: SUMMARIES[operation], ...value } : value).map(
        ([key, item]) => {
          if (key !== "schema" || !isObject(item)) return [key, take(item, own)]
          const id = `${own}_${Object.keys(found).length}`
          found[id] = item
          return [key, { taken: id }]
        },
      ),
    )
  }
  const { components, ...rest } = OpenApi.fromApi(PublicApi) as unknown as JsonSchema
  const { schemas, ...others } = components as JsonSchema
  const document = take(rest, "api")
  const together = shared(plainNumbers({ properties: found, $defs: schemas }))
  const { $defs, properties } = JSON.parse(
    JSON.stringify(together).replaceAll("#/$defs/", "#/components/schemas/"),
  ) as { $defs: JsonSchema; properties: JsonSchema }
  const put = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(put)
    if (!isObject(value)) return value
    if (typeof value["taken"] === "string") return properties[value["taken"]]
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, put(item)]))
  }
  return { ...(put(document) as JsonSchema), components: { ...others, schemas: $defs } }
}

export const renderSchemas = (): ReadonlyMap<string, JsonSchema> =>
  new Map([
    ["schemas/load-folder/1/arazzo.json", formatSchema("arazzo")],
    ["schemas/load-folder/1/readme.json", formatSchema("manifest")],
    ["schemas/load-plan/1.json", formatSchema("plan")],
    ["schemas/summary/2.json", formatSchema("summary")],
    ["schemas/run-events/1.json", formatSchema("events")],
    ["schemas/cli/1.json", formatSchema("cli")],
    ["api/openapi.json", openApiDocument()],
  ])

/** Все поля, адреса и методы документа: `summary.latency_ms.p95`, `/runs/{id}.get.200.status`. */
export function fieldsOf(document: JsonSchema): ReadonlySet<string> {
  const fields = new Set<string>()
  const seen = new Set<string>()
  const walk = (value: unknown, path: string, through: readonly string[]): void => {
    if (Array.isArray(value)) return value.forEach((item) => walk(item, path, through))
    if (!isObject(value)) return
    const ref = value["$ref"]
    if (typeof ref === "string") {
      if (through.includes(ref) || seen.has(`${path} ${ref}`)) return
      seen.add(`${path} ${ref}`)
      const target = ref
        .slice(2)
        .split("/")
        .reduce<unknown>((at, key) => (isObject(at) ? at[key] : undefined), document)
      walk(target, path, [...through, ref])
    }
    if (typeof value["in"] === "string") fields.add(`${path}?${value["name"]}`)
    for (const [key, item] of Object.entries(value)) {
      if (key === "$defs" || key === "components") continue
      if (["properties", "paths", "responses"].includes(key) || (key.startsWith("/") && isObject(item)))
        for (const [name, field] of Object.entries(key.startsWith("/") ? { [key]: item } : (item as JsonSchema))) {
          fields.add(`${path}.${name}`)
          walk(field, `${path}.${name}`, through)
        }
      else if (["get", "post", "put", "patch", "delete"].includes(key)) {
        fields.add(`${path}.${key}`)
        walk(item, `${path}.${key}`, through)
      } else walk(item, path, through)
    }
  }
  walk(document, "", [])
  return fields
}

/** Поля, которых в новом документе нет: такая правка ломает обещание. */
export function removedFields(before: JsonSchema, after: JsonSchema): readonly string[] {
  const kept = fieldsOf(after)
  return [...fieldsOf(before)].filter((field) => !kept.has(field))
}

if (import.meta.main) {
  for (const [path, document] of renderSchemas()) {
    const file = join(SITE, path)
    const removed = existsSync(file) ? removedFields(JSON.parse(readFileSync(file, "utf8")), document) : []
    if (removed.length > 0) {
      console.error(`${path}: пропали поля ${removed.slice(0, 20).join(", ")}. Удаление — это новый номер в адресе.`)
      process.exit(1)
    }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(document, null, PRETTY)}\n`)
  }
  console.log("Схемы и описание API → landing/site/schemas, landing/site/api")
}
