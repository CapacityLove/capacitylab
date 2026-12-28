// Подтверждение владения хостом: владелец цели публикует строку ключа в файле или в DNS.
// Проверяется перед каждым прогоном на хост вне списка ключа; результат нигде не хранится.
import { targetUrls, type Targeted } from "../shared/target-urls"
import { Effect, Predicate, Schema, type Scope, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, type HttpClientResponse } from "effect/http"

import type { HostRules } from "../shared/program/network-settings"
import { HttpError } from "./http"

export const PROOF_PATH = "/.well-known/capacitylab-verify.txt"
export const DNS_PREFIX = "_capacitylab-verify."
const DOH_URL = "https://cloudflare-dns.com/dns-query"
const MAX_FILE_BYTES = 4096
const TIMEOUT_MS = 5000
const USER_AGENT = "capacitylab-host-proof/1 (+https://capacitylab.dev)"
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

export type ProofMethod = "file" | "dns"
/** Заголовки ответа хоста на файл подтверждения (имена в нижнем регистре): по ним страница инвайта узнаёт хостинг. */
export type SeenHeaders = Readonly<Record<string, string>>
export type ProofResult =
  | { ok: true; method: ProofMethod; headers?: SeenHeaders }
  | { ok: false; file: string; dns: string; headers?: SeenHeaders }
/** Проверить, что на origin цели опубликована строка ключа. Не бросает: исход — значение. */
export type Prover = {
  (origin: string, keyId: string): Promise<ProofResult>
  /** Адреса имени по DNS: ими проверяются подмены `hosts`. */
  readonly addresses?: (hostname: string) => Promise<ReadonlyArray<string>>
}

/** Строка не секретна: она говорит «владелец хоста разрешил нагрузку этому ключу». */
export const proofLine = (keyId: string) => `capacitylab-verify=${keyId}`

/** Что и куда опубликовать — для ответа инвайта, /me и отказа. */
export function presentProof(keyId: string, origins: ReadonlyArray<string> = []) {
  return {
    line: proofLine(keyId),
    file_path: PROOF_PATH,
    dns_name: `${DNS_PREFIX}<host>`,
    ...(origins.length === 0
      ? {}
      : {
          hosts: origins.map((origin) => {
            const url = new URL(origin)
            return { host: url.host, file_url: `${url.origin}${PROOF_PATH}`, dns_name: `${DNS_PREFIX}${url.hostname}` }
          }),
        }),
  }
}

/** Начало тела ответа не длиннее MAX_FILE_BYTES; остальное не читается. */
const readCapped = (response: HttpClientResponse.HttpClientResponse) => {
  let total = 0
  return response.stream.pipe(
    Stream.takeUntil((chunk) => (total += chunk.byteLength) >= MAX_FILE_BYTES),
    Stream.runCollect,
    Effect.catchIf(
      (error) => error.reason._tag === "EmptyBodyError",
      () => Effect.succeed([]),
    ),
    Effect.map((chunks) => new TextDecoder().decode(concatBytes(chunks, MAX_FILE_BYTES))),
  )
}

/** Первые `limit` байт куска за куском, одним массивом. */
const concatBytes = (chunks: Iterable<Uint8Array>, limit: number): Uint8Array => {
  const parts = [...chunks]
  const out = new Uint8Array(
    Math.min(
      limit,
      parts.reduce((sum, chunk) => sum + chunk.byteLength, 0),
    ),
  )
  let offset = 0
  for (const chunk of parts) {
    if (offset >= out.length) break
    const piece = chunk.subarray(0, out.length - offset)
    out.set(piece, offset)
    offset += piece.byteLength
  }
  return out
}

const RECORD_TYPES = { A: 1, AAAA: 28, TXT: 16 } as const

const DnsJson = Schema.Struct({ Answer: Schema.optional(Schema.Array(Schema.Unknown)) })
const DnsRecord = Schema.Struct({ type: Schema.Finite, data: Schema.String })

class ResolverError extends Schema.TaggedError<ResolverError>()("ResolverError", { message: Schema.String }) {}

/**
 * Запрос на сторону с таймаутом. Тело, которое не дочитали, отменяется при выходе: соединение не висит.
 * Заголовки трассировки Effect (b3, traceparent) чужим хостам не шлём.
 */
