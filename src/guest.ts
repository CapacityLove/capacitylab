// Гость страницы инвайта: счёт без пользователя, секрет его ключа main —
// в HttpOnly cookie этого браузера. Гость запускает smoke своего адреса со страницы; при входе счёт становится его.
import { impliedStatusCriteria } from "../shared/program/program"
import { Result, Schema } from "effect"
import { and, desc, eq, isNull } from "drizzle-orm"
import { isActiveRun, keys, ledger, runs, type Db, type RunRow } from "./db"
import { runSpecOf } from "./stored"
import { summaryOfRun } from "./summary-store"
import type { Summary } from "./schema"
import { specOf } from "./runs"
import type { SmokeView } from "./invite"
import type { ProofMethod } from "./proof"
import { sha256Hex } from "./http"
import { RunRequest } from "../shared/requests"
import { DEFAULT_REGION } from "../shared/run-limits"
import type { Key } from "./api/context"

export const GUEST_COOKIE = "capacitylab_guest"
const GUEST_MAX_AGE_S = 30 * 24 * 3600
/** Длиннее адрес в smoke не берём: это одна страница сайта, а не сценарий. */
export const SMOKE_URL_MAX = 2000

export const guestCookie = (secret: string): string =>
  `${GUEST_COOKIE}=${secret}; Path=/; Max-Age=${GUEST_MAX_AGE_S}; HttpOnly; Secure; SameSite=Lax`

/** Секрет гостя из cookie; нет — null. */
export function guestSecretOf(request: Request): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=")
    if (at > 0 && part.slice(0, at).trim() === GUEST_COOKIE) {
      const value = part.slice(at + 1).trim()
      return value.startsWith("cl_") ? value : null
    }
  }
  return null
}

/** Ключ по секрету, ещё не привязанный к человеку, — гость; привязанный или отозванный — нет. */
export async function stillGuest(db: Db, key: Key | null): Promise<Key | null> {
  if (key === null) return null
  const [row] = await db.select({ clerkUserId: keys.clerkUserId }).from(keys).where(eq(keys.id, key.id)).limit(1)
  return row !== undefined && row.clerkUserId === null ? key : null
}

/** Почему домен не годится; текст для человека — у страницы (src/ui/invite.tsx). */
export type DomainProblem = "missing" | "invalid" | "credentials"

/**
 * Домен со страницы инвайта: `shop.example.com`, с портом или без; вставленный целиком адрес
 * (`https://shop.example.com/cart`) обрезается до хоста. Smoke ходит по https в корень: `https://<хост>/`.
 */
export function domainTarget(raw: string): URL | DomainProblem {
  const text = raw.trim()
  if (text === "" || text.length > SMOKE_URL_MAX) return "missing"
  let url: URL
  try {
    url = new URL(`https://${text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")}`)
  } catch {
    return "invalid"
  }
  if (url.username !== "" || url.password !== "") return "credentials"
  if (!url.hostname.includes(".") || url.hostname.endsWith(".")) return "invalid"
  return new URL(`${url.origin}/`)
}

/** Доменов на странице инвайта — не больше: каждый «Обновить» ходит на все их хосты. */
export const MAX_INVITE_DOMAINS = 10

/** Почему список доменов не годится; `line` — номер строки с ошибкой (с 1). */
export type DomainListProblem = { readonly problem: DomainProblem | "too_many"; readonly line: number }

/** Список доменов: пустые строки пропускаются, повтор хоста — тоже (у хоста одна строка подтверждения и одни окна). */
export function domainTargets(rows: ReadonlyArray<string>): ReadonlyArray<URL> | DomainListProblem {
  const urls: URL[] = []
  for (const [index, row] of rows.entries()) {
    if (row.trim() === "") continue
    const target = domainTarget(row)
    if (typeof target === "string") return { problem: target, line: index + 1 }
    if (urls.some((url) => url.origin === target.origin)) continue
    if (urls.length === MAX_INVITE_DOMAINS) return { problem: "too_many", line: index + 1 }
    urls.push(target)
  }
  return urls.length === 0 ? { problem: "missing", line: 1 } : urls
}

/** Ответ, с которым smoke считается прошедшим: успех или переадресация. */
const SMOKE_OK_STATUSES: readonly [number, ...number[]] = [200, 201, 202, 203, 204, 206, 301, 302, 303, 304, 307, 308]

/**
 * Запрос на прогон smoke одного GET: тот же план `capacitylab.load-plan/1`, что CLI компилирует с `--smoke`
 * (одна итерация, фаза `smoke`), только операция одна и собрана сервером. Регион — по умолчанию сервиса.
 */
