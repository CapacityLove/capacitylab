// Счета и их ключи доступа через модель счёта: edge создаёт id, секрет и id запроса, шлёт
// команду и отвечает, когда проекция `Customers` уже записала строки. Отказы модели — те же ответы, что раньше.
import { AccessKeyId, type AccessRefusal, type AccessRequest, type AccessTerms } from "../../shared/access"
import { RUN_LIMITS } from "../../shared/run-limits"
import { CreditsUnavailable, KeyId } from "../../shared/credits"
import type { ModelPort } from "../credits"
import { HttpError, randomToken, sha256Hex } from "../http"
import { DEFAULT_MAX_CONCURRENT_RUNS } from "../rules"
import { ALL_SCOPES_JSON, newAccessKeyId, newKeySecret } from "./keys"

type Command = Exclude<AccessRequest, { readonly _tag: "AccountCheck" | "KeyCheck" }>

/** Id одного HTTP-запроса: повтор того же запроса — та же команда, новый запрос — новая. */
export const newRequestId = () => crypto.randomUUID()

/** Кто шлёт команду: оператор, кабинет, инвайт, вход CLI или ключ доступа (`ak_…`). */
export type By = "operator" | "cabinet" | "invite" | "cli-login" | `ak_${string}`

/** Отказ, которого вызывающий здесь не ждёт (перенос не дошёл до счёта, проекция отстала дважды): 503, как модель без ответа. */
export const notReady = (reason: string) => new CreditsUnavailable(null, `credits refused: ${reason}`)

/** Ответ модели: сделано, или один из отказов, которые разбирает вызывающий. Любой другой отказ — 503. */
export async function sendAccess<const R extends AccessRefusal = never>(
  credits: ModelPort,
  command: Command,
  expected: ReadonlyArray<R> = [],
): Promise<
  { readonly _tag: "Done" } | { readonly _tag: "Refused"; readonly reason: R; readonly accountId: string | null }
> {
  const result = await credits.access.send(command)
  if (result._tag === "Done") return result
  if ((expected as ReadonlyArray<AccessRefusal>).includes(result.reason))
    return { _tag: "Refused", reason: result.reason as R, accountId: result.accountId }
  throw notReady(`${command._tag} ${result.reason}`)
}

/** Новый секрет: клиенту — один раз, модели — его SHA-256 и подсказка. */
export async function newSecret() {
  const secret = newKeySecret()
  return { secret, keyHash: await sha256Hex(secret), hint: secret.slice(-4) }
}

/**
 * Маршрут, выдающий секрет: повтор после 503 — новый запрос с новым ключом. Если запись прошла, а ответ потерялся,
 * первый ключ остаётся у счёта и виден в списке ключей — текст 503 говорит это, а не «повтор не применится дважды».
 */
export async function issuingSecret<A>(work: Promise<A>): Promise<A> {
  return work.catch((error: unknown) => {
    if (!(error instanceof CreditsUnavailable)) throw error
    console.error(JSON.stringify({ event: "credits_unavailable", status: error.status, message: error.message }))
    throw new HttpError(
      503,
      "credits_unavailable",
      "The credits service did not answer. Retry: a retry makes a new key, and a key made before the failure, if any, is listed with the account's keys and can be revoked.",
    )
  })
}

/** Пределы и флаги нового счёта: не названные — умолчания колонок `keys`. */
export const accountTerms = (
  given: Partial<AccessTerms> & Pick<AccessTerms, "maxRps" | "maxDurationS">,
): AccessTerms => ({
  maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS,
  maxRequestBytes: RUN_LIMITS.requestBytes.default,
  maxWorkflows: RUN_LIMITS.workflows.default,
  maxSecrets: RUN_LIMITS.secrets.default,
  staticEgress: false,
  privateReports: false,
  ...given,
})

/** Право ключа гостя: только запуск прогонов (smoke со страницы). Ключ main счёта никому не показывается. */
const GUEST_SCOPES = JSON.stringify(["runs:write"])

export type Opened =
  | {
      readonly _tag: "Opened"
      readonly id: string
      readonly secret: string
      readonly accessKeyId: string
      readonly guestSecret: string | null
    }
  /** Пользователь уже связан со счётом `id` (вторая вкладка первого входа): его счёт, без нового. */
  | { readonly _tag: "Linked"; readonly id: string }

/**
 * Открыть счёт с ключом main (все права, без срока), у гостя — ещё с ключом гостя, у вошедшего — с его
 * пользователем: всё одной командой (`OpenAccount`, решение `Opening`). Секреты показываются один раз.
 */
export async function openAccount(
  credits: ModelPort,
  input: {
    readonly label: string
    readonly email: string | null
    readonly clerkUserId: string | null
    readonly hosts: ReadonlyArray<string>
    readonly terms: AccessTerms
    readonly guest: boolean
    readonly by: By
  },
  now: number,
): Promise<Opened> {
  const id = `k_${randomToken(8)}`
  const main = await newSecret()
  const guest = input.guest ? await newSecret() : null
  const mainId = newAccessKeyId()
  const result = await sendAccess(
    credits,
    {
      _tag: "OpenAccount",
      keyId: KeyId.make(id),
      main: {
        id: AccessKeyId.make(mainId),
        keyHash: main.keyHash,
        hint: main.hint,
        scopes: ALL_SCOPES_JSON,
        label: "main",
      },
      guest:
        guest === null
          ? null
          : {
              id: AccessKeyId.make(newAccessKeyId()),
              keyHash: guest.keyHash,
              hint: guest.hint,
              scopes: GUEST_SCOPES,
              label: "guest",
            },
      terms: input.terms,
      hosts: JSON.stringify(input.hosts),
      label: input.label,
      email: input.email,
      clerkUserId: input.clerkUserId,
      at: now,
      by: input.by,
      requestId: newRequestId(),
    },
    ["UserLinked"],
  )
  if (result._tag === "Refused") return { _tag: "Linked", id: result.accountId! }
  return { _tag: "Opened", id, secret: main.secret, accessKeyId: mainId, guestSecret: guest?.secret ?? null }
}