const send = <A, E>(
  fetcher: typeof fetch,
  init: RequestInit,
  use: (
    client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>,
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  HttpClient.HttpClient.pipe(
    Effect.flatMap((client) => use(HttpClient.withScope(client))),
    Effect.scoped,
    Effect.timeout(TIMEOUT_MS),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetcher),
    Effect.provideService(FetchHttpClient.RequestInit, init),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  )

/** Имя исходной ошибки: сбой fetch (TypeError), таймаут (TimeoutError), битый JSON (SyntaxError). */
const errorName = (error: unknown): string => {
  const cause = error instanceof HttpClientError.HttpClientError ? error.reason.cause : error
  return (Predicate.isError(cause) ? cause : Predicate.isError(error) ? error : undefined)?.name ?? "network error"
}

/** Записи одного типа через DNS-over-HTTPS (JSON). Сбой сети или резолвера — ошибка. */
const resolve = (fetcher: typeof fetch, name: string, type: keyof typeof RECORD_TYPES) =>
  send(fetcher, {}, (client) =>
    Effect.gen(function* () {
      const response = yield* client.get(`${DOH_URL}?${new URLSearchParams({ name, type })}`, {
        headers: { accept: "application/dns-json" },
      })
      if (response.status < 200 || response.status >= 300) {
        return yield* new ResolverError({ message: `the DNS resolver answered HTTP ${response.status}` })
      }
      const answer = yield* Effect.flatMap(response.json, Schema.decodeUnknownEffect(DnsJson))
      return (answer.Answer ?? [])
        .filter(Schema.is(DnsRecord))
        .filter((record) => record.type === RECORD_TYPES[type])
        .map((record) => record.data)
    }),
  )

/** Адреса имени (A и AAAA); имени нет или резолвер не ответил хоть на один запрос — пусто: непроверенному адресу не шлём. */
export const addressesOf = (fetcher: typeof fetch, hostname: string): Promise<string[]> =>
  IPV4.test(hostname)
    ? Promise.resolve([hostname])
    : Effect.runPromise(
        Effect.all([resolve(fetcher, hostname, "A"), resolve(fetcher, hostname, "AAAA")], { concurrency: 2 }).pipe(
          Effect.map((records) => records.flat()),
          Effect.catch(() => Effect.succeed([])),
        ),
      )

const reason = (error: unknown) => (error instanceof ResolverError ? error.message : errorName(error))

const hasLine = (values: ReadonlyArray<string>, line: string) => values.some((value) => value.trim() === line)

/** Значение TXT из DNS JSON: `"часть1" "часть2"` → `часть1часть2`. */
const txtValue = (data: string) => data.trim().replace(/^"|"$/g, "").replace(/"\s+"/g, "")

type FileCheck = { readonly outcome: true | string; readonly headers: SeenHeaders }

const checkFile = (fetcher: typeof fetch, origin: string, line: string): Effect.Effect<FileCheck> =>
  // Только ответ самого хоста: редирект увёл бы проверку на чужой сервер.
  send(fetcher, { redirect: "manual" }, (client) =>
    client.get(`${origin}${PROOF_PATH}`, { headers: { "user-agent": USER_AGENT } }).pipe(
      Effect.flatMap((response): Effect.Effect<FileCheck, HttpClientError.HttpClientError> => {
        const headers: SeenHeaders = { ...response.headers }
        if (response.status !== 200) {
          const redirect = response.status >= 300 && response.status < 400 ? ", redirects are not followed" : ""
          return Effect.succeed({ outcome: `the file answered HTTP ${response.status}${redirect}`, headers })
        }
        return Effect.map(readCapped(response), (text) => ({
          outcome: hasLine(text.split(/\r?\n/), line) ? true : "the file has no line for this key",
          headers,
        }))
      }),
    ),
  ).pipe(
    Effect.catch((error) => Effect.succeed({ outcome: `the file did not open (${errorName(error)})`, headers: {} })),
  )

const checkDns = (fetcher: typeof fetch, hostname: string, line: string): Effect.Effect<true | string> => {
  if (IPV4.test(hostname)) return Effect.succeed("an IP address has no DNS name for a TXT record")
  return resolve(fetcher, `${DNS_PREFIX}${hostname}`, "TXT").pipe(
    Effect.map((records): true | string => {
      const values = records.map(txtValue)
      if (values.length === 0) return `no TXT record ${DNS_PREFIX}${hostname}`
      return hasLine(values, line) ? true : "the TXT record has no line for this key"
    }),
    Effect.catch((error) => Effect.succeed(`DNS check failed (${reason(error)})`)),
  )
}

/**
 * Строка подтверждает имя, а не адрес за ним. Куда бы имя ни разрешилось на генераторе, чужой
 * сервер не пройдёт TLS за это имя (хост вне списка — только https), а частные диапазоны движок
 * не открывает вовсе (generator/engine/internal/httpc/policy.go). Поэтому адреса здесь не проверяются.
 */
export function hostProver(fetcher: typeof fetch = fetch): Prover {
  const prove = async (origin: string, keyId: string): Promise<ProofResult> => {
    const line = proofLine(keyId)
    const hostname = new URL(origin).hostname
    const [{ outcome: file, headers }, dns] = await Effect.runPromise(
      Effect.all([checkFile(fetcher, origin, line), checkDns(fetcher, hostname, line)], { concurrency: 2 }),
    )
    if (file === true) return { ok: true, method: "file", headers }
    if (dns === true) return { ok: true, method: "dns", headers }
    return { ok: false, file, dns, headers }
  }
  return Object.assign(prove, { addresses: (hostname: string) => addressesOf(fetcher, hostname) })
}

/**
 * `hosts` плана уводит нагрузку на другой адрес: он должен принадлежать тому же, кто подтвердил имена прогона, —
 * быть среди адресов, которые DNS отдаёт для этих имён. Имя вместо адреса — само одно из них.
 */
export async function requireOwnAddresses(
  addresses: (hostname: string) => Promise<ReadonlyArray<string>>,
  hosts: HostRules,
  proven: ReadonlyArray<string>,
): Promise<void> {
  const canonical = (address: string) => new URL(`http://${address.includes(":") ? `[${address}]` : address}`).hostname
  const own = new Set((await Promise.all(proven.map(addresses))).flat().map(canonical))
  const alien = hosts
    .flatMap(({ match, to }) => to.map((place) => ({ match, place })))
    .filter(({ place }) => ("address" in place ? !own.has(canonical(place.address)) : !proven.includes(place.name)))
    .map(({ match, place }) => ({ host: match, to: "address" in place ? place.address : place.name }))
  const first = alien[0]
  if (first === undefined) return
  throw new HttpError(
    403,
    "hosts_not_proven",
    `\`hosts\` sends ${first.host} to ${first.to}, which none of the run's proven hosts resolves to: ` +
      `give that address a name, prove the name and add it to \`allowHosts\`. Nothing was charged.`,
    { hosts: alien },
  )
}

/**
 * Хосты вне списка ключа допускаются, только если их владелец опубликовал строку ключа.
 * Возвращает способ подтверждения по хосту; при отказе бросает 403 host_not_allowed.
 */
export async function requireProof(
  prove: Prover,
  key: { id: string; allowedHosts: ReadonlyArray<string> },
  origins: ReadonlyArray<string>,
): Promise<Record<string, ProofMethod>> {
  const results = await Promise.all(origins.map(async (origin) => ({ origin, result: await prove(origin, key.id) })))
  const proved: Record<string, ProofMethod> = {}
  const failed: Array<{ origin: string; file: string; dns: string }> = []
  for (const { origin, result } of results) {
    if (result.ok) proved[new URL(origin).host] = result.method
    else failed.push({ origin, ...result })
  }
  const first = failed[0]
  if (first !== undefined) {
    const url = new URL(first.origin)
    throw new HttpError(
      403,
      "host_not_allowed",
      `Host ${url.host} is not on the key's list and has not proven control. Publish the line "${proofLine(key.id)}" ` +
        `at ${url.origin}${PROOF_PATH} or in the TXT record ${DNS_PREFIX}${url.hostname} and retry: ` +
        `the proof is checked before every run.`,
      {
        allowed_hosts: key.allowedHosts,
        host_proof: presentProof(
          key.id,
          failed.map((entry) => entry.origin),
        ),
        checked: failed.map((entry) => ({ host: new URL(entry.origin).host, file: entry.file, dns: entry.dns })),
      },
    )
  }
  return proved
}

/** Прогон выше обычного потолка: владение доказывает каждый его хост, даже внесённый в список ключа оператором. */
export async function requireTargetProof(
  prove: Prover,
  key: { id: string },
  plan: Targeted & { readonly allowHosts?: ReadonlyArray<string> },
): Promise<void> {
  const origins = [...new Set([...targetUrls(plan), ...(plan.allowHosts ?? []).map((host) => `https://${host}`)])].map(
    (url) => new URL(url).origin,
  )
  const results = await Promise.all(origins.map(async (origin) => ({ origin, result: await prove(origin, key.id) })))
  const failed = results.flatMap(({ origin, result }) => (result.ok ? [] : [{ origin, ...result }]))
  const first = failed[0]
  if (first === undefined) return
  const url = new URL(first.origin)
  throw new HttpError(
    403,
    "target_proof_required",
    `A run over the usual limit needs its hosts to prove control, and ${url.host} has not. Publish the line "${proofLine(key.id)}" ` +
      `at ${url.origin}${PROOF_PATH} or in the TXT record ${DNS_PREFIX}${url.hostname} and retry: the proof is checked before every run. Nothing was charged.`,
    {
      host_proof: presentProof(
        key.id,
        failed.map((entry) => entry.origin),
      ),
      checked: failed.map((entry) => ({ host: new URL(entry.origin).host, file: entry.file, dns: entry.dns })),
    },
  )
}
