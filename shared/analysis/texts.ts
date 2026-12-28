// Английские тексты причин ошибок, источников кеша и экспорта OTLP для CLI, API и отчёта.

import type {
  StepFailures,
  AddressLoad,
  AuxiliaryRequests,
  GeneratorError,
  AddressOverride,
  NameLookups,
  OperationLatency,
  OtlpSummary,
  OutputLimit,
  Resent,
  Summary,
  TransportFailure,
} from "./summary"

/** Причины от нагрузки (5xx, таймауты, обрывы); остальные — от сценария или защиты цели. */
export const loadReason = (reason: string): boolean =>
  ["408", "timeout", "too_slow", "no_response", "5xx", "stream_error", "closed_early", "session_closed"].includes(
    reason,
  ) || /^5\d\d$/u.test(reason)

export const REASON_HINTS_EN: Readonly<Record<string, string>> = {
  check:
    "the status was expected but a response check (successCriteria) failed: check the response shape the scenario expects; on a streaming step, the stream had no event with generated output (an early close, or a body that is no SSE: open it once with curl -N)",
  bad_encoding:
    "the response body could not be decompressed: an unknown or broken Content-Encoding (`failures[].transport` says which); `compression: {lenient: true}` keeps what came out",
  grpc_no_status:
    "the answer carries no grpc-status: something before the service answered (a proxy, a gateway, a page), or the server died in the middle; the code is guessed from the HTTP status",
  grpc_deadline_client:
    "the call did not end within `grpc.deadline`, so the generator cancelled it: the target is slow or saturated",
  grpc_deadline_server: "the server itself answered DEADLINE_EXCEEDED: look at the timeouts of what it calls",
  grpc_message_too_large: "the answer is larger than `grpc.maxReceive`: raise it if the size is expected",
  grpc_unavailable:
    "the service or the balancer before it is unavailable: restarting, overloaded or without ready instances",
  grpc_unimplemented: "the server has no such method: check the service, its version and the proto package name",
  grpc_unauthenticated: "the target refused the credentials: check the `authorization` metadata of the step",
  grpc_permission_denied: "the test user lacks a permission",
  grpc_resource_exhausted: "a quota, a rate limit or a message size limit of the server",
  grpc_internal:
    "an internal error of the server, or an answer that breaks the gRPC protocol (no message or more than one)",
  send_backlog:
    "the target stopped reading: unsent messages reached the session's `sendQueue`, so the session was cut. Look at how fast the server reads its sockets",
  pong_timeout:
    "the target did not answer a ping within `ping.timeout`: its event loop is busy, or the network between drops frames",
  reconnect_exhausted:
    "the connection broke and none of `reconnect.maxAttempts` attempts in a row brought it back: the target was down, or refused the crowd that came back",
  connect_error:
    "the server refused the namespace (packet 44): its middleware did not accept `auth`, or there is no such namespace; its words are in the failed samples",
  unsupported_version:
    "the server does not speak Socket.IO 3 or newer (Engine.IO 4): it is version 2, or the path is not a Socket.IO endpoint",
  bad_extension:
    "the server answered the offer of compression with something the session cannot read, such as memory between messages (no `server_no_context_takeover`)",
  bad_compression: "a compressed message of the server did not unpack: its deflate stream is broken",
  output_missing:
    "the session ended without the message an output of the step reads: look at `capture` and at what the server sent",
  session_closed:
    "the session the step works on had broken: look at what closes connections between steps (a proxy's idle timeout, a restart); `websocket.named.dropped_idle` counts the breaks nobody waited for",
  session_not_open:
    "no step had opened the session, or it was already closed: an error of the scenario, not of the target",
  session_already_open:
    "the session was opened again without closing it first: an error of the scenario, not of the target",
  redirect_limit:
    "the chain of redirects is longer than `redirects.max` or came back to the same address: often a login the test user cannot pass",
  redirect_forbidden:
    "a redirect to a host the run may not load, not requested: add it to `allowHosts` if it is yours (`failures[].transport` names it)",
  redirect_invalid: "a redirect whose Location is no http(s) address",
  cors_preflight_status:
    "the OPTIONS before the request was not answered with 2xx: a browser would not send the request",
  cors_origin:
    "`Access-Control-Allow-Origin` does not name the page's origin (`browser.cors.origin`): a browser would not give the answer to the page",
  cors_method: "`Access-Control-Allow-Methods` does not name the method of the request: a browser would not send it",
  cors_header: "`Access-Control-Allow-Headers` does not name this header of the request: a browser would not send it",
  cors_credentials:
    "a request with cookies needs `Access-Control-Allow-Credentials: true` and an origin instead of `*`: a browser would refuse the answer",
  decode_error:
    "the status was expected, but the body is not the protobuf message the step names in `protobuf.response`: a cut or foreign body, or another version of the schema",
  decode_failed: "`decode` could not unwrap the answer: the example of the failure names the rule and the transform",
  grpc_decode: "the call ended OK, but its message is not what `grpc.codec.body` of the step says",
  forbidden_target:
    "the step's `url` led to a host the run may not load, not requested: add it to `allowHosts` if it is yours (`failures[].transport` names it)",
  form_not_found: "the page has no form for the step's selector, not requested: `failures[].transport` lists its forms",
  link_not_found: "the page has no link for the step's selector, not requested",
  address_not_allowed:
    "the form or the link leads to another host, path or method than the step's operation, not requested (`failures[].transport` names both)",
  form_rejected: "the form cannot be sent as a page request: `method=dialog`, `enctype=text/plain` or a missing button",
  url_invalid:
    "the step's `url` gave no http(s) address, one with a user name in it or one over 8 KiB: check the output it is taken from",
  digest_challenge:
    "the target answered 401 without a Digest challenge the engine knows: it needs a nonce and MD5 or SHA-256 with `qop=auth` or without `qop`",
  sign_failed:
    "the request could not be signed and was not sent: `failures[].transport` or `expression_failures` says what is missing, for example a header named in `sign.message`",
  auth_token: "the target answered 401 and the sign-in server gave no new token: see `auxiliary` for its answers",
  digest_rejected: "the target refused the Digest login: check the user name and the password",
  encode_failed:
    "the engine did not send the message: a value does not fit its protobuf field (out of the type's range or of the wrong type): check the inputs, table columns and outputs the step sends",
  too_slow:
    "the answer was right but took longer than the step's `duration` check allows: the time counts from sending, so the delay is the target's or the network's",
  graphql_error:
    "the answer has GraphQL `errors` without a short `extensions.code` (or no `data`): the status says 200, the operation failed",
  graphql_not_json: "the answer of a GraphQL step is no JSON object: often a page of a proxy or of a login",
  partial_failure:
    "the service answered 200 and refused part of the batch; after the colon is how many: often a throughput limit of the queue or stream",
  function_error: "the Lambda function threw: the call itself answered 200, the error is in the body",
  s3_error: "S3 answered 200 and put an error in the body; after the colon is its code",
  cloud_answer: "the answer is not what this service sends: often a page of a proxy or another service at this address",
  soap_fault: "the service answered with a SOAP Fault; after the colon is its code",
  soap_no_fault: "the step expects a SOAP Fault (`expectFault`), and the service answered without one",
  soap_not_xml: "the answer of a SOAP step holds no SOAP envelope: often a page of a proxy or of a login",
  graphql: "the server answered with a GraphQL error of this `extensions.code`",
  mcp_tool_error: "the MCP tool answered `isError: true`: the status says 200, the call failed",
  mcp_error: "the MCP server answered with a JSON-RPC error: the codes are in `operations[].mcp.errors`",
  mcp_input_required: "the MCP tool asks for the answer of a person or a model, which a load generator cannot give",
  mcp_version:
    "the MCP server does not speak the `version` of the step: `capacitylab-load mcp describe <url>` prints the one it speaks",
  delivery_lost:
    "the message was sent and did not reach the receiver in `deliveries.<name>.timeout`: the consumer is behind, or the chain drops it",
  duplicate_key:
    "another message with this delivery key is still on its way, so the two cannot be told apart: give every message its own key, for example `$fn.uuid()`",
  delivery_key_missing: "the step's `delivers` gave no text for the delivery key: check the expression",
  "2xx": "a success status the scenario does not expect: add it to the step's successCriteria",
  "3xx":
    "a redirect the step does not follow (`redirects` in x-capacitylab-load): often a redirect to a login page or from http to https",
  "400": "the target rejects the request as malformed: check the body, parameters and inputs",
  "401": "the target refused the credentials: an expired token or session, a wrong secret or a login step that failed",
  "403": "the target refused access: the test user lacks a permission, or a WAF/bot protection blocks the generator",
  "404": "a resource that does not exist: check the ids the scenario sends and the order of its steps",
  "405": "the method is not allowed on this path: check the step's operation",
  "421":
    "the server has no such site on this connection: the `Host` header and the SNI name disagree, see `host` and `tls.serverName`",
  "408": "the target timed out waiting for the request: it is overloaded or the request body is slow",
  "409": "a conflict: iterations often reuse the same resource (same id, e-mail or order); generate unique inputs",
  "410": "the resource is gone: check the ids the scenario sends",
  "413": "the request body is too large for the target",
  "415": "the target does not accept the request's Content-Type",
  "422": "the target rejects the request's data: check the inputs and generated values",
  "429":
    "the target rate-limits the generator: allow it on staging or raise the limit; this run measured the limiter, not capacity",
  "4xx": "the target rejects the request: check the step's inputs and credentials",
  "5xx": "the target fails under load: a server error, the usual sign of a limit when a smoke run was clean",
  timeout: "no complete answer within the request timeout: the target is saturated or the step is slow",
  no_response:
    "no complete HTTP answer (connection refused or reset, also in the middle of the body, DNS, TLS): the target is unreachable or saturated",
  stream_error:
    "the stream started with 200 and then reported an error (Anthropic overloaded_error, an OpenAI-compatible error chunk): the model server is out of capacity or the gateway gave up",
  closed_early:
    "the server closed the session or stream before the scenario did: a connection limit, an idle timeout of a proxy shorter than the hold, or a keepalive the scenario does not answer",
  stream_output_limit:
    "an output of the streaming step is over 4 KB, or the iteration's outputs are over 64 KB: select fewer fields",
  refused:
    "the client refused to send a two-channel stream command: send.path violated the same-origin/path-prefix SSRF rules or referenced an uncaptured $session.<name>",
}

