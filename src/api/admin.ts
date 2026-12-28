// Оператор (группа admin в shared/api.ts).
import { HttpApiBuilder } from "effect/http-api"
import { allowedHostsOf } from "../schedules"
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm"
import {
  ACTIVE_RUN_STATUSES,
  chargedRun,
  runLoad,
  runParts,
  accessKeys,
  accessRequests,
  feedback,
  invites,
  keys,
  ledger,
  runs,
  type AccessRequestRow,
  type Db,
  type KeyRow,
} from "../db"
import { presentFeedback } from "../feedback"
import type { Origins } from "../origins"
import { flyPoolOf } from "../fly"
import { workerRuntime } from "../worker-runtime"
import { CLOUD_ENGINE } from "../../shared/requirements"
import { resetKeyEngines, setKeyEngine } from "../engine-choice"
import {
  limitHostOf,
  presentTargetLimit,
  removeTargetLimit,
  setTargetLimit,
  TARGET_LIMIT_MAX_MS,
  targetLimitsOf,
} from "../target-limits"
import { drainWarmPool, warmPoolView } from "../warm-pool"
import { HttpError, randomToken, sha256Hex } from "../http"
import { CreditsUnavailable, emailKeyOf, InviteId, InviteKey, KeyId, RunId } from "../../shared/credits"
import { DEFAULT_MAX_CONCURRENT_RUNS, hardLimitsOf, normalizeHost, rpsCeilingOf } from "../rules"
import { Api } from "../../shared/api"
import { findRun, presentListedRun, priceOf, specOf, stopRun } from "../runs"
import { checkCredits } from "../credits-check"
import { checkCustomers, restateCustomer } from "../customers-check"
import { checkRuns } from "../run-check"
import { runSpecOf } from "../stored"
import { summaryOfRun } from "../summary-store"
import { buildDossier, buildRunSummaryView } from "../../shared/views/dossier"
import { comparableTotalOf, decodeCursor, historyOf } from "../operator-history"
import {
  AccessKeyChange,
  CreateInvite,
  Credit,
  FindUser,
  HandleAccessRequest,
  instantOf,
  IssueKey,
  readJson,
  ReplyFeedback,
  RunCompensation,
  UpdateKeyHosts,
  UserLink,
  KeyEngine,
  SetTargetLimit,
  TargetHost,
  UpdateKeyLimits,
} from "../schema"
import { quiet } from "../sign-in/quiet"
import { deleteUser, findUser, requireUser, signOutUser } from "../sign-in/users"
import { anyRun, run } from "./context"
import { limitedKeys, presentKey, revokeAccessKey, stopWork } from "./access-keys"
import { presentRunLimits, presentRates, presentFlags, addCredit } from "./keys"
import {
  accountTerms,
  issuingSecret,
  newRequestId,
  newSecret,
  notReady,
  openAccount,
  sendAccess,
} from "./account-model"
import { AccessKeyId } from "../../shared/access"

/** Оператор шлёт команду модели; id запроса — новый на каждый HTTP-запрос. */
const sent = (now: number) => ({ at: now, by: "operator", requestId: newRequestId() })

/** Сколько последних прогонов, обращений и заявок показывают списки оператора. */
const ADMIN_LIST_LIMIT = 100
/** Не больше стольких хостов в списке ключа. */
const MAX_KEY_HOSTS = 32
const DAY_MS = 86_400_000

/**
 * 422, если пределы выше потолков сервиса. Суммарный max_rps ключа может превышать потолок одной
 * машины, только если заданы слоты (`slots`); каждый отдельный прогон всё равно ограничен HARD_MAX_RPS.
 */
function requireUnderCeilings(
  env: Env,
  rps: number,
  durationS: number,
  slots: number | undefined,
  label: string,
): void {
  const hard = hardLimitsOf(env)
  // Какой движок будет у ключа, здесь неизвестно: прогон на Go выше своего потолка всё равно не пройдёт допуск.
  const maxRps = rpsCeilingOf(hard, "blood")
  const rpsCeiling = slots === undefined ? maxRps : maxRps * slots
  if (rps > rpsCeiling || durationS > hard.maxDurationS) {
    throw new HttpError(422, "over_hard_limit", `${label}: ${rpsCeiling} rps and ${hard.maxDurationS} s.`)
  }
}

/** Ключ, который меняет оператор: 404 — нет такого, 409 — отозван. */
async function liveKey(db: Db, keyId: string, revokedMessage: string): Promise<KeyRow> {
  const [existing] = await db.select().from(keys).where(eq(keys.id, keyId)).limit(1)
  if (existing === undefined) throw new HttpError(404, "key_not_found", "Key not found.")
  if (existing.revokedAt !== null) throw new HttpError(409, "key_revoked", revokedMessage)
  return existing
}

const auditOperator = (event: string, row: { readonly id: string; readonly keyId: string }, now: number): void => {
  console.log(
    JSON.stringify({ event, run_id: row.id, key_id: row.keyId, at: new Date(now).toISOString(), actor: "operator" }),
  )
}

