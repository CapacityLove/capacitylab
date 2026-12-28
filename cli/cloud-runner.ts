import type { ControlRequest } from "../shared/live-control.js"
import { failedSetup } from "../shared/analysis/setups.js"
import { randomUUID } from "node:crypto"
import { Clock, Duration, Effect, Option, Predicate, Result, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import {
  AccessKey,
  Api,
  type ApiFailure,
  type ApiRun,
  Feedback,
  type HostWindows,
  Schedule as ApiSchedule,
} from "../shared/api.js"
import type { LocalRun } from "../shared/local-run.js"
import { DEFAULT_WINDOW_TZ, type NotificationInput, type RunRequest, type SuiteRequest } from "../shared/requests.js"
import { CloudRunnerError, ERROR_SNIPPET_CHARS, SecretsError } from "./errors.js"
import type { SecretRows } from "../shared/program/secret-table.js"
import { resolveSecretsEffect } from "./secrets.js"
import { resolveServerMetrics, type ServerMetricsSpec } from "./server-metrics.js"
import type { SecretSource } from "./secret-sources.js"
import { warning } from "./output.js"
import { withoutSecrets } from "./passport.js"
import type { ClientInfo } from "../shared/analysis/client-info.js"
import { CLI_LATEST_HEADER, CLI_VERSION, CLI_VERSION_HEADER, noteLatestVersion } from "./version.js"
import type { CompiledExecutionSpec } from "./spec.js"
import type { SharedSummary } from "../shared/analysis/verdict.js"

export const DEFAULT_CLOUD_API_URL = "https://api.capacitylab.dev"
export const DEFAULT_CLOUD_POLL_INTERVAL_MS = 2000
/** Upper bound for the poll back-off while the API is unreachable. */
export const DEFAULT_CLOUD_POLL_MAX_INTERVAL_MS = 30_000
/**
 * How long polling may keep failing (network drop, 5xx, 429) before the CLI gives up.
 * The run itself keeps going on the server; `status <run-id> --wait` picks it up again.
 */
export const DEFAULT_CLOUD_POLL_OUTAGE_MS = 15 * 60_000
/**
 * How long the first call of a command (POST /runs, the first look at a run) is retried: a wrong --api-url
 * or a service that is down says so within a minute instead of the whole outage window.
 */
export const DEFAULT_CLOUD_FIRST_CONTACT_OUTAGE_MS = 60_000

export type {
  SharedStageSummary as CloudStageSummary,
  SharedStepCacheHits as CloudStepCacheHits,
  SharedStepFailures as CloudStepFailures,
  SharedStreamSummary as CloudStreamSummary,
  SharedSummary as CloudRunSummary,
  SharedWebsocketSummary as CloudWebsocketSummary,
} from "../shared/analysis/verdict.js"

/** How long a run waits before asking again for a busy slot (host, key or region). */
const SLOT_RETRY_MS = 15_000
/** How long after a test window opens a waiting run starts. */
const DEFAULT_WINDOW_MARGIN_MS = 5_000

/** A feedback item: what went wrong for the agent, or a run the generator cut short. */
export type CloudFeedback = typeof Feedback.Type

/** A run as the API returns it (shared/api.ts); `target.local` marks a run of the local runner. */
export type CloudRunState = Omit<ApiRun, "target"> &
  Readonly<{ target?: NonNullable<ApiRun["target"]> & Readonly<{ local?: true }> }>

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

type CloudConnectionOptions = Readonly<{
  apiUrl?: string
  apiKey?: string
  env?: Readonly<Record<string, string | undefined>>
  fetchImpl?: FetchLike
}>

type CloudPollOptions = Readonly<{
  pollIntervalMs?: number
  /** Back-off ceiling between failed polls (default 30 s). */
  pollMaxIntervalMs?: number
  /** Give up after polling has failed continuously for this long (default 15 min). */
  pollOutageMs?: number
  onStatus?: (state: CloudRunState) => void
  /** Called once when the service scheduled the run for later instead of starting it. */
  onSchedule?: (schedule: CloudSchedule) => void
  /** Called with every successful poll: the live progress (closed stages) changes without a status change. */
  onProgress?: (state: CloudRunState) => void
  /** Called for every transient poll failure that is being retried. */
  onWarning?: (message: string) => void
  /** What to do beside the polling once the machines wait for the start (`--armed`): Enter in the terminal. */
  whenArmed?: (state: CloudRunState) => Effect.Effect<void>
}>

export type RunInCloudOptions = CloudConnectionOptions &
  CloudPollOptions &
  Readonly<{
    compiled: CompiledExecutionSpec
    idempotencyKey?: string
    secretsFile?: string
    /** `--secret-source`: instead of the file and the environment. */
    secretSources?: readonly SecretSource[]
    /** Values already at hand (`--otel` headers). */
    readySecrets?: Readonly<Record<string, string>>
    /** Rows of the plan's secret tables (`--secret-data`). */
    secretData?: SecretRows
    /** Prometheus of the client: the service asks it after the run, and drops the secrets then. */
    serverMetrics?: ServerMetricsSpec
    /** Return right after `POST /runs` accepted the run, without polling it. */
    detach?: boolean
    /** `--stop-grace`: how long Ctrl+C lets the started iterations run, seconds; then it waits for the summary. */
    stopGraceS?: number
    /** The run Ctrl+C stopped with a grace, once it ended or the wait for it did. */
    onStopped?: (run: CloudRunState) => void
    /** Where the load comes from: the generator's region code. The service has no default. */
    region?: string
    /** Several regions with weights instead of one: the plan is split between generators by weight. */
    regions?: Readonly<Record<string, number>>
    /** How many machines of that region share the load; absent — as many as the service finds it needs. */
    machines?: number
    /** CPUs of a generator machine; absent — the smallest that carries the load. */
    machineSize?: 1 | 2 | 4
    /** Compare this run with that earlier run of the key instead of the previous matching one. */
    baselineRunId?: string
    /** Tags the run carries, so `runs --tag` lists it later. */
    tags?: readonly string[]
    /** For people: the name and the note of the run. */
    name?: string
    note?: string
    /** What the run says about its command, settings and build; secret values found in it are hidden before sending. */
    client?: ClientInfo
    /** Explicitly allow running concurrently against a host that already has an active run. */
    allowOverlap?: boolean
    /** The most the run may cost, in credits: dearer is refused before the charge (--max-price). */
    maxPrice?: number
    /** The digest of the plan that was agreed on: another plan is refused before the charge (--expect-digest). */
    expectDigest?: string
    /** The machines get ready and wait this long, seconds, for `start` (--armed). */
    armedS?: number
    /** Schedule the run for this time (ISO 8601 with offset) instead of starting it now (--at). */
    startAt?: string
    /** Schedule the run for the opening of the target's test window (--when-window-opens). */
    whenWindowOpens?: boolean
    /** DRAFT --program: confirm and soak templates compiled at 10 it/s; the server scales them to the limit found. */
    program?: ReadonlyArray<
      Readonly<{
        kind: "confirm" | "soak"
        ratio: number
        spec: unknown
        mix: Readonly<Record<string, number>>
        maxVUs?: number
      }>
    >
    /** When the key has no free slot (409 host_busy, too_many_active_runs or rps_busy), wait up to this long for one, then start. */
    waitForSlotMs?: number
    /** When a target host's test window is closed (403 outside_test_window), wait up to this long for it to open. */
    waitForWindowMs?: number
    /** Called while waiting for a test window; `opensAt` is an ISO time. */
    onWaitWindow?: (opensAt: string) => void
    /** How long after the window opens to retry (default 5 s). */
    windowMarginMs?: number
    /** Called while waiting for the key's active run to finish. */
    onWaitSlot?: (activeRunId: string | undefined) => void
    /** Create an unlisted public link right after POST /runs accepts the run (--share). */
    share?: boolean
    /** Called when --share succeeds, before polling starts or --detach returns. */
    onShare?: (share: CloudRunShare) => void
    /** Called when --share fails (e.g. 409 share_not_allowed on private_reports); the run continues. */
    onShareWarning?: (message: string) => void
  }>

export type CloudRunShare = Readonly<{
  run_id: string
  url: string
  report_url: string
  created_at: string
}>

export type CloudRunRefOptions = CloudConnectionOptions & Readonly<{ runId: string }>

export type WaitCloudRunOptions = CloudRunRefOptions & CloudPollOptions

/** A run scheduled for later (POST /runs with start_at or start_when_window_opens); `GET` adds its run once started. */
export type CloudSchedule = typeof ApiSchedule.Type & Readonly<{ run?: CloudRunState }>

export type CloudRunResult = Readonly<{
  run: CloudRunState
  detached: boolean
  /** Set when the server scheduled the run instead of starting it; `run` then only names the schedule. */
  schedule?: CloudSchedule
}>

type CloudConnection = Readonly<{
  apiUrl: string
  apiKey: string
  fetchImpl: FetchLike
}>

type Client = HttpApiClient.ForApi<typeof Api>

/** What to do about a refusal of the key itself: expired, revoked, or missing the scope a call needs. */
export function keyRefusalHint(
  code: string | undefined,
  details: Readonly<Record<string, unknown>> = {},
): string | undefined {
  if (code === "key_expired")
    return "This key has expired. Get a new one: capacitylab-load login, capacitylab-load keys create (with a keys:manage key) or the cabinet https://app.capacitylab.dev/account"
  if (code === "key_revoked")
    return "This key is revoked: its secret no longer works. Get a new one with capacitylab-load login, use another key of the account, or issue one in the cabinet https://app.capacitylab.dev/account"
  if (code === "missing_scope") {
    const scope = typeof details["scope"] === "string" ? details["scope"] : "the needed"
    return `This key lacks the ${scope} scope. Use a key that has it, or issue one: capacitylab-load keys create --label <name> --scope ${scope}`
  }
  return undefined
}

/** The refusal as the API wrote it: `Cloud API error (409 host_busy): ...`, and what to do for a key refusal. */
const refusal = (
  failure: Pick<ApiFailure, "status" | "code" | "message"> & Partial<Pick<ApiFailure, "details">>,
): CloudRunnerError => {
  const hint = keyRefusalHint(failure.code, failure.details)
  return new CloudRunnerError({
    status: failure.status,
    code: failure.code,
    message: `Cloud API error (${failure.status}${failure.code ? ` ${failure.code}` : ""}): ${failure.message}${hint ? `\n${hint}` : ""}`,
  })
}

/** The API's refusal body: `{ error: { code, message? } }`; anything else is not the API's JSON. */
const decodeApiErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.StructWithRest(
        Schema.Struct({ code: Schema.String, message: Schema.optionalKey(Schema.Unknown) }),
        [Schema.Record(Schema.String, Schema.Unknown)],
      ),
    }),
  ),
)