/** Подсказка к причине: у точного кода без своей подсказки берётся подсказка его класса. */
export function reasonHint(reason: string): string {
  const table = REASON_HINTS_EN
  if (reason.startsWith("graphql:")) return table["graphql"]!
  if (reason.startsWith("partial_failure:")) return table["partial_failure"]!
  if (reason.startsWith("s3_error:")) return table["s3_error"]!
  if (reason.startsWith("soap_fault:")) return table["soap_fault"]!
  if (reason.startsWith("cors_header:")) return table["cors_header"]!
  return table[reason] ?? table[/^\d{3}$/u.test(reason) ? `${reason[0]}xx` : reason] ?? reason
}

/** Сбои сети (`failures[].transport[].code`). Код без подписи показывается как есть: движок может быть новее отчёта. */
export const TRANSPORT_HINTS_EN: Readonly<Record<string, string>> = {
  dns_not_found: "the name does not exist: check the target's host name and its DNS record",
  dns_no_address: "the name has no address of the family `dns.family` allows",
  dns_failed: "the name server answered with an error",
  dns_timeout: "the name server did not answer in time",
  connect_refused: "nothing listens on the target's port, or its accept queue is full",
  connect_timeout: "the target did not accept the connection: a firewall drops packets or the accept queue is full",
  unreachable: "there is no network route to the target",
  tls: "the TLS handshake failed",
  tls_timeout: "the target accepted the connection but did not finish the TLS handshake in time",
  certificate: "the target's certificate was rejected",
  tls_client_certificate: "the target wants a client certificate, or refused the one it got (`tls.client`)",
  forbidden_address: "the target's name points to a private or reserved address, where the generator does not connect",
  closed: "the target closed the connection before it answered",
  reset: "the target reset the connection before it answered",
  body_cut: "the connection was lost in the middle of the response body",
  bad_encoding: "the response body could not be decompressed",
  redirect_limit: "more redirects than `redirects.max`, or a redirect back to the same address",
  redirect_forbidden: "a redirect to a host outside the targets and `allowHosts`, or from https to http",
  redirect_invalid: "a redirect whose Location is no http(s) address",
  cors_preflight_status: "the OPTIONS of CORS was not answered with 2xx",
  cors_origin: "`Access-Control-Allow-Origin` does not name the page's origin",
  cors_method: "`Access-Control-Allow-Methods` does not name the method",
  cors_header: "`Access-Control-Allow-Headers` does not name a header of the request",
  cors_credentials: "the answer does not permit a request with cookies",
  forbidden_target: "the step's `url` led to a host outside the targets and `allowHosts`; not requested",
  form_not_found: "the page has no form for the step's selector; not requested",
  link_not_found: "the page has no link for the step's selector; not requested",
  address_not_allowed:
    "the form or the link leads to another host, path or method than the step's operation; not requested",
  form_rejected: "the form cannot be sent: `method=dialog`, `enctype=text/plain` or a missing button; not requested",
  url_invalid: "the step's `url` gave no usable http(s) address; not requested",
  digest_challenge: "a 401 without a Digest challenge the engine knows",
  digest_rejected: "the target refused the Digest login",
  sign_failed: "the request could not be signed; not requested",
  auth_token: "a 401, and no new OAuth token to repeat it with",
  bad_response: "the answer is not valid HTTP",
  timeout: "the request ran out of its time",
  http_version:
    "the target does not speak the HTTP version the scenario requires: over TLS it chose another one, without TLS it did not answer HTTP/2",
  h2_reset: "the target reset the HTTP/2 stream",
  first_byte_timeout: "the request was sent, but the response did not start within `timeouts.firstByte`",
  idle_timeout: "the response body went silent for longer than `timeouts.idle`",
  h2_goaway: "the target closed the HTTP/2 connection with an error (GOAWAY)",
  h2_protocol: "an HTTP/2 protocol error",
  generator_files: "the generator ran out of file descriptors",
  generator_ports: "the generator ran out of local ports",
  generator_memory: "the generator ran out of socket memory",
  target_not_allowed: "this machine's owner does not allow load to this address",
  target_limit: "this machine's connection limit for load (`maxConnections`) was reached",
  proxy_unreachable: "the generator's proxy did not answer",
  proxy_auth: "the generator's proxy refused the credentials",
  proxy_refused: "the generator's proxy refused to connect to the target",
}