export async function smokeRequest(url: URL): Promise<RunRequest> {
  const plan = {
    schema: "capacitylab.load-plan/1",
    compilerVersion: "guest-smoke/1",
    title: url.host,
    targets: { target: url.origin },
    operations: [
      {
        id: "page",
        name: url.pathname,
        method: "GET",
        path: `${url.pathname}${url.search}`,
        headers: {},
        expectedStatuses: SMOKE_OK_STATUSES,
        responseChecks: [],
        businessRefusals: [],
      },
    ],
    requiredSecretEnv: [],
    secrets: [],
    correlation: {
      profile: "capacitylab_target_telemetry",
      traceContext: "w3c",
      loadRunIdHeader: "x-capacitylab-load-run-id",
    },
    workflows: [
      {
        id: "smoke",
        deploymentId: "target",
        operationId: "page",
        program: {
          id: "smoke",
          name: "Open the page",
          inputs: {},
          steps: [
            {
              stepId: "page",
              operationId: "page",
              parameters: [],
              replacements: [],
              successCriteria: impliedStatusCriteria(SMOKE_OK_STATUSES),
              outputs: {},
            },
          ],
        },
        role: "load",
        arrivals: { kind: "once" },
        phases: [
          {
            id: "smoke",
            startsAfterSeconds: 0,
            durationSeconds: 60,
            startRateMilli: 1000,
            rateMilli: 1000,
          },
        ],
        maxInFlight: 1,
        drainSeconds: 10,
      },
    ],
  }
  const loadPlanDigest = `sha256:${await sha256Hex(JSON.stringify(plan))}`
  const decoded = Schema.decodeUnknownResult(RunRequest)({ spec: { ...plan, loadPlanDigest }, region: DEFAULT_REGION })
  // План собирает сервер: несовпадение со схемой — ошибка в этом файле, а не во вводе человека.
  if (Result.isFailure(decoded))
    throw new Error(`guest smoke plan does not match RunRequest: ${String(decoded.failure)}`)
  return decoded.success
}

/** Итог прогона для страницы инвайта: идёт, завершён (коды ответа и медиана) или не состоялся. */
export function smokeViewOf(run: RunRow, summary: Summary | null): SmokeView {
  if (isActiveRun(run.status)) return { kind: "running" }
  if (run.status === "done" && summary !== null) {
    const codes = Object.keys(summary.statuses).join(", ")
    return {
      kind: "done",
      passed: summary.requests > 0 && summary.failed_rate === 0,
      codes: codes === "" ? "—" : codes,
      medianMs: Math.round(summary.latency_ms.med),
    }
  }
  return { kind: "failed", message: run.error ?? run.status }
}

/** Последний прогон гостя: других, кроме smoke со страницы, у гостя нет. */
export async function lastGuestSmoke(
  db: Db,
  bucket: R2Bucket,
  keyId: string,
): Promise<{ readonly host: string; readonly view: SmokeView } | undefined> {
  const [row] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.keyId, keyId), isNull(runs.deletedAt)))
    .orderBy(desc(runs.createdAt))
    .limit(1)
  return row === undefined
    ? undefined
    : { host: smokeHostOf(row), view: smokeViewOf(row, await summaryOfRun(bucket, row)) }
}

/**
 * Чем подтверждены хосты последних smoke гостя: прогон проверяет строку перед запуском и помнит способ, поэтому
 * после переадресации страница показывает его, а не «Не проверен».
 */
export async function smokeProofs(db: Db, keyId: string): Promise<ReadonlyMap<string, ProofMethod>> {
  const rows = await db
    .select({ spec: runs.spec })
    .from(runs)
    .where(eq(runs.keyId, keyId))
    .orderBy(desc(runs.createdAt))
    .limit(MAX_INVITE_DOMAINS)
  return new Map(rows.reverse().flatMap((row) => Object.entries(runSpecOf(row.spec).host_proofs ?? {})))
}

/** Хост smoke гостя: план собирает сервер с `title` = хост адреса (smokeRequest). */
const smokeHostOf = (run: RunRow): string => specOf(run).title ?? ""

/** Взял ли счёт этот инвайт: начисление по нему с основанием `invite:<id>` (credits/src/Invite/Invite.id.ts). */
export async function tookInvite(db: Db, keyId: string, inviteId: string): Promise<boolean> {
  const [row] = await db
    .select({ ref: ledger.ref })
    .from(ledger)
    .where(and(eq(ledger.keyId, keyId), eq(ledger.ref, `invite:${inviteId}`)))
    .limit(1)
  return row !== undefined
}