const parseApiError = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<never, CloudRunnerError> =>
  Effect.flatMap(
    Effect.orElseSucceed(response.text, () => ""),
    (text) => {
      const body = decodeApiErrorBody(text)
      if (Option.isSome(body)) {
        const { error } = body.value
        const { code, message, ...details } = error
        return Effect.fail(
          refusal({ status: response.status, code, message: typeof message === "string" ? message : text, details }),
        )
      }
      return Effect.fail(
        new CloudRunnerError({
          status: response.status,
          message: `Cloud API error (${response.status}): ${text.slice(0, ERROR_SNIPPET_CHARS)}`,
        }),
      )
    },
  )

/** The value as it goes on the wire: what JSON.stringify drops (undefined fields) is gone. */
const asJson = <A>(value: A): A => JSON.parse(JSON.stringify(value))

const SLOT_BUSY_CODES = new Set([
  "host_busy",
  "demo_limit",
  "too_many_active_runs",
  "rps_busy",
  "region_busy",
  "target_rate_busy",
])

/**
 * One authenticated call to the API through the client generated from shared/api.ts. Every call
 * names this CLI's version; every answer names the latest one (update check). Unreachable, a refusal,
 * or an answer that does not match the API are a CloudRunnerError; `what` names the call in those
 * messages. `onRefusal` sees a refusal with its details (`run_id`, `next_window_start`) first.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])
const DEFAULT_API_HOST = new URL(DEFAULT_CLOUD_API_URL).hostname
let warnedApiUrl: string | undefined

/**
 * Why the key may not go to this API URL (#272), or undefined. The key and the scenario's secrets go to it,
 * so only https, and plain http only to this machine (a local dev server).
 */
export function apiUrlRefusal(apiUrl: string): string | undefined {
  let url: URL
  try {
    url = new URL(apiUrl)
  } catch {
    return `The API URL ${JSON.stringify(apiUrl)} is not a URL (--api-url or $CAPACITYLAB_API_URL).`
  }
  if (url.protocol === "https:") return undefined
  if (url.protocol === "http:" && (LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost")))
    return undefined
  return `The API URL ${url.origin} is refused: the key and the scenario's secrets go only over https (plain http only to localhost). Check --api-url and $CAPACITYLAB_API_URL.`
}

const call = <A, E, R = never>(
  connection: CloudConnection,
  what: string | undefined,
  request: (client: Client) => Effect.Effect<A, E>,
  onRefusal: (failure: ApiFailure) => Effect.Effect<R, CloudRunnerError> = (failure) => Effect.fail(refusal(failure)),
): Effect.Effect<A | R, CloudRunnerError> =>
  Effect.suspend(() => {
    const refused = apiUrlRefusal(connection.apiUrl)
    if (refused !== undefined) return Effect.fail(new CloudRunnerError({ code: "invalid_api_url", message: refused }))
    const host = new URL(connection.apiUrl).hostname
    if (host !== DEFAULT_API_HOST && !LOCAL_HOSTS.has(host) && warnedApiUrl !== connection.apiUrl) {
      warnedApiUrl = connection.apiUrl
      console.error(
        `Warning: ${warning("api_url", `the API is ${connection.apiUrl}, not ${DEFAULT_CLOUD_API_URL}: your key and the scenario's secrets go there.`)}`,
      )
    }
    // The answer of this attempt (a retried call runs this again), for errors that are not a refusal.
    let answer: HttpClientResponse.HttpClientResponse | undefined
    // The client sends the body as bytes; FetchLike (and the fakes in tests) take a string.
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) =>
      connection.fetchImpl(String(input), {
        ...init,
        headers: { ...(init?.headers as Record<string, string>) },
        ...(init?.body instanceof Uint8Array ? { body: new TextDecoder().decode(init.body) } : {}),
      })) as typeof globalThis.fetch
    return HttpApiClient.make(Api, {
      baseUrl: connection.apiUrl,
      transformClient: (client) =>
        client.pipe(
          HttpClient.mapRequest((request) =>
            (connection.apiKey === "" ? request : HttpClientRequest.bearerToken(request, connection.apiKey)).pipe(
              HttpClientRequest.setHeader(CLI_VERSION_HEADER, CLI_VERSION),
            ),
          ),
          HttpClient.tap((response) =>
            Effect.sync(() => {
              answer = response
              noteLatestVersion(response.headers[CLI_LATEST_HEADER] ?? null)
            }),
          ),
        ),
    }).pipe(
      Effect.flatMap(request),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.catch((error: unknown): Effect.Effect<A | R, CloudRunnerError> => {
        if (isCloudRunnerError(error)) return Effect.fail(error)
        if (Predicate.isTagged(error, "ApiFailure")) return onRefusal(error as ApiFailure)
        if (answer === undefined) {
          // Nothing came back: the request did not match the API, or the service was not reached.
          return Effect.fail(
            Schema.isSchemaError(error)
              ? new CloudRunnerError({
                  code: "invalid_request",
                  message: `The request does not match the API${what === undefined ? "" : ` for ${what}`}: ${error.message}`,
                })
              : new CloudRunnerError({
                  code: "network_error",
                  message: `Failed to reach CapacityLab API ${what === undefined ? `(${connection.apiUrl})` : `for ${what}`}: ${describeCause((error as { reason?: { cause?: unknown } }).reason?.cause ?? error)}`,
                }),
          )
        }
        const response = answer
        if (response.status >= 400) return parseApiError(response)
        return Effect.flatMap(
          Effect.orElseSucceed(response.text, () => ""),
          (text) =>
            Effect.fail(
              new CloudRunnerError({
                status: response.status,
                code: "unexpected_response",
                message: `Unexpected response${what === undefined ? "" : ` for ${what}`}: ${text.slice(0, 200)}`,
              }),
            ),
        )
      }),
      // Support finds the call by this id.
      Effect.mapError((error) => {
        const requestId = answer?.headers["cf-ray"]
        const { status, code, message } = error
        return requestId === undefined
          ? error
          : new CloudRunnerError({
              message,
              requestId,
              ...(status === undefined ? {} : { status }),
              ...(code === undefined ? {} : { code }),
            })
      }),
      // The client refuses a path parameter `.` or `..` (or a missing one) by throwing; any other defect stays one.
      Effect.catchDefect((defect) =>
        isPathParameterRefusal(defect)
          ? Effect.fail(
              new CloudRunnerError({
                code: "invalid_request",
                message: `The request does not match the API${what === undefined ? "" : ` for ${what}`}: ${defect.message}`,
              }),
            )
          : Effect.die(defect),
      ),
    )
  })