/** «37 resent on closed connections, 5 refused by the server and resent»; пусто — лишних отправок не было. */
export const resentText = (r: Resent | undefined): string =>
  [
    ...(r === undefined || r.stale === 0 ? [] : [`${r.stale} resent on closed connections`]),
    ...(r === undefined || r.refused === 0 ? [] : [`${r.refused} refused by the server and resent`]),
  ].join(", ")

/** «the generator ran out of local ports ×1200, from second 3»: что не ушло по вине генератора. */
export const generatorErrorsText = (rows: ReadonlyArray<GeneratorError>): string =>
  rows.map((row) => `${TRANSPORT_HINTS_EN[row.code] ?? row.code} ×${row.count}, from second ${row.first_s}`).join("; ")

/** «shop.example.com → 203.0.113.7, 203.0.113.8»: подмены адреса, по строке на имя. */
export const overridesText = (rows: ReadonlyArray<AddressOverride>): string[] =>
  [...new Set(rows.map(({ host }) => host))].map(
    (host) =>
      `${host} → ${rows
        .filter((row) => row.host === host)
        .map(({ address }) => address)
        .join(", ")}`,
  )

/** «203.0.113.7 34% requests, 41 connections · …»: самые нагруженные адреса цели. */
/** Имена, чей ответ DNS менялся или пропадал за прогон. */
export const dnsText = (rows: ReadonlyArray<NameLookups>): string[] =>
  rows.flatMap((row) => [
    ...row.changes.map((change) => `${row.host} moved to ${change.addresses.join(", ")} at ${change.at_s} s`),
    ...(row.failures > 0 ? [`${row.host}: ${row.failures} of ${row.lookups} DNS lookups failed`] : []),
  ])

