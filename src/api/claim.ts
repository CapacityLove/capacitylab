// Счёт вошедшего человека: создаётся при первом входе в кабинет,
// а инвайт (`POST /account/claim`) прибавляет к нему кредиты и поднимает пределы. До входа счёт бывает только у гостя
// страницы инвайта: при входе он становится счётом человека.
import { eq } from "drizzle-orm"
import { keys } from "../db"
import { HttpError, sha256Hex } from "../http"
import { MIN_INVITE_TOKEN_LENGTH, findAccessKey, type Deps } from "./context"
import { balanceOf } from "../runs"
import type { Person } from "../sign-in/person"
import type { ModelPort } from "../credits"
import { accountTerms, newRequestId, openAccount, sendAccess } from "./account-model"
import { AccessKeyId } from "../../shared/access"
import { InviteKey, KeyId, emailKeyOf, inviteUsableAt, type InviteCard } from "../../shared/credits"

type Db = Deps["Service"]["db"]

/** Пределы нового счёта без инвайта: кредитов нет, так что они лишь потолок до первого инвайта. */
export const NEW_ACCOUNT_LIMITS = { maxRps: 50, maxDurationS: 600, maxConcurrentRuns: 1 } as const

/** Счёт с секретом ключа main, если он только что создан (секрет показывается один раз). */
export type Account = { id: string; secret?: string }

/** Токен инвайта короче минимума — как несуществующий: ничего не ищем. */
export function checkInviteToken(token: string): void {
  if (token.length < MIN_INVITE_TOKEN_LENGTH) throw new HttpError(404, "not_found", "Invite not found or expired.")
}

const linkedOf = async (db: Db, userId: string) =>
  (
    await db.select({ id: keys.id, revokedAt: keys.revokedAt }).from(keys).where(eq(keys.clerkUserId, userId)).limit(1)
  )[0]

/**
 * Гость этого браузера (cookie `capacitylab_guest`, openspec invite-guest-smoke) становится счётом пользователя
 * (`BindGuest`, решение `GuestBinding`): только ключ гостя живого счёта без пользователя. Привязал — id счёта (или
 * счёт, которым пользователь уже владеет); иначе undefined.
 */
async function bindGuest(
  db: Db,
  credits: ModelPort,
  person: Person,
  secret: string,
  now: number,
): Promise<string | undefined> {
  const found = await findAccessKey(db, secret)
  if (
    found === undefined ||
    found.revokedAt !== null ||
    found.accountRevokedAt !== null ||
    found.account.clerkUserId !== null
  )
    return undefined
  const bound = await sendAccess(
    credits,
    {
      _tag: "BindGuest",
      keyId: KeyId.make(found.account.id),
      guestKeyId: AccessKeyId.make(found.access.id),
      clerkUserId: person.userId,
      label: person.email,
      email: person.email,
      at: now,
      by: "cabinet",
      requestId: newRequestId(),
    },
    ["NotBindable", "UserLinked"],
  )
  if (bound._tag === "Done") return found.account.id
  return bound.reason === "UserLinked" ? bound.accountId! : undefined
}

/**
 * Счёт пользователя; нет — гостевой счёт этого браузера (`guest`, секрет из cookie) становится его, а без гостя
 * открывается счёт с 0 кредитов (`OpenAccount`) и пределами нового счёта, а под инвайт — пределами инвайта. Две вкладки
 * сразу: модель оставит один счёт, вторая получит его.
 */
export async function accountOf(
  db: Db,
  credits: ModelPort,
  person: Person,
  now: number,
  options: { readonly limits?: InviteLimits; readonly guest?: string | null } = {},
): Promise<Account> {
  const linked = await linkedOf(db, person.userId)
  if (linked !== undefined) return { id: linked.id }
  const guest = options.guest == null ? undefined : await bindGuest(db, credits, person, options.guest, now)
  if (guest !== undefined) return { id: guest }
  const opened = await openAccount(
    credits,
    {
      label: person.email,
      email: person.email,
      clerkUserId: person.userId,
      hosts: [],
      terms: accountTerms(limitsOf(options.limits ?? NEW_ACCOUNT_LIMITS)),
      guest: false,
      by: "cabinet",
    },
    now,
  )
  return opened._tag === "Opened" ? { id: opened.id, secret: opened.secret } : { id: opened.id }
}

export type ClaimedInvite = Account & { invite: InviteCard; balance: number }

type InviteLimits = { readonly maxRps: number; readonly maxDurationS: number; readonly maxConcurrentRuns: number }
const limitsOf = (limits: InviteLimits): InviteLimits => ({
  maxRps: limits.maxRps,
  maxDurationS: limits.maxDurationS,
  maxConcurrentRuns: limits.maxConcurrentRuns,
})