const isCloudRunnerError = Schema.is(CloudRunnerError)

/** The API client's own refusal of a path parameter (HttpApiClient compilePath): `.`, `..` or a missing one. */
const isPathParameterRefusal = (defect: unknown): defect is Error =>
  Predicate.isError(defect) && /^(Invalid|Missing) path parameter: /u.test(defect.message)

/** One authenticated call for an existing run: `GET /runs/:id`. */
const requestRun = (connection: CloudConnection, runId: string): Effect.Effect<CloudRunState, CloudRunnerError> =>
  call(connection, `run ${runId}`, (client) => client.runs.get({ params: { id: runId } }))

/** `POST /runs/:id/stop`; `graceS` — how long the started iterations may run, two seconds when left out. */
const requestStop = (
  connection: CloudConnection,
  runId: string,
  graceS: number | undefined,
): Effect.Effect<CloudRunState, CloudRunnerError> =>
  call(connection, `run ${runId}`, (client) =>
    client.runs.stop({ params: { id: runId }, payload: graceS === undefined ? {} : { grace_s: graceS } }),
  )

/** The run ended without the row its engine would have written about the grace. */
export const graceIgnored = (run: CloudRunState, graceS: number | undefined): string | undefined =>
  graceS !== undefined && run.summary !== null && run.summary !== undefined && run.summary.stop === undefined
    ? "the engine of this run does not know a grace: it stopped as without one, in about 2 s"
    : undefined

export function isTerminal(status: string): boolean {
  return status === "done" || status === "failed" || status === "stopped"
}

/** Why a run stopped itself without a target to measure, in the user's terms, and what to check. */
export function describeTargetStop(stop: NonNullable<SharedSummary["target_stop"]>): string {
  if (stop.reason === "not_ready")
    return `${stop.detail ?? "the target never got ready"}. The load did not start. Check the service, or give it longer in x-capacitylab-load.ready`
  return stop.reason === "certificate"
    ? "the target showed a certificate that is not valid for its name (unknown issuer or another name), or the name resolved to a private address. Check the certificate and the DNS record of the target"
    : "the target gave no HTTP response to ten requests in a row (connection refused or reset, a failed TLS handshake, or timeouts). Check that the target is up and that its name and port point at your service"
}

/**
 * What a closed run paid: a run pays for its machine's minutes, the rest of the price returns. The
 * service writes the refund a few seconds after the result (once the machine is gone), so a run
 * that ended early may still show none.
 */
export function chargeLine(run: Pick<CloudRunState, "status" | "price" | "refunded" | "summary">): string | undefined {
  if (run.refunded === undefined || !isTerminal(run.status)) return undefined
  if (run.refunded > 0)
    return `Charged ${run.price - run.refunded} of ${run.price} credits: the run paid for the minutes its machine ran, ${run.refunded} refunded.`
  const endedEarly =
    run.summary?.slo_stop !== undefined ||
    run.summary?.generator_abort !== undefined ||
    run.summary?.target_stop !== undefined ||
    run.summary?.generator_stop !== undefined ||
    failedSetup(run.summary ?? {}) !== undefined ||
    // A capacity search is priced for its upper bound and almost always ends before it.
    run.summary?.search !== undefined ||
    // --adaptive-hold: a hold closed before its written length, so the run took less than its price.
    (run.summary?.stages ?? []).some(
      (stage) => stage.adaptive_hold !== undefined && stage.duration_s < stage.adaptive_hold.max_s,
    )
  return run.status === "done" && endedEarly && run.price > 1
    ? `Charged up to ${run.price} credits: the refund for the minutes that did not run is written a few seconds after the result (capacitylab-load me shows the balance).`
    : `Charged ${run.price} credit${run.price === 1 ? "" : "s"}.`
}

/** Timeouts, rate limiting and server errors are worth retrying; other 4xx are definitive. */
function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

const resolveConnection = Effect.fnUntraced(function* (
  options: CloudConnectionOptions,
): Effect.fn.Return<CloudConnection, CloudRunnerError> {
  const apiKey = (options.apiKey ?? options.env?.["CAPACITYLAB_KEY"] ?? "").trim()
  if (apiKey === "") {
    return yield* new CloudRunnerError({
      code: "missing_api_key",
      message:
        "Missing CapacityLab API key. Run capacitylab-load login, set CAPACITYLAB_KEY or keep it in the file given with --secrets-file. Without an account: capacitylab-load local run.",
    })
  }
  return { apiUrl: apiUrlOf(options), apiKey, fetchImpl: options.fetchImpl ?? fetch }
})

/** The API base URL: --api-url, else $CAPACITYLAB_API_URL, else the service. */
export const apiUrlOf = (options: Pick<CloudConnectionOptions, "apiUrl" | "env">): string =>
  (options.apiUrl ?? options.env?.["CAPACITYLAB_API_URL"] ?? DEFAULT_CLOUD_API_URL).replace(/\/+$/, "")

/** `POST /cli/login` (no key): open a CLI login; the human allows it in the cabinet. */
export const cloudLoginOpen = Effect.fn("CloudRunner.cloudLoginOpen")(function* (
  options: Omit<CloudConnectionOptions, "apiKey"> &
    Readonly<{ label: string; scopes?: readonly string[]; ttlDays?: number }>,
) {
  const connection = { apiUrl: apiUrlOf(options), apiKey: "", fetchImpl: options.fetchImpl ?? fetch }
  const payload = {
    label: options.label,
    ...(options.scopes === undefined ? {} : { scopes: [...options.scopes] }),
    ...(options.ttlDays === undefined ? {} : { ttl_days: options.ttlDays }),
  }
  return yield* call(connection, "the login", (client) => client.service.cliLogin({ payload }))
})