export function addressesText(rows: ReadonlyArray<AddressLoad>, shown = 8): string {
  const all = rows.reduce((sum, row) => sum + row.requests, 0)
  const text = rows
    .slice(0, shown)
    .map((row) => `${row.address} ${Math.round((100 * row.requests) / all)}% requests, ${row.connections} connections`)
  return [...text, ...(rows.length > shown ? [`${rows.length - shown} more`] : [])].join(" · ")
}

/** Больше половины нагрузки на одном из трёх и более адресов имени: измерен он, а не вся цель. */
export function unevenAddresses(rows: ReadonlyArray<AddressLoad>): AddressLoad | undefined {
  return [...Map.groupBy(rows, (row) => row.host).values()]
    .filter((group) => group.length >= 3)
    .flatMap((group) => group.filter((row) => 2 * row.requests > group.reduce((sum, one) => sum + one.requests, 0)))[0]
}
export const unevenAddressesText = (row: AddressLoad): string =>
  `More than half of the load on ${row.host} went to ${row.address}: the result describes that address, not the whole target. A kept connection stays on its address; use connections: per-iteration, or more connections, to spread the load.`

/** «connect_refused at connect ×12: 10.0.0.1:443 Connection refused». */
export const transportText = (t: TransportFailure): string =>
  `${t.code} at ${t.phase}${t.side === "generator" ? " (generator)" : ""} ×${t.count}${t.sample === undefined ? "" : `: ${t.sample}`}${t.certificate === undefined ? "" : `; ${certificateFaultText(t.certificate)}`}`