async function privateReportsFor(db: Db, row: { readonly keyId: string; readonly spec: string }): Promise<boolean> {
  if (runSpecOf(row.spec).private_reports === true) return true
  const [key] = await db
    .select({ privateReports: keys.privateReports })
    .from(keys)
    .where(eq(keys.id, row.keyId))
    .limit(1)
  return key?.privateReports === true
}

/**
 * Прогон в ответах оператору, без сводки (она в `runSummary`): у private_reports-прогона вырезает result и производные
 * метрики (владельческий presentRun не меняется). Паспорт клиента (команда, сборка) — только владельцу.
 */
export function presentAdminRun(
  row: Parameters<typeof presentListedRun>[0] & { readonly compensated: number },
  origins: Origins,
  keyPrivate = false,
) {
  const { client: _client, ...listed } = presentListedRun(row, origins)
  const base = { ...listed, compensated: row.compensated }
  if (specOf(row).private_reports !== true && !keyPrivate) return base
  const { result: _result, ...rest } = base
  return { ...rest, result: null }
}

const presentAccessRequest = (row: AccessRequestRow) => ({
  request_id: row.id,
  email: row.email,
  note: row.note,
  source: row.source,
  status: row.status,
  operator_note: row.operatorNote,
  created_at: new Date(row.createdAt).toISOString(),
  handled_at: row.handledAt === null ? null : new Date(row.handledAt).toISOString(),
})

// ── Оператор (токен проверен в handle для всего /admin/*) ───────────────