/** `POST /cli/login/token` (no key): one poll; pending and slow_down are refusals with those codes. */
export const cloudLoginPoll = Effect.fn("CloudRunner.cloudLoginPoll")(function* (
  options: Omit<CloudConnectionOptions, "apiKey"> & Readonly<{ deviceCode: string }>,
) {
  const connection = { apiUrl: apiUrlOf(options), apiKey: "", fetchImpl: options.fetchImpl ?? fetch }
  return yield* call(connection, "the login", (client) =>
    client.service.cliLoginToken({ payload: { device_code: options.deviceCode } }),
  )
})

/** `GET /cli` (no key): the latest CLI version, the minimum the service accepts, and the regions. */
export const cloudCliInfo = Effect.fn("CloudRunner.cloudCliInfo")(function* (
  options: Omit<CloudConnectionOptions, "apiKey">,
) {
  const connection = { apiUrl: apiUrlOf(options), apiKey: "", fetchImpl: options.fetchImpl ?? fetch }
  return yield* call(connection, "the CLI version", (client) => client.service.cli())
})

function isRetryablePollError(error: CloudRunnerError): boolean {
  return (
    error.code === "network_error" ||
    error.code === "unexpected_response" ||
    (error.status !== undefined && isTransientStatus(error.status))
  )
}

/** How a call that failed for a moment is repeated: the pauses double from `firstDelayMs` up to `maxDelayMs`. */
export type RetryPolicy = Readonly<{
  firstDelayMs: number
  maxDelayMs: number
  /** Give up once the call has kept failing this long; the last error is the result. */
  outageMs: number
  /** Told about every failure that is being retried, with the pause before the next try. */
  onWarning?: ((message: string) => void) | undefined
}>

/** Following a run, a schedule or a program: the poll back-off, and the long outage window. */
export const followRetryPolicy = (options: CloudPollOptions = {}): RetryPolicy => {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_CLOUD_POLL_INTERVAL_MS
  return {
    firstDelayMs: pollIntervalMs * 2,
    maxDelayMs: Math.max(pollIntervalMs, options.pollMaxIntervalMs ?? DEFAULT_CLOUD_POLL_MAX_INTERVAL_MS),
    outageMs: options.pollOutageMs ?? DEFAULT_CLOUD_POLL_OUTAGE_MS,
    onWarning: options.onWarning,
  }
}

/** The first call of a command: the same back-off, at most DEFAULT_CLOUD_FIRST_CONTACT_OUTAGE_MS. */
const firstContactPolicy = (options: CloudPollOptions): RetryPolicy => {
  const follow = followRetryPolicy(options)
  return { ...follow, outageMs: Math.min(follow.outageMs, DEFAULT_CLOUD_FIRST_CONTACT_OUTAGE_MS) }
}

/**
 * The one retry schedule of the CLI: network drops, 5xx, 429 and garbled answers are repeated with
 * exponential back-off while they keep failing for less than `outageMs`; a definitive refusal is not.
 */
export const transientRetry = (policy: RetryPolicy) =>
  Schedule.min([
    Schedule.exponential(Duration.millis(policy.firstDelayMs)),
    Schedule.spaced(Duration.millis(policy.maxDelayMs)),
  ]).pipe(
    Schedule.setInputType<CloudRunnerError>(),
    Schedule.while(({ input }) => isRetryablePollError(input)),
    Schedule.upTo({ duration: Duration.millis(policy.outageMs) }),
    Schedule.tap(({ input, duration }) =>
      Effect.sync(() =>
        policy.onWarning?.(`${input.message}; retrying in ${Math.round(Duration.toMillis(duration) / 1000)}s`),
      ),
    ),
  )

/**
 * Poll `GET /runs/:id` until the run is terminal. Transient failures (network drop, 5xx, 429,
 * a garbled body) are retried with back-off for up to `pollOutageMs`, so a multi-hour run
 * survives a flaky connection or a sleeping laptop. Definitive refusals (401/403/404) fail at once.
 */
const pollUntilTerminal = Effect.fnUntraced(function* (
  connection: CloudConnection,
  initial: CloudRunState,
  options: CloudPollOptions,
): Effect.fn.Return<CloudRunState, CloudRunnerError> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_CLOUD_POLL_INTERVAL_MS
  const retry = transientRetry(followRetryPolicy(options))

  let current = initial
  while (!isTerminal(current.status)) {
    yield* Effect.sleep(pollIntervalMs)
    const failingSince = yield* Clock.currentTimeMillis
    const runId = current.id
    const polled = yield* requestRun(connection, runId).pipe(
      Effect.retry(retry),
      // Still failing after the outage window: the run itself keeps going on the server.
      Effect.catchIf(isRetryablePollError, (error) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.fail(
            new CloudRunnerError({
              ...(error.status === undefined ? {} : { status: error.status }),
              code: "poll_gave_up",
              message:
                `Lost contact with CapacityLab API for ${Math.round((now - failingSince) / 1000)}s while following run ${runId} ` +
                `(${error.message}). The run keeps going on the server; follow it with ` +
                `\`capacitylab-load status ${runId} --wait\` or stop it with \`capacitylab-load stop ${runId}\`.`,
            }),
          ),
        ),
      ),
    )
    if (polled.status !== current.status) {
      options.onStatus?.(polled)
      // Ends with the polling: a child of this fiber.
      if (polled.status === "armed" && options.whenArmed !== undefined)
        yield* Effect.forkChild(options.whenArmed(polled))
    }
    options.onProgress?.(polled)
    current = polled
  }
  return current
})

/** The next Ctrl+C or SIGTERM of this process. */
const nextSignal = Effect.callback<void>((resume) => {
  const onSignal = () => resume(Effect.void)
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
  return Effect.sync(() => {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  })
})

/** A followed run; how it ended is `runEnding` (cli/gate.ts). */
const finish = (state: CloudRunState): CloudRunResult => ({ run: state, detached: false })

/**
 * Submit a compiled LOAD/ execution-spec to CapacityLab Edge (`POST /runs`),
 * poll `GET /runs/:id` until completion, and send `POST /runs/:id/stop` on fiber interruption.
 * With `detach`, return as soon as the run is accepted; it then runs on the server unattended.
 */