const CERTIFICATE_FAULTS: Readonly<Record<string, string>> = {
  expired: "the certificate has expired",
  not_yet_valid: "the certificate is not valid yet",
  name_mismatch: "the certificate is for another name",
  unknown_issuer: "the certificate comes from an authority we do not trust (tls.ca adds one)",
  incomplete_chain:
    "the server sent its certificate without the intermediate one: browsers often fetch it themselves, other clients fail",
  self_signed: "the certificate is self-signed (tls.ca can trust it)",
}
/** «the certificate has expired: CN=shop, issued by CN=ca, valid until 2027-01-04». */
const certificateFaultText = (c: NonNullable<TransportFailure["certificate"]>): string =>
  `${CERTIFICATE_FAULTS[c.code] ?? "the certificate is not valid"}: ${c.subject || "no subject"}, issued by ${c.issuer || "nobody"}, valid until ${c.not_after.slice(0, 10)}`

/** «TLS 1.3 TLS_AES_128_GCM_SHA256 X25519 ×40; 10.0.0.1 20 requests, 1 failed, p95 12 ms · …»; undefined — сказать нечего. */
export function connectionText(
  connection: NonNullable<OperationLatency["connection"]>,
  addresses: boolean,
): string | undefined {
  const tls = Object.entries(connection.tls ?? {}).map(([name, n]) => `TLS ${name} ×${n}`)
  // Один адрес описывает весь шаг: повторять его цифры незачем.
  const rows = addresses && connection.addresses.length > 1 ? connection.addresses : []
  const parts = [
    tls.join(", "),
    rows
      .map((row) => `${row.address} ${row.requests} requests, ${row.failed} failed, p95 ${Math.round(row.p95_ms)} ms`)
      .join(" · "),
  ].filter((part) => part !== "")
  return parts.length === 0 ? undefined : parts.join("; ")
}

/** «HTTP/1.1 ×10, HTTP/2 ×990»: ответы операций по версии. */
export function httpVersionsText(rows: readonly Pick<OperationLatency, "http_versions">[]): string {
  const total = (version: string) => rows.reduce((sum, row) => sum + (row.http_versions?.[version] ?? 0), 0)
  return ["1.1", "2"].flatMap((name) => (total(name) === 0 ? [] : [`HTTP/${name} ×${total(name)}`])).join(", ")
}

/** «br ×10, 0.2 MB on the wire, 1 MB decompressed»; undefined — сжатых ответов не было. */
export function compressionText(
  row: Pick<OperationLatency, "encodings" | "bytes_in" | "bytes_decoded" | "decode_partial">,
): string | undefined {
  if (row.encodings === undefined) return undefined
  const mb = (bytes: number) => `${Math.round(bytes / 1000) / 1000} MB`
  return [
    Object.entries(row.encodings)
      .map(([name, count]) => `${name} ×${count}`)
      .join(", "),
    `${mb(row.bytes_in ?? 0)} on the wire`,
    ...(row.bytes_decoded === undefined ? [] : [`${mb(row.bytes_decoded)} decompressed`]),
    ...(row.decode_partial === undefined ? [] : [`${row.decode_partial} only in part`]),
  ].join(", ")
}

/** «messages 500 in, 1 out · first 12 ms · pause p95 11 ms · ended held 3». */
function grpcStreamText(stream: NonNullable<NonNullable<OperationLatency["grpc"]>["stream"]>): readonly string[] {
  const ms = (value: number) => `${Math.round(value * 10) / 10} ms`
  const time = (name: string, triple: { med: number; p95: number } | undefined) =>
    triple === undefined ? [] : [`${name} p50 ${ms(triple.med)}, p95 ${ms(triple.p95)}`]
  return [
    `messages ${stream.received} in, ${stream.sent} out`,
    ...time("first message", stream.first_message_ms),
    ...time("pause", stream.gap_ms),
    ...time("reply", stream.reply_ms),
    `ended ${Object.entries(stream.endings ?? {})
      .map(([end, n]) => `${end} ${n}`)
      .join(", ")}`,
  ]
}

