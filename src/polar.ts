// Покупка кредитов через Polar. Единственное место, которое знает про Polar:
// создаёт страницу оплаты и принимает подписанные уведомления о заказах.
import { Effect, Layer, Result, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { eq } from "drizzle-orm"
import { KeyId, type CreditsPort } from "../shared/credits"
import { feedback, keys, ledger, runs, type Db } from "./db"
import { unsettled } from "./api/key-actions"
import { HttpError, json } from "./http"
import { readCapped } from "./schema"

const API_VERSION = "2026-10"
const CALL_TIMEOUT_MS = 10_000
/** Уведомление старше или новее — повтор чужой записи, а не доставка. */
const SIGNATURE_TOLERANCE_S = 300
const WEBHOOK_MAX_BYTES = 262_144
/** Пакет один: $20 за 400 кредитов. Не из суммы заказа: налог внутри цены или код скидки её уменьшают. */
const PACK_CREDITS = 400

export type PolarConfig = { readonly api: string; readonly productId: string; readonly accessToken: string }
type WebhookConfig = { readonly productId: string; readonly webhookSecret: string }

type PolarEnv = {
  readonly POLAR_API: string
  readonly POLAR_PRODUCT_ID: string
  readonly POLAR_ACCESS_TOKEN?: string
  readonly POLAR_WEBHOOK_SECRET?: string
}

/** Настройки приёма уведомлений: без ключа API он работает, и уже оплаченные заказы доходят при выключенной продаже. */
export const polarWebhookOf = (env: PolarEnv): WebhookConfig | null => {
  const webhookSecret = env.POLAR_WEBHOOK_SECRET?.trim()
  return env.POLAR_PRODUCT_ID && webhookSecret ? { productId: env.POLAR_PRODUCT_ID, webhookSecret } : null
}

/** Настройки продажи; null — кнопки нет. Без приёма уведомлений не продаём: кредиты не пришли бы. */
export const polarOf = (env: PolarEnv): PolarConfig | null => {
  const accessToken = env.POLAR_ACCESS_TOKEN?.trim()
  return env.POLAR_API && accessToken && polarWebhookOf(env) !== null
    ? { api: env.POLAR_API, productId: env.POLAR_PRODUCT_ID, accessToken }
    : null
}

export const polarOff = () => new HttpError(404, "not_found", "Credit purchases are not enabled here.")

const Checkout = Schema.Struct({ url: Schema.String })

/** Страница оплаты пакета для счёта. Новая на каждый клик: сессия Polar живёт сутки. */
export async function checkoutUrl(config: PolarConfig, keyId: string, backTo: string): Promise<string> {
  const created = HttpClient.execute(
    HttpClientRequest.post(`${config.api}/v1/checkouts/`, {
      headers: { authorization: `Bearer ${config.accessToken}`, "polar-version": API_VERSION },
    }).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        products: [config.productId],
        // Polar переносит метаданные в заказ: по ним уведомление находит счёт.
        metadata: { key_id: keyId },
        success_url: backTo,
        return_url: backTo,
      }),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Checkout)),
    Effect.timeout(CALL_TIMEOUT_MS),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provide(Layer.provide(FetchHttpClient.layer, Layer.succeed(FetchHttpClient.Fetch, globalThis.fetch))),
    Effect.result,
  )
  const answer = await Effect.runPromise(created)
  if (Result.isFailure(answer)) {
    console.error("polar_checkout_failed", String(answer.failure).slice(0, 300))
    throw new HttpError(502, "checkout_unavailable", "The payment page did not open. Nothing was charged; try again.")
  }
  return answer.success.url
}