export const runLoadInCloud = Effect.fn("CloudRunner.runLoadInCloud")(function* (
  options: RunInCloudOptions,
): Effect.fn.Return<CloudRunResult, CloudRunnerError | SecretsError> {
  const connection = yield* resolveConnection(options)

  // Resolve all required workload secrets locally before making any network call.
  const slotSecrets = yield* resolveSecretsEffect(
    options.compiled,
    options.secretsFile,
    options.env ?? process.env,
    options.secretSources,
    options.readySecrets,
  )

  const serverMetrics =
    options.serverMetrics === undefined
      ? undefined
      : yield* resolveServerMetrics(
          options.serverMetrics,
          options.secretsFile,
          options.env ?? process.env,
          options.secretSources,
        )
  const idempotencyKey = options.idempotencyKey ?? randomUUID()
  // The compiler builds the spec as plain JSON, where an undefined field is simply absent: the JSON
  // round trip keeps it so, then the client checks the request against the API before sending it.
  const payload = asJson({
    // CLI шлёт план capacitylab.load-plan/1: его исполняет движок.
    spec: options.compiled.plan as RunRequest["spec"],
    ...(Object.keys(slotSecrets).length > 0 ? { secrets: slotSecrets } : {}),
    ...(options.secretData === undefined ? {} : { secret_data: options.secretData }),
    ...(serverMetrics === undefined ? {} : { server_metrics: serverMetrics }),
    ...(options.regions !== undefined ? { regions: options.regions } : { region: options.region }),
    ...(options.machines === undefined ? {} : { machines: options.machines }),
    ...(options.machineSize === undefined ? {} : { machine_size: options.machineSize }),
    ...(options.baselineRunId ? { baseline_run_id: options.baselineRunId } : {}),
    ...(options.tags !== undefined && options.tags.length > 0 ? { tags: options.tags } : {}),
    ...(options.compiled.apdex === undefined ? {} : { apdex: options.compiled.apdex }),
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.note === undefined ? {} : { note: options.note }),
    ...(options.client === undefined
      ? {}
      : {
          client: withoutSecrets(options.client, [
            ...Object.values(slotSecrets),
            ...Object.values(options.secretData ?? {}).flat(2),
          ]),
        }),
    ...(options.allowOverlap === true ? { allow_overlap: true } : {}),
    ...(options.maxPrice === undefined ? {} : { max_price_credits: options.maxPrice }),
    ...(options.expectDigest === undefined ? {} : { expected_plan_digest: options.expectDigest }),
    ...(options.armedS === undefined ? {} : { armed: { max_wait_s: options.armedS } }),
    ...(options.startAt !== undefined ? { start_at: options.startAt } : {}),
    ...(options.whenWindowOpens === true ? { start_when_window_opens: true } : {}),
    ...(options.program !== undefined
      ? {
          program: {
            steps: options.program.map((step) => ({
              ...step,
              spec: step.spec as RunRequest["spec"],
              ...(Object.keys(slotSecrets).length > 0 ? { secrets: slotSecrets } : {}),
            })),
          },
        }
      : {}),
  })

  // The request may have reached the service: the same key returns that run instead of a second one.
  const withRepeatHint = (message: string) =>
    `${message}. The run may have been accepted: repeat the same command with --idempotency-key ${idempotencyKey} to get it without a second charge.`

  // A refusal comes back as a value: the loop below may wait and retry it.
  const submit = call(
    connection,
    undefined,
    (client) => client.runs.create({ headers: { "idempotency-key": idempotencyKey }, payload }),
    (refused) => Effect.succeed(refused),
  ).pipe(
    // A drop or a 5xx without the API's answer: the same Idempotency-Key gets the same run, never a second one.
    Effect.retry(transientRetry(firstContactPolicy(options))),
    Effect.mapError((error) =>
      error.code === "unexpected_response"
        ? new CloudRunnerError({
            ...(error.status === undefined ? {} : { status: error.status }),
            message: withRepeatHint("Unexpected response from POST /runs (missing run id)"),
          })
        : error.code === "network_error" || (error.status ?? 0) >= 500
          ? new CloudRunnerError({
              ...(error.status === undefined ? {} : { status: error.status }),
              ...(error.code === undefined || error.code === "network_error" ? {} : { code: error.code }),
              message: withRepeatHint(error.message),
            })
          : error,
    ),
  )
  const isRefusal = (created: Effect.Success<typeof submit>): created is ApiFailure =>
    Predicate.isTagged(created, "ApiFailure")

  // --wait-for-slot: the key has no free slot (the same host, max_concurrent_runs or its max_rps
  // is taken), so a parallel pipeline waits for the run the refusal names instead of failing. --wait-for-window: a closed test window opens at `next_window_start`. A refused
  // POST /runs created nothing, so the same Idempotency-Key is retried.
  // Ctrl+C while POST /runs is in flight must not lose the run it creates: submitting and arming
  // the stop are uninterruptible; only waits and polling (restore) can be interrupted.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis
      const slotDeadline = startedAt + (options.waitForSlotMs ?? 0)
      const windowDeadline = startedAt + (options.waitForWindowMs ?? 0)
      let created = yield* submit
      while (isRefusal(created)) {
        const now = yield* Clock.currentTimeMillis
        const activeRun = created.details["run_id"]
        const busy =
          created.status === 409 && options.waitForSlotMs !== undefined && SLOT_BUSY_CODES.has(created.code)
            ? { runId: typeof activeRun === "string" ? activeRun : undefined }
            : undefined
        const opens = created.details["next_window_start"]
        const opensAt = typeof opens === "string" ? Date.parse(opens) : Number.NaN
        const closed =
          created.status === 403 &&
          options.waitForWindowMs !== undefined &&
          created.code === "outside_test_window" &&
          !Number.isNaN(opensAt)
            ? { opens: opens as string, at: opensAt }
            : undefined
        if (busy !== undefined && slotDeadline > now) {
          options.onWaitSlot?.(busy.runId)
          if (busy.runId !== undefined) {
            const active = { id: busy.runId, status: "running" } as CloudRunState
            yield* restore(
              pollUntilTerminal(connection, active, { ...options, onStatus: () => {} }).pipe(
                Effect.timeout(slotDeadline - now),
              ),
            ).pipe(Effect.ignore)
          } else {
            yield* restore(Effect.sleep(Math.min(SLOT_RETRY_MS, slotDeadline - now)))
          }
        } else if (closed !== undefined && closed.at <= windowDeadline) {
          options.onWaitWindow?.(closed.opens)
          yield* restore(
            Effect.sleep(Math.max(0, closed.at - now) + (options.windowMarginMs ?? DEFAULT_WINDOW_MARGIN_MS)),
          )
        } else break
        created = yield* submit
      }

      if (isRefusal(created)) {
        const refused = refusal(created)
        // `launch_failed` is final: the credits are back, and its key would only replay the failed run.
        if (created.status < 500 || created.code === "launch_failed") return yield* refused
        return yield* new CloudRunnerError({
          status: created.status,
          code: created.code,
          message: withRepeatHint(refused.message),
        })
      }
      if ("schedule" in created) {
        // Told here, where Ctrl+C cannot come between the schedule and its id (#779).
        options.onSchedule?.(created.schedule)
        return {
          run: { id: created.schedule.id, status: created.schedule.status } as CloudRunState,
          detached: true,
          schedule: created.schedule,
        }
      }
      const accepted: CloudRunState = created
      options.onStatus?.(accepted)
      if (options.share === true) {
        const shared = yield* Effect.result(
          call(connection, `share ${accepted.id}`, (client) =>
            client.runs.share({ params: { id: accepted.id }, payload: {} }),
          ),
        )
        if (Result.isSuccess(shared)) {
          options.onShare?.(shared.success)
        } else {
          const err = shared.failure
          options.onShareWarning?.(
            err.status === 409 && err.code === "share_not_allowed"
              ? "could not create a share link (this run keeps reports private, private_reports); continuing the run."
              : `could not create a share link (${err.message}); continuing the run.`,
          )
        }
      }
      if (options.detach === true) {
        return { run: accepted, detached: true }
      }

      // A stop that did not reach the service leaves the run going: say so with the command.
      const byHand = `Stop it with: capacitylab-load stop ${accepted.id} --now`
      const graceS = options.stopGraceS
      const stopping =
        graceS === undefined
          ? requestStop(connection, accepted.id, undefined).pipe(
              Effect.retry(transientRetry(stopRetryPolicy(STOP_WAIT_MS, options.onWarning))),
              Effect.asVoid,
            )
          : stopCloudRun({
              ...options,
              runId: accepted.id,
              graceS,
              ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
            }).pipe(Effect.map((stopped) => options.onStopped?.(stopped)))
      // The first Ctrl+C stops with the grace. The second one does not wait for it: a stop now, a few seconds for its
      // answer, and the CLI ends.
      const stopNow = nextSignal.pipe(
        Effect.andThen(requestStop(connection, accepted.id, 0)),
        Effect.timeoutOrElse({
          duration: STOP_NOW_WAIT_MS,
          orElse: () => Effect.sync(() => console.error(`Run ${accepted.id} did not confirm the stop. ${byHand}`)),
        }),
        Effect.asVoid,
      )
      // Both sides are interruptible: the finalizer they run in is not, and the loser would be waited for.
      const stopOnInterrupt = Effect.raceFirst(Effect.interruptible(stopping), Effect.interruptible(stopNow)).pipe(
        Effect.catch((error) =>
          Effect.sync(() => console.error(`Could not stop run ${accepted.id} (${error.message}). ${byHand}`)),
        ),
      )
      const final = yield* restore(pollUntilTerminal(connection, accepted, options)).pipe(
        Effect.onInterrupt(() => stopOnInterrupt),
      )
      return finish(final)
    }),
  )
})