/** «OK 12310 · DEADLINE_EXCEEDED 19 (17 by our deadline, 2 by the server) · reasons SOLD_OUT 3». */
export function grpcText(grpc: NonNullable<OperationLatency["grpc"]>): string {
  const rows = (counts: Readonly<Record<string, number | undefined>>) =>
    Object.entries(counts).toSorted(([, a], [, b]) => (b ?? 0) - (a ?? 0))
  const whose = `(${grpc.deadline_client ?? 0} by our deadline, ${grpc.deadline_server ?? 0} by the server)`
  const reasons = rows(grpc.reasons ?? {}).map(([reason, n]) => `${reason} ${n}`)
  return [
    ...rows(grpc.codes ?? {}).map(([code, n]) => `${code} ${n}${code === "DEADLINE_EXCEEDED" ? ` ${whose}` : ""}`),
    ...(reasons.length === 0 ? [] : [`reasons ${reasons.join(", ")}`]),
    ...(grpc.stream === undefined ? [] : grpcStreamText(grpc.stream)),
  ].join(" · ")
}

/** «GraphQL errors 12, 5 of them with data». */
export const graphqlText = ({ errors, partial }: NonNullable<OperationLatency["graphql"]>): string =>
  `GraphQL errors ${errors}, ${partial} of them with data`

/** «MCP calls 100, tool errors 2, errors -32602 ×1; first notification med 12 ms; sessions 50, one per iteration». */
export function mcpText(row: NonNullable<OperationLatency["mcp"]>): string {
  const errors = Object.entries(row.errors ?? {}).map(([code, n]) => `${code} ×${n}`)
  const { med, p95 } = row.first_notification_ms ?? { med: 0, p95: 0 }
  return [
    `MCP results ${row.results} (JSON ${row.json ?? 0}, event stream ${row.sse ?? 0})`,
    ...(row.tool_errors === undefined ? [] : [`tool errors ${row.tool_errors}`]),
    ...(errors.length === 0 ? [] : [`protocol errors ${errors.join(", ")}`]),
    ...(row.notifications === undefined
      ? []
      : [`notifications ${row.notifications}, the first after ${med} ms (med), ${p95} ms (p95)`]),
    ...(row.sessions === undefined
      ? []
      : [
          `sessions opened ${row.sessions}, one per iteration${row.sessions_lost === undefined ? "" : `, lost by the server ${row.sessions_lost}`}`,
        ]),
    ...(row.resumed === undefined ? [] : [`streams resumed ${row.resumed}`]),
  ].join("; ")
}

const PURPOSES_EN: Readonly<Record<string, string>> = {
  hop: "redirect answers",
  auth: "sign-in",
  preflight: "CORS preflight",
  warmup: "warm-up",
  resource: "page resources",
  persisted: "unknown query hashes",
  abort: "aborted uploads",
  session: "session messages",
}
/** «CORS preflight: 10 sent, 90 not needed again, 2 refused». */
export const preflightText = ({ sent, cached, refused }: NonNullable<Summary["preflights"]>): string =>
  `CORS preflight: ${sent} sent, ${cached} not needed again${refused === 0 ? "" : `, ${refused} refused`}. The OPTIONS load the target, but are not in the request count or the error rate`

/** «Browser cache: 90 answers without a request, 9 confirmed by 304, 10 stored». */
export function browserCacheText({
  hits,
  revalidated,
  stored,
  evicted,
}: NonNullable<Summary["browser_cache"]>): string {
  return `Browser cache: ${hits} answers without a request, ${revalidated} confirmed by 304, ${stored} stored${evicted === 0 ? "" : `, ${evicted} dropped over the limit of 200 answers or 8 MiB for a user`}. An answer from the cache is no request: it is not in the rate, the latency or the SLO`
}
/** «Page resources: 60 loaded, not requested: 4 on hosts outside the targets». */
export function pageResourcesText({ loaded, skipped }: NonNullable<Summary["resources"]>): string {
  const left = [
    [skipped.foreign, "on hosts outside the targets"],
    [skipped.filtered, "excluded by the step"],
    [skipped.over_limit, "over the limit of 200 files or 50 MiB for a page"],
  ].flatMap(([count, why]) => (count === 0 ? [] : [`${count} ${why}`]))
  return `Page resources: ${loaded} loaded${left.length === 0 ? "" : `, not requested: ${left.join(", ")}`}. Files named in CSS and requested by scripts are not seen: a browser sends more`
}