/** Подпись Standard Webhooks: HMAC-SHA256 от `id.timestamp.body`; в заголовке может быть несколько подписей. */
async function signatureValid(secret: string, headers: Headers, body: string, nowMs: number): Promise<boolean> {
  const id = headers.get("webhook-id")
  const timestamp = headers.get("webhook-timestamp")
  const signatures = headers.get("webhook-signature")
  if (id === null || timestamp === null || signatures === null) return false
  if (!(Math.abs(nowMs / 1000 - Number(timestamp)) <= SIGNATURE_TOLERANCE_S)) return false
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(Result.getOrThrow(Base64.decode(secret.replace(/^whsec_/, "")))),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  )
  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`)
  for (const entry of signatures.split(" ")) {
    if (!entry.startsWith("v1,")) continue
    const signature = Base64.decode(entry.slice(3))
    if (
      Result.isSuccess(signature) &&
      (await crypto.subtle.verify("HMAC", key, new Uint8Array(signature.success), signed))
    )
      return true
  }
  return false
}

const Cents = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
/** Заказ Polar; суммы в центах, без налога, возвраты — нарастающим итогом. */
const Order = Schema.Struct({
  id: Schema.String,
  product_id: Schema.NullOr(Schema.String),
  status: Schema.String,
  net_amount: Cents,
  refunded_amount: Cents,
  metadata: Schema.Record(Schema.String, Schema.Unknown),
})
type Order = typeof Order.Type
const EventType = Schema.fromJsonString(Schema.Struct({ type: Schema.String }))
const OrderEvent = Schema.fromJsonString(Schema.Struct({ data: Order }))
const DisputeEvent = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Struct({ status: Schema.String, order_id: Schema.String }) }),
)

/** Основание начисления в журнале: один заказ начисляется один раз. */
export const orderRef = (orderId: string): string => `polar:${orderId}`

/** Сколько кредитов заказа покрывают его возвраты. */
const returnedCredits = (order: Order): number =>
  order.status === "refunded" || order.refunded_amount >= order.net_amount
    ? PACK_CREDITS
    : Math.floor((PACK_CREDITS * order.refunded_amount) / order.net_amount)

const accepted = () => json(202, { received: true })

type WebhookDeps = {
  readonly request: Request
  readonly db: Db
  readonly credits: CreditsPort
  readonly now: number
}

/**
 * Забрать неистраченное. Пока у счёта идёт прогон, его цена списана целиком, а неиспользованное ещё вернётся: 503, и
 * Polar повторит (10 раз, паузы до 20 минут; потом — Redeliver в его журнале).
 */
async function takeBack({ db, credits }: WebhookDeps, keyId: KeyId, orderId: string, total: number): Promise<void> {
  if ((await db.select({ id: runs.id }).from(runs).where(unsettled(keyId)).limit(1)).length > 0)
    throw new HttpError(503, "run_active", "The account has a run in progress; deliver this event again later.")
  await credits.returnPurchase({ keyId, ref: orderRef(orderId), total })
}

/** Банк отозвал платёж: заказ находим по его начислению, метаданных в споре нет. */
async function disputeLost(deps: WebhookDeps, orderId: string): Promise<Response> {
  const [granted] = await deps.db
    .select({ keyId: ledger.keyId, revokedAt: keys.revokedAt })
    .from(ledger)
    .innerJoin(keys, eq(keys.id, ledger.keyId))
    .where(eq(ledger.ref, orderRef(orderId)))
    .limit(1)
  if (granted !== undefined && granted.revokedAt === null)
    await takeBack(deps, KeyId.make(granted.keyId), orderId, PACK_CREDITS)
  return accepted()
}

/** `POST /polar/webhook`: оплата начисляет кредиты, возврат денег и проигранный спор забирают неистраченные. */
export async function polarWebhook(deps: WebhookDeps, config: WebhookConfig): Promise<Response> {
  const { request, db, credits, now } = deps
  const body = await readCapped(
    request,
    WEBHOOK_MAX_BYTES,
    () => new HttpError(413, "body_too_large", `The request body is larger than ${WEBHOOK_MAX_BYTES} bytes.`),
  )
  if (!(await signatureValid(config.webhookSecret, request.headers, body, now)))
    throw new HttpError(403, "bad_signature", "The webhook signature is not valid.")
  const { type } = Schema.decodeUnknownSync(EventType)(body)
  if (type === "dispute.updated") {
    const { data: dispute } = Schema.decodeUnknownSync(DisputeEvent)(body)
    return dispute.status === "lost" ? disputeLost(deps, dispute.order_id) : accepted()
  }
  if (type !== "order.paid" && type !== "order.refunded") return accepted()
  const { data: order } = Schema.decodeUnknownSync(OrderEvent)(body)
  if (order.product_id !== config.productId) return accepted()

  const { key_id: keyId } = order.metadata
  const [account] =
    typeof keyId === "string"
      ? await db.select({ id: keys.id, revokedAt: keys.revokedAt }).from(keys).where(eq(keys.id, keyId)).limit(1)
      : []
  if (account === undefined) {
    // Деньги получены, а начислять некому: повтор не поможет, разбирает оператор.
    console.error("polar_order_not_credited", JSON.stringify({ order: order.id, key: keyId }))
    return accepted()
  }
  if (account.revokedAt !== null) {
    // Счёт удалили, пока была открыта страница оплаты: деньги возвращает оператор.
    if (type === "order.paid")
      await db
        .insert(feedback)
        .values({
          id: `fb_polar_${order.id}`,
          keyId: account.id,
          runId: null,
          source: "generator",
          message: `polar_order_not_credited: order ${order.id} was paid for a closed account; refund it in Polar`,
          status: "open",
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
    return accepted()
  }

  const accountId = KeyId.make(account.id)
  // И для возврата: он может прийти раньше оплаты, а повтор начисления ничего не добавляет.
  await credits.grant({ keyId: accountId, ref: orderRef(order.id), amount: PACK_CREDITS, kind: "grant", note: null })
  if (type === "order.refunded" && order.refunded_amount > 0)
    await takeBack(deps, accountId, order.id, returnedCredits(order))
  return accepted()
}