/** `GET /schedules/:id` or `POST /schedules/:id/cancel`: a run scheduled for later. */
export const requestCloudSchedule = Effect.fn("CloudRunner.requestCloudSchedule")(function* (
  options: CloudConnectionOptions & Readonly<{ scheduleId: string; action: "get" | "cancel" }>,
): Effect.fn.Return<CloudSchedule, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, `schedule ${options.scheduleId}`, (client) =>
    client.schedules[options.action]({ params: { id: options.scheduleId } }),
  )
})

/** `GET /runs/:id` once: the current state of a run started earlier (e.g. with `--detach`). */
export const getCloudRun = Effect.fn("CloudRunner.getCloudRun")(function* (
  options: CloudRunRefOptions,
): Effect.fn.Return<CloudRunState, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return yield* requestRun(connection, options.runId)
})

/**
 * `GET /runs/:id/debug`: the journal of a `--debug` run or the captured failures (JSON Lines), kept 7 days; undefined
 * when there are none.
 */
export const getCloudDebug = Effect.fn("CloudRunner.getCloudDebug")(function* (
  options: CloudRunRefOptions & { readonly kind: "journal" | "failures" },
): Effect.fn.Return<string | undefined, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, options.kind === "journal" ? "debug journal" : "captured failures", (client) =>
    client.runs.debug({ params: { id: options.runId }, query: { kind: options.kind } }),
  ).pipe(
    Effect.catchIf(
      (error) => error.code === "debug_not_found",
      () => Effect.succeed(undefined),
    ),
  )
})

/** `GET /runs/:id/captures/:name`: a file of `captures`, from all the machines of the run. */
export const getCloudCapture = Effect.fn("CloudRunner.getCloudCapture")(function* (
  options: CloudRunRefOptions & { readonly name: string },
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, `file ${options.name}`, (client) =>
    client.runs.capture({ params: { id: options.runId, name: options.name } }),
  )
})

/** `GET /runs/:id/journal`: what happened to the run and on which machine; `log` adds the engines' own lines, as text. */
export const getRunJournal = Effect.fn("CloudRunner.getRunJournal")(function* (options: CloudRunRefOptions) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, "run journal", (client) => client.runs.journal({ params: { id: options.runId } }))
})
export const getRunLog = Effect.fn("CloudRunner.getRunLog")(function* (options: CloudRunRefOptions) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, "run log", (client) => client.runs.log({ params: { id: options.runId } }))
})

/**
 * Follow an existing run until it is terminal. Interrupting this only stops following:
 * the run keeps going on the server (use `stopCloudRun` to stop it).
 */
export const waitCloudRun = Effect.fn("CloudRunner.waitCloudRun")(function* (
  options: WaitCloudRunOptions,
): Effect.fn.Return<CloudRunResult, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  const current = yield* requestRun(connection, options.runId).pipe(
    Effect.retry(transientRetry(firstContactPolicy(options))),
  )
  options.onStatus?.(current)
  options.onProgress?.(current)
  const final = yield* pollUntilTerminal(connection, current, options)
  return finish(final)
})

/** `POST /runs/:id/baseline`: later runs of the key on this target compare with this run. */
export const pinCloudBaseline = Effect.fn("CloudRunner.pinCloudBaseline")(function* (
  options: CloudRunRefOptions,
): Effect.fn.Return<Readonly<{ target: string; run_id: string; pinned_at: string }>, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, "baseline", (client) => client.runs.baseline({ params: { id: options.runId } }))
})

/** `GET /compare/:base/:id`: what changed between two finished runs of this key, `runId` against `baseId`. */
export const compareCloudRuns = Effect.fn("CloudRunner.compareCloudRuns")(function* (
  options: CloudRunRefOptions & Readonly<{ baseId: string }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, `compare ${options.baseId} ${options.runId}`, (client) =>
    client.runs.compare({ params: { base: options.baseId, id: options.runId } }),
  )
})

/** `GET /trends`: one figure over the finished runs of a scenario, and since which run it is different. */
export const cloudTrends = Effect.fn("CloudRunner.cloudTrends")(function* (
  options: CloudConnectionOptions &
    Readonly<{
      tags: readonly string[]
      filters: Readonly<Partial<Record<"host" | "profile" | "metric" | "step" | "limit", string>>>
    }>,
) {
  const connection = yield* resolveConnection(options)
  const query = { ...(options.tags.length === 0 ? {} : { tag: options.tags }), ...options.filters }
  return yield* call(connection, "the trends", (client) => client.runs.trends({ query }))
})

/** `POST /runs/:id/share`: create, return or rotate the public unlisted link for one run. */
export const shareCloudRun = Effect.fn("CloudRunner.shareCloudRun")(function* (
  options: CloudRunRefOptions & Readonly<{ rotate?: boolean; notes?: boolean }>,
): Effect.fn.Return<CloudRunShare, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  const payload = {
    ...(options.rotate === true ? { rotate: true } : {}),
    ...(options.notes === undefined ? {} : { notes: options.notes }),
  }
  return yield* call(connection, `share ${options.runId}`, (client) =>
    client.runs.share({ params: { id: options.runId }, payload }),
  )
})

/** `DELETE /runs/:id/share`: revoke the public unlisted link for one run (idempotent). */
export const revokeCloudShare = Effect.fn("CloudRunner.revokeCloudShare")(function* (
  options: CloudRunRefOptions,
): Effect.fn.Return<Readonly<{ run_id: string; shared: false }>, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, `revoke share ${options.runId}`, (client) =>
    client.runs.unshare({ params: { id: options.runId } }),
  )
})

export type CloudWindows = typeof HostWindows.Type

/** `GET /me`: the test windows of the key's hosts. */
export const listCloudWindows = Effect.fn("CloudRunner.listCloudWindows")(function* (
  options: CloudConnectionOptions,
): Effect.fn.Return<readonly CloudWindows[], CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return (yield* call(connection, undefined, (client) => client.account.me())).windows
})

/** `PUT /me/windows/:host`: set the windows of a host; the answer is the host's windows. */
export const setCloudWindows = Effect.fn("CloudRunner.setCloudWindows")(function* (
  options: CloudConnectionOptions &
    Readonly<{ host: string; tz?: string; windows: ReadonlyArray<{ days: string; from: string; to: string }> }>,
): Effect.fn.Return<CloudWindows, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  const payload = asJson({ tz: options.tz || DEFAULT_WINDOW_TZ, windows: options.windows })
  return yield* call(connection, undefined, (client) =>
    client.account.setWindows({ params: { host: options.host }, payload }),
  )
})

/** `DELETE /me/windows/:host`: remove the windows of a host. */
export const clearCloudWindows = Effect.fn("CloudRunner.clearCloudWindows")(function* (
  options: CloudConnectionOptions & Readonly<{ host: string }>,
): Effect.fn.Return<Readonly<{ host: string; removed: boolean }>, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.clearWindows({ params: { host: options.host } }))
})

/** `GET /me/webhook`: the address of the account's notices and its last deliveries. */
export const cloudWebhook = Effect.fn("CloudRunner.cloudWebhook")(function* (options: CloudConnectionOptions) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.getWebhook())
})

/** `PUT /me/webhook`: set the address; the answer carries the signing secret, once. */
export const setCloudWebhook = Effect.fn("CloudRunner.setCloudWebhook")(function* (
  options: CloudConnectionOptions & Readonly<{ url: string }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.setWebhook({ payload: { url: options.url } }))
})

/** `DELETE /me/webhook`: remove the address; undelivered notices are dropped. */
export const removeCloudWebhook = Effect.fn("CloudRunner.removeCloudWebhook")(function* (
  options: CloudConnectionOptions,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.removeWebhook())
})