export const AdminLive = HttpApiBuilder.group(Api, "admin", (handlers) =>
  handlers
    .handleRaw("issueKey", () =>
      run(async ({ request, env, db, credits, origins, now }) => {
        const input = await readJson(request, IssueKey)
        requireUnderCeilings(env, input.max_rps, input.max_duration_s, input.max_concurrent_runs, "Service ceilings")
        const hosts = [...new Set(input.hosts.map(normalizeHost))]
        const limits = {
          maxRps: input.max_rps,
          maxDurationS: input.max_duration_s,
          maxConcurrentRuns: input.max_concurrent_runs ?? DEFAULT_MAX_CONCURRENT_RUNS,
          staticEgress: input.static_egress === true,
          privateReports: input.private_reports === true,
        }
        const opened = await issuingSecret(
          openAccount(
            credits,
            {
              label: input.label,
              email: null,
              clerkUserId: null,
              hosts,
              terms: accountTerms(limits),
              guest: false,
              by: "operator",
            },
            now,
          ),
        )
        if (opened._tag !== "Opened") throw new Error("an operator's account has no user to be linked")
        const { id, secret } = opened
        // Ключ уже создан, и секрет показывается только здесь: без ответа модели он выдаётся без кредитов,
        // а оператор начисляет их тем же ref `issue`.
        const credit =
          input.credits === undefined
            ? { balance: 0, granted: true }
            : await addCredit(db, credits, id, { amount: input.credits, kind: "grant", ref: "issue" }).then(
                ({ balance }) => ({ balance, granted: true }),
                (error: unknown) => {
                  if (!(error instanceof CreditsUnavailable)) throw error
                  console.error(JSON.stringify({ event: "credits_unavailable", key_id: id, ref: "issue" }))
                  return { balance: 0, granted: false }
                },
              )
        return {
          key_id: id,
          key: secret,
          note: credit.granted
            ? "The key is shown once: only its hash is stored."
            : `The key is shown once: only its hash is stored. Its credits were not granted: the credits service did not answer. Grant them with POST /admin/keys/${id}/credit and ref "issue".`,
          allowed_hosts: hosts,
          ...presentRates(limits),
          ...presentFlags(limits),
          balance: credit.balance,
          key_page: `${origins.app}/account`,
        }
      }),
    )
    .handle("keys", () =>
      run(async ({ db }) => {
        const rows = await db
          .select({
            id: keys.id,
            label: keys.label,
            allowedHosts: keys.allowedHosts,
            maxRps: keys.maxRps,
            maxDurationS: keys.maxDurationS,
            maxConcurrentRuns: keys.maxConcurrentRuns,
            staticEgress: keys.staticEgress,
            privateReports: keys.privateReports,
            maxRequestBytes: keys.maxRequestBytes,
            maxWorkflows: keys.maxWorkflows,
            maxSecrets: keys.maxSecrets,
            maxMachines: keys.maxMachines,
            revokedAt: keys.revokedAt,
            clerkUserId: keys.clerkUserId,
            email: keys.email,
            // JOIN, а не подзапрос: в однотабличном select Drizzle пишет колонки без таблицы,
            // и в подзапросе `"key_id" = "id"` сравнивал ledger.id вместо keys.id (баланс всегда 0).
            balance: sql<number>`COALESCE(SUM(${ledger.amount}), 0)`,
          })
          .from(keys)
          .leftJoin(ledger, eq(ledger.keyId, keys.id))
          .groupBy(keys.id)
          .orderBy(desc(keys.createdAt))
        // Ключи доступа всех счетов одним запросом: у оператора их немного.
        const accessByAccount = Map.groupBy(await limitedKeys(db, undefined), (row) => row.keyId)
        return {
          keys: rows.map((key) => ({
            key_id: key.id,
            label: key.label,
            allowed_hosts: allowedHostsOf(key),
            ...presentRates(key),
            ...presentFlags(key),
            ...presentRunLimits(key),
            balance: Number(key.balance),
            revoked: key.revokedAt !== null,
            user_id: key.clerkUserId,
            email: key.email,
            access_keys: (accessByAccount.get(key.id) ?? []).map(presentKey),
          })),
        }
      }),
    )
    .handleRaw("keyLimits", ({ params }) =>
      run(async ({ request, env, db, credits, now }) => {
        const keyId = params.id
        const input = await readJson(request, UpdateKeyLimits)
        if (
          input.max_rps === undefined &&
          input.max_duration_s === undefined &&
          input.max_concurrent_runs === undefined &&
          input.static_egress === undefined &&
          input.private_reports === undefined &&
          input.max_request_bytes === undefined &&
          input.max_workflows === undefined &&
          input.max_secrets === undefined &&
          input.max_machines === undefined
        ) {
          throw new HttpError(
            400,
            "invalid_request",
            "Give at least one of: max_rps, max_duration_s, max_concurrent_runs, static_egress, private_reports, max_request_bytes, max_workflows, max_secrets, max_machines.",
          )
        }
        const existing = await liveKey(db, keyId, "The key is revoked: its limits cannot change.")
        const next = {
          maxRps: input.max_rps ?? existing.maxRps,
          maxDurationS: input.max_duration_s ?? existing.maxDurationS,
          maxConcurrentRuns: input.max_concurrent_runs ?? existing.maxConcurrentRuns,
          staticEgress: input.static_egress ?? Boolean(existing.staticEgress),
          privateReports: input.private_reports ?? Boolean(existing.privateReports),
          maxRequestBytes: input.max_request_bytes ?? existing.maxRequestBytes,
          maxWorkflows: input.max_workflows ?? existing.maxWorkflows,
          maxSecrets: input.max_secrets ?? existing.maxSecrets,
        }
        requireUnderCeilings(
          env,
          next.maxRps,
          next.maxDurationS,
          next.maxConcurrentRuns,
          `Service ceilings for ${next.maxConcurrentRuns} slots`,
        )
        const set = await sendAccess(
          credits,
          { _tag: "SetTerms", keyId: KeyId.make(keyId), terms: next, ...sent(now) },
          ["AccountRevoked", "BadTerms"],
        )
        if (set._tag === "Refused") {
          if (set.reason === "AccountRevoked")
            throw new HttpError(409, "key_revoked", "The key is revoked: its limits cannot change.")
          throw new HttpError(400, "invalid_request", "Limits must be positive whole numbers.")
        }
        // Машин на прогон модель счёта не считает: предел — дело допуска.
        const maxMachines = input.max_machines ?? existing.maxMachines
        if (maxMachines !== existing.maxMachines) await db.update(keys).set({ maxMachines }).where(eq(keys.id, keyId))
        return {
          key_id: keyId,
          ...presentRates(next),
          ...presentFlags(next),
          ...presentRunLimits({ ...next, maxMachines }),
        }
      }),
    )
    .handleRaw("keyHosts", ({ params }) =>
      run(async ({ request, db, credits, now }) => {
        const keyId = params.id
        const input = await readJson(request, UpdateKeyHosts)
        const hasReplace = input.hosts !== undefined
        const hasPatch = input.add !== undefined || input.remove !== undefined
        if ((!hasReplace && !hasPatch) || (hasReplace && hasPatch)) {
          throw new HttpError(400, "invalid_request", "Give either hosts (replaces the list) or add/remove.")
        }
        const existing = await liveKey(db, keyId, "The key is revoked: its hosts cannot change.")
        let nextHosts: string[]
        if (hasReplace) {
          nextHosts = [...new Set(input.hosts!.map(normalizeHost))]
        } else {
          const set = new Set(allowedHostsOf(existing))
          for (const host of input.add ?? []) set.add(normalizeHost(host))
          for (const host of input.remove ?? []) set.delete(normalizeHost(host))
          nextHosts = [...set]
        }
        if (nextHosts.length === 0 || nextHosts.length > MAX_KEY_HOSTS) {
          throw new HttpError(400, "invalid_request", `A key must keep 1 to ${MAX_KEY_HOSTS} hosts.`)
        }
        const set = await sendAccess(
          credits,
          { _tag: "SetHosts", keyId: KeyId.make(keyId), hosts: JSON.stringify(nextHosts), ...sent(now) },
          ["AccountRevoked"],
        )
        if (set._tag === "Refused")
          throw new HttpError(409, "key_revoked", "The key is revoked: its hosts cannot change.")
        return { key_id: keyId, allowed_hosts: nextHosts }
      }),
    )
    .handle("rotateKey", ({ params }) =>
      run(async ({ env, db, launcher, credits, now }) => {
        const keyId = params.id
        await liveKey(db, keyId, "The key is revoked and cannot be reissued.")
        // Перевыпуск ключа main (`RestoreMain`): новый секрет, отзыв и срок сняты — так оператор возвращает доступ
        // счёту без годных ключей. Остальные ключи счёта и их прогоны не трогаются.
        const [main] = await db
          .select()
          .from(accessKeys)
          .where(and(eq(accessKeys.keyId, keyId), eq(accessKeys.isMain, true)))
          .limit(1)
        if (main === undefined) throw notReady("RestoreMain without a main key row")
        const { secret, keyHash, hint } = await newSecret()
        const restored = await issuingSecret(
          sendAccess(
            credits,
            {
              _tag: "RestoreMain",
              keyId: KeyId.make(keyId),
              accessKeyId: AccessKeyId.make(main.id),
              keyHash,
              hint,
              ...sent(now),
            },
            ["AccountRevoked"],
          ),
        )
        if (restored._tag === "Refused")
          throw new HttpError(409, "key_revoked", "The key is revoked and cannot be reissued.")
        return {
          key_id: keyId,
          key: secret,
          note: "The key is shown once: the old key no longer works; balance and history are kept.",
          ...(await stopWork(env, launcher, credits, db, { keyId, accessKey: main }, now)),
        }
      }),
    )
    // Привязать счёт к пользователю входа (`user_…`) или отвязать (`null`): он увидит счёт в кабинете /account.
    .handleRaw("linkUser", ({ params }) =>
      run(async ({ request, db, credits, now }) => {
        const keyId = params.id
        const { user_id: userId } = await readJson(request, UserLink)
        if (userId !== null) await requireUser(db, userId)
        // `Relink` (решение `Relinking`) с пользователем, которого показывает строка; строка отстала — перечитать и повторить один раз.
        const requestId = newRequestId()
        for (const attempt of [1, 2]) {
          const [row] = await db.select({ clerkUserId: keys.clerkUserId }).from(keys).where(eq(keys.id, keyId)).limit(1)
          if (row === undefined) throw new HttpError(404, "key_not_found", "Key not found.")
          const relinked = await sendAccess(
            credits,
            {
              _tag: "Relink",
              keyId: KeyId.make(keyId),
              from: row.clerkUserId,
              to: userId,
              at: now,
              by: "operator",
              requestId: `${requestId}:${attempt}`,
            },
            ["UserLinked", "StaleLink", "AccountRevoked"],
          )
          if (relinked._tag === "Done") return { key_id: keyId, user_id: userId }
          if (relinked.reason === "UserLinked")
            throw new HttpError(409, "user_taken", "This user is already linked to another key.")
          if (relinked.reason === "AccountRevoked")
            throw new HttpError(409, "key_revoked", "The key is revoked: its user cannot change.")
        }
        throw notReady("Relink StaleLink")
      }),
    )
    .handleRaw("findUser", () =>
      run(async ({ request, db }) => {
        const { email } = await readJson(request, FindUser)
        return quiet("user_find", () => findUser(db, email))
      }),
    )
    .handleRaw("signOutUser", ({ params }) => run(({ db }) => quiet("user_sign_out", () => signOutUser(db, params.id))))
    .handleRaw("deleteUser", ({ params }) => run(({ db }) => quiet("user_delete", () => deleteUser(db, params.id))))
    .handleRaw("keyEngine", ({ params }) =>
      run(async ({ request, env, db, now }) => {
        const { engine } = await readJson(request, KeyEngine)
        const [row] = await limitedKeys(db, eq(accessKeys.id, params.id))
        if (row === undefined) throw new HttpError(404, "key_not_found", "Key not found.")
        if (engine !== CLOUD_ENGINE) {
          const account = await liveKey(db, row.keyId, "The account is revoked: its engine cannot change.")
          if (row.revokedAt !== null)
            throw new HttpError(409, "key_revoked", "The key is revoked: its engine cannot change.")
          if (env.BLOOD_IMAGE === "")
            throw new HttpError(409, "engine_unavailable", "This service has no Blood image (BLOOD_IMAGE is empty).")
          if (account.staticEgress)
            throw new HttpError(
              409,
              "engine_unavailable",
              "The account has static_egress: its machines run in their own app, which has only the Go image.",
            )
        }
        await setKeyEngine(db, row.id, engine, now)
        console.log(JSON.stringify({ event: "key_engine_set", access_key_id: row.id, engine, actor: "operator" }))
        return { id: row.id, key_id: row.keyId, engine }
      }),
    )
    .handle("resetEngines", () =>
      run(async ({ db }) => {
        const reset = await resetKeyEngines(db)
        console.log(JSON.stringify({ event: "key_engines_reset", access_key_ids: reset, actor: "operator" }))
        return { reset }
      }),
    )
    .handleRaw("targetLimit", ({ params }) =>
      run(async ({ request, db, now }) => {
        const input = await readJson(request, SetTargetLimit)
        await liveKey(db, params.id, "The account is revoked: it takes no target limits.")
        const expiresAt = instantOf(input.expires_at) ?? 0
        if (expiresAt <= now || expiresAt > now + TARGET_LIMIT_MAX_MS)
          throw new HttpError(400, "invalid_request", "expires_at is in the future, at most 90 days ahead.")
        const row = {
          keyId: params.id,
          host: limitHostOf(normalizeHost(input.host)),
          maxRequestRate: input.max_request_rate,
          expiresAt,
          note: input.note ?? null,
          createdAt: now,
        }
        await setTargetLimit(db, row)
        console.log(
          JSON.stringify({
            event: "target_limit_set",
            key_id: row.keyId,
            ...presentTargetLimit(row),
            actor: "operator",
          }),
        )
        return { key_id: row.keyId, ...presentTargetLimit(row), note: row.note }
      }),
    )
    .handle("targetLimits", ({ params }) =>
      run(async ({ db }) => ({
        key_id: params.id,
        target_limits: (await targetLimitsOf(db, params.id)).map((row) => ({
          ...presentTargetLimit(row),
          note: row.note,
          created_at: new Date(row.createdAt).toISOString(),
        })),
      })),
    )
    .handleRaw("removeTargetLimit", ({ params }) =>
      run(async ({ request, db }) => {
        const host = limitHostOf(normalizeHost((await readJson(request, TargetHost)).host))
        const removed = await removeTargetLimit(db, params.id, host)
        console.log(
          JSON.stringify({ event: "target_limit_removed", key_id: params.id, host, removed, actor: "operator" }),
        )
        return { key_id: params.id, host, removed }
      }),
    )
    .handleRaw("stopHost", () =>
      run(async ({ request, env, db, launcher, credits, now }) => {
        const host = limitHostOf(normalizeHost((await readJson(request, TargetHost)).host))
        const active = await db
          .select({ run: runs })
          .from(runs)
          .innerJoin(runLoad, eq(runLoad.runId, runs.id))
          .where(and(eq(runLoad.host, host), inArray(runs.status, ACTIVE_RUN_STATUSES), chargedRun))
        // Один сбой не оставляет остальных под нагрузкой: повтор команды доводит дело.
        const results = await Promise.allSettled(
          active.map(({ run: row }) => stopRun(env, launcher, credits, row, now)),
        )
        const idsOf = (status: "fulfilled" | "rejected") =>
          active.flatMap(({ run: row }, index) => (results[index]!.status === status ? [row.id] : []))
        const failed = idsOf("rejected")
        console.log(
          JSON.stringify({ event: "host_stopped", host, run_ids: idsOf("fulfilled"), failed, actor: "operator" }),
        )
        return { host, stopped_runs: idsOf("fulfilled"), ...(failed.length === 0 ? {} : { stop_failed: failed }) }
      }),
    )
    .handleRaw("accessKey", ({ params }) =>
      run(async ({ request, env, db, launcher, credits, now }) => {
        const input = await readJson(request, AccessKeyChange)
        const [row] = await limitedKeys(db, eq(accessKeys.id, params.id))
        if (row === undefined) throw new HttpError(404, "key_not_found", "Key not found.")
        if ((input.revoked === undefined) === (input.expires_at === undefined)) {
          throw new HttpError(
            400,
            "invalid_request",
            'Send either {"expires_at": <ISO time or null>} or {"revoked": true}.',
          )
        }
        if (input.revoked === true) {
          const { row: revoked, ...stopped } = await revokeAccessKey(env, launcher, credits, db, row, "operator", now)
          return { ...presentKey(revoked), key_id: row.keyId, ...stopped }
        }
        // Продление — путь исправления поддержки: без предела в год и правила «не дольше вызывающего».
        const expiresAt = input.expires_at === null ? null : (instantOf(input.expires_at) ?? Number.NaN)
        if (expiresAt !== null && (Number.isNaN(expiresAt) || expiresAt <= now)) {
          throw new HttpError(
            400,
            "invalid_expiry",
            "expires_at must be an ISO time with a time zone (Z or ±hh:mm) in the future, or null for a key without expiry.",
          )
        }
        const revokedKey = () =>
          new HttpError(
            409,
            "key_revoked",
            "A revoked key cannot be extended: revocation is final (for main, rotate the account).",
          )
        if (row.revokedAt !== null) throw revokedKey()
        const extendedBy = await sendAccess(
          credits,
          {
            _tag: "ExtendAccessKey",
            keyId: KeyId.make(row.keyId),
            accessKeyId: AccessKeyId.make(row.id),
            expiresAt,
            ...sent(now),
          },
          ["KeyRevoked", "AccountRevoked"],
        )
        if (extendedBy._tag === "Refused") throw revokedKey()
        const [extended] = await limitedKeys(db, eq(accessKeys.id, row.id))
        return { ...presentKey(extended!), key_id: row.keyId, stopped_runs: [] }
      }),
    )
    .handle("revokeKey", ({ params }) =>
      run(async ({ env, db, launcher, credits, now }) => {
        const keyId = params.id
        const [exists] = await db.select({ id: keys.id }).from(keys).where(eq(keys.id, keyId)).limit(1)
        if (exists === undefined) throw new HttpError(404, "key_not_found", "Key not found.")
        await sendAccess(credits, { _tag: "RevokeAccount", keyId: KeyId.make(keyId), ...sent(now) })
        // Отзыв без остановки оставил бы нагрузку идти. Ключ уже отозван, даже если Fly не ответит.
        return {
          key_id: keyId,
          revoked: true as const,
          ...(await stopWork(env, launcher, credits, db, { keyId }, now)),
        }
      }),
    )
    .handleRaw("credit", ({ params }) =>
      run(async ({ request, db, credits }) => {
        const keyId = params.id
        const entry = await readJson(request, Credit)
        const [exists] = await db.select({ id: keys.id }).from(keys).where(eq(keys.id, keyId)).limit(1)
        if (exists === undefined) throw new HttpError(404, "key_not_found", "Key not found.")
        return { key_id: keyId, ...(await addCredit(db, credits, keyId, entry)) }
      }),
    )
    .handle("runs", ({ query }) =>
      run(async ({ db, origins }) => {
        const keyId = query.key
        const select = db
          .select({ run: runs, privateReports: keys.privateReports })
          .from(runs)
          .leftJoin(keys, eq(keys.id, runs.keyId))
        const rows = await (keyId === undefined
          ? select.where(chargedRun).orderBy(desc(runs.createdAt)).limit(ADMIN_LIST_LIMIT)
          : select
              .where(and(eq(runs.keyId, keyId), chargedRun))
              .orderBy(desc(runs.createdAt))
              .limit(ADMIN_LIST_LIMIT))
        // Машины прогона — в его частях; у закрытых до run-as-one-part прогонов на одной машине — в runs.
        const ids = rows.map(({ run }) => run.id)
        const parts =
          ids.length === 0
            ? []
            : await db
                .select({ runId: runParts.runId, machineId: runParts.machineId })
                .from(runParts)
                .where(inArray(runParts.runId, ids))
                .orderBy(runParts.runId, runParts.part)
        const machinesOf = (run: (typeof rows)[number]["run"]) => {
          const machines = parts.flatMap((part) =>
            part.runId === run.id && part.machineId !== null ? [part.machineId] : [],
          )
          return machines.length === 0 ? run.machineId : machines.join(",")
        }
        return {
          runs: rows.map(({ run, privateReports }) => ({
            key_id: run.keyId,
            machine_id: machinesOf(run),
            ...presentAdminRun(run, origins, privateReports === true),
          })),
        }
      }),
    )
    .handle("stopRun", ({ params }) =>
      run(async ({ env, db, origins, launcher, credits, now }) => {
        const stopped = await stopRun(env, launcher, credits, await anyRun(db, params.id), now)
        return presentAdminRun(stopped, origins, await privateReportsFor(db, stopped))
      }),
    )
    // Сверка модели с D1: баланс, журнал и прогоны, счета и ключи.
    .handle("creditsCheck", ({ query }) =>
      run(
        async ({ env, credits, now }) =>
          await checkCredits(env.DB, credits, now, query.after === "" ? undefined : query.after),
      ),
    )
    .handle("customersCheck", ({ query }) =>
      run(
        async ({ env, credits, now }) =>
          await checkCustomers(env.DB, credits.access, now, query.after === "" ? undefined : query.after),
      ),
    )
    .handle("customerRestate", ({ params }) =>
      run(async ({ env, credits, now }) => await restateCustomer(env.DB, credits.access, params.id, now)),
    )
    .handle("runsCheck", ({ query }) =>
      run(async ({ env, credits }) => await checkRuns(env.DB, credits, query.after === "" ? undefined : query.after)),
    )
    // Выпуск придержанного возврата: оператор убедился, что машины нет, и подтверждает это модели
    // (`ConfirmMachinesGone{operator}`). Сумму знает модель; возврат один на прогон, повтор ничего не платит.
    .handleRaw("refundRun", ({ params }) =>
      run(async ({ db, origins, credits }) => {
        const row = await anyRun(db, params.id)
        if ((ACTIVE_RUN_STATUSES as ReadonlyArray<string>).includes(row.status)) {
          throw new HttpError(409, "run_active", "The run is still going: its refund comes when it closes.")
        }
        const released = await credits.confirmMachinesGone({
          keyId: KeyId.make(row.keyId),
          runId: RunId.make(row.id),
          by: "operator",
          accessKeyId: row.accessKeyId,
          launchedAt: row.createdAt,
        })
        if (released._tag === "NotClosed") {
          throw new HttpError(
            409,
            "run_not_closed_in_model",
            "The model holds no closed run with this id (a run closed before the move): credit the account instead (POST /admin/keys/:id/credit).",
          )
        }
        const after = (await findRun(db, row.id))!
        return presentAdminRun(after, origins, await privateReportsFor(db, after))
      }),
    )
    // Компенсация за закрытый прогон (`CompensateRun`): сумму всех компенсаций прогона модель держит не больше списания.
    .handleRaw("compensateRun", ({ params }) =>
      run(async ({ request, db, origins, credits }) => {
        const { amount, ref, reason } = await readJson(request, RunCompensation)
        const row = await anyRun(db, params.id)
        if ((ACTIVE_RUN_STATUSES as ReadonlyArray<string>).includes(row.status)) {
          throw new HttpError(409, "run_active", "The run is still going: compensate it once it closes.")
        }
        const answer = await credits.compensateRun({
          keyId: KeyId.make(row.keyId),
          runId: RunId.make(row.id),
          ref,
          amount,
          reason,
        })
        if (answer._tag === "NotClosed") {
          throw new HttpError(
            409,
            "run_not_closed_in_model",
            "The model holds no closed run with this id (a run closed before the move): credit the account instead (POST /admin/keys/:id/credit).",
          )
        }
        if (answer._tag === "CompensationExceeded") {
          throw new HttpError(
            409,
            "compensation_exceeded",
            `At most ${answer.left} credits of this run's charge can still come back.`,
            { left: answer.left },
          )
        }
        const after = (await findRun(db, row.id))!
        return presentAdminRun(after, origins, await privateReportsFor(db, after))
      }),
    )
    .handle("runDossier", ({ params }) =>
      run(async ({ env, db, now }) => {
        const row = await anyRun(db, params.id)
        const privateRun = await privateReportsFor(db, row)
        auditOperator("operator_run_dossier", row, now)
        const spec = specOf(row)
        const [key] = await db
          .select({ id: keys.id, label: keys.label })
          .from(keys)
          .where(eq(keys.id, row.keyId))
          .limit(1)
        const feedbackRows = await db
          .select()
          .from(feedback)
          .where(and(eq(feedback.keyId, row.keyId), or(eq(feedback.runId, row.id), isNull(feedback.runId))))
          .orderBy(desc(feedback.createdAt))
          .limit(ADMIN_LIST_LIMIT)
        const owner = { key_id: row.keyId, label: key?.label ?? "" }
        const presentedFeedback = feedbackRows.map((item) => ({
          id: item.id,
          run_id: item.runId,
          source: item.source,
          status: item.status,
          message: item.message,
          reply: item.reply,
          created_at: new Date(item.createdAt).toISOString(),
          updated_at: new Date(item.updatedAt).toISOString(),
        }))
        if (privateRun) {
          return buildDossier({
            run: {
              id: row.id,
              key_id: row.keyId,
              status: row.status,
              created_at: row.createdAt,
              finished_at: row.finishedAt,
              price: priceOf(row),
              refunded: row.refunded,
            },
            spec,
            owner,
            summary: null,
            feedback: presentedFeedback,
            key_private_reports: true,
          })
        }
        const summary = await summaryOfRun(env.REPORTS, row)
        const comparableTotal = summary === null ? undefined : await comparableTotalOf(db, row)
        return buildDossier({
          run: {
            id: row.id,
            key_id: row.keyId,
            status: row.status,
            created_at: row.createdAt,
            finished_at: row.finishedAt,
            price: priceOf(row),
            refunded: row.refunded,
          },
          spec,
          owner,
          summary,
          feedback: presentedFeedback,
          ...(comparableTotal === undefined ? {} : { comparable_total: comparableTotal }),
        })
      }),
    )
    .handle("runSummary", ({ params }) =>
      run(async ({ env, db, now }) => {
        const row = await anyRun(db, params.id)
        auditOperator("operator_run_summary", row, now)
        if (await privateReportsFor(db, row)) {
          throw new HttpError(
            403,
            "private_reports",
            "This run has private_reports: its summary is not available to the operator layer.",
          )
        }
        if (row.summaryKey === null)
          throw new HttpError(409, "summary_not_available", "This run has no stored summary/2.")
        const summary = await summaryOfRun(env.REPORTS, row)
        if (summary === null) throw new HttpError(409, "summary_not_available", "This run has no readable summary/2.")
        const view = buildRunSummaryView(specOf(row), summary)
        return {
          schema: view.schema,
          run_id: row.id,
          spec: view.spec as unknown as Record<string, unknown>,
          summary: view.summary,
        }
      }),
    )
    .handle("runHistory", ({ params, query }) =>
      run(async ({ env, db, now }) => {
        const row = await anyRun(db, params.id)
        auditOperator("operator_run_history", row, now)
        if (await privateReportsFor(db, row)) {
          throw new HttpError(
            403,
            "private_reports",
            "This run has private_reports: its history is not available to the operator layer.",
          )
        }
        const limitText = query.limit ?? "20"
        if (!/^\d+$/u.test(limitText) || Number(limitText) < 1 || Number(limitText) > 100) {
          throw new HttpError(400, "invalid_limit", "limit must be an integer from 1 to 100.")
        }
        const cursor = query.cursor === undefined || query.cursor === "" ? undefined : query.cursor
        if (cursor !== undefined && decodeCursor(cursor) === undefined) {
          throw new HttpError(400, "invalid_cursor", "The history cursor is not valid.")
        }
        const parseFlag = (raw: string | undefined, name: string): boolean => {
          if (raw === undefined || raw === "") return false
          if (raw === "true" || raw === "1") return true
          if (raw === "false" || raw === "0") return false
          throw new HttpError(400, "invalid_request", `${name} must be true or false.`)
        }
        const limit = Number(limitText)
        return historyOf(db, env.REPORTS, row, {
          limit,
          ...(cursor === undefined ? {} : { cursor }),
          includeOtherScenarios: parseFlag(query.include_other_scenarios, "include_other_scenarios"),
          includeIncomparable: parseFlag(query.include_incomparable, "include_incomparable"),
        })
      }),
    )
    .handle("feedback", ({ query }) =>
      run(async ({ db, origins }) => {
        const wanted = query.status
        const statusFilter =
          wanted === "all"
            ? undefined
            : eq(feedback.status, wanted === "answered" || wanted === "closed" ? wanted : "open")
        const rows = await db
          .select({ row: feedback, label: keys.label })
          .from(feedback)
          .innerJoin(keys, eq(keys.id, feedback.keyId))
          .where(statusFilter)
          .orderBy(desc(feedback.createdAt))
          .limit(ADMIN_LIST_LIMIT)
        return {
          feedback: rows.map(({ row, label }) => ({
            key_id: row.keyId,
            key_label: label,
            ...presentFeedback(row, origins),
          })),
        }
      }),
    )
    .handleRaw("replyFeedback", ({ params }) =>
      run(async ({ request, db, origins, now }) => {
        const input = await readJson(request, ReplyFeedback)
        const [row] = await db
          .update(feedback)
          .set({ reply: input.reply, status: input.status, updatedAt: now })
          .where(eq(feedback.id, params.id))
          .returning()
        if (row === undefined) throw new HttpError(404, "feedback_not_found", "Feedback not found.")
        return presentFeedback(row, origins)
      }),
    )
    .handleRaw("createInvite", () =>
      run(async ({ request, env, credits, origins, now }) => {
        const input = await readJson(request, CreateInvite)
        requireUnderCeilings(env, input.max_rps, input.max_duration_s, input.max_concurrent_runs, "Service ceilings")
        const rates = {
          maxRps: input.max_rps,
          maxDurationS: input.max_duration_s,
          maxConcurrentRuns: input.max_concurrent_runs ?? DEFAULT_MAX_CONCURRENT_RUNS,
        }
        const id = InviteId.make(`inv_${randomToken(8)}`)
        const token = randomToken(24)
        const expiresAt = input.expires_in_days === undefined ? null : now + input.expires_in_days * DAY_MS
        // Инвайт ведёт модель (credits/src/Invite); строку `invites` пишет её проекция до ответа.
        await credits.issueInvite({
          key: InviteKey.make(await sha256Hex(token)),
          inviteId: id,
          label: input.label,
          ...rates,
          credits: input.credits,
          maxUses: input.max_uses,
          expiresAt,
          emailKey: await emailKeyOf(input.email),
          at: now,
        })
        return {
          invite_id: id,
          email: input.email.trim().toLowerCase(),
          invite_url: `${origins.app}/i/${token}`,
          markdown_url: `${origins.app}/i/${token}.md`,
          note: "The link is shown once: only the token's hash is stored.",
          label: input.label,
          ...presentRates(rates),
          credits: input.credits,
          max_uses: input.max_uses,
          expires_at: expiresAt === null ? null : new Date(expiresAt).toISOString(),
        }
      }),
    )
    .handle("invites", () =>
      run(async ({ db }) => {
        const rows = await db.select().from(invites).orderBy(desc(invites.createdAt))
        return {
          invites: rows.map((row) => ({
            invite_id: row.id,
            label: row.label,
            ...presentRates(row),
            credits: row.credits,
            max_uses: row.maxUses,
            used_count: row.usedCount,
            expires_at: row.expiresAt === null ? null : new Date(row.expiresAt).toISOString(),
            revoked: row.revokedAt !== null,
            email_bound: row.emailKey !== null,
          })),
        }
      }),
    )
    .handle("revokeInvite", ({ params }) =>
      run(async ({ db, credits, now }) => {
        const [row] = await db
          .select({ tokenHash: invites.tokenHash })
          .from(invites)
          .where(eq(invites.id, InviteId.make(params.id)))
          .limit(1)
        const revoked = row === undefined ? null : await credits.revokeInvite({ key: row.tokenHash, at: now })
        // Нет строки или модель инвайта не знает — 404.
        if (revoked === null || revoked._tag === "Unavailable")
          throw new HttpError(404, "invite_not_found", "Invite not found.")
        return { invite_id: params.id, revoked: true as const }
      }),
    )
    .handle("accessRequests", ({ query }) =>
      run(async ({ db }) => {
        const wanted = query.status
        const statusFilter =
          wanted === "all" ? undefined : eq(accessRequests.status, wanted === "handled" ? "handled" : "open")
        const rows = await db
          .select()
          .from(accessRequests)
          .where(statusFilter)
          .orderBy(desc(accessRequests.createdAt))
          .limit(ADMIN_LIST_LIMIT)
        return { requests: rows.map(presentAccessRequest) }
      }),
    )
    .handleRaw("handleAccessRequest", ({ params }) =>
      run(async ({ request, db, now }) => {
        const raw = await request.text()
        // Пустое тело — то же, что `{}`: статус по умолчанию даёт схема.
        const input = await readJson(
          new Request(request.url, { method: "POST", body: raw.trim() === "" ? "{}" : raw }),
          HandleAccessRequest,
        )
        const nextStatus = input.status
        const [row] = await db
          .update(accessRequests)
          .set({
            status: nextStatus,
            ...(input.operator_note === undefined ? {} : { operatorNote: input.operator_note.trim() || null }),
            handledAt: nextStatus === "handled" ? now : null,
          })
          .where(eq(accessRequests.id, params.id))
          .returning()
        if (row === undefined) throw new HttpError(404, "request_not_found", "Request not found.")
        return presentAccessRequest(row)
      }),
    )
    .handle("warmPool", () =>
      run(async ({ env, now }) => ({ machines: await warmPoolView(env.DB, flyPoolOf(workerRuntime(env)), now) })),
    )
    .handle("drainWarmPool", ({ query }) =>
      run(async ({ env }) => ({ removed: await drainWarmPool(env.DB, flyPoolOf(workerRuntime(env)), query.region) })),
    ),
)