/** «redirect answers of home ×12, p95 3 ms, 2 failed: 503 ×2». */
export const auxiliaryText = (row: AuxiliaryRequests): string =>
  `${PURPOSES_EN[row.purpose] ?? row.purpose} of ${row.operation} ×${row.requests}, p95 ${Math.round(row.duration.p95 * 10) / 10} ms${
    row.failed === 0
      ? ""
      : `, ${row.failed} failed${
          row.reasons === undefined
            ? ""
            : `: ${Object.entries(row.reasons)
                .map(([reason, count]) => `${reason} ×${count}`)
                .join(", ")}`
        }`
  }`

/** Округление вверх: размер чуть больше предела не должен выглядеть равным ему. */
const kb = (bytes: number) => {
  const value = bytes / 1024
  return `${value < 10 ? Math.ceil(value * 10) / 10 : Math.ceil(value)} KB`
}

/** Почему шаг провалился на своём output: какой, какого шага, сколько вышло и сколько можно. */
export const outputLimitText = (o: OutputLimit): string =>
  `output \`${o.output}\` of step \`${o.step}\` is ${kb(o.bytes)}, the limit is ${kb(o.limit)}: select fewer fields`

export const CACHE_NAMES_EN: Readonly<Record<string, string>> = {
  cloudflare: "Cloudflare (cf-cache-status)",
  vercel: "Vercel (x-vercel-cache)",
  cache_status: "a cache (Cache-Status)",
  x_cache: "a proxy or CDN (x-cache)",
  age: "an HTTP cache (Age)",
}

export function cacheName(source: string): string {
  const table = CACHE_NAMES_EN
  return table[source] ?? source
}

/**
 * Экспорт OTLP одной строкой (CLI, офлайн-раннер, отчёт): ушедшие и отброшенные точки, span и секунды метрик,
 * последняя ошибка. `seconds` нет у сводок до живой проверки 20c — тогда без секунд.
 */
export function otlpLine(otlp: OtlpSummary): string {
  const counts = (c: OtlpSummary["exported"]) =>
    `${c.points} points, ${c.spans} spans${c.seconds === undefined ? "" : `, ${c.seconds} s of metrics`}`
  const lost = otlp.dropped.points + otlp.dropped.spans + (otlp.dropped.seconds ?? 0) > 0
  const crowded =
    otlp.series_dropped === undefined ? "" : `; ${otlp.series_dropped} requests in no series: more than 2000 of them`
  const off =
    otlp.disabled_at_s === undefined
      ? ""
      : `; the receiver refused the key at ${otlp.disabled_at_s} s: nothing sent since`
  const kept =
    otlp.kept_traces === undefined
      ? ""
      : `; ${otlp.kept_traces} slow or failed iterations kept${otlp.trace_buffer_dropped ? ` (${otlp.trace_buffer_dropped} spans did not fit the buffer)` : ""}`
  return `sent ${counts(otlp.exported)}; ${lost ? `dropped ${counts(otlp.dropped)}` : "nothing dropped"}${crowded}${kept}${off}${otlp.last_error === undefined ? "" : `; last error: ${otlp.last_error}`}`
}

/** Строка экспорта; у нескольких приёмников — по строке на каждый, с именем. */
export const otlpLines = (summary: {
  readonly otlp?: OtlpSummary
  readonly otlp_by_receiver?: readonly OtlpSummary[]
}): string[] =>
  summary.otlp_by_receiver?.map((one) => `${one.name}: ${otlpLine(one)}`) ??
  (summary.otlp === undefined ? [] : [otlpLine(summary.otlp)])

/** Что ответил сервер: строки шага `“текст” ×число (причина)`. Текст чужой, поэтому без управляющих знаков терминала. */
export function errorTextLines({ texts = [], texts_other }: Pick<StepFailures, "texts" | "texts_other">): string[] {
  const printable = (text: string) =>
    text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gu, " ")
  return [
    ...texts.map((row) => `“${printable(row.text)}” ×${row.count} (${row.reason})`),
    ...(texts_other === undefined ? [] : [`other texts ×${texts_other}`]),
  ]
}