export type SuiteMember = Readonly<{
  name: string
  gate: boolean
  compiled: RunInCloudOptions["compiled"]
  region?: string | undefined
  regions?: RunInCloudOptions["regions"]
  machines?: number | undefined
  machineSize?: RunInCloudOptions["machineSize"]
  tags: readonly string[]
  client: ClientInfo
}>

/** `POST /suites`: every plan at once, with the secrets read here; a repeat with the same key gives the same suite. */
export const createCloudSuite = Effect.fn("CloudRunner.createCloudSuite")(function* (
  options: CloudConnectionOptions &
    Readonly<{
      suite: Omit<SuiteRequest, "runs">
      runs: readonly SuiteMember[]
      secretSources: RunInCloudOptions["secretSources"]
      secretsFile?: string | undefined
      idempotencyKey: string
    }>,
) {
  const connection = yield* resolveConnection(options)
  const runs = yield* Effect.forEach(
    options.runs,
    (run) =>
      Effect.map(
        resolveSecretsEffect(run.compiled, options.secretsFile, options.env ?? process.env, options.secretSources),
        (secrets) => ({
          name: run.name,
          gate: run.gate,
          request: {
            spec: run.compiled.plan as RunRequest["spec"],
            ...(Object.keys(secrets).length === 0 ? {} : { secrets }),
            ...(run.regions === undefined ? { region: run.region } : { regions: run.regions }),
            machines: run.machines,
            machine_size: run.machineSize,
            tags: run.tags.length === 0 ? undefined : run.tags,
            client: withoutSecrets(run.client, Object.values(secrets)),
          },
        }),
      ),
    { concurrency: 1 },
  )
  const payload = asJson({ ...options.suite, runs }) as SuiteRequest
  return yield* call(connection, undefined, (client) =>
    client.suites.create({ headers: { "idempotency-key": options.idempotencyKey }, payload }),
  ).pipe(Effect.retry(transientRetry(firstContactPolicy({}))))
})

export const getCloudSuite = Effect.fn("CloudRunner.getCloudSuite")(function* (
  options: CloudConnectionOptions & Readonly<{ id: string }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.suites.get({ params: { id: options.id } }))
})

export const stopCloudSuite = Effect.fn("CloudRunner.stopCloudSuite")(function* (
  options: CloudConnectionOptions & Readonly<{ id: string }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.suites.stop({ params: { id: options.id } }))
})

/** `GET /notifications`: the account's notices, the address of `webhook` first. */
export const cloudNotifications = Effect.fn("CloudRunner.cloudNotifications")(function* (
  options: CloudConnectionOptions,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.notifications())
})

/** `POST /notifications`; a webhook's answer carries its signing secret, once. */
export const addCloudNotification = Effect.fn("CloudRunner.addCloudNotification")(function* (
  options: CloudConnectionOptions & Readonly<{ input: NotificationInput }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.addNotification({ payload: options.input }))
})

export const removeCloudNotification = Effect.fn("CloudRunner.removeCloudNotification")(function* (
  options: CloudConnectionOptions & Readonly<{ id: string }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) =>
    client.account.removeNotification({ params: { id: options.id } }),
  )
})

export const testCloudNotification = Effect.fn("CloudRunner.testCloudNotification")(function* (
  options: CloudConnectionOptions & Readonly<{ id: string }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.testNotification({ params: { id: options.id } }))
})

/** `POST /me/webhook/test`: one attempt right now, without retries. */
export const testCloudWebhook = Effect.fn("CloudRunner.testCloudWebhook")(function* (options: CloudConnectionOptions) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.testWebhook())
})

/** `GET /me`, checked against the API's schema (shared/api.ts): the key, its ceilings, windows and last runs. */
export const cloudMe = Effect.fn("CloudRunner.cloudMe")(function* (options: CloudConnectionOptions) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, undefined, (client) => client.account.me())
})

/** `PATCH /runs/:id`: the name and the note of a run; null removes one. */
export const patchCloudRun = Effect.fn("CloudRunner.patchCloudRun")(function* (
  options: CloudRunRefOptions & Readonly<{ name?: string | null; note?: string | null }>,
) {
  const connection = yield* resolveConnection(options)
  const { runId, name, note } = options
  const payload = { ...(name === undefined ? {} : { name }), ...(note === undefined ? {} : { note }) }
  return yield* call(connection, `run ${runId}`, (client) => client.runs.update({ params: { id: runId }, payload }))
})

/** `DELETE /runs/:id`: the run and its results are gone; the charge stays in the account's journal. */
export const deleteCloudRun = Effect.fn("CloudRunner.deleteCloudRun")(function* (options: CloudRunRefOptions) {
  const connection = yield* resolveConnection(options)
  yield* call(connection, `run ${options.runId}`, (client) => client.runs.remove({ params: { id: options.runId } }))
})

/** `POST /local-runs`, then `PUT /local-runs/:id` with its token: a run of one's own machine in the shared history. */
export const uploadLocalRun = Effect.fn("CloudRunner.uploadLocalRun")(function* (
  options: CloudConnectionOptions & Readonly<{ body: LocalRun }>,
) {
  const connection = yield* resolveConnection(options)
  const place = yield* call(connection, "the upload", (client) => client.runs.openLocal())
  return yield* call({ ...connection, apiKey: place.upload_token }, "the upload", (client) =>
    client.generator.localRun({ params: { id: place.id }, payload: options.body }),
  )
})

/** `POST /runs/:id/marks`: a mark on the time axis of the load. */
export const markCloudRun = Effect.fn("CloudRunner.markCloudRun")(function* (
  options: CloudRunRefOptions & Readonly<{ atMs: number; text: string }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, `run ${options.runId}`, (client) =>
    client.runs.mark({ params: { id: options.runId }, payload: { at_ms: options.atMs, text: options.text } }),
  )
})

/** `POST /runs/:id/start`: the common start of a run launched with `--armed`; a repeat answers the same moment. */
export const startCloudRun = Effect.fn("CloudRunner.startCloudRun")(function* (
  options: CloudRunRefOptions & CloudPollOptions,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, `run ${options.runId}`, (client) =>
    client.runs.start({ params: { id: options.runId } }),
  ).pipe(Effect.retry(transientRetry(firstContactPolicy(options))))
})

/** `POST /runs/:id/control`: change the load of a run in progress. */
export const controlCloudRun = Effect.fn("CloudRunner.controlCloudRun")(function* (
  options: CloudRunRefOptions & CloudPollOptions & Readonly<{ request: ControlRequest }>,
) {
  const connection = yield* resolveConnection(options)
  // The command id makes a repeat harmless.
  return yield* call(connection, `run ${options.runId}`, (client) =>
    client.runs.control({ params: { id: options.runId }, payload: options.request }),
  ).pipe(Effect.retry(transientRetry(firstContactPolicy(options))))
})

/** `DELETE /runs/:id/marks/:mark`. */
export const unmarkCloudRun = Effect.fn("CloudRunner.unmarkCloudRun")(function* (
  options: CloudRunRefOptions & Readonly<{ mark: string }>,
) {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, `run ${options.runId}`, (client) =>
    client.runs.unmark({ params: { id: options.runId, mark: options.mark } }),
  )
})

export type RunFilters = Readonly<
  Partial<Record<"since" | "until" | "host" | "profile" | "outcome" | "key" | "q" | "cursor", string>>
>