const unavailable = () => new HttpError(404, "invite_unavailable", "Invite not found, revoked, expired or used up.")
const alreadyUsed = () =>
  new HttpError(409, "invite_already_used", "This invite has already been added to your account.")
/** Инвайт другой почты: адрес инвайта не называем — ссылку мог переслать кто угодно. */
export const otherEmail = () =>
  new HttpError(
    403,
    "invite_for_another_email",
    "This invite is for another email address: sign in with the email the invite was sent to.",
  )

/**
 * Инвайт вошедшему пользователю: нет счёта — открывается счёт нового пользователя; use, кредиты, пределы до инвайта
 * и причину за счётом записывает одна команда модели (`ClaimInvite`, решение `Claiming`): всё или ничего, счёт берёт
 * инвайт один раз. Тот же счёт снова — 409 invite_already_used (пределы всё равно поднимаются: так повтор после
 * потерянного ответа доводит дело); отозван, просрочен или использован — 404 invite_unavailable (открытый этим
 * запросом счёт остаётся без кредитов); счёт отозван — 403 key_revoked. Инвайт с почтой берёт только
 * пользователь, вошедший с той же почтой; другому —
 * 403 invite_for_another_email, и счёт ему этим инвайтом не открывается.
 */
export async function claimInvite(
  db: Db,
  credits: ModelPort,
  input: { token: string; person: Person },
  now: number,
): Promise<ClaimedInvite> {
  checkInviteToken(input.token)
  const key = InviteKey.make(await sha256Hex(input.token))
  const linked = await linkedOf(db, input.person.userId)
  if (linked?.revokedAt != null) throw new HttpError(403, "key_revoked", "The key linked to this account is revoked.")
  const invite = await credits.inviteCard({ key })
  if (invite === null) throw unavailable()
  const emailKey = await emailKeyOf(input.person.email)
  if (invite.emailKey !== null && emailKey !== invite.emailKey) throw otherEmail()
  // Счёт открывается только под годный инвайт; уже открытый счёт модель отличит сама (повтор — 409, а не 404).
  if (linked === undefined && !inviteUsableAt(invite, now)) throw unavailable()
  const account: Account =
    linked !== undefined ? { id: linked.id } : await accountOf(db, credits, input.person, now, { limits: invite })
  const claimed = await credits.claimInvite({ key, keyId: KeyId.make(account.id), at: now, emailKey })
  if (claimed._tag === "Unavailable") throw unavailable()
  if (claimed._tag === "OtherEmail") throw otherEmail()
  if (claimed._tag === "AlreadyClaimed") throw alreadyUsed()
  return { ...account, invite, balance: await balanceOf(db, account.id) }
}

/**
 * Инвайт гостю со страницы инвайта: счёт без пользователя с ключом гостя (только
 * `runs:write`, его секрет — в cookie) открывает `OpenAccount`, а use, кредиты и пределы инвайта — `ClaimInvite`, как
 * при входе. Инвайт кончился наперегонки — счёт закрывается (`CloseAccount`) и ответ 404 invite_unavailable; модель не
 * ответила — тоже закрывается, если может: войти в такой счёт нечем, секреты не показаны. Инвайт с почтой
 * гостю не даётся: его берут только входом — 403 invite_needs_sign_in.
 */
export async function guestAccount(
  db: Db,
  credits: ModelPort,
  token: string,
  now: number,
): Promise<{ id: string; secret: string }> {
  checkInviteToken(token)
  const key = InviteKey.make(await sha256Hex(token))
  const invite = await credits.inviteCard({ key })
  if (invite === null || !inviteUsableAt(invite, now)) throw unavailable()
  if (invite.emailKey !== null)
    throw new HttpError(
      403,
      "invite_needs_sign_in",
      "This invite is for one person: sign in with the email it was sent to.",
    )
  const opened = await openAccount(
    credits,
    {
      label: `guest ${new Date(now).toISOString().slice(0, 10)}`,
      email: null,
      clerkUserId: null,
      hosts: [],
      terms: accountTerms(limitsOf(invite)),
      guest: true,
      by: "invite",
    },
    now,
  )
  if (opened._tag !== "Opened") throw new Error("a guest account has no user to be linked")
  const close = () =>
    sendAccess(credits, {
      _tag: "CloseAccount",
      keyId: KeyId.make(opened.id),
      clerkUserId: null,
      at: now,
      by: "invite",
      requestId: newRequestId(),
    }).catch((error: unknown) => {
      console.error(JSON.stringify({ event: "guest_account_kept", key_id: opened.id, message: String(error) }))
    })
  const claimed = await credits
    .claimInvite({ key, keyId: KeyId.make(opened.id), at: now, emailKey: null })
    .catch(async (error: unknown) => {
      await close()
      throw error
    })
  if (claimed._tag !== "Claimed") {
    await close()
    throw unavailable()
  }
  return { id: opened.id, secret: opened.guestSecret! }
}
