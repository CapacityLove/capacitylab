// The shape of `capacitylab.cli/1`: the envelope and the `data` of every command. A command without a row here fails
// cli/test/output-commands.test.ts. New fields are only added.
import { Ping } from "./ping.js"
import { Schema } from "effect"
import {
  AccessKey,
  CompareResponse,
  Feedback,
  HostWindows,
  KeyLimits,
  Me,
  Run,
  RunMarkRow,
  Schedule,
  Webhook,
  Notification,
  Suite,
  TrendsResponse,
  WebhookDelivery,
} from "../shared/api.js"
import { ServerMetrics } from "../shared/analysis/server-metrics.js"
import { VerdictFile } from "../shared/analysis/verdict-file.js"
import { Issue } from "./errors.js"
import { extractedFields } from "./extract.js"
import { EXIT_CODES } from "./exit-codes.js"
import { correlationSchema, importReportSchema, itemSchema } from "./import/report.js"
import { CLI_SCHEMA } from "./output.js"

const { Array: List, Boolean: Bool, Finite: Num, NullOr, String: Str, Struct, optionalKey } = Schema

type Fields = Readonly<Record<string, Schema.Constraint>>

/** What a command that follows or shows a run returns; the charge is known once the run is over. */
const runFields = {
  report_url: optionalKey(NullOr(Str)),
  charged_micros: optionalKey(Num),
  currency: optionalKey(Schema.Literal("USD")),
  schedule: optionalKey(Schedule),
}
const followed = { ...runFields, share_url: optionalKey(Str), verdict: optionalKey(VerdictFile) }
const state = { ...followed, status: optionalKey(Str) }
const Key = Struct({
  id: Str,
  label: Str,
  scopes: List(Str),
  expires_at: NullOr(Str),
  hint: optionalKey(NullOr(Str)),
  main: optionalKey(Bool),
  revoked_at: optionalKey(NullOr(Str)),
  last_used_at: optionalKey(NullOr(Str)),
  created_at: optionalKey(Str),
  limits: optionalKey(NullOr(KeyLimits)),
  stopped_runs: optionalKey(List(Str)),
  stop_failed: optionalKey(List(Str)),
})
const SkillFile = Struct({ path: Str, state: Str, version: optionalKey(Str) })
const OpenItem = Struct({ number: Num, ...itemSchema.fields, disabled: List(Str) })
const Counts = Struct({ passed: Num, failed: Num, skipped: Num, not_run: Num })
/** What the run would take (cli/forecast.ts); `null` — not known before a run. */
const Forecast = Struct({
  peak_iterations_per_s: Num,
  avg_iterations_per_s: NullOr(Num),
  peak_requests_per_s: NullOr(Num),
  max_requests_per_s: Num,
  per_iteration: Schema.Record(Str, NullOr(Num)),
  iterations: NullOr(Num),
  requests: NullOr(Num),
  slots: Num,
  connections: Num,
  bytes_out: NullOr(Num),
  bytes_in: NullOr(Num),
  duration_s: Num,
  drain_s: NullOr(Num),
  machines: NullOr(Num),
  machine_size: NullOr(Str),
  price: NullOr(Num),
  capacity: NullOr(
    Struct({
      limited_by: Schema.Literals(["requests", "connections", "sessions"]),
      per_machine: Num,
      limit: Num,
      measured_at: NullOr(Str),
    }),
  ),
  warnings: List(Str),
})
/** `check --live` (cli/live-check.ts). */
const Probe = Struct({
  workflows: List(
    Struct({
      id: Str,
      role: optionalKey(Str),
      outcome: Str,
      reason: optionalKey(Str),
      steps: List(
        Struct({
          step: Str,
          method: optionalKey(Str),
          path: optionalKey(Str),
          status: optionalKey(Num),
          ms: optionalKey(Num),
          outcome: Str,
          reason: optionalKey(Str),
          outputs: optionalKey(Schema.Record(Str, Schema.Json)),
          checks: List(Struct({ name: Str, outcome: Str, severity: optionalKey(Str) })),
          at: optionalKey(Str),
        }),
      ),
    }),
  ),
  checks: Counts,
})
const Range = Struct({ min: Num, max: Num })
/** What a scenario does, in words (cli/describe.ts). */
const Description = Struct({
  title: Str,
  load_name: Str,
  workflows: List(
    Struct({
      id: Str,
      name: Str,
      role: Str,
      share: optionalKey(Num),
      requests_per_iteration: Range,
      pauses: Num,
      steps: List(
        Struct({
          id: Str,
          depth: Num,
          does: Str,
          sends: List(Str),
          expects: List(Str),
          takes: List(Str),
          notes: List(Str),
        }),
      ),
    }),
  ),
  load: Struct({
    rates: List(Num),
    duration_s: Num,
    peak: Struct({ iterations_per_s: Num, requests_per_s: Range }),
    iterations: optionalKey(Num),
    requests: optionalKey(Range),
    at_most: optionalKey(Bool),
    users: optionalKey(Num),
    search: optionalKey(Struct({ from_per_s: Num, to_per_s: Num })),
  }),
  switched_off: List(Schema.Record(Str, Schema.Json)),
  import_open: optionalKey(Num),
  price_credits: NullOr(Num),
})
const version = { version: Str, commit: NullOr(Str), os: Str, arch: Str }