/** `GET /runs`: one page of the key's runs, newest first, those carrying every given tag. */
export const listCloudRuns = Effect.fn("CloudRunner.listCloudRuns")(function* (
  options: CloudConnectionOptions & Readonly<{ tags?: readonly string[]; limit?: number; filters?: RunFilters }>,
): Effect.fn.Return<Readonly<{ runs: readonly CloudRunState[]; next: string | null }>, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  const query = {
    ...(options.tags === undefined || options.tags.length === 0 ? {} : { tag: options.tags }),
    ...(options.limit === undefined ? {} : { limit: String(options.limit) }),
    ...options.filters,
  }
  const listed = yield* call(connection, "the runs list", (client) => client.runs.list({ query }))
  return { runs: listed.runs, next: listed.next_cursor ?? null }
})

/** One line of `runs`: when, id, status, what it ran, its result and tags, the report. */
export function describeListedRun(run: CloudRunState): string {
  const when = run.created_at === undefined ? "" : `${run.created_at.slice(0, 16).replace("T", " ")} UTC  `
  const target = run.target
  const load =
    target === undefined
      ? ""
      : target.smoke === true
        ? " smoke"
        : ` ${target.rps ?? "?"} it/s × ${target.duration_s ?? "?"}s`
  const r = run.result ?? null
  const result = r === null ? "" : ` p95 ${Math.round(r.p95_ms)} ms, errors ${(r.failed_rate * 100).toFixed(2)}%`
  const tags = run.tags !== undefined && run.tags.length > 0 ? `  [${run.tags.join(", ")}]` : ""
  const outcome = run.outcome === undefined ? "" : ` ${run.outcome}`
  const name = run.name === undefined ? "" : `  "${run.name}"`
  const own = run.source === undefined ? "" : "  (own machine)"
  return `${when}${run.id}  ${run.status}${outcome}${own}${name}${target?.origin ? `  ${target.origin}` : ""}${load}${result}${tags}${run.report_url ? `  ${run.report_url}` : ""}`
}

/** How long `stop` waits for a run on the Go engine to close its summary (`stopping` → `stopped`). */
const STOP_WAIT_MS = 30_000
/** How long a stop waits for the summary: the grace and what a stop without one waits. */
export const stopWaitMs = (graceS: number | undefined): number => STOP_WAIT_MS + (graceS ?? 0) * 1000
/** How long a second Ctrl+C waits for the stop to be confirmed. */
const STOP_NOW_WAIT_MS = 5_000
const STOP_POLL_MS = 2_000

/** A stop is repeated through drops and 5xx (the service says "stop it again") for as long as it is waited for. */
const stopRetryPolicy = (
  waitMs: number,
  onWarning?: (message: string) => void,
  pollMs = STOP_POLL_MS,
): RetryPolicy => ({
  firstDelayMs: pollMs,
  maxDelayMs: Math.max(pollMs, DEFAULT_CLOUD_POLL_MAX_INTERVAL_MS),
  outageMs: waitMs,
  onWarning,
})

/**
 * Stop a run. A run on the Go engine first answers `stopping` while its machines close the summary
 * (up to ~25 s on the service): wait for the terminal status, up to `stopWaitMs`, and return it.
 */
export const stopCloudRun = Effect.fn("CloudRunner.stopCloudRun")(function* (
  options: CloudRunRefOptions &
    Readonly<{
      stopWaitMs?: number
      pollIntervalMs?: number
      onWarning?: (message: string) => void
      /** How long the started iterations may run, seconds; the wait is that much longer. */
      graceS?: number | undefined
    }>,
): Effect.fn.Return<CloudRunState, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  const waitMs = options.stopWaitMs ?? stopWaitMs(options.graceS)
  const pollMs = options.pollIntervalMs ?? STOP_POLL_MS
  const retry = transientRetry(stopRetryPolicy(waitMs, options.onWarning, pollMs))
  let state = yield* requestStop(connection, options.runId, options.graceS).pipe(Effect.retry(retry))
  const deadline = (yield* Clock.currentTimeMillis) + waitMs
  while (state.status === "stopping" && (yield* Clock.currentTimeMillis) < deadline) {
    yield* Effect.sleep(pollMs)
    state = yield* requestRun(connection, options.runId).pipe(Effect.retry(retry))
  }
  return state
})

/** `POST /feedback`: tell the operator what went wrong; keep the returned `id` to check the reply. */
export const sendCloudFeedback = Effect.fn("CloudRunner.sendCloudFeedback")(function* (
  options: CloudConnectionOptions & Readonly<{ message: string; runId?: string }>,
): Effect.fn.Return<CloudFeedback, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  const payload = { message: options.message, ...(options.runId ? { run_id: options.runId } : {}) }
  return yield* call(connection, "feedback", (client) => client.feedback.send({ payload }))
})

/** `GET /feedback/:id`: status (`open`, `answered`, `closed`) and the operator's reply. */
export const getCloudFeedback = Effect.fn("CloudRunner.getCloudFeedback")(function* (
  options: CloudConnectionOptions & Readonly<{ feedbackId: string }>,
): Effect.fn.Return<CloudFeedback, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, "feedback", (client) => client.feedback.get({ params: { id: options.feedbackId } }))
})

/**
 * `POST /plans/preview`: the compiled plan without secrets, for a page with the scenario graph and the
 * planned load. Nothing runs and nothing is charged; the link lives 30 days after the last share.
 */
export const shareCloudPlan = Effect.fn("CloudRunner.shareCloudPlan")(function* (
  options: CloudConnectionOptions &
    Readonly<{ compiled: CompiledExecutionSpec; region?: string; regions?: Readonly<Record<string, number>> }>,
) {
  const connection = yield* resolveConnection(options)
  const payload = asJson({
    spec: options.compiled.plan as RunRequest["spec"],
    ...(options.regions !== undefined
      ? { regions: options.regions }
      : options.region !== undefined
        ? { region: options.region }
        : {}),
  })
  return yield* call(connection, "the plan preview", (client) => client.runs.preview({ payload }))
})

export type CloudAccessKey = typeof AccessKey.Type
export type CloudIssuedKey = CloudAccessKey & Readonly<{ key: string; stopped_runs?: readonly string[] }>

/** What the new key may spend and load; a field left out is the account's own limit. */
export type CloudKeyLimits = Readonly<{
  max_run_credits?: number
  max_day_credits?: number
  max_month_credits?: number
  max_rps?: number
  allowed_hosts?: readonly string[]
}>

/** `POST /keys`: a new key of the account; the secret in `key` is shown once. */
export const createCloudKey = Effect.fn("CloudRunner.createCloudKey")(function* (
  options: CloudConnectionOptions &
    Readonly<{ label: string; scopes: readonly string[]; expiresAt?: string; limits?: CloudKeyLimits }>,
): Effect.fn.Return<CloudIssuedKey, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  const payload = {
    label: options.label,
    scopes: [...options.scopes],
    ...(options.expiresAt === undefined ? {} : { expires_at: options.expiresAt }),
    ...options.limits,
  }
  return yield* call(connection, "the new key", (client) => client.keys.create({ payload }))
})

/** `GET /keys`: the keys of the account, without secrets. */
export const listCloudKeys = Effect.fn("CloudRunner.listCloudKeys")(function* (
  options: CloudConnectionOptions,
): Effect.fn.Return<readonly CloudAccessKey[], CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return (yield* call(connection, "the keys list", (client) => client.keys.list())).keys
})

/** `POST /keys/:id/revoke` or `/rotate`: both stop the key's runs and cancel what it scheduled. */
export const changeCloudKey = Effect.fn("CloudRunner.changeCloudKey")(function* (
  options: CloudConnectionOptions & Readonly<{ keyId: string; action: "revoke" | "rotate" }>,
): Effect.fn.Return<CloudAccessKey & Readonly<{ key?: string; stopped_runs?: readonly string[] }>, CloudRunnerError> {
  const connection = yield* resolveConnection(options)
  return yield* call(connection, `key ${options.keyId}`, (client) =>
    client.keys[options.action]({ params: { id: options.keyId } }),
  )
})