/** `data` by command name. */
export const COMMAND_DATA = {
  schema: { schema: Schema.Record(Str, Schema.Json) },
  init: {
    files: optionalKey(List(Str)),
    templates: optionalKey(List(Struct({ name: Str, description: Str }))),
  },
  check: {
    probe: optionalKey(Probe),
    issues: optionalKey(List(Issue)),
    application: Str,
    /** Нет, когда таблицы печатают программы, а `--allow-commands` не дан. */
    digest: optionalKey(Str),
    unknown_tables: optionalKey(List(Str)),
    workflows: List(Struct({ id: Str, steps: Num })),
    profiles: List(Str),
    secrets: List(Str),
    tables: optionalKey(
      List(
        Struct({
          name: Str,
          rows: Num,
          columns: List(Schema.Record(Str, Schema.Json)),
          lasts: List(Str),
        }),
      ),
    ),
    preview: optionalKey(
      Struct({
        url: Str,
        expires_at: Str,
        price_credits: optionalKey(Num),
        price_usd: optionalKey(Num),
        plan_digest: optionalKey(Str),
      }),
    ),
    forecast: optionalKey(Forecast),
    /** `check --server-metrics`: ответы запросов за последние 5 минут. */
    server_metrics: optionalKey(ServerMetrics),
  },
  generate: { files: List(Str) },
  compile: { path: Str, digest: Str, size_bytes: Num, forecast: Forecast },
  describe: { description: Description },
  echo: { url: Str },
  import: importReportSchema.fields,
  "profile-from-log": { profile: Schema.Record(Str, Schema.Json) },
  login: { access_key: Key },
  logout: { revoked: NullOr(Str), stopped_runs: List(Str) },
  whoami: {
    account: Struct({ id: Str, label: Str }),
    key_source: Str,
    access_key: optionalKey(Schema.Record(Str, Schema.Json)),
  },
  run: followed,
  "local check": { workflows: List(Struct({ id: Str, steps: Num })) },
  "local run": { verdict: optionalKey(VerdictFile) },
  quick: followed,
  status: { ...state, log: optionalKey(Str), journal: optionalKey(Str) },
  start: { starts_at: Str },
  stop: state,
  control: { applies_at: Str },
  runs: { runs: List(Run), next_cursor: NullOr(Str) },
  "runs delete": { deleted: Str },
  report: followed,
  note: {
    run: optionalKey(Struct({ id: Str, name: NullOr(Str), note: NullOr(Str) })),
    mark: optionalKey(RunMarkRow),
    removed_mark: optionalKey(Str),
  },
  share: {
    share: optionalKey(Struct({ run_id: Str, url: Str, report_url: Str, created_at: Str })),
    revoked: optionalKey(Schema.Literal(true)),
  },
  me: { me: Me },
  window: { windows: optionalKey(List(HostWindows)), host: optionalKey(Str), removed: optionalKey(Bool) },
  baseline: { baseline: Struct({ target: Str, run_id: Str, pinned_at: Str }) },
  compare: CompareResponse.fields,
  "keys create": { access_key: Key },
  "keys list": { access_keys: List(AccessKey) },
  "keys revoke": { access_key: Key },
  "keys rotate": { access_key: Key },
  features: {
    features: List(
      Struct({
        id: Str,
        stage: Str,
        since: Str,
        removedIn: optionalKey(Str),
        replacement: optionalKey(Str),
        summary: Str,
      }),
    ),
  },
  regions: {
    regions: List(
      Struct({
        code: Str,
        city: Str,
        static_egress: Bool,
        available: optionalKey(Bool),
        unavailable_reason: optionalKey(Str),
        rtt_from_here_ms: optionalKey(Num),
      }),
    ),
  },
  suite: { suite: Suite },
  "suite check": { price: Num, runs: List(Struct({ name: Str, price: Num, minutes: Num })) },
  "suite status": { suite: Suite },
  "suite stop": { suite: Suite },
  upload: {
    names: optionalKey(Schema.Record(Str, List(Str))),
    bytes: optionalKey(Num),
    status_url: optionalKey(Str),
    report_url: optionalKey(NullOr(Str)),
  },
  egress: {
    static_egress: Bool,
    addresses: List(Struct({ region: Str, ipv4: List(Str), ipv6: List(Str), max_connections: Num })),
  },
  "notify add": { notification: Notification },
  "notify list": { notifications: List(Notification) },
  "notify test": { delivery: WebhookDelivery },
  "notify remove": { id: Str, removed: Bool },
  trends: TrendsResponse.fields,
  "webhook set": { webhook: Webhook },
  "webhook test": { delivery: WebhookDelivery },
  "webhook deliveries": { webhook: NullOr(Webhook), deliveries: List(WebhookDelivery) },
  "webhook remove": { removed: Bool },
  feedback: { feedback: Feedback },
  "feedback-status": { feedback: Feedback },
  docs: {
    guides: optionalKey(List(Struct({ doc: Str, title: Str }))),
    found: optionalKey(List(Struct({ doc: Str, section: Str, title: Str, url: Str, line: Str }))),
    doc: optionalKey(Str),
    section: optionalKey(Str),
    title: optionalKey(Str),
    url: optionalKey(Str),
    markdown: optionalKey(Str),
  },
  completion: { shell: Str },
  "agent install": { dry_run: Bool, files: List(SkillFile) },
  "agent status": { files: List(SkillFile) },
  "import-status": {
    open: List(OpenItem),
    asked: Num,
    resolved: Num,
    disabled: List(Struct({ workflow: Str, step: optionalKey(Str), reason: Str })),
    omitted: optionalKey(Schema.Record(Str, Num)),
  },
  "mcp serve": { root: Str },
  "mcp describe": { version: Str, tools: List(Str), file: optionalKey(Str) },
  ping: { ping: Ping },
  "grpc describe": {
    services: List(
      Struct({
        name: Str,
        methods: List(Struct({ name: Str, kind: Schema.Literals(["unary", "client", "server", "bidi"]) })),
      }),
    ),
    messages: Num,
  },
  correlate: { correlations: List(correlationSchema), applied: Num },
  extract: { ...extractedFields, notes: optionalKey(List(Str)) },
  captures: { files: List(Str) },
  "samples convert": { file: Str, rows: Num },
  failures: { lines: List(Str), file: optionalKey(Str) },
  version,
  update: { version: Str, previous: Str, updated: Bool },
  help: { exit_codes: Schema.Record(Str, Num) },
} satisfies Readonly<Record<string, Fields>>

const envelope = {
  schema: Schema.Literal(CLI_SCHEMA),
  command: Str,
  reason: Schema.Literals(Object.keys(EXIT_CODES)),
  exit_code: Num,
  run_id: optionalKey(Str),
  error: optionalKey(Struct({ ...Issue.fields, request_id: optionalKey(Str) })),
  /** `place`: the workflow, step or profile the advice of `check` is about. */
  warnings: List(Struct({ ...Issue.fields, place: optionalKey(Str) })),
  warnings_omitted: optionalKey(Num),
}

/** The line of a command; one that failed holds only the part of `data` it got to, and `issues` of a wrong folder. */
export function envelopeSchema(command: string, failed: boolean) {
  const fields: Fields | undefined = Object.hasOwn(COMMAND_DATA, command)
    ? COMMAND_DATA[command as keyof typeof COMMAND_DATA]
    : undefined
  if (fields === undefined) return undefined
  if (!failed) return Struct({ ...envelope, data: Struct(fields) })
  const some = Object.fromEntries(
    Object.entries({ issues: List(Issue), ...fields }).map(([k, v]) => [k, Schema.optional(v)]),
  )
  return Struct({ ...envelope, data: optionalKey(Struct(some)) })
}
